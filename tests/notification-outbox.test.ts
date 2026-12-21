// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { applyMigrations, mailboxMigrations } from "../workers/durableObject/migrations.ts";
import { NotificationOutbox, OUTBOX_ATTEMPTS, writeOutbox } from "../workers/notifications/outbox.ts";
import { DeliveryLedger } from "../workers/notification-delivery/ledger.ts";
import { DELIVERY_RETENTION_MS, MAX_EVENT_AGE_MS } from "../workers/notification-delivery/contracts.ts";
import { replayOneNotification } from "../workers/notification-delivery/recovery.ts";
import type { InboundNotificationEvent } from "../shared/notifications.ts";

const mailboxId = "test@example.com";
const emailId = "12345678-1234-4234-8234-123456789abc";
const epoch = Date.parse("2026-06-01T00:00:00.000Z");
const occurredAt = new Date(epoch).toISOString();
const event = { schemaVersion: 1, eventId: JSON.stringify(["inbound-v1", mailboxId, emailId]), mailboxId, emailId, type: "email.received.triaged", disposition: "review", occurredAt } as const;

function fixture() {
	const db = new DatabaseSync(":memory:");
	const sql = { exec(query: string, ...args: any[]) {
		const read = /^(?:SELECT|PRAGMA)\b|\bRETURNING\b/i.test(query.trim());
		if (read) return db.prepare(query).all(...args);
		if (args.length) db.prepare(query).run(...args);
		else db.exec(query);
		return [];
	} };
	applyMigrations(sql as any, mailboxMigrations);
	db.prepare("INSERT INTO emails (id, folder_id, date, subject, body) VALUES (?, 'inbox', ?, 'private subject', 'private body')").run(emailId, occurredAt);
	let now = epoch, consent = true;
	let settingsError = false, queueError = false;
	const emitted: InboundNotificationEvent[] = [];
	const env = {
		BUCKET: { get: async (_key: string) => {
			if (settingsError) throw new Error("private settings failure detail");
			return { json: async () => ({ notificationsEnabled: consent }) };
		} },
		NOTIFICATION_QUEUE: { send: async (sent: InboundNotificationEvent) => {
			if (queueError) throw new Error("private queue failure detail");
			emitted.push(sent);
		} },
	};
	const storage = { sql } as any;
	const runner = () => new NotificationOutbox(sql as any, env as any, () => now);
	const row = () => db.prepare("SELECT * FROM notification_outbox WHERE email_id = ?").get(emailId);
	return { db, sql, runner, row, env, emitted, snapshotNow: () => now,
		advance: (delta: number) => { now += delta; },
		advanceUntilDue: () => { now = Number(row()?.next_attempt_at ?? now); },
		consent: (value: boolean) => { consent = value; },
		settingsError: (value: boolean) => { settingsError = value; },
		queueError: (value: boolean) => { queueError = value; },
		write: () => writeOutbox(storage, mailboxId, emailId, event),
	};
}

test("mail and notification intent changes roll back together, with no content or OTP copied", () => {
	const f = fixture();
	try {
		f.db.exec("BEGIN");
		f.db.prepare("UPDATE emails SET subject = 'new subject' WHERE id = ?").run(emailId);
		assert.equal(f.write(), true);
		f.db.exec("ROLLBACK");
		assert.equal(f.row(), undefined);
		assert.equal(f.db.prepare("SELECT subject FROM emails WHERE id = ?").get(emailId)?.subject, "private subject");
		assert.equal(f.write(), true);
		assert.doesNotMatch(JSON.stringify(f.row()), /private subject|private body/);
		assert.throws(() => f.write()); // stable ID and first write; never silently replace intent
		assert.equal(f.runner().nextAlarm(), epoch + 100);
	} finally { f.db.close(); }
});

test("Queue failure is backoff-bounded, survives relay restart and has sanitized observability", async () => {
	const f = fixture();
	try {
		f.write();
		f.queueError(true);
		await f.runner().relay();
		assert.equal(f.row()?.attempts, 1);
		assert.equal(f.row()?.last_error, "enqueue_failed");
		assert.equal(f.emitted.length, 0);
		await f.runner().relay();
		assert.equal(f.row()?.attempts, 1);
		f.advanceUntilDue();
		assert.equal(f.runner().stats()[0].oldestPendingSeconds, 60);
		assert.doesNotMatch(JSON.stringify(f.runner().stats()), /private queue failure detail/);
		f.queueError(false);
		await f.runner().relay();
		assert.deepEqual(f.emitted, [event]);
		assert.equal(f.row()?.status, "queued");
		await f.runner().relay();
		assert.equal(f.emitted.length, 1);
	} finally { f.db.close(); }
});

