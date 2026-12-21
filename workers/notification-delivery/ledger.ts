// SPDX-License-Identifier: Apache-2.0
import { SUMMARY_OUTCOMES, type SummaryOutcome } from "./summary.ts";
import { LEASE_MS, MAX_ATTEMPTS, DELIVERY_RETENTION_MS } from "./contracts.ts";
import type { DeliveryClaim, DeliveryStatus, FailureReason } from "./contracts.ts";

type Sql = Pick<SqlStorage, "exec">;
interface Row extends Record<string, SqlStorageValue> { event_id: string; status: DeliveryStatus; attempts: number; owner: string | null; lease_until: number; generation: string | null }

/** All operations below are synchronous inside the single NotificationDO's input gate. */
export class DeliveryLedger {
	private sql: Sql;
	constructor(sql: Sql) {
		this.sql = sql;
		sql.exec(`CREATE TABLE IF NOT EXISTS notification_deliveries (
			event_id TEXT PRIMARY KEY, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
			owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0, generation TEXT,
			updated_at INTEGER NOT NULL, delivered_at INTEGER, failure_reason TEXT
		)`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS notification_delivery_recoveries (
			event_id TEXT PRIMARY KEY REFERENCES notification_deliveries(event_id) ON DELETE CASCADE,
			generation TEXT NOT NULL
		)`);
		sql.exec(`CREATE TABLE IF NOT EXISTS notification_summary_counts (
			day INTEGER NOT NULL, reason TEXT NOT NULL, count INTEGER NOT NULL,
			PRIMARY KEY(day, reason)
		)`);
	}
	recordSummaryOutcomes(outcomes: Partial<Record<SummaryOutcome, number>>, now: number) {
		const day = Math.floor(now / 86_400_000);
		for (const reason of SUMMARY_OUTCOMES) {
			const count = outcomes[reason];
			if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1 || count > 100) continue;
			this.sql.exec(`INSERT INTO notification_summary_counts (day, reason, count) VALUES (?, ?, ?)
				ON CONFLICT(day, reason) DO UPDATE SET count = MIN(2147483647, count + excluded.count)`, day, reason, count);
		}
	}
	summaryStats(now: number) {
		return [...this.sql.exec(`SELECT day, reason, count FROM notification_summary_counts
			WHERE day >= ? ORDER BY day DESC, reason`, Math.floor(now / 86_400_000) - 29)];
	}
	claim(eventId: string, now: number): { state: "claimed"; claim: DeliveryClaim } | { state: "busy" | "terminal" | "failed" } {
		const owner = crypto.randomUUID();
		this.sql.exec("INSERT OR IGNORE INTO notification_deliveries (event_id, status, updated_at) VALUES (?, 'pending', ?)", eventId, now);
		const row = [...this.sql.exec<Row>("SELECT * FROM notification_deliveries WHERE event_id = ?", eventId)][0];
		if (row.status === "delivered" || row.status === "skipped") return { state: "terminal" };
		if (row.status === "failed") return { state: "failed" };
		if (row.lease_until > now) return { state: "busy" };
		if (row.attempts >= MAX_ATTEMPTS) {
			this.sql.exec("UPDATE notification_deliveries SET status = 'failed', owner = NULL, failure_reason = 'retry_exhausted', updated_at = ? WHERE event_id = ?", now, eventId);
			return { state: "failed" };
		}
		this.sql.exec("UPDATE notification_deliveries SET status = 'sending', attempts = attempts + 1, owner = ?, lease_until = ?, updated_at = ? WHERE event_id = ?", owner, now + LEASE_MS, now, eventId);
		return { state: "claimed", claim: { owner, attempts: row.attempts + 1, generation: row.generation } };
	}
	bindGeneration(eventId: string, owner: string, generation: string, now: number): boolean {
		return [...this.sql.exec(`UPDATE notification_deliveries SET generation = ?, lease_until = ? WHERE event_id = ? AND owner = ? AND status = 'sending' AND lease_until > ? AND (generation IS NULL OR generation = ?) RETURNING event_id`, generation, now + LEASE_MS, eventId, owner, now, generation)].length === 1;
	}
	finish(eventId: string, owner: string, status: DeliveryStatus, reason: FailureReason | null, now: number, retryAt = 0): boolean {
		return [...this.sql.exec(`UPDATE notification_deliveries SET status = ?, failure_reason = ?, updated_at = ?, delivered_at = ?, owner = NULL, lease_until = ? WHERE event_id = ? AND owner = ? AND status = 'sending' AND lease_until > ? RETURNING event_id`, status, reason, now, status === "delivered" ? now : null, retryAt, eventId, owner, now)].length === 1;
	}
	/** One explicit replay per event, tied to the currently active generation. */
	prepareRecovery(eventId: string, generation: string, now: number): boolean {
		const row = [...this.sql.exec<Row>("SELECT * FROM notification_deliveries WHERE event_id = ?", eventId)][0];
		const prior = [...this.sql.exec("SELECT generation FROM notification_delivery_recoveries WHERE event_id = ?", eventId)][0];
		if (prior) return prior.generation === generation && row?.status === "pending" && row.attempts === 0;
		// Free-plan Queue retention may expire before all recorded attempts are spent.
		// Recover a pending retry only after its backoff; never reset an ambiguous sending row.
		if (row && ((row.status !== "failed" && row.status !== "pending") || row.lease_until > now
			|| (row.generation !== null && row.generation !== generation))) return false;
		this.sql.exec(`INSERT INTO notification_deliveries (event_id, status, generation, updated_at)
			VALUES (?, 'pending', ?, ?)
			ON CONFLICT(event_id) DO UPDATE SET status = 'pending', attempts = 0, owner = NULL,
			lease_until = 0, generation = excluded.generation, updated_at = excluded.updated_at, failure_reason = NULL`, eventId, generation, now);
		this.sql.exec("INSERT INTO notification_delivery_recoveries (event_id, generation) VALUES (?, ?)", eventId, generation);
		return true;
	}

	stats(now: number) {
		const counts = [...this.sql.exec(`SELECT status, failure_reason, COUNT(*) AS count, MIN(updated_at) AS oldest
			FROM notification_deliveries GROUP BY status, failure_reason ORDER BY status, failure_reason`)].map(row => ({
			status: row.status, reason: row.failure_reason, count: row.count,
			oldestPendingSeconds: ["pending", "sending"].includes(String(row.status)) && typeof row.oldest === "number"
				? Math.max(0, Math.floor((now - row.oldest) / 1000)) : null,
		}));
		const recentFailures = [...this.sql.exec(`SELECT event_id, status, attempts, failure_reason, updated_at
			FROM notification_deliveries WHERE failure_reason IS NOT NULL ORDER BY updated_at DESC LIMIT 20`)];
		return { counts, recentFailures };
	}

	cleanup(now: number) {
		this.sql.exec("DELETE FROM notification_summary_counts WHERE day < ?", Math.floor(now / 86_400_000) - 29);
		// Old Queue/DLQ events are rejected by age even after this tombstone expires.
		this.sql.exec("DELETE FROM notification_deliveries WHERE updated_at < ? AND (status != 'sending' OR lease_until <= ?)", now - DELIVERY_RETENTION_MS, now);
	}
}
