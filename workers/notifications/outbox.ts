// SPDX-License-Identifier: Apache-2.0
import { notificationSettings, type InboundNotificationEvent, type InboundNotificationOutcome } from "../../shared/notifications.ts";
import { EventSchema, MAX_EVENT_AGE_MS, DELIVERY_RETENTION_MS } from "../notification-delivery/contracts.ts";
import type { TriageStorage } from "../durableObject/triage.ts";

export const OUTBOX_ATTEMPTS = 32;
export const OUTBOX_BATCH_SIZE = 20;
const RETENTION_MS = DELIVERY_RETENTION_MS;
const MAX_BACKOFF_MS = 30 * 60_000;
const RECHECK_MS = 60_000;
const EXCLUDED = new Set(["trash", "spam", "draft", "sent"]);
export type OutboxError = "settings_unavailable" | "binding_missing" | "enqueue_failed";
export interface OutboxRow extends Record<string, SqlStorageValue> {
	email_id: string;
	mailbox_id: string;
	disposition: "review" | "action-required" | null;
	occurred_at: string;
	created_at_ms: number;
	status: "pending" | "queued" | "skipped" | "exhausted";
	attempts: number;
	next_attempt_at: number;
	updated_at: number;
	last_error: OutboxError | null;
	folder_id: string;
	received_at: string | null;
}
export function outboxEvent(row: OutboxRow): InboundNotificationEvent {
	return {
		schemaVersion: 1,
		eventId: JSON.stringify(["inbound-v1", row.mailbox_id, row.email_id]),
		mailboxId: row.mailbox_id, emailId: row.email_id,
		type: row.disposition === null ? "email.received.triage_failed" : "email.received.triaged",
		disposition: row.disposition, occurredAt: row.occurred_at,
	};
}

/** Caller must be in the transaction that persists the first terminal triage write. */
export function writeOutbox(storage: TriageStorage, mailboxId: string, emailId: string, outcome: InboundNotificationOutcome): boolean {
	const now = Date.parse(outcome.occurredAt);
	const event = EventSchema.safeParse({
		...outcome, schemaVersion: 1, eventId: JSON.stringify(["inbound-v1", mailboxId, emailId]), mailboxId, emailId,
	});
	if (!event.success) return false;
	storage.sql.exec(`INSERT INTO notification_outbox
		(email_id, mailbox_id, disposition, occurred_at, created_at_ms, next_attempt_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)`, emailId, mailboxId, outcome.disposition, outcome.occurredAt, now, now, now);
	return true;
}

type Store = TriageStorage["sql"];
type RelayEnv = { BUCKET: Pick<R2Bucket, "get">; NOTIFICATION_QUEUE?: Pick<Queue<InboundNotificationEvent>, "send"> };
export class NotificationOutbox {
	private sql: Store;
	private env: RelayEnv;
	private now: () => number;
	constructor(sql: Store, env: RelayEnv, now = Date.now) {
		this.sql = sql;
		this.env = env;
		this.now = now;
	}

	/** One durable object owns one mailbox. Joining also verifies mail still exists. */
	private select(where: string, ...bind: Array<string | number>): OutboxRow[] {
		return [...this.sql.exec(`SELECT o.*, e.folder_id, e.date AS received_at FROM notification_outbox o JOIN emails e ON e.id = o.email_id
			WHERE ${where}`, ...bind)] as OutboxRow[];
	}

	cleanup() {
		const now = this.now();
		this.sql.exec("UPDATE notification_outbox SET status = 'skipped', updated_at = ? WHERE status = 'pending' AND created_at_ms < ?", now, now - MAX_EVENT_AGE_MS);
		this.sql.exec("DELETE FROM notification_outbox WHERE updated_at < ?", now - RETENTION_MS);
	}

	nextAlarm(): number | null {
		const rows = [...this.sql.exec("SELECT MIN(next_attempt_at) AS next_at FROM notification_outbox WHERE status = 'pending'")];
		const next = rows[0]?.next_at;
		return typeof next === "number" ? Math.max(this.now() + 100, next) : null;
	}

