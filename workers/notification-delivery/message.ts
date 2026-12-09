// SPDX-License-Identifier: Apache-2.0
import { validateSummary } from "./summary.ts";
import type { InboundNotificationEvent, NotificationEmailContext } from "../../shared/notifications.ts";
export const OTP_TTL_MS = 5 * 60 * 1000;

/** Trusted deployment origin only; never derive this URL from mail or a Queue event. */
export function emailLink(origin: string, mailboxId: string, emailId: string): string {
	const url = new URL(origin);
	if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("invalid_app_origin");
	return `${url.origin}/mailbox/${encodeURIComponent(mailboxId)}/email/${encodeURIComponent(emailId)}`;
}
function field(value: string, limit: number): string {
	// No reset URLs, links or user-controlled line/formatting controls in forwarded fields.
	return value.replaceAll("[verification code]", "[code]").replace(/(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}[/:?]\S*/gi, "[link]").replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, limit);
}
export function telegramMessage(event: InboundNotificationEvent, context: NotificationEmailContext, origin: string, now: number, summary?: string) {
	const label = event.type === "email.received.triage_failed" ? "分類失敗（内容を確認してください）" : event.disposition === "action-required" ? "要対応" : "要確認";
	const received = context.receivedAt ? Date.parse(context.receivedAt) : NaN;
	const code = event.type === "email.received.triaged" && context.settings.notificationsEnabled && context.settings.includeVerificationCodes && Number.isFinite(received) && now >= received && now - received < OTP_TTL_MS && /^\d{4,12}$/.test(context.verificationCode ?? "") ? context.verificationCode : undefined;
	const safeSummary = context.settings.summariesEnabled === true ? validateSummary(summary, context.verificationCode) : undefined;
	return {
		text: [label, ...(code ? [`認証コード: ${code}`] : []), ...(safeSummary ? [`要約: ${safeSummary}`] : []), `件名: ${field(context.subject, 500) || "（件名なし）"}`, `差出人: ${field(context.sender, 320) || "（不明）"}`, `受信: ${Number.isFinite(received) ? new Date(received).toISOString() : "不明"}`, emailLink(origin, event.mailboxId, event.emailId)].join("\n"),
		link_preview_options: { is_disabled: true },
		...(code ? { reply_markup: { inline_keyboard: [[{ text: "コードをコピー", copy_text: { text: code } }]] } } : {}),
	};
}
