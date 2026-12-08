// SPDX-License-Identifier: Apache-2.0
export interface KeyEnv { NOTIFICATION_MASTER_KEY?: string; NOTIFICATION_KEY_VERSION?: string }
const encoder = new TextEncoder();
function bytes(value: string) { return Uint8Array.from(atob(value), c => c.charCodeAt(0)); }
function b64(value: Uint8Array) { return btoa(String.fromCharCode(...value)); }
export class IntegrationError extends Error {
 code: string;
 constructor(code: string) { super(code); this.code=code; }
}
async function key(env: KeyEnv) {
 try {
  if (!env.NOTIFICATION_MASTER_KEY || !/^[a-zA-Z0-9_-]{1,32}$/.test(env.NOTIFICATION_KEY_VERSION ?? "")) throw 0;
  const raw = bytes(env.NOTIFICATION_MASTER_KEY);
  if (raw.byteLength !== 32) throw 0;
  return await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
 } catch { throw new IntegrationError("key_unavailable"); }
}
export async function seal(env: KeyEnv, value: unknown, purpose: string): Promise<string> {
 const k = await key(env); const iv = crypto.getRandomValues(new Uint8Array(12));
 const aad = encoder.encode(`telegram:v1:${env.NOTIFICATION_KEY_VERSION}:${purpose}`);
 const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, k, encoder.encode(JSON.stringify(value)));
 return JSON.stringify({ v: env.NOTIFICATION_KEY_VERSION, iv: b64(iv), data: b64(new Uint8Array(ciphertext)) });
}
export async function unseal<T>(env: KeyEnv, value: string, purpose: string): Promise<T> {
 const k = await key(env);
 try {
  const box = JSON.parse(value);
  if (box.v !== env.NOTIFICATION_KEY_VERSION) throw 0;
  const iv = bytes(box.iv); if (iv.length !== 12) throw 0;
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(`telegram:v1:${box.v}:${purpose}`) }, k, bytes(box.data));
  return JSON.parse(new TextDecoder().decode(plain));
 } catch { throw new IntegrationError("credential_unreadable"); }
}
export async function hash(value: string) {
 return b64(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}
export function nonce() { return b64(crypto.getRandomValues(new Uint8Array(32))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", ""); }