	private mark(row: OutboxRow, result: "queued" | "skipped" | OutboxError) {
		const now = this.now();
		const failed = result !== "queued" && result !== "skipped";
		const attempts = row.attempts + (result === "skipped" ? 0 : 1);
		const status = failed ? (attempts >= OUTBOX_ATTEMPTS ? "exhausted" : "pending") : result;
		const next = failed ? now + Math.min(RECHECK_MS * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS) : now;
		this.sql.exec(`UPDATE notification_outbox SET status = ?, attempts = ?, next_attempt_at = ?, updated_at = ?, last_error = ?
			WHERE email_id = ? AND status = 'pending' AND attempts = ?`, status, attempts, next, now, failed ? result : null, row.email_id, row.attempts);
		if (failed) console.warn("notification_outbox", { state: status, reason: result });
	}

	private async notificationsEnabled(mailboxId: string) {
		const object = await this.env.BUCKET.get(`mailboxes/${mailboxId}.json`);
		return !!object && notificationSettings(await object.json()).notificationsEnabled;
	}

	async relay() {
		this.cleanup();
		for (const row of this.select("o.status = 'pending' AND o.next_attempt_at <= ? ORDER BY o.next_attempt_at LIMIT ?", this.now(), OUTBOX_BATCH_SIZE)) {
			// Recheck after R2; the mail could have been removed while awaiting a snapshot.
			let enabled: boolean;
			try { enabled = await this.notificationsEnabled(row.mailbox_id); }
			catch { this.mark(row, "settings_unavailable"); continue; }
			const latest = this.select("o.email_id = ? AND o.status = 'pending' AND o.attempts = ?", row.email_id, row.attempts)[0];
			if (!latest) continue;
			if (!enabled || EXCLUDED.has(latest.folder_id) || this.now() - row.created_at_ms > MAX_EVENT_AGE_MS) {
				this.mark(latest, "skipped");
				continue;
			}
			if (!this.env.NOTIFICATION_QUEUE) { this.mark(latest, "binding_missing"); continue; }
			try { await this.env.NOTIFICATION_QUEUE.send(outboxEvent(latest)); }
			catch { this.mark(latest, "enqueue_failed"); continue; }
			// If we crash before this write, the next relay repeats the same ID; the consumer dedupes.
			this.mark(latest, "queued");
		}
	}

	stats() {
		const now = this.now();
		const rows = [...this.sql.exec(`SELECT status, last_error, COUNT(*) AS count, MIN(created_at_ms) AS oldest
			FROM notification_outbox GROUP BY status, last_error ORDER BY status, last_error`)];
		return rows.map(({ status, last_error, count, oldest }) => ({
			status, reason: last_error, count,
			oldestPendingSeconds: status === "pending" && typeof oldest === "number" ? Math.max(0, Math.floor((now - oldest) / 1000)) : null,
		}));
	}

	recentFailures() {
		return [...this.sql.exec(`SELECT email_id, occurred_at, status, attempts, last_error
			FROM notification_outbox WHERE last_error IS NOT NULL ORDER BY updated_at DESC LIMIT 20`)];
	}

	async recoveryCandidate(mailboxId: string, emailId: string) {
		const row = this.select("o.mailbox_id = ? AND o.email_id = ? AND o.operator_replays = 0 AND o.status IN ('exhausted', 'queued')", mailboxId, emailId)[0];
		if (!row || EXCLUDED.has(row.folder_id) || this.now() - row.created_at_ms > MAX_EVENT_AGE_MS) return null;
		return await this.notificationsEnabled(mailboxId) && row.received_at
			? { event: outboxEvent(row), receivedAt: row.received_at } : null;
	}

	/** Candidate validation is repeated immediately before scheduling and again at delivery. */
	async requeue(mailboxId: string, emailId: string): Promise<boolean> {
		if (!await this.recoveryCandidate(mailboxId, emailId)) return false;
		const now = this.now();
		return [...this.sql.exec(`UPDATE notification_outbox SET status = 'pending', attempts = 0, operator_replays = 1, next_attempt_at = ?, updated_at = ?, last_error = NULL
			WHERE mailbox_id = ? AND email_id = ? AND operator_replays = 0 AND status IN ('exhausted', 'queued') AND created_at_ms >= ?
			AND EXISTS (SELECT 1 FROM emails WHERE id = ? AND folder_id NOT IN ('trash', 'spam', 'draft', 'sent')) RETURNING email_id`,
			now, now, mailboxId, emailId, now - MAX_EVENT_AGE_MS, emailId)].length === 1;
	}
}