test("crash after enqueue but before marking replays the same ID and consumer suppresses delivery already recorded", async () => {
	const f = fixture();
	try {
		f.write();
		f.db.exec("CREATE TRIGGER fail_mark BEFORE UPDATE OF status ON notification_outbox WHEN NEW.status = 'queued' BEGIN SELECT RAISE(ABORT, 'simulated restart before mark'); END");
		await assert.rejects(f.runner().relay(), /simulated restart/);
		assert.equal(f.row()?.status, "pending");
		f.db.exec("DROP TRIGGER fail_mark");
		await f.runner().relay();
		assert.deepEqual(f.emitted, [event, event]);
		const ledger = new DeliveryLedger(f.sql as any);
		const claim = ledger.claim(f.emitted[0].eventId, epoch);
		assert.equal(claim.state, "claimed");
		if (claim.state !== "claimed") throw new Error("fixture");
		assert.ok(ledger.finish(event.eventId, claim.claim.owner, "delivered", null, epoch));
		assert.deepEqual(ledger.claim(f.emitted[1].eventId, epoch), { state: "terminal" });
		assert.equal(ledger.prepareRecovery(event.eventId, "current", epoch), false);
	} finally { f.db.close(); }
});

test("settings OFF, deleted mail and age cutoff prevent relaying, and retained intents expire", async () => {
	for (const reason of ["disabled", "deleted", "trash", "expired"] as const) {
		const f = fixture();
		try {
			f.write();
			if (reason === "disabled") f.consent(false);
			if (reason === "deleted") f.db.prepare("DELETE FROM emails WHERE id = ?").run(emailId);
			if (reason === "trash") f.db.prepare("UPDATE emails SET folder_id = 'trash' WHERE id = ?").run(emailId);
			if (reason === "expired") f.advance(MAX_EVENT_AGE_MS + 1);
			await f.runner().relay();
			assert.deepEqual(f.emitted, []);
			assert.equal(f.row()?.status, reason === "deleted" ? undefined : "skipped");
			assert.equal(await f.runner().recoveryCandidate(mailboxId, emailId), null);
			f.advance(DELIVERY_RETENTION_MS + 1);
			f.runner().cleanup();
			assert.equal(f.row(), undefined);
		} finally { f.db.close(); }
	}
});

test("retry exhaustion keeps only selected event recoverable, using the same event ID", async () => {
	const f = fixture();
	try {
		f.write();
		f.settingsError(true);
		for (let i = 0; i < OUTBOX_ATTEMPTS; i++) {
			await f.runner().relay();
			f.advanceUntilDue();
		}
		assert.equal(f.row()?.status, "exhausted");
		assert.equal(f.runner().nextAlarm(), null);
		assert.equal(f.row()?.last_error, "settings_unavailable");
		f.settingsError(false);
		f.consent(false);
		assert.equal(await f.runner().requeue(mailboxId, emailId), false);
		f.consent(true);
		assert.equal(await f.runner().requeue("other@example.com", emailId), false);
		assert.equal(await f.runner().requeue(mailboxId, emailId), true);
		assert.equal(await f.runner().requeue(mailboxId, emailId), false);
		await f.runner().relay();
		assert.deepEqual(f.emitted, [event]);
		// The outbox permits one handoff even if the consumer ledger still has zero attempts.
		assert.equal(await f.runner().requeue(mailboxId, emailId), false);
		assert.equal(await f.runner().recoveryCandidate(mailboxId, emailId), null);
	} finally { f.db.close(); }
});

