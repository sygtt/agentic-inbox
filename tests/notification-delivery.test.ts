// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { buildSync } from "esbuild";
import { Miniflare } from "miniflare";
import { DeliveryLedger } from "../workers/notification-delivery/ledger.ts";
import { deliverEvent, consumeBatch } from "../workers/notification-delivery/consumer.ts";
import { EventSchema, LEASE_MS, MAX_ATTEMPTS, MAX_EVENT_AGE_MS, DELIVERY_RETENTION_MS } from "../workers/notification-delivery/contracts.ts";
import { emailLink, telegramMessage, OTP_TTL_MS } from "../workers/notification-delivery/message.ts";
import { sendTelegram, TELEGRAM_TIMEOUT_MS } from "../workers/notification-delivery/telegram.ts";
import { resolvedEmailPath } from "../shared/email-link.ts";

const mailboxId = "test@example.com", emailId = "12345678-1234-4234-8234-123456789abc";
const start = Date.parse("2026-01-01T00:00:00Z");
const event = { schemaVersion: 1, eventId: JSON.stringify(["inbound-v1", mailboxId, emailId]), mailboxId, emailId, type: "email.received.triaged", disposition: "review", occurredAt: new Date(start).toISOString() } as const;
const origin = "https://inbox.example.com";
function integration() {
	// Only runtime-generated synthetic values; never use a real account or credential.
	return { generation: "generation-1", activatedAt: new Date(start - 1).toISOString(), botToken: `${100 + 23}:${"synthetic".repeat(4)}`, chatId: String(100 + 1), chatType: "private" as const };
}
function context() { return { mailboxId, emailId, folderId: "inbox", settings: { notificationsEnabled: true, includeVerificationCodes: false }, receivedAt: new Date(start).toISOString(), subject: "Synthetic notice", sender: "sender@example.net", plainText: "Synthetic text" }; }
function setup() {
	const db = new DatabaseSync(":memory:");
	const sql: any = { exec(query: string, ...params: any[]) { const statement = db.prepare(query); return statement.columns().length ? statement.all(...params) : (statement.run(...params), []); } };
	const ledger = new DeliveryLedger(sql);
	let clock = start + 100, active: any = integration(), mail: any = context(), calls = 0;
	const requests: any[] = [];
	const store: any = {
		claim: async (...v: any[]) => (ledger.claim as any)(...v), bindGeneration: async (...v: any[]) => (ledger.bindGeneration as any)(...v),
		finish: async (...v: any[]) => (ledger.finish as any)(...v), getIntegration: async () => active,
	};
	const inbox = { getEmailContext: async () => { calls++; return mail; } };
	const fetcher: typeof fetch = async (url, options) => {
		requests.push({ url, options, body: JSON.parse(options!.body as string) });
		return Response.json({ ok: true, result: { message_id: 1, chat: { id: Number(active.chatId), type: "private" } } });
	};
	return { db, ledger, store, inbox, fetcher, requests, now: () => clock, advance: (ms: number) => { clock += ms; }, mail: (v: any) => { mail = v; }, active: (v: any) => { active = v; }, calls: () => calls, row: () => db.prepare("SELECT * FROM notification_deliveries WHERE event_id = ?").get(event.eventId), run: (raw: unknown = event, fetchImpl = fetcher) => deliverEvent(raw, store, inbox, origin, { now: () => clock, fetcher: fetchImpl }) };
}

test("strict versioned Queue contract rejects unknown shape, mismatched identity and impossible outcome", () => {
	for (const invalid of [{ ...event, schemaVersion: 2 }, { ...event, extra: "content" }, { ...event, eventId: "wrong" }, { ...event, disposition: null }, { ...event, type: "email.received.triage_failed" }, { ...event, mailboxId: "../bad" }]) assert.equal(EventSchema.safeParse(invalid).success, false);
	assert.equal(EventSchema.safeParse(event).success, true);
});

