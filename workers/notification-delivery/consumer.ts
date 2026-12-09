// SPDX-License-Identifier: Apache-2.0
import { EventSchema, MAX_ATTEMPTS, MAX_EVENT_AGE_MS } from "./contracts.ts";
import type { DeliveryResult, DeliveryStore, FailureReason, InboxReader, VerifiedTelegramIntegration } from "./contracts.ts";
import type { InboundNotificationEvent, NotificationEmailContext } from "../../shared/notifications.ts";
import { telegramMessage } from "./message.ts";
import { summarize, type SummaryOptions } from "./summary.ts";
import { sendTelegram } from "./telegram.ts";

function validIntegration(value: VerifiedTelegramIntegration | null, now: number): value is VerifiedTelegramIntegration {
	return !!value && value.chatType === "private" && /^[1-9]\d{0,15}$/.test(value.chatId) && /^\d{1,20}:[A-Za-z0-9_-]{20,100}$/.test(value.botToken) && /^[A-Za-z0-9_-]{1,128}$/.test(value.generation) && Number.isFinite(Date.parse(value.activatedAt)) && Date.parse(value.activatedAt) <= now;
}
function eligible(context: NotificationEmailContext | null, event: InboundNotificationEvent, integration: VerifiedTelegramIntegration): context is NotificationEmailContext {
	return !!context && context.mailboxId === event.mailboxId && context.emailId === event.emailId && context.settings.notificationsEnabled && !!context.folderId && !["trash", "spam", "draft", "sent"].includes(context.folderId) && !!context.receivedAt && Date.parse(context.receivedAt) >= Date.parse(integration.activatedAt) && Date.parse(event.occurredAt) >= Date.parse(integration.activatedAt);
}

export async function deliverEvent(raw: unknown, store: DeliveryStore, inbox: InboxReader, origin: string, options: { now?: () => number; fetcher?: typeof fetch; summary?: SummaryOptions } = {}): Promise<DeliveryResult> {
	const now = options.now ?? Date.now;
	const parsed = EventSchema.safeParse(raw);
	// Retrying unknown contracts lets the configured Queue move them to the DLQ.
	if (!parsed.success) return { action: "retry", delaySeconds: 60 };
	const event = parsed.data;
	const occurred = Date.parse(event.occurredAt);
	if (now() - occurred > MAX_EVENT_AGE_MS || occurred > now() + 60_000) return { action: "ack" };
	const result = await store.claim(event.eventId, now());
	if (result.state === "terminal") return { action: "ack" };
	if (result.state !== "claimed") return { action: "retry", delaySeconds: 60 };
	const { owner, attempts, generation } = result.claim;
	const finish = async (status: "delivered" | "skipped" | "failed" | "pending", reason: FailureReason | null, delay = 0): Promise<DeliveryResult> => {
		const accepted = await store.finish(event.eventId, owner, status, reason, now(), status === "pending" ? now() + delay * 1000 : 0);
		return accepted && (status === "delivered" || status === "skipped") ? { action: "ack" } : { action: "retry", delaySeconds: delay || 60 };
	};
	const retry = (reason: FailureReason, delay = Math.min(30 * 2 ** (attempts - 1), 900)) => finish(attempts >= MAX_ATTEMPTS ? "failed" : "pending", reason, delay);
	let integration: VerifiedTelegramIntegration | null;
	try { integration = await store.getIntegration(); } catch { return retry("credential_unavailable"); }
	if (integration === null) return finish("skipped", null);
	if (!validIntegration(integration, now())) return finish("failed", "credential_unavailable");
	if (generation !== null && generation !== integration.generation) return finish("skipped", null);
	if (!await store.bindGeneration(event.eventId, owner, integration.generation, now())) return { action: "retry", delaySeconds: 60 };
	let context: NotificationEmailContext | null;
	try { context = await inbox.getEmailContext(event.mailboxId, event.emailId); } catch { return retry("context_unavailable"); }
	if (!eligible(context, event, integration)) return finish("skipped", null);

	const summarySource = JSON.stringify([context.subject, context.sender, context.plainText]);
	const summary = await summarize(context, options.summary ?? {});
	// Re-read both mutable snapshots just before sending; an in-flight call cannot be revoked.
	try { context = await inbox.getEmailContext(event.mailboxId, event.emailId); } catch { return retry("context_unavailable"); }
	let current: VerifiedTelegramIntegration | null;
	try { current = await store.getIntegration(); } catch { return retry("credential_unavailable"); }
	if (!current || !validIntegration(current, now()) || current.generation !== integration.generation || current.chatId !== integration.chatId || current.botToken !== integration.botToken || current.activatedAt !== integration.activatedAt || !eligible(context, event, current)) return finish("skipped", null);
	// Renew ownership check after asynchronous reads. Never let a stale owner send.
	if (!await store.bindGeneration(event.eventId, owner, current.generation, now())) return { action: "retry", delaySeconds: 60 };
	const message = telegramMessage(event, context, origin, now(), context.settings.summariesEnabled === true && summarySource === JSON.stringify([context.subject, context.sender, context.plainText]) ? summary : undefined);
	const sent = await sendTelegram(current, message, options.fetcher);
	if (sent.ok) return finish("delivered", null);
	return sent.retry ? retry(sent.reason, sent.retryAfter) : finish("failed", sent.reason);
}

/** A single message failure must not retry an already acknowledged sibling. */
export async function consumeBatch(messages: readonly Pick<Message<unknown>, "body" | "id" | "ack" | "retry">[], store: DeliveryStore, inbox: InboxReader, origin: string, options: Parameters<typeof deliverEvent>[4] = {}) {
	for (const message of messages) {
		try {
			const result = await deliverEvent(message.body, store, inbox, origin, options);
			if (result.action === "ack") message.ack();
			else message.retry({ delaySeconds: result.delaySeconds });
		} catch {
			console.warn("notification_delivery", { queueMessageId: message.id, reason: "processing_failed" });
			message.retry({ delaySeconds: 60 });
		}
	}
}
