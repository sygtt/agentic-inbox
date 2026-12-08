// SPDX-License-Identifier: Apache-2.0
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
	cleanup(now: number) {
		// Old Queue/DLQ events are rejected by age even after this tombstone expires.
		this.sql.exec("DELETE FROM notification_deliveries WHERE updated_at < ? AND (status != 'sending' OR lease_until <= ?)", now - DELIVERY_RETENTION_MS, now);
	}
}