test("one explicit recovery is generation-bound; a second operator call cannot restart delivery", async () => {
	const f = fixture();
	try {
		let now = epoch + 60_001;
		let activatedAt = new Date(epoch - 1).toISOString();
		let generation = "new-generation";
		let queued = 0;
		const ledger = new DeliveryLedger(f.sql as any);
		const first = ledger.claim(event.eventId, epoch);
		assert.equal(first.state, "claimed");
		if (first.state !== "claimed") throw new Error("fixture");
		assert.ok(ledger.bindGeneration(event.eventId, first.claim.owner, "old-generation", epoch));
		assert.ok(ledger.finish(event.eventId, first.claim.owner, "failed", "telegram_rejected", epoch));
		const candidate = { event, receivedAt: occurredAt };
		const inbox = {
			getOutboxStats: async () => null,
			getRecoveryCandidate: async () => candidate,
			requeueOutbox: async () => { queued++; return true; },
		};
		const store = {
			getIntegration: async () => ({ generation, activatedAt, botToken: "fixture", chatId: "fixture", chatType: "private" as const }),
			prepareDeliveryRecovery: async (id: string, gen: string, t: number) => ledger.prepareRecovery(id, gen, t),
		};
		const invoke = (confirm: unknown) => replayOneNotification(inbox, store, mailboxId, emailId, confirm, () => now);
		assert.equal((await invoke(false)).status, "confirmation_required");
		const confirm = "replay-one-notification";
		assert.equal((await invoke(confirm)).status, "suppressed");
		generation = "old-generation";
		activatedAt = new Date(epoch + 1).toISOString();
		assert.equal((await invoke(confirm)).status, "ineligible");
		activatedAt = new Date(epoch - 1).toISOString();
		now = epoch + MAX_EVENT_AGE_MS + 1;
		assert.equal((await invoke(confirm)).status, "ineligible");
		now = epoch + 60_001;
		assert.equal((await invoke(confirm)).status, "submitted");
		const repeat = ledger.claim(event.eventId, now);
		if (repeat.state !== "claimed") throw new Error("fixture");
		assert.equal(repeat.claim.generation, "old-generation");
		assert.equal(repeat.claim.attempts, 1);
		assert.ok(ledger.finish(event.eventId, repeat.claim.owner, "failed", "telegram_rejected", now));
		assert.equal((await invoke(confirm)).status, "suppressed");
		assert.equal(queued, 1);
	} finally { f.db.close(); }
});

test("expired Queue retention can recover a pending retry only after its prior backoff", () => {
	const f = fixture();
	try {
		const ledger = new DeliveryLedger(f.sql as any);
		const claim = ledger.claim(event.eventId, epoch);
		if (claim.state !== "claimed") throw new Error("fixture");
		assert.ok(ledger.bindGeneration(event.eventId, claim.claim.owner, "active", epoch));
		assert.equal(ledger.prepareRecovery(event.eventId, "active", epoch + 120_000), false);
		const retryAt = epoch + 24 * 60 * 60 * 1000;
		assert.ok(ledger.finish(event.eventId, claim.claim.owner, "pending", "telegram_rate_limited", epoch, retryAt));
		assert.equal(ledger.prepareRecovery(event.eventId, "active", retryAt - 1), false);
		assert.equal(ledger.prepareRecovery(event.eventId, "wrong", retryAt), false);
		assert.equal(ledger.prepareRecovery(event.eventId, "active", retryAt), true);
		const next = ledger.claim(event.eventId, retryAt);
		if (next.state !== "claimed") throw new Error("fixture");
		assert.equal(next.claim.generation, "active");
		assert.equal(next.claim.attempts, 1);
	} finally { f.db.close(); }
});

test("summary counters aggregate allowlisted reasons and expire after thirty UTC days", () => {
 const f = fixture();
 try {
  const ledger = new DeliveryLedger(f.sql as any);
  ledger.recordSummaryOutcomes({timeout: 2, unknown_private_value: 1, generated: 101} as any, epoch);
  ledger.recordSummaryOutcomes({timeout: 1, invalid_output: 1}, epoch);
  assert.deepEqual(ledger.summaryStats(epoch).map(row => [row.reason, row.count]), [["invalid_output", 1], ["timeout", 3]]);
  assert.equal(ledger.summaryStats(epoch + 30 * 86_400_000).length, 0);
  ledger.cleanup(epoch + 30 * 86_400_000);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM notification_summary_counts").get()?.n, 0);
 } finally { f.db.close(); }
});
