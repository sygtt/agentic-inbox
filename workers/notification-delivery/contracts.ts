// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import type { NotificationEmailContext } from "../../shared/notifications.ts";

export const EventSchema = z.object({
	schemaVersion: z.literal(1),
	eventId: z.string().max(400),
	mailboxId: z.string().max(254).email().refine((id) => id === id.toLowerCase() && !/[\\/\x00-\x20]/.test(id)),
	emailId: z.string().uuid(),
	type: z.enum(["email.received.triaged", "email.received.triage_failed"]),
	disposition: z.enum(["action-required", "review"]).nullable(),
	occurredAt: z.string().datetime(),
}).strict().refine((e) => e.eventId === JSON.stringify(["inbound-v1", e.mailboxId, e.emailId]))
	.refine((e) => e.type === "email.received.triage_failed" ? e.disposition === null : e.disposition !== null);

/** Obtained only from a provider which verified the bot and a private /start pairing. */
export interface VerifiedTelegramIntegration {
	generation: string;
	activatedAt: string;
	botToken: string;
	chatId: string;
	chatType: "private";
}
export interface CredentialProvider {
	getIntegration(): Promise<VerifiedTelegramIntegration | null>;
}
export type FailureReason = "context_unavailable" | "credential_unavailable" | "telegram_rate_limited" | "telegram_unavailable" | "telegram_rejected" | "telegram_timeout" | "invalid_response" | "retry_exhausted";
export type DeliveryStatus = "pending" | "sending" | "delivered" | "skipped" | "failed";
export type DeliveryResult = { action: "ack" } | { action: "retry"; delaySeconds: number };
export interface DeliveryClaim { owner: string; attempts: number; generation: string | null }
export interface DeliveryStore extends CredentialProvider {
	claim(eventId: string, now: number): Promise<{ state: "claimed"; claim: DeliveryClaim } | { state: "busy" | "terminal" | "failed" }>;
	bindGeneration(eventId: string, owner: string, generation: string, now: number): Promise<boolean>;
	finish(eventId: string, owner: string, status: DeliveryStatus, reason: FailureReason | null, now: number, retryAt?: number): Promise<boolean>;
}
export interface InboxReader {
	getEmailContext(mailboxId: string, emailId: string): Promise<NotificationEmailContext | null>;
}
export const MAX_ATTEMPTS = 5;
export const LEASE_MS = 60_000;
export const MAX_EVENT_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