test("normal and failure notifications use masked fields, plain text, bounded payload and trusted ID links", async () => {
	for (const raw of [event, { ...event, type: "email.received.triage_failed", disposition: null }]) {
		const h = setup();
		try {
			assert.deepEqual(await h.run(raw), { action: "ack" });
			assert.equal(h.calls(), 2);
			assert.equal(h.row()!.status, "delivered");
			assert.equal(h.requests.length, 1);
			const body = h.requests[0].body;
			assert.match(body.text, raw.type.endsWith("triage_failed") ? /分類失敗/ : /要確認/);
			assert.equal(body.parse_mode, undefined);
			assert.equal(body.link_preview_options.is_disabled, true);
			assert.match(body.text, /https:\/\/inbox.example.com\/mailbox\/test%40example.com\/email\//);
			assert.ok(!body.text.includes("Synthetic text"));
			assert.equal(await h.run(raw).then(r => r.action), "ack");
			assert.equal(h.requests.length, 1);
		} finally { h.db.close(); }
	}
});

test("ordinary Telegram notifications redact context-masked links and retain sender address", () => {
 const mail = { ...context(), subject: "架空の通知 example[verification code].net/reset/synthetic-tail" };
 const {text} = telegramMessage(event, mail, origin, start);
 assert.ok(text.includes("件名: 架空の通知 [link]"));
 assert.ok(text.includes("差出人: sender@example.net"));
 assert.ok(text.includes(emailLink(origin, mailboxId, emailId)));
 assert.ok(!text.includes("synthetic-tail"));
});

test("OTP display/copy is consented, selected, fresh and never available on classification failure", () => {
	const code = String(700000 + 65432);
	const c: any = { ...context(), verificationCode: code };
	for (const consent of [false, true]) for (const age of [0, OTP_TTL_MS - 1, OTP_TTL_MS, -1]) for (const failed of [false, true]) {
		c.settings.includeVerificationCodes = consent;
		const body = telegramMessage(failed ? { ...event, type: "email.received.triage_failed", disposition: null } : event, c, origin, start + age);
		const visible = consent && age >= 0 && age < OTP_TTL_MS && !failed;
		assert.equal(body.text.includes(code), visible);
		assert.equal(body.reply_markup?.inline_keyboard[0][0].copy_text.text, visible ? code : undefined);
	}
	c.subject = `A https://example.net/reset?synthetic=1\n${"x".repeat(5000)}`;
	const body = telegramMessage(event, c, origin, start);
	assert.ok(!body.text.includes("reset?"));
	assert.ok(body.text.length < 4096);
	for (const bad of ["http://inbox.example.com", "https://bad@example.com", "https://inbox.example.com/path", "https://inbox.example.com?x=1"]) assert.throws(() => emailLink(bad, mailboxId, emailId));
});

test("OFF, deletion, Trash, missing integration and old activation skip without sends", async () => {
	for (const change of [
		(h: any) => h.mail(null),
		(h: any) => h.mail({ ...context(), settings: { notificationsEnabled: false, includeVerificationCodes: false } }),
		(h: any) => h.mail({ ...context(), folderId: "trash" }),
		(h: any) => h.active(null),
		(h: any) => h.active({ ...integration(), activatedAt: new Date(start + 1).toISOString() }),
	]) {
		const h = setup(); try { change(h); assert.equal((await h.run()).action, "ack"); assert.equal(h.row()!.status, "skipped"); assert.equal(h.requests.length, 0); } finally { h.db.close(); }
	}
});

test("last-moment OFF, deletion, generation change and OTP expiry are rechecked", async () => {
	for (const change of ["off", "deleted", "generation", "otp"]) {
		const h = setup(); let reads = 0;
		if (change === "otp") h.advance(OTP_TTL_MS - 200);
		const code = String(700000 + 12345);
		h.inbox.getEmailContext = async () => {
			if (++reads === 2) {
				if (change === "off") return { ...context(), settings: { notificationsEnabled: false, includeVerificationCodes: false } };
				if (change === "deleted") return null as any;
				if (change === "generation") h.active({ ...integration(), generation: "generation-2" });
				if (change === "otp") h.advance(200);
			}
			return { ...context(), settings: { notificationsEnabled: true, includeVerificationCodes: true }, verificationCode: code };
		};
		try {
			await h.run();
			assert.equal(h.requests.length, change === "otp" ? 1 : 0);
			assert.ok(!JSON.stringify(h.requests).includes(code));
		} finally { h.db.close(); }
	}
});

test("atomic claim, duplicate suppression, lease recovery and stale writes", async () => {
	const h = setup(); try {
		const claims = await Promise.all(Array.from({ length: 10 }, () => h.store.claim(event.eventId, h.now())));
		assert.equal(claims.filter(c => c.state === "claimed").length, 1);
		const first = claims.find(c => c.state === "claimed").claim;
		h.advance(LEASE_MS);
		const recovered = await h.store.claim(event.eventId, h.now());
		assert.equal(recovered.state, "claimed"); assert.notEqual(recovered.claim.owner, first.owner);
		assert.equal(await h.store.finish(event.eventId, first.owner, "delivered", null, h.now()), false);
		assert.equal(await h.store.bindGeneration(event.eventId, first.owner, "generation-1", h.now()), false);
		assert.equal(await h.store.finish(event.eventId, recovered.claim.owner, "delivered", null, h.now()), true);
		assert.equal((await h.store.claim(event.eventId, h.now())).state, "terminal");
	} finally { h.db.close(); }
});

test("concurrent consumers send once and retry respects stored rate-limit timing", async () => {
	const h = setup(); try {
		const results = await Promise.all([h.run(), h.run(), h.run()]);
		assert.equal(h.requests.length, 1);
		assert.equal(results.filter(r => r.action === "ack").length, 1);
	} finally { h.db.close(); }
	const h2 = setup(); try {
		const limited: typeof fetch = async () => Response.json({ ok: false, parameters: { retry_after: 120 } }, { status: 429 });
		assert.deepEqual(await h2.run(event, limited), { action: "retry", delaySeconds: 120 });
		assert.equal((await h2.run()).action, "retry"); assert.equal(h2.requests.length, 0);
		h2.advance(120_000);
		assert.equal((await h2.run()).action, "ack");
	} finally { h2.db.close(); }
});

test("temporary 5xx retry is bounded, terminal failures never send again, unknown schema goes to DLQ", async () => {
	const h = setup(); let sends = 0;
	try {
		const unavailable: typeof fetch = async () => { sends++; return new Response(null, { status: 503 }); };
		for (let i = 0; i < MAX_ATTEMPTS; i++) { assert.equal((await h.run(event, unavailable)).action, "retry"); h.advance(1_000_000); }
		assert.equal(h.row()!.status, "failed");
		assert.equal((await h.run(event, unavailable)).action, "retry"); assert.equal(sends, MAX_ATTEMPTS);
		assert.equal((await h.run({ ...event, schemaVersion: 9 })).action, "retry");
	} finally { h.db.close(); }
	const h2 = setup(); try {
		const forbidden: typeof fetch = async () => Response.json({ ok: false, description: "untrusted detail" }, { status: 403 });
		assert.equal((await h2.run(event, forbidden)).action, "retry"); assert.equal(h2.row()!.failure_reason, "telegram_rejected");
		await h2.run(); assert.equal(h2.requests.length, 0);
	} finally { h2.db.close(); }
});

test("provider failures and context errors fail closed without persisting content or credentials", async () => {
	const h = setup(); try {
		h.store.getIntegration = async () => { throw new Error("untrusted detail"); };
		assert.equal((await h.run()).action, "retry");
		assert.equal(h.row()!.failure_reason, "credential_unavailable");
		assert.ok(!JSON.stringify(h.row()).includes("untrusted detail"));
		const columns = h.db.prepare("PRAGMA table_info(notification_deliveries)").all().map(r => r.name);
		assert.deepEqual(columns, ["event_id", "status", "attempts", "owner", "lease_until", "generation", "updated_at", "delivered_at", "failure_reason"]);
	} finally { h.db.close(); }
});

test("cleanup retains 30 days and expired Queue/DLQ events cannot become sends after tombstone removal", async () => {
	const h = setup(); try {
		await h.run();
		h.advance(DELIVERY_RETENTION_MS - 1); h.ledger.cleanup(h.now()); assert.ok(h.row());
		h.advance(2); h.ledger.cleanup(h.now()); assert.equal(h.row(), undefined);
		await h.run(); assert.equal(h.requests.length, 1); assert.equal(h.row(), undefined);
		assert.ok(DELIVERY_RETENTION_MS > MAX_EVENT_AGE_MS);
	} finally { h.db.close(); }
});

test("Telegram response validation, bounded errors and timeout never expose response details", async (t) => {
	const cred = integration(), message = telegramMessage(event, context(), origin, start);
	for (const [status, body, reason] of [[401, { ok: false }, "telegram_rejected"], [200, { ok: false, error_code: 429, parameters: { retry_after: 12 } }, "telegram_rate_limited"], [200, { ok: true }, "invalid_response"], [500, {}, "telegram_unavailable"]] as const) {
		const result = await sendTelegram(cred, message, async () => Response.json(body, { status }));
		assert.equal(result.ok, false); if (!result.ok) assert.equal(result.reason, reason);
	}
	assert.equal((await sendTelegram(cred, message, async () => new Response("x".repeat(40_000)))).ok, false);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	try {
		const pending = sendTelegram(cred, message, async (_url, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("synthetic abort")))));
		t.mock.timers.tick(TELEGRAM_TIMEOUT_MS);
		assert.deepEqual(await pending, { ok: false, retry: true, reason: "telegram_timeout" });
	} finally { t.mock.timers.reset(); }
});

