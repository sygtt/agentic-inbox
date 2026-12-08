// SPDX-License-Identifier: Apache-2.0
import type { FailureReason, VerifiedTelegramIntegration } from "./contracts.ts";
import type { telegramMessage } from "./message.ts";
export const TELEGRAM_TIMEOUT_MS = 10_000;
export type TelegramResult = { ok: true } | { ok: false; retry: boolean; reason: FailureReason; retryAfter?: number };

export async function sendTelegram(integration: VerifiedTelegramIntegration, message: ReturnType<typeof telegramMessage>, fetcher: typeof fetch = fetch): Promise<TelegramResult> {
	// Never log this URL, the credentials, message or Telegram response/error body.
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), TELEGRAM_TIMEOUT_MS);
	try {
		const response = await fetcher(`https://api.telegram.org/bot${integration.botToken}/sendMessage`, {
			method: "POST", redirect: "error", signal: controller.signal,
			headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: integration.chatId, ...message }),
		});
		// Bound the response too, keeping arbitrary Telegram error details out of memory/logs.
		const reader = response.body?.getReader();
		let size = 0, text = "";
		if (reader) {
			const decoder = new TextDecoder();
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				size += value.byteLength;
				if (size > 32_768) { await reader.cancel(); return { ok: false, retry: true, reason: "invalid_response" }; }
				text += decoder.decode(value, { stream: true });
			}
		}
		let body: any;
		try { body = JSON.parse(text); } catch { body = null; }
		const status = response.status === 200 && body?.ok === false ? body.error_code : response.status;
		if (status === 429) {
			const delay = body?.parameters?.retry_after;
			return { ok: false, retry: true, reason: "telegram_rate_limited", retryAfter: Number.isSafeInteger(delay) && delay > 0 ? Math.min(delay, 86_400) : 60 };
		}
		if (status >= 500) return { ok: false, retry: true, reason: "telegram_unavailable" };
		if (status >= 400 && status < 500) return { ok: false, retry: false, reason: "telegram_rejected" };
		if (response.ok && body?.ok === true && Number.isSafeInteger(body?.result?.message_id) && String(body?.result?.chat?.id) === integration.chatId && body?.result?.chat?.type === "private") return { ok: true };
		return { ok: false, retry: true, reason: "invalid_response" };
	} catch {
		return { ok: false, retry: true, reason: controller.signal.aborted ? "telegram_timeout" : "telegram_unavailable" };
	} finally { clearTimeout(timer); }
}
