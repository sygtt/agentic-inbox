// SPDX-License-Identifier: Apache-2.0
import type { InboundNotificationOutcome } from "../../shared/notifications.ts";
import type { TriageStorage } from "../durableObject/triage.ts";

export function isPendingInbound(storage: TriageStorage, emailId: string, token: string): boolean {
	return [...storage.sql.exec(
		`SELECT 1 FROM inbound_notification_receipts r JOIN emails e ON e.id = r.email_id
		 WHERE r.email_id = ? AND r.receipt_token = ? AND r.outcome IS NULL`, emailId, token,
	)].length === 1;
}

/** Called in the same synchronous transaction as the triage write; first terminal outcome wins. */
export function finishInbound(
	storage: TriageStorage, emailId: string, token: string | undefined,
	disposition: "action-required" | "review" | "auto-file" | null,
): InboundNotificationOutcome | null {
	if (!token || !isPendingInbound(storage, emailId, token)) return null;
	const occurredAt = new Date().toISOString();
	storage.sql.exec(
		"UPDATE inbound_notification_receipts SET outcome = ?, occurred_at = ? WHERE email_id = ?",
		disposition ?? "failed", occurredAt, emailId,
	);
	if (disposition === "auto-file") return null;
	return { type: disposition === null ? "email.received.triage_failed" : "email.received.triaged", disposition, occurredAt };
}
