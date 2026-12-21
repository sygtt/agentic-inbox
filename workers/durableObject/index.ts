// SPDX-License-Identifier: Apache-2.0
// Modified in the sygtt/agentic-inbox fork; see Git history.
// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { NotificationOutbox, writeOutbox } from "../notifications/outbox";
import { notificationSettings, type InboundNotificationOutcome } from "../../shared/notifications";
import { finishInbound, isPendingInbound } from "../notifications/lifecycle";
import { DurableObject } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { eq, and, or, asc, desc, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import * as schema from "../db/schema";
import { Folders } from "../../shared/folders";
import type { Env } from "../types";
import { applyMigrations, mailboxMigrations } from "./migrations";
import { createEmailSnippet } from "../lib/email-content";
import { AVAILABLE_EMAIL_TAGS_SQL, emailTagExistsSql } from "../lib/email-tag-filter";
import { canPermanentlyDelete, getTrashTimestamp, TRASH_PURGE_BATCH_SIZE } from "../lib/trash";
import { canMoveEmail, canMoveThread } from "./draft-move";
import { decideDisposition, TRIAGE_POLICY_VERSION, type TriagePolicy, type PersistedEmailTriageResult } from "../lib/email-triage";
import { readTriagePolicy, updateTriagePolicy, compareTriageEmails, reapplyTriagePolicy } from "./triage-policy";
import { TRIAGE_ERROR_TAG } from "../lib/email-tags";
import {
	applyEmailTriageResult as persistEmailTriageResult,
	archivePersistedAutoFiledEmail as persistAutoArchiveEmail,
	getEmailTriageAnalysis as readEmailTriageAnalysis,
	markEmailTriageFailed as persistEmailTriageFailure,
	setEmailDisposition as persistEmailDisposition,
} from "./triage";
import {
	THREAD_TRIAGE_ERROR_AGGREGATE_SQL,
	THREAD_TRIAGE_ERROR_JOIN_SQL,
} from "./thread-triage";

/**
 * SQL expression to normalize email subjects by stripping common
 * reply/forward prefixes (Re:, Fwd:, FW:, AW:, WG:, Réf:, SV:).
 * Used for conversation grouping. Hardcoded to the `subject` column.
 */
const SUBJECT_PREFIXES = ["aw :", "aw:", "wg :", "wg:", "réf :", "réf:", "sv :", "sv:", "re :", "re:", "fwd :", "fwd:", "fw :", "fw:"];
const NORMALIZED_SUBJECT_SQL = `LOWER(TRIM(${SUBJECT_PREFIXES.reduce(
	(expression, prefix) => `REPLACE(${expression}, '${prefix}', '')`,
	"LOWER(COALESCE(subject, ''))",
)}))`;
const PARTICIPANT_KEY_SQL = `CASE WHEN LOWER(TRIM(COALESCE(sender, ''))) <= LOWER(TRIM(COALESCE(recipient, '')))
	THEN LOWER(TRIM(COALESCE(sender, ''))) || '|' || LOWER(TRIM(COALESCE(recipient, '')))
	ELSE LOWER(TRIM(COALESCE(recipient, ''))) || '|' || LOWER(TRIM(COALESCE(sender, '')))
END`;

function participantKey(participants: (string | null | undefined)[]): string {
	return participants.map((value) => (value || "").trim().toLowerCase()).sort().join("|");
}

function normalizeSubject(subject: string | null | undefined): string {
	return SUBJECT_PREFIXES.reduce((value, prefix) => value.replaceAll(prefix, ""), (subject || "").toLowerCase())
		.trim();
}

const ALLOWED_SORT_COLUMNS = [
	"id",
	"subject",
	"sender",
	"recipient",
	"date",
	"read",
	"starred",
] as const;

type SortColumn = (typeof ALLOWED_SORT_COLUMNS)[number];

/**
 * Map SortColumn string names to Drizzle column references for safe
 * ORDER BY construction (no string interpolation into SQL).
 */
const SORT_COLUMN_MAP = {
	id: schema.emails.id,
	subject: schema.emails.subject,
	sender: schema.emails.sender,
	recipient: schema.emails.recipient,
	date: schema.emails.date,
	read: schema.emails.read,
	starred: schema.emails.starred,
} satisfies Record<SortColumn, typeof schema.emails[keyof typeof schema.emails]>;

interface SearchFilterOptions {
	query: string;
	folder?: string;
	tag?: string;
	from?: string;
	to?: string;
	subject?: string;
	date_start?: string;
	date_end?: string;
	is_read?: boolean;
	is_starred?: boolean;
	has_attachment?: boolean;
}

interface GetEmailsOptions {
	folder?: string;
	tag?: string;
	thread_id?: string;
	needs_reply?: boolean;
	page?: number;
	limit?: number;
	sortColumn?: SortColumn;
	sortDirection?: "ASC" | "DESC";
}

interface EmailData {
	id: string;
	subject: string;
	sender: string;
	recipient: string;
	envelope_recipient?: string | null;
	cc?: string | null;
	bcc?: string | null;
	date: string;
	body: string;
	read?: boolean;
	starred?: boolean;
	in_reply_to?: string | null;
	email_references?: string | null;
	thread_id?: string | null;
	message_id?: string | null;
	raw_headers?: string | null;
	trashed_at?: string | null;
}

interface AttachmentData {
	id: string;
	email_id: string;
	filename: string;
	mimetype: string;
	size: number;
	content_id?: string | null;
	disposition?: string | null;
}

export class MailboxDO extends DurableObject<Env> {
	declare __DURABLE_OBJECT_BRAND: never;
	db: ReturnType<typeof drizzle>;
	private purgingTrashIds = new Set<string>();
	private notificationOutbox: NotificationOutbox;
	private notificationRelay: Promise<void> | null = null;
	private alarmUpdates = Promise.resolve();

	constructor(state: DurableObjectState, env: Env) {
		super(state, env);
		this.db = drizzle(this.ctx.storage, { schema });
		applyMigrations(this.ctx.storage.sql, mailboxMigrations, this.ctx.storage);
		this.notificationOutbox = new NotificationOutbox(this.ctx.storage.sql, this.env);
	}

	/**
	 * Read one body at a time so list requests never materialize a page of
	 * complete message bodies. A persisted snippet can replace this bounded
	 * per-row read if profiling shows it is needed.
	 */
	private getEmailSnippet(id: string): string {
		const row = [
			...this.ctx.storage.sql.exec(
				`SELECT body FROM emails WHERE id = ?1`,
				id,
			),
		][0] as { body?: string | null } | undefined;
		return createEmailSnippet(row?.body);
	}

	private getLegacySubjectMessageIds(subject: string | null | undefined, folderId?: string, participants: (string | null | undefined)[] = []): string[] {
		const normalized = normalizeSubject(subject);
		if (!normalized) return [];
		const targetParticipantKey = participants.length > 0 ? participantKey(participants) : null;
		const rows = folderId
			? [...this.ctx.storage.sql.exec(
				`SELECT id, subject, sender, recipient FROM emails WHERE thread_id IS NULL AND folder_id = ?`,
				folderId,
			)]
			: [...this.ctx.storage.sql.exec(`SELECT id, subject, sender, recipient FROM emails WHERE thread_id IS NULL`)]
		return (rows as { id: string; subject?: string | null; sender?: string | null; recipient?: string | null }[])
			.filter((row) => normalizeSubject(row.subject) === normalized)
			.filter((row) => targetParticipantKey === null || participantKey([row.sender, row.recipient]) === targetParticipantKey)
			.map((row) => row.id);
	}

	// ── Email CRUD (Drizzle) ───────────────────────────────────────

	async getEmails(options: GetEmailsOptions = {}) {
		const {
			folder,
			tag,
			thread_id,
			page = 1,
			limit: rawLimit = 25,
			sortColumn: rawSortColumn = "date",
			sortDirection = "DESC",
		} = options;

		// Cap pagination limit to prevent unbounded queries
		const limit = Math.min(Math.max(rawLimit, 1), 100);

		const sortColumn: SortColumn = ALLOWED_SORT_COLUMNS.includes(
			rawSortColumn as SortColumn,
		)
			? rawSortColumn
			: "date";

		const offset = (page - 1) * limit;

		const conditions: SQL[] = [];
		if (folder) {
			conditions.push(
				sql`${schema.emails.folder_id} = (SELECT id FROM folders WHERE name = ${folder} OR id = ${folder} LIMIT 1)`,
			);
		}
		if (thread_id) {
			conditions.push(eq(schema.emails.thread_id, thread_id));
		}
		if (tag) {
			conditions.push(sql`(
				EXISTS (
					SELECT 1 FROM email_tags AS tag_filter
					WHERE tag_filter.email_id = ${schema.emails.id}
					AND tag_filter.tag = ${tag}
				)
				OR (
					${tag} = ${TRIAGE_ERROR_TAG}
					AND EXISTS (SELECT 1 FROM email_triage_failures WHERE email_id = ${schema.emails.id})
				)
			)`);
		}

		const orderCol = SORT_COLUMN_MAP[sortColumn];
		const orderDir = sortDirection === "ASC" ? asc(orderCol) : desc(orderCol);

		const result = this.db
			.select({
				id: schema.emails.id,
				subject: schema.emails.subject,
				sender: schema.emails.sender,
				recipient: schema.emails.recipient,
				envelope_recipient: schema.emails.envelope_recipient,
				cc: schema.emails.cc,
				bcc: schema.emails.bcc,
				date: schema.emails.date,
				read: schema.emails.read,
				starred: schema.emails.starred,
				in_reply_to: schema.emails.in_reply_to,
				email_references: schema.emails.email_references,
				thread_id: schema.emails.thread_id,
				folder_id: schema.emails.folder_id,
				is_draft: schema.emails.is_draft,
				has_attachment: sql<number>`EXISTS (SELECT 1 FROM attachments WHERE email_id = ${schema.emails.id})`,
			})
			.from(schema.emails)
			.where(conditions.length > 0 ? and(...conditions) : undefined)
			.orderBy(orderDir)
			.limit(limit)
			.offset(offset)
			.all();

		return result.map((email) => ({
			...email,
			snippet: this.getEmailSnippet(email.id),
			read: !!email.read,
			starred: !!email.starred,
			has_attachment: !!email.has_attachment,
		}));
	}

	/**
	 * Count total emails matching the given filters (for pagination).
	 */
	async countEmails(options: { folder?: string; thread_id?: string; tag?: string } = {}) {
		const { folder, thread_id, tag } = options;
		const conditions: string[] = [];
		const params: (string | number)[] = [];

		if (folder) {
			conditions.push(
				"folder_id = (SELECT id FROM folders WHERE name = ?1 OR id = ?1 LIMIT 1)",
			);
			params.push(folder);
		}

		if (thread_id) {
			conditions.push(`thread_id = ?${params.length + 1}`);
			params.push(thread_id);
		}

		if (tag) {
			conditions.push(emailTagExistsSql("emails.id", `?${params.length + 1}`));
			params.push(tag);
		}

		const where =
			conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		const row = [
			...this.ctx.storage.sql.exec(
				`SELECT COUNT(*) as total FROM emails ${where}`,
				...params,
			),
		][0] as { total: number } | undefined;

		return row?.total ?? 0;
	}

	// ── Threaded queries (raw SQL — too complex for Drizzle's builder) ──

	async getThreadedEmails(options: GetEmailsOptions = {}) {
		const {
			folder,
			tag,
			needs_reply = false,
			page = 1,
			limit: rawLimit = 25,
		} = options;
		const limit = Math.min(Math.max(rawLimit, 1), 100);

		if (!folder) {
			// Fallback to regular getEmails if no folder specified
			return this.getEmails(options);
		}

		const offset = (page - 1) * limit;

		// Thread grouping strategy:
		// For DRAFT folder: group by in_reply_to (the email being replied to).
		//   This ensures reply-drafts to different emails stay separate, even if
		//   they share a thread_id or subject. New drafts (no in_reply_to) each
		//   get their own group via their unique id.
		// For other folders:
		//   1. Primary: group by thread_id (from email threading headers)
		//   2. Fallback: group by normalized subject (strips Re:/Fwd:/FW: prefixes)
		//      for legacy emails that lack threading headers (thread_id IS NULL).
		const isDraftFolder = folder === Folders.DRAFT;
		if (isDraftFolder && needs_reply) return [];

		if (isDraftFolder) {
			const result = this.ctx.storage.sql.exec(
				`WITH
				folder_emails AS (
					SELECT id, subject, sender, recipient, date, read, starred,
						thread_id, folder_id, is_draft, in_reply_to, email_references,
						EXISTS (SELECT 1 FROM attachments a WHERE a.email_id = emails.id) as has_attachment,
						CASE WHEN ?4 IS NULL THEN 0 ELSE ${emailTagExistsSql("emails.id", "?4")} END as tag_match,
						COALESCE(in_reply_to, id) as draft_group_key
					FROM emails
					WHERE folder_id = (SELECT id FROM folders WHERE name = ?1 OR id = ?1 LIMIT 1)
				),
				draft_stats AS (
					SELECT
						draft_group_key,
						COUNT(*) as thread_count,
						SUM(CASE WHEN read = 0 THEN 1 ELSE 0 END) as thread_unread_count,
						GROUP_CONCAT(DISTINCT sender) as participants,
						MAX(has_attachment) as has_attachment,
						MAX(tag_match) as has_tag
					FROM folder_emails
					GROUP BY draft_group_key
				),
				latest_per_group AS (
					SELECT
						fe.*,
						ROW_NUMBER() OVER (
							PARTITION BY fe.draft_group_key
							ORDER BY fe.date DESC
						) as rn
					FROM folder_emails fe
				)
				SELECT
					lp.id, lp.subject, lp.sender, lp.recipient, lp.date,
					lp.read, lp.starred, lp.thread_id, lp.folder_id, lp.is_draft,
					lp.in_reply_to, lp.email_references,
					ds.thread_count, ds.thread_unread_count, ds.participants, ds.has_attachment
				FROM latest_per_group lp
				JOIN draft_stats ds ON lp.draft_group_key = ds.draft_group_key
				WHERE lp.rn = 1 AND (?4 IS NULL OR ds.has_tag = 1)
				ORDER BY lp.date DESC
				LIMIT ?2 OFFSET ?3`,
				folder, limit, offset, tag ?? null
			);

			const rows = [...result];
			const tagsByEmail = await this.getEmailTagsForEmails(rows.map((row: any) => row.id));
			return rows.map((row: any) => ({
				...row,
				tags: tagsByEmail[row.id] || [],
				snippet: this.getEmailSnippet(row.id),
				read: !!row.read,
				starred: !!row.starred,
				thread_count: row.thread_count || 1,
				thread_unread_count: row.thread_unread_count || 0,
				participants: row.participants || row.sender,
				has_attachment: !!row.has_attachment,
			}));
		}

		// Non-draft folders: full threading logic
		const result = this.ctx.storage.sql.exec(
			`WITH
			folder_emails AS (
				SELECT id, subject, sender, recipient, date, read, starred,
					thread_id, folder_id, is_draft, in_reply_to, email_references,
					COALESCE(thread_id, id) as raw_thread_id,
					${NORMALIZED_SUBJECT_SQL} as normalized_subject,
					${PARTICIPANT_KEY_SQL} as participant_key
				FROM emails
				WHERE folder_id = (SELECT id FROM folders WHERE name = ?1 OR id = ?1 LIMIT 1)
			),
			thread_to_conversation_candidates AS (
				SELECT
					raw_thread_id,
					thread_id,
					CASE
						WHEN thread_id IS NOT NULL THEN raw_thread_id
						ELSE CASE WHEN normalized_subject = '' THEN raw_thread_id
							ELSE MIN(raw_thread_id) OVER (PARTITION BY normalized_subject, participant_key) END
					END as conversation_id
				FROM folder_emails
				GROUP BY raw_thread_id, normalized_subject, participant_key, thread_id
			),
			thread_to_conversation AS (
				SELECT raw_thread_id,
					CASE WHEN MAX(CASE WHEN thread_id IS NOT NULL THEN 1 ELSE 0 END) = 1
						THEN raw_thread_id ELSE MIN(conversation_id) END as conversation_id
				FROM thread_to_conversation_candidates
				GROUP BY raw_thread_id
			),
			matching_tag_conversations AS (
				SELECT DISTINCT COALESCE(tc.conversation_id, fe.raw_thread_id) as conversation_id
				FROM folder_emails fe
				LEFT JOIN thread_to_conversation tc ON fe.raw_thread_id = tc.raw_thread_id
				WHERE ?5 IS NOT NULL AND ${emailTagExistsSql("fe.id", "?5")}
			),
			all_emails_with_conversation AS (
				SELECT
					e.id, e.sender, e.read, e.folder_id, e.date,
					EXISTS (SELECT 1 FROM attachments a WHERE a.email_id = e.id) as has_attachment,
					COALESCE(tc.conversation_id, COALESCE(e.thread_id, e.id)) as conversation_id
				FROM emails e
				LEFT JOIN thread_to_conversation tc
					ON COALESCE(e.thread_id, e.id) = tc.raw_thread_id
			),
			conversation_stats AS (
				SELECT
					conversation_id,
					COUNT(*) as thread_count,
					SUM(CASE WHEN read = 0 THEN 1 ELSE 0 END) as thread_unread_count,
					SUM(CASE WHEN read = 1 THEN 1 ELSE 0 END) as thread_read_count,
					GROUP_CONCAT(DISTINCT sender) as participants,
					SUM(CASE WHEN folder_id = (SELECT id FROM folders WHERE name = 'draft' LIMIT 1) THEN 1 ELSE 0 END) as has_draft,
					MAX(has_attachment) as has_attachment,
					${THREAD_TRIAGE_ERROR_AGGREGATE_SQL}
				FROM all_emails_with_conversation
				${THREAD_TRIAGE_ERROR_JOIN_SQL}
				WHERE conversation_id IN (
					SELECT DISTINCT conversation_id FROM all_emails_with_conversation
					WHERE folder_id = (SELECT id FROM folders WHERE name = ?1 OR id = ?1 LIMIT 1)
				)
				GROUP BY conversation_id
			),
			latest_message_per_conversation AS (
				SELECT
					conversation_id,
					folder_id,
					ROW_NUMBER() OVER (PARTITION BY conversation_id ORDER BY date DESC) as rn
				FROM all_emails_with_conversation
			),
			latest_in_folder AS (
				SELECT
					fe.*,
					COALESCE(tc.conversation_id, fe.raw_thread_id) as conversation_id,
					ROW_NUMBER() OVER (
						PARTITION BY COALESCE(tc.conversation_id, fe.raw_thread_id)
						ORDER BY fe.date DESC
					) as rn
				FROM folder_emails fe
				LEFT JOIN thread_to_conversation tc
					ON fe.raw_thread_id = tc.raw_thread_id
			)
			SELECT
				lif.id, lif.subject, lif.sender, lif.recipient, lif.date,
				lif.read, lif.starred, lif.thread_id, lif.folder_id, lif.is_draft,
				lif.in_reply_to, lif.email_references,
				cs.thread_count, cs.thread_unread_count, cs.participants,
				cs.has_attachment,
				cs.has_triage_error as thread_has_triage_error,
				CASE WHEN lmc.folder_id != (SELECT id FROM folders WHERE name = 'sent' LIMIT 1)
					AND lmc.folder_id != (SELECT id FROM folders WHERE name = 'draft' LIMIT 1)
					AND cs.thread_read_count > 0
					THEN 1 ELSE 0 END as needs_reply,
				CASE WHEN cs.has_draft > 0 THEN 1 ELSE 0 END as has_draft
			FROM latest_in_folder lif
			JOIN conversation_stats cs ON lif.conversation_id = cs.conversation_id
			LEFT JOIN latest_message_per_conversation lmc
				ON lmc.conversation_id = lif.conversation_id AND lmc.rn = 1
			WHERE lif.rn = 1
				AND (?5 IS NULL OR lif.conversation_id IN (
					SELECT conversation_id FROM matching_tag_conversations
				))
				AND (?4 = 0 OR (CASE WHEN lmc.folder_id != (SELECT id FROM folders WHERE name = 'sent' LIMIT 1)
					AND lmc.folder_id != (SELECT id FROM folders WHERE name = 'draft' LIMIT 1)
					AND cs.thread_read_count > 0 THEN 1 ELSE 0 END) = 1)
			ORDER BY lif.date DESC
			LIMIT ?2 OFFSET ?3`,
			folder, limit, offset, needs_reply ? 1 : 0, tag ?? null
		);

		const rows = [...result];
		const tagsByEmail = await this.getEmailTagsForEmails(rows.map((row: any) => row.id));
		return rows.map((row: any) => ({
			...row,
			tags: tagsByEmail[row.id] || [],
			snippet: this.getEmailSnippet(row.id),
			read: !!row.read,
			starred: !!row.starred,
			thread_count: row.thread_count || 1,
			thread_unread_count: row.thread_unread_count || 0,
			participants: row.participants || row.sender,
			has_attachment: !!row.has_attachment,
			thread_has_triage_error: !!row.thread_has_triage_error,
			needs_reply: !!row.needs_reply,
			has_draft: !!row.has_draft,
		}));
	}

	/**
	 * Count threaded conversations in a folder (for pagination).
	 * Returns the number of conversation groups, not individual emails.
	 */
	async countThreadedEmails(folder: string, needs_reply = false, tag?: string) {
		const isDraftFolder = folder === Folders.DRAFT;
		if (isDraftFolder && needs_reply) return 0;

		if (isDraftFolder) {
			const row = [
				...this.ctx.storage.sql.exec(
					`SELECT COUNT(DISTINCT COALESCE(in_reply_to, id)) as total
					 FROM emails
					 WHERE folder_id = (SELECT id FROM folders WHERE name = ?1 OR id = ?1 LIMIT 1)
					 AND (?2 IS NULL OR ${emailTagExistsSql("emails.id", "?2")})`,
					folder, tag ?? null,
				),
			][0] as { total: number } | undefined;
			return row?.total ?? 0;
		}

		if (!needs_reply) {
			const row = [
				...this.ctx.storage.sql.exec(
					`WITH
					folder_emails AS (
						SELECT id, COALESCE(thread_id, id) as raw_thread_id, thread_id,
						${NORMALIZED_SUBJECT_SQL} as normalized_subject,
						${PARTICIPANT_KEY_SQL} as participant_key
						FROM emails
						WHERE folder_id = (SELECT id FROM folders WHERE name = ?1 OR id = ?1 LIMIT 1)
					),
					thread_to_conversation_candidates AS (
						SELECT raw_thread_id, thread_id,
						CASE WHEN thread_id IS NOT NULL THEN raw_thread_id
							ELSE CASE WHEN normalized_subject = '' THEN raw_thread_id
								ELSE MIN(raw_thread_id) OVER (PARTITION BY normalized_subject, participant_key) END END as conversation_id
						FROM folder_emails
						GROUP BY raw_thread_id, normalized_subject, participant_key, thread_id
					),
					thread_to_conversation AS (
						SELECT raw_thread_id,
							CASE WHEN MAX(CASE WHEN thread_id IS NOT NULL THEN 1 ELSE 0 END) = 1
								THEN raw_thread_id ELSE MIN(conversation_id) END as conversation_id
						FROM thread_to_conversation_candidates
						GROUP BY raw_thread_id
					),
					matching_tag_conversations AS (
						SELECT DISTINCT COALESCE(tc.conversation_id, fe.raw_thread_id) as conversation_id
						FROM folder_emails fe
						LEFT JOIN thread_to_conversation tc ON fe.raw_thread_id = tc.raw_thread_id
						WHERE ?2 IS NOT NULL AND ${emailTagExistsSql("fe.id", "?2")}
					)
					SELECT COUNT(DISTINCT tc.conversation_id) as total
					FROM thread_to_conversation tc
					WHERE ?2 IS NULL OR tc.conversation_id IN (
						SELECT conversation_id FROM matching_tag_conversations
					)`,
					folder, tag ?? null,
				),
			][0] as { total: number } | undefined;
			return row?.total ?? 0;
		}

		const row = [
			...this.ctx.storage.sql.exec(
				`WITH
				folder_emails AS (
					SELECT id, sender, read, folder_id, date,
						COALESCE(thread_id, id) as raw_thread_id,
						thread_id,
					${NORMALIZED_SUBJECT_SQL} as normalized_subject,
					${PARTICIPANT_KEY_SQL} as participant_key
					FROM emails
					WHERE folder_id = (SELECT id FROM folders WHERE name = ?1 OR id = ?1 LIMIT 1)
				),
				thread_to_conversation_candidates AS (
					SELECT raw_thread_id, normalized_subject, thread_id,
					CASE WHEN thread_id IS NOT NULL THEN raw_thread_id
					ELSE CASE WHEN normalized_subject = '' THEN raw_thread_id
						ELSE MIN(raw_thread_id) OVER (PARTITION BY normalized_subject, participant_key) END END as conversation_id
				FROM folder_emails
				GROUP BY raw_thread_id, normalized_subject, participant_key, thread_id
				),
				thread_to_conversation AS (
					SELECT raw_thread_id,
						CASE WHEN MAX(CASE WHEN thread_id IS NOT NULL THEN 1 ELSE 0 END) = 1
							THEN raw_thread_id ELSE MIN(conversation_id) END as conversation_id
					FROM thread_to_conversation_candidates
					GROUP BY raw_thread_id
				),
				matching_tag_conversations AS (
					SELECT DISTINCT COALESCE(tc.conversation_id, fe.raw_thread_id) as conversation_id
					FROM folder_emails fe
					LEFT JOIN thread_to_conversation tc ON fe.raw_thread_id = tc.raw_thread_id
					WHERE ?2 IS NOT NULL AND ${emailTagExistsSql("fe.id", "?2")}
				),
				all_emails_with_conversation AS (
					SELECT e.sender, e.read, e.folder_id, e.date,
						COALESCE(tc.conversation_id, COALESCE(e.thread_id, e.id)) as conversation_id
					FROM emails e
					LEFT JOIN thread_to_conversation tc ON COALESCE(e.thread_id, e.id) = tc.raw_thread_id
				),
				conversation_stats AS (
					SELECT conversation_id,
						SUM(CASE WHEN read = 1 THEN 1 ELSE 0 END) as thread_read_count
					FROM all_emails_with_conversation
					WHERE conversation_id IN (
						SELECT DISTINCT conversation_id FROM all_emails_with_conversation
						WHERE folder_id = (SELECT id FROM folders WHERE name = ?1 OR id = ?1 LIMIT 1)
					)
					GROUP BY conversation_id
				),
				latest_message_per_conversation AS (
					SELECT conversation_id, folder_id,
						ROW_NUMBER() OVER (PARTITION BY conversation_id ORDER BY date DESC) as rn
					FROM all_emails_with_conversation
				)
				SELECT COUNT(*) as total
				FROM conversation_stats cs
				JOIN latest_message_per_conversation lmc
					ON lmc.conversation_id = cs.conversation_id AND lmc.rn = 1
				WHERE lmc.folder_id != (SELECT id FROM folders WHERE name = 'sent' LIMIT 1)
					AND lmc.folder_id != (SELECT id FROM folders WHERE name = 'draft' LIMIT 1)
					AND cs.thread_read_count > 0
					AND (?2 IS NULL OR cs.conversation_id IN (
						SELECT conversation_id FROM matching_tag_conversations
					))`,
				folder, tag ?? null,
			),
		][0] as { total: number } | undefined;
		return row?.total ?? 0;
	}

	// ── Single email operations (Drizzle) ──────────────────────────

	async getNotificationSource(id: string) {
		return ([...this.ctx.storage.sql.exec(
			`SELECT e.id, e.folder_id, e.date, e.subject, e.sender, e.body, a.features_json
			 FROM emails e JOIN folders f ON f.id = e.folder_id
			 LEFT JOIN email_triage_analysis a ON a.email_id = e.id WHERE e.id = ?`, id,
		)] as unknown as import("../notifications/context").NotificationSource[])[0] ?? null;
	}

	async getEmail(id: string) {
		const email = this.db
			.select()
			.from(schema.emails)
			.where(eq(schema.emails.id, id))
			.get();

		if (!email) return null;

		const emailAttachments = this.db
			.select()
			.from(schema.attachments)
			.where(eq(schema.attachments.email_id, id))
			.all();

		return {
			...email,
			read: !!email.read,
			starred: !!email.starred,
			attachments: emailAttachments,
		};
	}

	/**
	 * Fetch all emails in a thread with full bodies and attachments in
	 * two queries (one for emails, one for attachments) instead of
	 * N+1 individual getEmail calls.
	 */
	async getThreadEmails(threadId: string, folderId?: string) {
		let emailRows = [
			...this.ctx.storage.sql.exec(
				`SELECT * FROM emails WHERE thread_id = ?1 ORDER BY date ASC`,
				threadId,
			),
		] as any[];

		const target = this.db
			.select({ id: schema.emails.id, thread_id: schema.emails.thread_id, subject: schema.emails.subject, folder_id: schema.emails.folder_id, sender: schema.emails.sender, recipient: schema.emails.recipient })
			.from(schema.emails)
			.where(eq(schema.emails.id, threadId))
			.get();
		const legacyIds = target && target.folder_id !== Folders.DRAFT && target.thread_id == null
			? this.getLegacySubjectMessageIds(target.subject, folderId, [target.sender, target.recipient])
			: [];
		const threadEmailIds = [...new Set([
			...emailRows.map((email) => email.id as string),
			...legacyIds,
			...(target && target.folder_id !== Folders.DRAFT && target.thread_id == null && (!folderId || target.folder_id === folderId) ? [target.id] : []),
		])];
		if (threadEmailIds.length > 0) {
			const placeholders = threadEmailIds.map((_, index) => `?${index + 1}`).join(",");
			emailRows = [
				...this.ctx.storage.sql.exec(
					`SELECT * FROM emails WHERE id IN (${placeholders}) ORDER BY date ASC`,
					...threadEmailIds,
				),
			] as any[];
		}

		if (emailRows.length === 0) return [];

		const emailIds = emailRows.map((e) => e.id as string);

		// Batch-fetch all attachments for the thread in a single query
		const placeholders = emailIds.map((_, i) => `?${i + 1}`).join(",");
		const attachmentRows = [
			...this.ctx.storage.sql.exec(
				`SELECT * FROM attachments WHERE email_id IN (${placeholders})`,
				...emailIds,
			),
		] as any[];

		// Group attachments by email_id
		const attachmentsByEmail = new Map<string, any[]>();
		for (const att of attachmentRows) {
			const list = attachmentsByEmail.get(att.email_id) || [];
			list.push(att);
			attachmentsByEmail.set(att.email_id, list);
		}

		const tagsByEmail = await this.getEmailTagsForEmails(emailIds);

		return emailRows.map((email) => ({
			...email,
			read: !!email.read,
			starred: !!email.starred,
			attachments: attachmentsByEmail.get(email.id) || [],
			tags: tagsByEmail[email.id] || [],
		}));
	}

	async updateEmail(
		id: string,
		{ read, starred }: { read?: boolean; starred?: boolean },
	) {
		const data: { read?: number; starred?: number } = {};
		if (read !== undefined) {
			data.read = read ? 1 : 0;
		}
		if (starred !== undefined) {
			data.starred = starred ? 1 : 0;
		}

		if (Object.keys(data).length === 0) {
			return this.getEmail(id);
		}

		this.db
			.update(schema.emails)
			.set(data)
			.where(eq(schema.emails.id, id))
			.run();

		return this.getEmail(id);
	}

	async getEmailTags(id: string) {
		const email = this.db
			.select({ id: schema.emails.id })
			.from(schema.emails)
			.where(eq(schema.emails.id, id))
			.get();
		if (!email) return null;

		return [
			...this.ctx.storage.sql.exec(
				`SELECT tag, provenance FROM email_tags WHERE email_id = ?1
				 UNION ALL
				 SELECT ?2 AS tag, 'system' AS provenance
				 FROM email_triage_failures WHERE email_id = ?1
				 ORDER BY tag, provenance`,
				id,
				TRIAGE_ERROR_TAG,
			),
		] as { tag: string; provenance: string }[];
	}

	async getAllEmailTags() {
		const rows = [
			...this.ctx.storage.sql.exec(
				AVAILABLE_EMAIL_TAGS_SQL,
				TRIAGE_ERROR_TAG,
			),
		] as { tag: string }[];
		return rows.map(({ tag }) => tag);
	}

	async getEmailTagsForEmails(ids: string[]) {
		if (ids.length === 0) return {};

		const uniqueIds = [...new Set(ids)];
		const placeholders = uniqueIds.map((_, index) => `?${index + 1}`).join(",");
		const rows = [
			...this.ctx.storage.sql.exec(
				`SELECT email_id, tag, provenance
				 FROM email_tags
				 WHERE email_id IN (${placeholders})
				 UNION ALL
				 SELECT email_id, '${TRIAGE_ERROR_TAG}' AS tag, 'system' AS provenance
				 FROM email_triage_failures
				 WHERE email_id IN (${placeholders})
				 ORDER BY email_id, tag, provenance`,
				...uniqueIds,
			),
		] as { email_id: string; tag: string; provenance: string }[];

		const tagsByEmail: Record<string, { tag: string; provenance: string }[]> = {};
		for (const id of uniqueIds) tagsByEmail[id] = [];
		for (const row of rows) tagsByEmail[row.email_id].push({ tag: row.tag, provenance: row.provenance });
		return tagsByEmail;
	}

	async upsertEmailTag(id: string, tag: string, provenance: string) {
		const email = this.db
			.select({ id: schema.emails.id })
			.from(schema.emails)
			.where(eq(schema.emails.id, id))
			.get();
		if (!email) return null;

		this.db
			.insert(schema.emailTags)
			.values({ email_id: id, tag, provenance })
			.onConflictDoUpdate({
				target: [schema.emailTags.email_id, schema.emailTags.tag],
				set: { provenance },
			})
			.run();

		return { tag, provenance };
	}

	async removeEmailTag(id: string, tag: string) {
		const email = this.db
			.select({ id: schema.emails.id })
			.from(schema.emails)
			.where(eq(schema.emails.id, id))
			.get();
		if (!email) return null;

		const removed = this.db
			.delete(schema.emailTags)
			.where(and(eq(schema.emailTags.email_id, id), eq(schema.emailTags.tag, tag)))
			.returning({ tag: schema.emailTags.tag })
			.get();
		return !!removed;
	}

	async setEmailDisposition(id: string, value: string, provenance: string) {
		return persistEmailDisposition(this.ctx.storage, id, value, provenance);
	}

	/** Arm before committing intent; an empty alarm is harmless if the transaction fails. */
	private armNotificationAlarm(when: number) {
		const update = this.alarmUpdates.then(async () => {
			const existing = await this.ctx.storage.getAlarm();
			if (existing === null || existing > when) await this.ctx.storage.setAlarm(when);
		});
		this.alarmUpdates = update.catch(() => {});
		return update;
	}

	private async prepareNotificationOutbox(mailboxId: string | undefined, id: string, token: string | undefined) {
		if (!mailboxId || !token || !isPendingInbound(this.ctx.storage, id, token)) return undefined;
		if (!this.ctx.id.equals(this.env.MAILBOX.idFromName(mailboxId))) return undefined;
		try {
			const object = await this.env.BUCKET.get(`mailboxes/${mailboxId}.json`);
			if (!object || !notificationSettings(await object.json()).notificationsEnabled) return undefined;
		} catch {
			// There is no safe authorization to retain a send intent if consent could not be read.
			console.warn("notification_outbox", { reason: "initial_consent_unavailable" });
			return undefined;
		}
		try { await this.armNotificationAlarm(Date.now() + 1000); }
		catch { console.warn("notification_outbox", { reason: "alarm_schedule_failed" }); }
		return mailboxId;
	}

	async kickNotificationOutbox() {
		this.notificationOutbox.cleanup();
		const next = this.notificationOutbox.nextAlarm();
		if (next !== null) await this.armNotificationAlarm(next);
	}

	async alarm() {
		if (this.notificationRelay) return this.notificationRelay;
		this.notificationRelay = (async () => {
			if (this.notificationOutbox.nextAlarm() === null) return;
			// Commit a wake before Queue I/O so a crash cannot permanently consume the alarm.
			await this.armNotificationAlarm(Date.now() + 60_000);
			await this.notificationOutbox.relay();
			await this.kickNotificationOutbox();
		})();
		try { await this.notificationRelay; }
		finally { this.notificationRelay = null; }
	}

	async getNotificationOutboxStats() {
		return { counts: this.notificationOutbox.stats(), recentFailures: this.notificationOutbox.recentFailures() };
	}

	async getNotificationRecoveryCandidate(mailboxId: string, emailId: string) {
		return this.notificationOutbox.recoveryCandidate(mailboxId, emailId);
	}

	async requeueNotificationOutbox(mailboxId: string, emailId: string) {
		// Alarm before the SQL write for the same reason as the initial enqueue.
		await this.armNotificationAlarm(Date.now() + 1000);
		return this.notificationOutbox.requeue(mailboxId, emailId);
	}

	// Notification storage faults do not turn a valid triage into a failed triage.
	private writeTriageAndOutbox<T>(mailboxId: string | undefined, id: string, persist: () => T, outcome: (result: T) => InboundNotificationOutcome | null | undefined): T {
		let notificationWriteFailed = false;
		const write = (mailboxId?: string) => this.ctx.storage.transactionSync(() => {
			const result = persist();
			const terminal = outcome(result);
			if (mailboxId && terminal) {
				try { writeOutbox(this.ctx.storage, mailboxId, id, terminal); }
				catch (error) { notificationWriteFailed = true; throw error; }
			}
			return result;
		});
		try { return write(mailboxId); }
		catch (error) {
			if (!notificationWriteFailed) throw error;
			console.warn("notification_outbox", { reason: "intent_write_failed" });
			return write();
		}
	}

	async applyEmailTriageResult(id: string, result: PersistedEmailTriageResult, receiptToken?: string, mailboxId?: string) {
		const outboxMailbox = await this.prepareNotificationOutbox(mailboxId, id, receiptToken);
		return this.writeTriageAndOutbox(outboxMailbox, id, () => {
			const config = readTriagePolicy(this.ctx.storage);
			const predictedDisposition = decideDisposition(result.features, config.policy);
			const persisted = persistEmailTriageResult(this.ctx.storage, id, {
				...result,
				predictedDisposition,
				policyVersion: TRIAGE_POLICY_VERSION + config.revision,
			});
			return persisted ? {
				...persisted, predictedDisposition,
				notificationOutcome: finishInbound(this.ctx.storage, id, receiptToken, predictedDisposition),
			} : null;
		}, result => result?.notificationOutcome);
	}

	async archiveAutoFiledEmailIfInInbox(id: string) {
		if (this.purgingTrashIds.has(id)) return "skipped" as const;
		return persistAutoArchiveEmail(this.ctx.storage, id);
	}

	async getTriagePolicy() {
		return readTriagePolicy(this.ctx.storage);
	}

	async updateTriagePolicy(policy: TriagePolicy, expectedRevision: number, reason: string) {
		return updateTriagePolicy(this.ctx.storage, policy, expectedRevision, reason);
	}

	async compareTriageEmails(ids: string[], candidate?: TriagePolicy) {
		return compareTriageEmails(this.ctx.storage, ids, candidate);
	}

	async reapplyTriagePolicy(ids: string[], expectedRevision: number) {
		return reapplyTriagePolicy(this.ctx.storage, ids, expectedRevision);
	}

	async markEmailTriageFailed(id: string, receiptToken?: string, mailboxId?: string) {
		const outboxMailbox = await this.prepareNotificationOutbox(mailboxId, id, receiptToken);
		return this.writeTriageAndOutbox(outboxMailbox, id, () => {
			if (receiptToken && !isPendingInbound(this.ctx.storage, id, receiptToken)) return null;
			const marker = persistEmailTriageFailure(this.ctx.storage, id);
			return marker ? { ...marker, notificationOutcome: finishInbound(this.ctx.storage, id, receiptToken, null) } : null;
		}, result => result?.notificationOutcome);
	}

	async getEmailTriageAnalysis(id: string) {
		return readEmailTriageAnalysis(this.ctx.storage, id);
	}

	async markThreadRead(threadId: string, folderId?: string) {
		const target = this.db
			.select({ id: schema.emails.id, thread_id: schema.emails.thread_id, subject: schema.emails.subject, folder_id: schema.emails.folder_id, sender: schema.emails.sender, recipient: schema.emails.recipient })
			.from(schema.emails)
			.where(eq(schema.emails.id, threadId))
			.get();
		const legacyIds = target?.thread_id == null
			? this.getLegacySubjectMessageIds(target?.subject, folderId, target ? [target.sender, target.recipient] : [])
			: [];
		const messages = this.db
			.select({ id: schema.emails.id })
			.from(schema.emails)
			.where(eq(schema.emails.thread_id, threadId))
			.all();
		const memberIds = [...new Set([
			...messages.map((message) => message.id),
			...legacyIds,
			...(target?.thread_id == null && target && (!folderId || target.folder_id === folderId) ? [target.id] : []),
		])];
		if (memberIds.length > 0) {
			const placeholders = memberIds.map((_, index) => `?${index + 1}`).join(",");
			this.ctx.storage.sql.exec(
				`UPDATE emails SET read = 1 WHERE read = 0 AND id IN (${placeholders})`,
				...memberIds,
			);
		}
		return { threadId, markedRead: true };
	}

	async deleteEmail(id: string) {
		const email = this.db
			.select({ id: schema.emails.id, folder_id: schema.emails.folder_id })
			.from(schema.emails)
			.where(eq(schema.emails.id, id))
			.get();

		if (!email) return null;
		if (!canPermanentlyDelete(email.folder_id)) return false;

		const emailAttachments = this.db
			.select({
				id: schema.attachments.id,
				filename: schema.attachments.filename,
			})
			.from(schema.attachments)
			.where(eq(schema.attachments.email_id, id))
			.all();

		this.db
			.delete(schema.emails)
			.where(eq(schema.emails.id, id))
			.run();

		return emailAttachments;
	}

	async purgeExpiredTrash(cutoff: string) {
		const expired = [...this.ctx.storage.sql.exec(
			`SELECT id FROM emails
			 WHERE folder_id = ?1 AND trashed_at IS NOT NULL AND trashed_at <= ?2
			 ORDER BY trashed_at, id
			 LIMIT ${TRASH_PURGE_BATCH_SIZE}`,
			Folders.TRASH,
			cutoff,
		)] as { id: string }[];
		const ids = expired
			.map((email) => email.id)
			.filter((id) => !this.purgingTrashIds.has(id));
		if (ids.length === 0) return { purgedCount: 0 };

		const placeholders = ids.map((_, index) => `?${index + 1}`).join(",");
		const scopedPlaceholders = ids.map((_, index) => `?${index + 3}`).join(",");
		const attachments = [...this.ctx.storage.sql.exec(
			`SELECT email_id, id, filename FROM attachments WHERE email_id IN (${placeholders})`,
			...ids,
		)] as { email_id: string; id: string; filename: string }[];
		for (const id of ids) this.purgingTrashIds.add(id);
		try {
			if (attachments.length > 0) {
				for (let start = 0; start < attachments.length; start += 1000) {
					await this.env.BUCKET.delete(attachments.slice(start, start + 1000).map((attachment) =>
						`attachments/${attachment.email_id}/${attachment.id}/${attachment.filename}`,
					));
				}
			}

			return this.ctx.storage.transactionSync(() => {
				const stillExpired = [...this.ctx.storage.sql.exec(
					`SELECT id FROM emails
					 WHERE folder_id = ?1 AND trashed_at IS NOT NULL AND trashed_at <= ?2
					   AND id IN (${scopedPlaceholders})`,
					Folders.TRASH,
					cutoff,
					...ids,
				)] as { id: string }[];
				if (stillExpired.length === 0) return { purgedCount: 0 };
				const currentIds = stillExpired.map((email) => email.id);
				const currentPlaceholders = currentIds.map((_, index) => `?${index + 1}`).join(",");
				this.ctx.storage.sql.exec(
					`DELETE FROM emails WHERE id IN (${currentPlaceholders})`,
					...currentIds,
				);
				return { purgedCount: currentIds.length };
			});
		} finally {
			for (const id of ids) this.purgingTrashIds.delete(id);
		}
	}

	async getAttachment(id: string) {
		return (
			this.db
				.select()
				.from(schema.attachments)
				.where(eq(schema.attachments.id, id))
				.get() ?? null
		);
	}

	// ── Folders (Drizzle) ──────────────────────────────────────────

	async getFolders() {
		const result = this.db
			.select({
				id: schema.folders.id,
				name: schema.folders.name,
				unreadCount: sql<number>`COALESCE(SUM(CASE WHEN ${schema.emails.read} = 0 THEN 1 ELSE 0 END), 0)`.mapWith(Number),
			})
			.from(schema.folders)
			.leftJoin(schema.emails, eq(schema.emails.folder_id, schema.folders.id))
			.groupBy(schema.folders.id, schema.folders.name)
			.all();
		return result;
	}

	async createFolder(id: string, name: string, is_deletable: number = 1) {
		try {
			const result = this.db
				.insert(schema.folders)
				.values({ id, name, is_deletable })
				.returning({ id: schema.folders.id, name: schema.folders.name })
				.get();
			return { ...result, unreadCount: 0 };
		} catch (e: unknown) {
			if (e instanceof Error && e.message.includes("UNIQUE constraint failed")) {
				return null;
			}
			throw e;
		}
	}

	async updateFolder(id: string, name: string) {
		const result = this.db
			.update(schema.folders)
			.set({ name })
			.where(eq(schema.folders.id, id))
			.returning({ id: schema.folders.id, name: schema.folders.name })
			.get();
		return result;
	}

	async deleteFolder(id: string) {
		const folder = this.db
			.select({ is_deletable: schema.folders.is_deletable })
			.from(schema.folders)
			.where(eq(schema.folders.id, id))
			.get();

		if (!folder || folder.is_deletable === 0) {
			return false;
		}
		const hasEmails = this.db
			.select({ id: schema.emails.id })
			.from(schema.emails)
			.where(eq(schema.emails.folder_id, id))
			.limit(1)
			.get();
		if (hasEmails) return false;

		this.db
			.delete(schema.folders)
			.where(eq(schema.folders.id, id))
			.run();

		return true;
	}

	async moveEmail(id: string, folderId: string) {
		if (this.purgingTrashIds.has(id)) return false;
		const folder = this.db
			.select({ id: schema.folders.id })
			.from(schema.folders)
			.where(eq(schema.folders.id, folderId))
			.get();

		if (!folder) return false;
		const email = this.db
			.select({ folder_id: schema.emails.folder_id, is_draft: schema.emails.is_draft, trashed_at: schema.emails.trashed_at })
			.from(schema.emails)
			.where(eq(schema.emails.id, id))
			.get();
		if (!email) return false;
		if (!canMoveEmail(email.is_draft, folder.id)) return false;

		this.db
			.update(schema.emails)
			.set({
				folder_id: folder.id,
				trashed_at: getTrashTimestamp(email.folder_id, folder.id, email.trashed_at),
			})
			.where(eq(schema.emails.id, id))
			.run();

		return true;
	}

	async moveThread(threadId: string, folderId: string, sourceFolderId: string) {
		const folder = this.db
			.select({ id: schema.folders.id })
			.from(schema.folders)
			.where(eq(schema.folders.id, folderId))
			.get();
		if (!folder) return false;

		const target = this.db
			.select({ id: schema.emails.id, thread_id: schema.emails.thread_id, subject: schema.emails.subject, folder_id: schema.emails.folder_id, sender: schema.emails.sender, recipient: schema.emails.recipient })
			.from(schema.emails)
			.where(eq(schema.emails.id, threadId))
			.get();
		const legacyIds = target?.thread_id == null
			? this.getLegacySubjectMessageIds(target?.subject, sourceFolderId, target ? [target.sender, target.recipient] : [])
			: [];
		const messages = this.db
			.select({ id: schema.emails.id })
			.from(schema.emails)
			.where(eq(schema.emails.thread_id, threadId))
			.all();
		const memberIds = [...new Set([
			...messages.map((message) => message.id),
			...legacyIds,
			...(target?.thread_id == null && target?.folder_id === sourceFolderId ? [target.id] : []),
		])];
		if (!target && memberIds.length === 0) return false;
		if (memberIds.some((id) => this.purgingTrashIds.has(id))) return false;
		if (!canMoveThread(this.ctx.storage.sql, target?.folder_id === sourceFolderId ? [...memberIds, target.id] : memberIds, sourceFolderId, folder.id)) return false;
		const preserveTrashTimestamp = sourceFolderId === Folders.TRASH && folder.id === Folders.TRASH;
		const trashedAt = getTrashTimestamp(sourceFolderId, folder.id, null);

		this.ctx.storage.transactionSync(() => {
			if (memberIds.length > 0) {
				const batchSize = preserveTrashTimestamp ? 98 : 97;
				for (let start = 0; start < memberIds.length; start += batchSize) {
					const batch = memberIds.slice(start, start + batchSize);
					const placeholders = batch.map((_, index) => `?${index + 3}`).join(",");
					if (preserveTrashTimestamp) {
						this.ctx.storage.sql.exec(
							`UPDATE emails SET folder_id = ?1 WHERE folder_id = ?2 AND id IN (${placeholders})`,
							folder.id,
							sourceFolderId,
							...batch,
						);
					} else {
						this.ctx.storage.sql.exec(
							`UPDATE emails SET folder_id = ?1, trashed_at = ?${batch.length + 3} WHERE folder_id = ?2 AND id IN (${placeholders})`,
							folder.id,
							sourceFolderId,
							...batch,
							trashedAt,
						);
					}
				}
				return;
			}
			const update = this.db.update(schema.emails).set(
				preserveTrashTimestamp ? { folder_id: folder.id } : { folder_id: folder.id, trashed_at: trashedAt },
			);
			update.where(and(eq(schema.emails.id, threadId), eq(schema.emails.folder_id, sourceFolderId))).run();
		});
		return true;
	}

	// ── Search (raw SQL — dynamic condition builder) ───────────────

	/**
	 * Build WHERE conditions and params for search queries.
	 * Shared between searchEmails and countSearchResults.
	 */
	#buildSearchConditions(
		options: SearchFilterOptions,
		tableAlias = "",
	): { conditions: string[]; params: (string | number)[] } {
		const { query, folder, tag, from, to, subject, date_start, date_end, is_read, is_starred, has_attachment } = options;
		const prefix = tableAlias ? `${tableAlias}.` : "";
		const conditions: string[] = [];
		const params: (string | number)[] = [];
		let paramIdx = 0;

		const addParam = (value: string | number) => {
			paramIdx++;
			params.push(value);
			return `?${paramIdx}`;
		};

		if (query) {
			const p1 = addParam(`%${query}%`);
			const p2 = addParam(`%${query}%`);
			const p3 = addParam(`%${query}%`);
			const p4 = addParam(`%${query}%`);
			conditions.push(`(${prefix}subject LIKE ${p1} OR ${prefix}body LIKE ${p2} OR ${prefix}sender LIKE ${p3} OR ${prefix}recipient LIKE ${p4} OR ${prefix}envelope_recipient LIKE ${p4} OR ${prefix}cc LIKE ${p4} OR ${prefix}bcc LIKE ${p4})`);
		}
		if (folder) {
			const p = addParam(folder);
			conditions.push(`${prefix}folder_id = (SELECT id FROM folders WHERE name = ${p} OR id = ${p} LIMIT 1)`);
		}
		if (tag) {
			const p = addParam(tag);
			conditions.push(emailTagExistsSql(`${prefix}id`, p));
		}
		if (from) { const p = addParam(`%${from}%`); conditions.push(`${prefix}sender LIKE ${p}`); }
		if (to) { const p = addParam(`%${to}%`); conditions.push(`(${prefix}recipient LIKE ${p} OR ${prefix}envelope_recipient LIKE ${p} OR ${prefix}cc LIKE ${p} OR ${prefix}bcc LIKE ${p})`); }
		if (subject) { const p = addParam(`%${subject}%`); conditions.push(`${prefix}subject LIKE ${p}`); }
		if (date_start) { const p = addParam(date_start); conditions.push(`${prefix}date >= ${p}`); }
		if (date_end) { const p = addParam(date_end); conditions.push(`${prefix}date <= ${p}`); }
		if (is_read !== undefined) { const p = addParam(is_read ? 1 : 0); conditions.push(`${prefix}read = ${p}`); }
		if (is_starred !== undefined) { const p = addParam(is_starred ? 1 : 0); conditions.push(`${prefix}starred = ${p}`); }
		if (has_attachment) { conditions.push(`${prefix}id IN (SELECT DISTINCT email_id FROM attachments)`); }

		return { conditions, params };
	}

	async searchEmails(options: SearchFilterOptions & { page?: number; limit?: number }) {
		const { page = 1, limit: rawLimit = 25 } = options;
		const limit = Math.min(Math.max(rawLimit, 1), 100);
		const { conditions, params } = this.#buildSearchConditions(options, "e");

		const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		const offset = (page - 1) * limit;

		const query = `
			SELECT e.id, e.subject, e.sender, e.recipient, e.cc, e.bcc, e.date,
				e.envelope_recipient,
				e.read, e.starred, e.in_reply_to, e.email_references,
				e.thread_id, e.folder_id, e.is_draft,
				EXISTS (SELECT 1 FROM attachments a WHERE a.email_id = e.id) as has_attachment,
				f.name as folder_name
			FROM emails e
			LEFT JOIN folders f ON e.folder_id = f.id
			${where}
			ORDER BY e.date DESC LIMIT ?${params.length + 1} OFFSET ?${params.length + 2}`;
		params.push(limit, offset);

		const result = this.ctx.storage.sql.exec(query, ...params);
		const rows = [...result];
		const tagsByEmail = await this.getEmailTagsForEmails(rows.map((row: any) => row.id));
		return rows.map((row: any) => ({
			...row,
			tags: tagsByEmail[row.id] || [],
			snippet: this.getEmailSnippet(row.id),
			read: !!row.read,
			starred: !!row.starred,
			has_attachment: !!row.has_attachment,
		}));
	}

	/**
	 * Count total search results matching the given filters (for pagination).
	 */
	async countSearchResults(options: SearchFilterOptions) {
		const { conditions, params } = this.#buildSearchConditions(options);

		const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		const query = `SELECT COUNT(*) as total FROM emails ${where}`;

		const row = [...this.ctx.storage.sql.exec(query, ...params)][0] as
			| { total: number }
			| undefined;
		return row?.total ?? 0;
	}

	// ── Threading helpers (raw SQL) ────────────────────────────────

	async findThreadBySubject(subject: string, senderAddress?: string): Promise<string | null> {
		const normalized = normalizeSubject(subject);

		if (!normalized) return null;

		const result = this.ctx.storage.sql.exec(
			`SELECT thread_id, subject,
			        GROUP_CONCAT(DISTINCT LOWER(sender)) as senders,
			        GROUP_CONCAT(DISTINCT LOWER(recipient)) as recipients
			 FROM emails
			 WHERE thread_id IS NOT NULL
			   AND thread_id != id
			   AND date >= datetime('now', '-7 days')
			 GROUP BY thread_id
			 ORDER BY MAX(date) DESC
			 LIMIT 50`,
		);

		const normalizedSender = senderAddress?.toLowerCase().trim();

		for (const row of result) {
			const rowSubject = normalizeSubject((row as any).subject);
			if (rowSubject !== normalized) continue;

			if (normalizedSender) {
				const threadSenders = String((row as any).senders || "");
				const threadRecipients = String((row as any).recipients || "");
				const allParticipants = `${threadSenders},${threadRecipients}`;
				if (!allParticipants.includes(normalizedSender)) {
					continue;
				}
			}

			return String((row as any).thread_id);
		}
		return null;
	}

	// ── Rate limiting (raw SQL) ────────────────────────────────────

	/**
	 * Check if the mailbox has exceeded the send rate limit.
	 * Limits: 20 emails per hour, 100 per day per mailbox.
	 * Returns null if under limit, or an error message string if exceeded.
	 */
	async checkSendRateLimit(): Promise<string | null> {
		const hourRow = [...this.ctx.storage.sql.exec(
			`SELECT COUNT(*) as cnt FROM emails
			 WHERE folder_id = ?1
			   AND date >= datetime('now', '-1 hour')`,
			Folders.SENT,
		)][0] as { cnt: number } | undefined;

		if ((hourRow?.cnt ?? 0) >= 20) {
			return "Rate limit exceeded: max 20 emails per hour per mailbox";
		}

		const dayRow = [...this.ctx.storage.sql.exec(
			`SELECT COUNT(*) as cnt FROM emails
			 WHERE folder_id = ?1
			   AND date >= datetime('now', '-1 day')`,
			Folders.SENT,
		)][0] as { cnt: number } | undefined;

		if ((dayRow?.cnt ?? 0) >= 100) {
			return "Rate limit exceeded: max 100 emails per day per mailbox";
		}

		return null;
	}

	// ── Email creation (Drizzle) ───────────────────────────────────

	async createEmail(
		folder: string,
		email: EmailData,
		attachments: AttachmentData[],
		inboundReceiptToken?: string,
	) {
		// Resolve folder name or ID to the actual folder ID.
		const folderRow = this.db
			.select({ id: schema.folders.id })
			.from(schema.folders)
			.where(or(eq(schema.folders.id, folder), eq(schema.folders.name, folder)))
			.limit(1)
			.get();

		if (!folderRow) {
			throw new Error(
				`createEmail: folder "${folder}" not found. ` +
					"Ensure the folder exists before inserting an email.",
			);
		}

		const folderId = folderRow.id;
		const isSent = folderId === Folders.SENT;

		// Sent emails are always read — the sender obviously knows what they wrote.
		// This prevents sent replies from inflating thread_unread_count.
		this.db
			.insert(schema.emails)
			.values({
				id: email.id,
				folder_id: folderId,
				is_draft: folderId === Folders.DRAFT ? 1 : 0,
				subject: email.subject,
				sender: email.sender,
				recipient: email.recipient,
				envelope_recipient: email.envelope_recipient ?? null,
				cc: email.cc ?? null,
				bcc: email.bcc ?? null,
				date: email.date,
				read: isSent ? 1 : (email.read ? 1 : 0),
				starred: email.starred ? 1 : 0,
				body: email.body,
				in_reply_to: email.in_reply_to ?? null,
				email_references: email.email_references ?? null,
				thread_id: email.thread_id ?? null,
				message_id: email.message_id ?? null,
				raw_headers: email.raw_headers ?? null,
				trashed_at: email.trashed_at ?? (folderId === Folders.TRASH ? new Date().toISOString() : null),
			})
			.run();

		if (attachments.length > 0) {
			this.db.insert(schema.attachments).values(attachments).run();
		}
		if (inboundReceiptToken) {
			this.ctx.storage.sql.exec("INSERT INTO inbound_notification_receipts (email_id, receipt_token) VALUES (?, ?)", email.id, inboundReceiptToken);
		}
	}
}