test("ID-only link resolves the current folder after moves and keeps mailbox/email encoded", () => {
	assert.equal(resolvedEmailPath(mailboxId, { id: emailId, folder_id: "archive" }), `/mailbox/test%40example.com/emails/archive?email=${emailId}`);
	assert.equal(resolvedEmailPath(mailboxId, { id: emailId, folder_id: "custom / folder" }), `/mailbox/test%40example.com/emails/custom%20%2F%20folder?email=${emailId}`);
});

test("actual SQLite NotificationDO atomically arbitrates concurrent RPC claims and survives stub recreation", async () => {
	const script = buildSync({ stdin: { contents: 'export {NotificationDO} from "./workers/notification-delivery/durable-object.ts"; export default {fetch(){return new Response("Not found",{status:404})}};', resolveDir: process.cwd() }, bundle: true, write: false, format: "esm", platform: "neutral", external: ["cloudflare:*" ] }).outputFiles[0].text;
	const mf = new Miniflare({ name: "notification-ledger-test", modules: true, script, compatibilityDate: "2025-11-28", durableObjects: { STATE: { className: "NotificationDO", useSQLite: true } } });
	try {
		const ns = await mf.getDurableObjectNamespace("STATE"), id = ns.idFromName("telegram");
		const stub: any = ns.get(id);
		assert.equal(await stub.getIntegration(), null);
		assert.equal((await stub.manageIntegration("a".repeat(43), {action:"status"})).status.version, 0);
		assert.equal((await stub.manageIntegration("a".repeat(43), {action:"begin",token:String(10000+123)+":"+"synthetic".repeat(4),version:0})).error, "key_unavailable");
		const claims = await Promise.all(Array.from({ length: 12 }, () => stub.claim(event.eventId, start)));
		assert.equal(claims.filter(c => c.state === "claimed").length, 1);
		const owner = claims.find(c => c.state === "claimed").claim.owner;
		assert.equal(await stub.bindGeneration(event.eventId, owner, "generation-1", start), true);
		assert.equal(await stub.finish(event.eventId, owner, "delivered", null, start), true);
		assert.equal((await (ns.get(id) as any).claim(event.eventId, start)).state, "terminal");
		assert.equal((await mf.dispatchFetch("https://notification.example/getIntegration")).status, 404);
	} finally { await mf.dispose(); }
});


