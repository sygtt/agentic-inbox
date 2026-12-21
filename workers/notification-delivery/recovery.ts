// SPDX-License-Identifier: Apache-2.0
import type { InboundNotificationEvent } from "../../shared/notifications.ts";
import { EventSchema, MAX_EVENT_AGE_MS, type CredentialProvider } from "./contracts.ts";

export interface RecoveryInbox {
	getOutboxStats(mailboxId: string): Promise<unknown>;
	getRecoveryCandidate(mailboxId: string, emailId: string): Promise<{ event: InboundNotificationEvent; receivedAt: string } | null>;
	requeueOutbox(mailboxId: string, emailId: string): Promise<boolean>;
}
interface RecoveryStore extends CredentialProvider {
	prepareDeliveryRecovery(eventId: string, generation: string, now: number): Promise<boolean>;
}

export async function replayOneNotification(inbox: RecoveryInbox, store: RecoveryStore, mailboxId: string, emailId: string, confirm: unknown, clock = Date.now) {
	if (confirm !== "replay-one-notification") return { status: "confirmation_required" } as const;
	try {
		const candidate = await inbox.getRecoveryCandidate(mailboxId, emailId);
		// Never replay a raw DLQ payload; use only an existing validated intent.
		const parsed = EventSchema.safeParse(candidate?.event);
		if (!candidate || !parsed.success || parsed.data.mailboxId !== mailboxId || parsed.data.emailId !== emailId) return { status: "ineligible" } as const;
		const integration = await store.getIntegration();
		const now = clock();
		const receivedAt = Date.parse(candidate.receivedAt);
		const occurredAt = Date.parse(parsed.data.occurredAt);
		const activatedAt = Date.parse(integration?.activatedAt ?? "");
		if (!integration || !Number.isFinite(receivedAt) || !Number.isFinite(activatedAt) || occurredAt > now
			|| now - occurredAt > MAX_EVENT_AGE_MS || receivedAt < activatedAt || occurredAt < activatedAt) {
			return { status: "ineligible" } as const;
		}
		if (!await store.prepareDeliveryRecovery(parsed.data.eventId, integration.generation, now)) return { status: "suppressed" } as const;
		// The normal consumer still rereads consent, mail existence, generation and OTP TTL.
		return { status: await inbox.requeueOutbox(mailboxId, emailId) ? "submitted" : "ineligible" } as const;
	} catch {
		return { status: "unavailable" } as const;
	}
}
