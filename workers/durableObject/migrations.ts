// SPDX-License-Identifier: Apache-2.0
// Modified in the sygtt/agentic-inbox fork; see Git history.
// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

export interface Migration {
	name: string;
	sql: string;
}

/**
 * Minimal migration runner that replaces workers-qb's DOQB.migrations().apply().
 *
 * Uses the `d1_migrations` tracking table for backward compatibility with
 * existing deployments that were managed by workers-qb. New deployments
 * create the same table so the schema is consistent either way.
 */
export function applyMigrations(
	sql: SqlStorage,
	migrations: Migration[],
	storage?: DurableObjectStorage,
): void {
	sql.exec(`CREATE TABLE IF NOT EXISTS d1_migrations (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		name TEXT NOT NULL UNIQUE,
		applied_at TEXT NOT NULL DEFAULT (datetime('now'))
	)`);

	for (const migration of migrations) {
		const applied = [
			...sql.exec(
				`SELECT 1 FROM d1_migrations WHERE name = ?`,
				migration.name,
			),
		];
		if (applied.length > 0) continue;

		// Strip any existing BEGIN/COMMIT wrapper from the migration SQL.
		// Cloudflare's DO runtime forbids SQL-level transactions -- must use
		// the JS storage.transactionSync() API instead.
		let migrationSql = migration.sql.trim();
		migrationSql = migrationSql.replace(/^\s*BEGIN\s+TRANSACTION\s*;?\s*/i, "");
		migrationSql = migrationSql.replace(/\s*COMMIT\s*;?\s*$/i, "");

		const escapedName = migration.name.replace(/'/g, "''");
		const run = () => {
			sql.exec(migrationSql);
			sql.exec(
				`INSERT INTO d1_migrations (name) VALUES ('${escapedName}')`,
			);
		};

		if (storage) {
			// Preferred: atomic transaction via the DO JS API
			storage.transactionSync(run);
		} else {
			// Fallback: run without explicit transaction (each exec is auto-committed)
			run();
		}
	}
}

interface DurableObjectStorage {
	transactionSync: <T>(closure: () => T) => T;
}

/**
 * Wrap SQL in a transaction so multi-statement migrations are atomic.
 *
 * Without this, a migration like `1_initial_setup` (CREATE + INSERT +
 * CREATE + CREATE) could fail mid-way and leave the database in an
 * inconsistent state that the runner considers "applied" but is
 * actually broken.  SQLite transactions guarantee all-or-nothing.
 *
 * Single-statement migrations don't strictly need it but wrapping
 * uniformly costs nothing and avoids accidental omissions.
 */
function txn(sql: string): string {
	const trimmed = sql.trim();
	// Don't double-wrap if someone already added BEGIN/COMMIT
	if (/^\s*BEGIN\b/i.test(trimmed)) return trimmed;
	return `BEGIN TRANSACTION;\n${trimmed}\nCOMMIT;`;
}

export const mailboxMigrations: Migration[] = [
	{
		name: "1_initial_setup",
		sql: txn(`
            CREATE TABLE folders (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL UNIQUE,
                is_deletable INTEGER NOT NULL DEFAULT 1
            );

            INSERT INTO folders (id, name, is_deletable) VALUES
                ('inbox', 'Inbox', 0),
                ('sent', 'Sent', 0),
                ('trash', 'Trash', 0),
                ('archive', 'Archive', 0),
                ('spam', 'Spam', 0);

            CREATE TABLE emails (
                id TEXT PRIMARY KEY,
                folder_id TEXT NOT NULL,
                subject TEXT,
                sender TEXT,
                recipient TEXT,
                date TEXT,
                read INTEGER DEFAULT 0,
                starred INTEGER DEFAULT 0,
                body TEXT,
                FOREIGN KEY(folder_id) REFERENCES folders(id) ON DELETE CASCADE
            );

            CREATE TABLE attachments (
                id TEXT PRIMARY KEY,
                email_id TEXT NOT NULL,
                filename TEXT NOT NULL,
                mimetype TEXT NOT NULL,
                size INTEGER NOT NULL,
                content_id TEXT,
                disposition TEXT,
                FOREIGN KEY(email_id) REFERENCES emails(id) ON DELETE CASCADE
            );
        `),
	},
	{
		name: "2_add_email_threading",
		sql: txn(`
            ALTER TABLE emails ADD COLUMN in_reply_to TEXT;
            ALTER TABLE emails ADD COLUMN email_references TEXT;
            ALTER TABLE emails ADD COLUMN thread_id TEXT;

            CREATE INDEX idx_emails_thread_id ON emails(thread_id);
            CREATE INDEX idx_emails_in_reply_to ON emails(in_reply_to);
        `),
	},
	{
		name: "3_add_draft_folder",
		sql: txn(`INSERT INTO folders (id, name, is_deletable) VALUES ('draft', 'Drafts', 0);`),
	},
	{
		name: "4_add_message_id",
		sql: txn(`ALTER TABLE emails ADD COLUMN message_id TEXT;`),
	},
	{
		name: "5_add_raw_headers",
		sql: txn(`ALTER TABLE emails ADD COLUMN raw_headers TEXT;`),
	},
	{
		name: "6_mark_sent_emails_as_read",
		sql: txn(`UPDATE emails SET read = 1 WHERE folder_id = 'sent' AND read = 0;`),
	},
	{
		name: "7_add_cc_bcc",
		sql: txn(`
            ALTER TABLE emails ADD COLUMN cc TEXT;
            ALTER TABLE emails ADD COLUMN bcc TEXT;
        `),
	},
	{
		// No txn() wrapper: Cloudflare's DO runtime requires state.storage.transactionSync()
		// instead of SQL-level BEGIN TRANSACTION. These are idempotent CREATE INDEX IF NOT EXISTS
		// statements so they're safe to run without a transaction.
		name: "8_add_folder_date_indexes",
		sql: `
            CREATE INDEX IF NOT EXISTS idx_emails_folder_id ON emails(folder_id);
            CREATE INDEX IF NOT EXISTS idx_emails_date ON emails(date);
            CREATE INDEX IF NOT EXISTS idx_emails_folder_date ON emails(folder_id, date DESC);
		`,
	},
	{
		name: "9_add_envelope_recipient",
		sql: txn(`ALTER TABLE emails ADD COLUMN envelope_recipient TEXT;`),
	},
	{
		name: "10_add_email_tags",
		sql: txn(`
            CREATE TABLE email_tags (
                email_id TEXT NOT NULL,
                tag TEXT NOT NULL,
                provenance TEXT NOT NULL CHECK (provenance IN ('rule', 'agent', 'manual')),
                PRIMARY KEY (email_id, tag),
                FOREIGN KEY(email_id) REFERENCES emails(id) ON DELETE CASCADE
            );

            CREATE INDEX idx_email_tags_tag ON email_tags(tag);
            CREATE UNIQUE INDEX idx_email_tags_one_disposition
                ON email_tags(email_id) WHERE tag LIKE 'disposition:%';
		`),
	},
	{
		name: "11_add_trashed_at",
		sql: txn(`
			ALTER TABLE emails ADD COLUMN trashed_at TEXT;
			UPDATE emails
			SET trashed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
			WHERE folder_id = 'trash' AND trashed_at IS NULL;
		`),
	},
	{
		name: "12_add_email_triage_analysis",
		sql: txn(`
			CREATE TABLE email_triage_analysis (
				email_id TEXT PRIMARY KEY NOT NULL,
				schema_version INTEGER NOT NULL,
				policy_version INTEGER NOT NULL,
				model TEXT NOT NULL,
				features_json TEXT NOT NULL,
				predicted_disposition TEXT NOT NULL CHECK (predicted_disposition IN (
					'action-required', 'review', 'auto-file', 'hold'
				)),
				analyzed_at TEXT NOT NULL,
				FOREIGN KEY(email_id) REFERENCES emails(id) ON DELETE CASCADE
			);

			CREATE INDEX idx_email_triage_analysis_disposition
				ON email_triage_analysis(predicted_disposition);
		`),
	},
	{
		name: "13_add_email_triage_feedback",
		sql: txn(`
			CREATE TABLE email_triage_feedback (
				id TEXT PRIMARY KEY NOT NULL,
				email_id TEXT NOT NULL,
				event_type TEXT NOT NULL CHECK (event_type IN ('manual_disposition')),
				previous_value TEXT,
				new_value TEXT NOT NULL,
				feature_schema_version INTEGER,
				policy_version INTEGER,
				model TEXT,
				created_at TEXT NOT NULL,
				FOREIGN KEY(email_id) REFERENCES emails(id) ON DELETE CASCADE
			);

			CREATE INDEX idx_email_triage_feedback_email_created
				ON email_triage_feedback(email_id, created_at);
		`),
	},
	{
		name: "14_remove_hold_disposition",
		sql: txn(`
			UPDATE email_tags
			SET tag = 'disposition:auto-file'
			WHERE tag = 'disposition:hold';

			CREATE TABLE email_triage_analysis_v2 (
				email_id TEXT PRIMARY KEY NOT NULL,
				schema_version INTEGER NOT NULL,
				policy_version INTEGER NOT NULL,
				model TEXT NOT NULL,
				features_json TEXT NOT NULL,
				predicted_disposition TEXT NOT NULL CHECK (predicted_disposition IN (
					'action-required', 'review', 'auto-file'
				)),
				analyzed_at TEXT NOT NULL,
				FOREIGN KEY(email_id) REFERENCES emails(id) ON DELETE CASCADE
			);

			INSERT INTO email_triage_analysis_v2
				(email_id, schema_version, policy_version, model, features_json, predicted_disposition, analyzed_at)
			SELECT
				email_id,
				schema_version,
				CASE WHEN predicted_disposition = 'hold' THEN 2 ELSE policy_version END,
				model,
				features_json,
				CASE WHEN predicted_disposition = 'hold' THEN 'auto-file' ELSE predicted_disposition END,
				analyzed_at
			FROM email_triage_analysis;

			DROP TABLE email_triage_analysis;
			ALTER TABLE email_triage_analysis_v2 RENAME TO email_triage_analysis;
			CREATE INDEX idx_email_triage_analysis_disposition
				ON email_triage_analysis(predicted_disposition);
		`),
	},
	{
		name: "15_add_email_triage_failures",
		sql: txn(`
			CREATE TABLE email_triage_failures (
				email_id TEXT PRIMARY KEY NOT NULL,
				failed_at TEXT NOT NULL,
				FOREIGN KEY(email_id) REFERENCES emails(id) ON DELETE CASCADE
			);
		`),
	},
	{
 name: "16_add_triage_policy_history",
 sql: txn(`CREATE TABLE triage_policy_history (
 revision INTEGER PRIMARY KEY NOT NULL,
 policy_json TEXT NOT NULL,
 reason TEXT NOT NULL,
 created_at TEXT NOT NULL
 );`),
 },
	{
		name: "17_add_draft_identity",
		sql: txn(`
			ALTER TABLE emails ADD COLUMN is_draft INTEGER NOT NULL DEFAULT 0 CHECK (is_draft IN (0, 1));
			UPDATE emails SET is_draft = 1 WHERE folder_id = 'draft';
		`),
	},
	{
		name: "18_add_inbound_notification_receipts",
		sql: txn(`
			CREATE TABLE inbound_notification_receipts (
				email_id TEXT PRIMARY KEY NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
				receipt_token TEXT NOT NULL,
				outcome TEXT CHECK (outcome IN ('action-required', 'review', 'auto-file', 'failed')),
				occurred_at TEXT
			);
		`),
	},
	{
		name: "19_add_inbound_notification_outbox",
		sql: txn(`
			CREATE TABLE notification_outbox (
				email_id TEXT PRIMARY KEY NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
				mailbox_id TEXT NOT NULL,
				disposition TEXT CHECK (disposition IN ('action-required', 'review')),
				occurred_at TEXT NOT NULL,
				created_at_ms INTEGER NOT NULL,
				status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'queued', 'skipped', 'exhausted')),
				attempts INTEGER NOT NULL DEFAULT 0,
				operator_replays INTEGER NOT NULL DEFAULT 0 CHECK (operator_replays IN (0, 1)),
				next_attempt_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				last_error TEXT CHECK (last_error IN ('settings_unavailable', 'binding_missing', 'enqueue_failed'))
			);
			CREATE INDEX idx_notification_outbox_due ON notification_outbox(status, next_attempt_at);
			CREATE INDEX idx_notification_outbox_age ON notification_outbox(updated_at);
		`),
	},
];