test("batch uses individual ack/retry and never retries a delivered sibling on later failure", async () => {
	const h = setup(), decisions: any[] = [];
	const make = (body: unknown, id: string) => ({ body, id, ack: () => decisions.push([id, "ack"]), retry: (value: any) => decisions.push([id, "retry", value.delaySeconds]) });
	try {
		await consumeBatch([make(event, "valid"), make({ ...event, schemaVersion: 2 }, "unknown"), make(event, "duplicate")], h.store, h.inbox, origin, { now: h.now, fetcher: h.fetcher });
		assert.deepEqual(decisions, [["valid", "ack"], ["unknown", "retry", 60], ["duplicate", "ack"]]);
		assert.equal(h.requests.length, 1);
	} finally { h.db.close(); }
});

test("retry cannot change destination generation and expired lease cannot authorize a send", async () => {
	const h = setup();
	try {
		await h.run(event, async () => new Response(null, { status: 503 }));
		h.advance(60_000); h.active({ ...integration(), generation: "generation-2" });
		assert.equal((await h.run()).action, "ack"); assert.equal(h.row()!.status, "skipped"); assert.equal(h.requests.length, 0);
	} finally { h.db.close(); }
	const h2 = setup(); let reads = 0;
	try {
		h2.inbox.getEmailContext = async () => { if (++reads === 2) h2.advance(LEASE_MS); return context(); };
		assert.equal((await h2.run()).action, "retry"); assert.equal(h2.requests.length, 0);
	} finally { h2.db.close(); }
});

