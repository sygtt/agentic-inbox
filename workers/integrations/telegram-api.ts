// SPDX-License-Identifier: Apache-2.0
import { IntegrationError } from "./crypto.ts";
export async function telegramApi(token: string, method: "getMe" | "getWebhookInfo" | "getUpdates" | "sendMessage", body: unknown, fetcher: typeof fetch = fetch): Promise<any> {
 try {
  const response = await fetcher(`https://api.telegram.org/bot${token}/${method}`, {
   method: "POST", redirect: "error", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new IntegrationError(response.status === 409 ? "poll_conflict" : response.status === 429 ? "telegram_rate_limited" : "telegram_unavailable");
  const reader = response.body?.getReader(); if (!reader) throw 0;
  let text = "", size = 0; const decoder = new TextDecoder();
  while (true) {
   const { value, done } = await reader.read(); if (done) break;
   size += value.length;
   if (size > 65536) { await reader.cancel(); throw 0; }
   text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  const data = JSON.parse(text);
  if (data.ok !== true) throw 0;
  return data.result;
 } catch (e) {
  if (e instanceof IntegrationError) throw e;
  throw new IntegrationError("telegram_unavailable");
 }
}
export function validBot(bot: any): bot is { id: number; is_bot: true; username: string } {
 return bot?.is_bot === true && Number.isSafeInteger(bot.id) && bot.id > 0 && /^[A-Za-z0-9_]{5,32}$/.test(bot.username ?? "");
}