test("stable-ID route waits for a fresh folder read and renders loading/deleted states", async () => {
	const { createRequire } = await import("node:module"), { readFileSync } = await import("node:fs");
	const require = createRequire(import.meta.url), ts = require("typescript"), React = require("react");
	const { renderToStaticMarkup } = require("react-dom/server");
	const navigation: any[] = [], effects: any[] = [], selections: string[] = [];
	let query: any = { isFetching: true }, config: any;
	const mocks: Record<string, any> = {
		"react": { ...React, useEffect: (effect: any) => effects.push(effect) },
		"react-router": { useParams: () => ({ mailboxId, emailId }), useNavigate: () => (...v: any[]) => navigation.push(v), Link: ({ to, children }: any) => React.createElement("a", { href: to }, children) },
		"@tanstack/react-query": { useQuery: (options: any) => { config = options; return query; } },
		"~/services/api": { default: { getEmail: async () => ({ id: emailId, folder_id: "archive" }) } },
		"../../shared/email-link": { resolvedEmailPath },
		"~/hooks/useUIStore": { useUIStore: (selector: any) => selector({ selectEmail: (id: string) => selections.push(id) }) },
	};
	const code = ts.transpileModule(readFileSync(new URL("../app/routes/email-redirect.tsx", import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
	const module = { exports: {} as any };
	new Function("require", "module", "exports", code)((id: string) => id in mocks ? mocks[id] : require(id), module, module.exports);
	const render = () => { effects.length = 0; const html = renderToStaticMarkup(module.exports.default()); effects.forEach(e => e()); return html; };
	assert.match(render(), /Opening email/);
	assert.equal(config.staleTime, 0); assert.equal(config.refetchOnMount, "always");
	query = { data: { id: emailId, folder_id: "inbox" }, isFetching: true };
	render(); assert.equal(navigation.length, 0);
	query = { data: await config.queryFn(), isFetching: false };
	render(); assert.deepEqual(navigation[0], [resolvedEmailPath(mailboxId, query.data), { replace: true }]);
	assert.deepEqual(selections, [emailId]);
	query = { isError: true, isFetching: false };
	assert.match(render(), /Could not open this email/);
});

test("summary success and failure preserve deterministic destination, warning, OTP and delivery fallback",async()=>{
 for(const bad of [false,true]){const h=setup();try{const c={...context(),settings:{...context().settings,summariesEnabled:true}};h.mail(c);let calls=0;
 const outcome=await deliverEvent({...event,type:"email.received.triage_failed",disposition:null},h.store,h.inbox,origin,{now:h.now,fetcher:h.fetcher,summary:{model:"@cf/google/gemma-4-26b-a4b-it",ai:{run:async()=>{calls++;if(bad)throw Error("synthetic");return{response:"架空の会議は明日です。"};}}}});
 assert.equal(outcome.action,"ack");assert.equal(calls,1);assert.equal(h.requests.length,1);assert.match(h.requests[0].body.text,/分類失敗/);assert.equal(h.requests[0].body.text.includes("要約:"),!bad);assert.equal(h.requests[0].body.chat_id,integration().chatId);assert.equal(h.row()!.status,"delivered");
 }finally{h.db.close();}}
});
test("summary delay cannot bypass latest consent, generation, ownership or OTP expiry",async()=>{
 for(const change of ["off","summary-off","generation","lease","otp","content"]){const h=setup();try{const code=String(234000+567);const c={...context(),verificationCode:code,settings:{notificationsEnabled:true,includeVerificationCodes:true,summariesEnabled:true}};h.mail(c);if(change==="otp")h.advance(OTP_TTL_MS-1000);
 const result=await deliverEvent(event,h.store,h.inbox,origin,{now:h.now,fetcher:h.fetcher,summary:{model:"@cf/google/gemma-4-26b-a4b-it",ai:{run:async()=>{
 if(change==="off")h.mail({...c,settings:{...c.settings,notificationsEnabled:false}});
 if(change==="summary-off")h.mail({...c,settings:{...c.settings,summariesEnabled:false}});
 if(change==="generation")h.active({...integration(),generation:"generation-2"});
 if(change==="lease")h.advance(LEASE_MS);
 if(change==="otp")h.advance(1000);
 if(change==="content")h.mail({...c,plainText:"更新した架空本文"});
 return {response:"架空の会議は明日です。"};}}}});
 if(["off","generation","lease"].includes(change)){assert.equal(h.requests.length,0);}else{assert.equal(result.action,"ack");assert.equal(h.requests.length,1);if(change==="otp"){assert.ok(!h.requests[0].body.text.includes(`認証コード: ${code}`));assert.equal(h.requests[0].body.reply_markup,undefined);}else assert.ok(!h.requests[0].body.text.includes("要約:"));}
 }finally{h.db.close();}}
});
