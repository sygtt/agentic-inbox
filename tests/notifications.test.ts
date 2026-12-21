// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";
import { Miniflare } from "miniflare";
import ts from "typescript";
import { notificationSettings } from "../shared/notifications.ts";
import { readNotificationContext, NOTIFICATION_TEXT_LIMIT } from "../workers/notifications/context.ts";
import { MailboxSettingsSchema, saveMailboxSettings } from "../workers/notifications/settings.ts";
import * as triage from "../workers/lib/email-triage.ts";
import { handleTriageFailure, handleTriageTriggerFailure } from "../workers/agent/triage-failure.ts";
import { archiveAutoFiledEmail } from "../workers/agent/auto-archive.ts";
import { applyMigrations, mailboxMigrations } from "../workers/durableObject/migrations.ts";
import * as folders from "../shared/folders.ts";

const mailboxId = "test@example.com";
const emailId = "12345678-1234-4234-8234-123456789abc";
const receivedAt = "2026-01-01T00:00:00.000Z";
const features = {
	category: { choice: "other", confidence: 1, probabilities: { other: 1 } },
	requiresReply: 0, requiresAction: 0.5, hasDeadline: 0, financialImpact: 0, securityRelevance: 0,
	bulkMarketing: 0, directPersonal: 0, calendarCandidate: 0,
	urgency: { score: 0, confidence: 1, probabilities: { "0": 1 } },
};

function bucket(initial: any = {}) {
	let value = initial;
	let failWrite = false;
	return {
		get: async () => value === null ? null : { json: async () => value },
		put: async (_key: string, body: string) => {
			if (failWrite) throw new Error("synthetic write failure");
			value = JSON.parse(body);
		},
		value: () => value,
		fail: () => { failWrite = true; },
	};
}

test("notification consent is strict, defaults OFF, preserves legacy settings and failed saves", async () => {
	assert.deepEqual(notificationSettings({}), { notificationsEnabled: false, includeVerificationCodes: false, summariesEnabled: false });
	for (const invalid of ["true", 1, null, [], {}]) {
		assert.equal(MailboxSettingsSchema.safeParse({ notificationsEnabled: invalid }).success, false);
		assert.equal(MailboxSettingsSchema.safeParse({ includeVerificationCodes: invalid }).success, false);
	}
	const b = bucket({ fromName: "Example", forwarding: { enabled: true, email: "archive@example.net" }, agentSystemPrompt: "Keep" });
	await saveMailboxSettings(b as any, mailboxId, { notificationsEnabled: true });
	assert.equal(b.value().agentSystemPrompt, "Keep");
	assert.equal(b.value().forwarding.enabled, true);
	const previous = b.value();
	b.fail();
	await assert.rejects(saveMailboxSettings(b as any, mailboxId, { notificationsEnabled: false }));
	assert.deepEqual(b.value(), previous);
});

// Load the actual Agent handler with only provider/runtime boundaries replaced.
function loadAgent(stub: any, analyze: () => Promise<any>) {
	const source = readFileSync(new URL("../workers/agent/index.ts", import.meta.url), "utf8");
	const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
	const module = { exports: {} as any };
	const mocks: Record<string, any> = {
		"@cloudflare/ai-chat": { AIChatAgent: class {} },
		"ai": {}, "workers-ai-provider": {}, "../lib/tools": {},
		"../lib/email-helpers": { getMailboxStub: () => stub },
		"../lib/jev-provider": { createTypeSafeJevProvider: () => ({}) },
		"../lib/email-triage": { ...triage, analyzeInboundEmail: analyze },
		"./triage-failure": { handleTriageFailure },
		"./auto-archive": { archiveAutoFiledEmail },
		"../../shared/folders": folders,
	};
	const require = createRequire(import.meta.url);
	new Function("require", "module", "exports", code)((id: string) => id in mocks ? mocks[id] : require(id), module, module.exports);
	return module.exports.EmailAgent;
}

test("actual mailbox lifecycle, Agent success/failure, duplicate triggers and private RPC in local workerd", async (t) => {
	const script = buildSync({
		stdin: { contents: `
			import {MailboxDO} from "./workers/durableObject/index.ts";
			export {NotificationService} from "./workers/notifications/rpc.ts";
			export {NotificationOps} from "./workers/notification-delivery/operations.ts";
			export {NotificationDO} from "./workers/notification-delivery/durable-object.ts";
			import {app} from "./workers/index.ts";
			export class TestMailbox extends MailboxDO {
				constructor(ctx, env) {
					super(ctx, {...env, NOTIFICATION_QUEUE: {async send(event) {
						if (await env.BUCKET.head("fixture/fail-queue")) throw new Error("synthetic queue failure");
						await env.BUCKET.put("fixture/events/" + event.emailId, JSON.stringify(event));
					}}});
				}
				async flushFixture() { await this.alarm(); }
				async faultFixture(on) {
					if (on) this.ctx.storage.sql.exec("CREATE TRIGGER fail_intent BEFORE INSERT ON notification_outbox BEGIN SELECT RAISE(ABORT, 'fixture'); END");
					else this.ctx.storage.sql.exec("DROP TRIGGER fail_intent");
				}
			}
			export default {fetch(request,env,ctx){return app.fetch(request,env,ctx)}};
		`, resolveDir: process.cwd() },
		bundle: true, write: false, format: "esm", platform: "neutral", external: ["cloudflare:*"],
	}).outputFiles[0].text;
	const mf = new Miniflare({
		name: "notification-test", modules: true, script, compatibilityDate: "2025-11-28", compatibilityFlags: ["nodejs_compat"],
		durableObjects: {
			MAILBOX: { className: "TestMailbox", useSQLite: true },
			NOTIFICATION_STATE: { className: "NotificationDO", useSQLite: true },
		},
		r2Buckets: ["BUCKET"],
		serviceBindings: {
			NOTIFICATION: { name: "notification-test", entrypoint: "NotificationService" },
			INBOX_NOTIFICATIONS: { name: "notification-test", entrypoint: "NotificationService" },
			OPS: { name: "notification-test", entrypoint: "NotificationOps" },
		},
	});
	try {
		const ns = await mf.getDurableObjectNamespace("MAILBOX");
		const stub: any = ns.get(ns.idFromName(mailboxId));
		const r2 = await mf.getR2Bucket("BUCKET");
		await r2.put(`mailboxes/${mailboxId}.json`, JSON.stringify({ notificationsEnabled: true }));
		async function observed(id: string) {
			await stub.flushFixture();
			const saved = await r2.get(`fixture/events/${id}`);
			return saved ? await saved.json() as any : null;
		}
		let selected: any = features;
		let providerFailure = false;
		const Agent = loadAgent(stub, async () => {
			if (providerFailure) throw new Error("synthetic provider failure");
			return { features: selected, model: "synthetic" };
		});
		const agent = new Agent();
		agent.env = { BUCKET: r2 };
		let counter = 0;
		async function inbound(token: string | null = "synthetic-receipt") {
			const id = `12345678-1234-4234-8234-${String(++counter).padStart(12, "0")}`;
			await stub.createEmail("inbox", { id, subject: "Example", body: "Synthetic message", sender: "sender@example.net", recipient: mailboxId, date: receivedAt }, [], token ?? undefined);
			return { mailboxId, emailId: id, receiptToken: token ?? undefined, sender: "sender@example.net", subject: "Example", threadId: id };
		}
		await t.test("persisted disposition controls four outcomes and auto-file retains archive behavior", async () => {
			for (const expected of ["action-required", "review", "auto-file"]) {
				selected = { ...features, requiresAction: expected === "action-required" ? 1 : expected === "review" ? 0.5 : 0, bulkMarketing: expected === "auto-file" ? 1 : 0, category: expected === "auto-file" ? { choice: "marketing", confidence: 1, probabilities: { marketing: 1 } } : features.category };
				const data = await inbound();
				const result = await agent.handleNewEmail(data);
				assert.equal(result.predictedDisposition, expected);
				assert.equal((await observed(data.emailId))?.disposition, expected === "auto-file" ? undefined : expected);
				assert.equal((await stub.getEmail(data.emailId)).folder_id, expected === "auto-file" ? "archive" : "inbox");
				await agent.handleNewEmail(data);
				assert.equal((await observed(data.emailId))?.disposition, expected === "auto-file" ? undefined : expected);
			}
		});
		await t.test("OFF and legacy settings do not retain an intent or affect triage", async () => {
			selected = features;
			for (const settings of [{}, { notificationsEnabled: false }]) {
				await r2.put(`mailboxes/${mailboxId}.json`, JSON.stringify(settings));
				const data = await inbound();
				assert.equal((await agent.handleNewEmail(data)).status, "triaged");
				assert.equal(await observed(data.emailId), null);
			}
			await r2.put(`mailboxes/${mailboxId}.json`, JSON.stringify({ notificationsEnabled: true }));
		});
		await t.test("manual disposition and reanalysis never publish; manual tags remain protected", async () => {
			selected = features;
			const data = await inbound();
			await stub.setEmailDisposition(data.emailId, "auto-file", "manual");
			await agent.handleNewEmail({ ...data, receiptToken: undefined });
			assert.equal(await observed(data.emailId), null);
			assert.ok((await stub.getEmailTags(data.emailId)).some((tag: any) => tag.tag === "disposition:auto-file" && tag.provenance === "manual"));
			// Legacy stored messages have no receipt and cannot publish even with a supplied token.
			const legacy = await inbound(null);
			await agent.handleNewEmail({ ...legacy, receiptToken: "wrong-receipt" });
			assert.equal(await observed(data.emailId), null);
		});
		await t.test("Agent failure and rejected/non-2xx trigger converge on one intent; missing mail never publishes", async () => {
			const data = await inbound();
			providerFailure = true;
			assert.equal((await agent.handleNewEmail(data)).status, "triage_failed");
			const marker = () => stub.markEmailTriageFailed(data.emailId, data.receiptToken, mailboxId);
			await handleTriageTriggerFailure(async () => new Response("failed", { status: 500 }), marker, () => {});
			await handleTriageTriggerFailure(async () => { throw new Error("synthetic transport failure"); }, marker, () => {});
			const failed = await observed(data.emailId);
			assert.equal(failed.type, "email.received.triage_failed");
			assert.equal(failed.disposition, null);
			await agent.handleNewEmail({ ...data, emailId });
			assert.equal(await observed(emailId), null);
			for (const trigger of [async () => new Response(null, { status: 502 }), async () => { throw new Error("synthetic rejection"); }]) {
				const fresh = await inbound();
				await handleTriageTriggerFailure(trigger, () => stub.markEmailTriageFailed(fresh.emailId, fresh.receiptToken, mailboxId), () => {});
				assert.equal((await observed(fresh.emailId)).emailId, fresh.emailId);
			}
			providerFailure = false;
		});
		await t.test("Queue failures and late rejected triggers cannot add triage:error after success", async () => {
			selected = features;
			const data = await inbound();
			await r2.put("fixture/fail-queue", "1");
			assert.equal((await agent.handleNewEmail(data)).status, "triaged");
			assert.equal(await observed(data.emailId), null);
			assert.ok((await stub.getNotificationOutboxStats()).counts.some((row: any) => row.status === "pending" && row.reason === "enqueue_failed"));
			assert.equal(await stub.markEmailTriageFailed(data.emailId, data.receiptToken, mailboxId), null);
			assert.ok(!(await stub.getEmailTags(data.emailId)).some((tag: any) => tag.tag === "triage:error"));
			await r2.delete("fixture/fail-queue");
		});
		await t.test("intent SQL failure rolls back its transaction and does not turn a persisted triage into a failure", async () => {
			const data = await inbound();
			await stub.faultFixture(true);
			try {
				assert.equal((await agent.handleNewEmail(data)).status, "triaged");
				assert.ok(await stub.getEmailTriageAnalysis(data.emailId));
				assert.equal(await observed(data.emailId), null);
			} finally { await stub.faultFixture(false); }
			await agent.handleNewEmail(data);
			assert.equal(await observed(data.emailId), null);
			assert.equal(await stub.markEmailTriageFailed(data.emailId, data.receiptToken, mailboxId), null);
		});
		await t.test("a real local DO alarm queues an event without a kick", async () => {
			const data = await inbound();
			await agent.handleNewEmail(data);
			const end = Date.now() + 6_000;
			while (!await r2.head(`fixture/events/${data.emailId}`) && Date.now() < end) {
				await new Promise(resolve => setTimeout(resolve, 75));
			}
			assert.ok(await r2.head(`fixture/events/${data.emailId}`));
		});
		await t.test("mailbox settings API rejects non-booleans and merges existing fields", async () => {
			await r2.put(`mailboxes/${mailboxId}.json`, JSON.stringify({ fromName: "Example", showSendingActions: false }));
			for (const value of ["true", 1, null]) {
				const response = await mf.dispatchFetch(`https://inbox.example/api/v1/mailboxes/${mailboxId}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ settings: { notificationsEnabled: value } }) });
				assert.equal(response.status, 400);
			}
			const response = await mf.dispatchFetch(`https://inbox.example/api/v1/mailboxes/${mailboxId}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ settings: { notificationsEnabled: true, includeVerificationCodes: false } }) });
			assert.equal(response.status, 200);
			assert.equal((await response.json() as any).settings.showSendingActions, false);
			assert.equal((await (await r2.get(`mailboxes/${mailboxId}.json`))!.json() as any).fromName, "Example");
		});
		await t.test("private named RPC denies wrong mailbox, invalid IDs and deleted mail; public fetch has no RPC route", async () => {
			const data = await inbound();
			const bindings: any = await mf.getBindings();
			const service = bindings.NOTIFICATION;
			assert.equal((await service.getEmailContext(mailboxId, data.emailId)).receivedAt, receivedAt);
			for (const [mail, id] of [["../bad", data.emailId], [mailboxId, "bad"], ["other@example.com", data.emailId], [mailboxId, emailId]]) {
				assert.equal(await service.getEmailContext(mail, id), null);
			}
			await stub.moveEmail(data.emailId, "trash");
			assert.equal((await service.getEmailContext(mailboxId, data.emailId)).folderId, "trash");
			await stub.deleteEmail(data.emailId);
			assert.equal(await service.getEmailContext(mailboxId, data.emailId), null);
			assert.equal((await mf.dispatchFetch("https://inbox.example/getEmailContext")).status, 404);
		});
		await t.test("operator entrypoint works only as private RPC and requires explicit one-event confirmation", async () => {
			const ops = (await mf.getBindings() as any).OPS;
			const report = await ops.stats(mailboxId);
			assert.equal(report.credentialState, "unpaired");
			assert.ok(Array.isArray(report.outbox.counts));
			assert.ok(Array.isArray(report.delivery.counts));
			assert.equal((await ops.stats("other@example.com")).outbox, null);
			assert.equal((await ops.replayOne(mailboxId, emailId, "")).status, "confirmation_required");
			assert.equal((await ops.replayOne(mailboxId, "wrong-id", "replay-one-notification")).status, "ineligible");
			assert.equal((await mf.dispatchFetch("https://inbox.example/replayOne")).status, 404);
		});
	} finally { await mf.dispose(); }
});

test("RPC masks all fields before truncation for OTP OFF and ON, exposing only a validated display code", async () => {
	// Synthetic digits generated at runtime; no real verification codes or mail are used.
	const code = String(100000 + 23456);
	const email: any = { id: emailId, folder_id: "inbox", date: receivedAt, subject: `Verification ${code}`, sender: `${code}@example.net`, body: `<p>Code ${code}</p>${"x".repeat(5000)} ${code}`, features_json: JSON.stringify({ verificationCodeCandidateId: "candidate_1", verificationCodeCandidateValue: code }) };
	for (const enabled of [false, true]) for (const include of [false, true]) {
		const env: any = { BUCKET: bucket({ notificationsEnabled: enabled, includeVerificationCodes: include }), MAILBOX: { idFromName: (id: string) => id, get: (id: string) => { assert.equal(id, mailboxId); return { getNotificationSource: async () => email }; } } };
		const context = await readNotificationContext(env, mailboxId, emailId);
		assert.ok(context);
		assert.equal(context.verificationCode, enabled && include ? code : undefined);
		for (const value of [context.subject, context.sender, context.plainText]) assert.ok(!value.includes(code));
		assert.ok(context.plainText.length <= NOTIFICATION_TEXT_LIMIT);
		assert.ok(!context.plainText.includes("<p>"));
		email.features_json = JSON.stringify({ verificationCodeCandidateId: "candidate_1", verificationCodeCandidateValue: "not-a-code" });
		assert.equal((await readNotificationContext(env, mailboxId, emailId))?.verificationCode, undefined);
		email.features_json = JSON.stringify({ verificationCodeCandidateId: "candidate_1", verificationCodeCandidateValue: code });
	}
});


test("RPC masks entity-encoded codes in subjects, senders and plain-text bodies", async () => {
	const code = String(200000 + 34567);
	for (const radix of [10, 16]) {
		const encoded = [...code].map((digit) => `&#${radix === 16 ? "x" : ""}${digit.charCodeAt(0).toString(radix)};`).join("");
		const email: any = { id: emailId, folder_id: "inbox", date: receivedAt, subject: `Verification ${encoded}`, sender: `${encoded}@example.net`, body: `Code ${encoded}`, features_json: JSON.stringify({ verificationCodeCandidateId: "candidate_1", verificationCodeCandidateValue: code }) };
		for (const include of [false, true]) {
			const env: any = { BUCKET: bucket({ notificationsEnabled: true, includeVerificationCodes: include }), MAILBOX: { idFromName: (id: string) => id, get: () => ({ getNotificationSource: async () => email }) } };
			const context = await readNotificationContext(env, mailboxId, emailId);
			assert.ok(context);
			assert.equal(context.verificationCode, include ? code : undefined);
			for (const value of [context.subject, context.sender, context.plainText]) {
				assert.ok(value.includes("[verification code]"));
				assert.ok(!value.includes(encoded));
				assert.ok(!value.includes(code));
			}
		}
	}
});

test("RPC preserves HTML text filtering and masks double-encoded and split-inline code candidates", async () => {
	const code = String(200000 + 34567);
	const encoded = [...code].map((digit) => `&amp;#${digit.charCodeAt(0)};`).join("");
	const email: any = { id: emailId, folder_id: "inbox", date: receivedAt, subject: "Verification", sender: "sender@example.net", body: `<head><title>Hidden title</title></head><template>Hidden template</template><script>Hidden script</script ><p title="1 > 0">Code ${encoded}</p>`, features_json: JSON.stringify({ verificationCodeCandidateId: "candidate_1", verificationCodeCandidateValue: code }) };
	for (const body of [email.body, `<p>Code <span>${code.slice(0, 3)}</span><span>${code.slice(3)}</span></p>`]) {
		email.body = body;
		assert.equal(triage.buildInboundTriageState(email).email.verificationCodeCandidates[0]?.value, code);
		for (const include of [false, true]) {
			const env: any = { BUCKET: bucket({ notificationsEnabled: true, includeVerificationCodes: include }), MAILBOX: { idFromName: (id: string) => id, get: () => ({ getNotificationSource: async () => email }) } };
			const context = await readNotificationContext(env, mailboxId, emailId);
			assert.ok(context);
			assert.equal(context.verificationCode, include ? code : undefined);
			assert.equal(context.plainText, "Code [verification code]");
		}
	}
});

test("additive migration preserves old mail without backfilling receipt eligibility", () => {
	const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
	const database = new DatabaseSync(":memory:");
	const sql = { exec(query: string, ...params: any[]) {
		if (/^select/i.test(query.trim())) return database.prepare(query).all(...params);
		if (params.length) database.prepare(query).run(...params); else database.exec(query);
		return [];
	} };
	try {
		applyMigrations(sql as any, mailboxMigrations.slice(0, -1));
		database.prepare("INSERT INTO emails (id, folder_id, subject) VALUES (?, ?, ?)").run(emailId, "inbox", "Existing mail");
		applyMigrations(sql as any, mailboxMigrations);
		applyMigrations(sql as any, mailboxMigrations);
		assert.equal(database.prepare("SELECT subject FROM emails WHERE id = ?").get(emailId).subject, "Existing mail");
		assert.equal(database.prepare("SELECT count(*) AS n FROM inbound_notification_receipts").get().n, 0);
		assert.equal(database.prepare("SELECT count(*) AS n FROM notification_outbox").get().n, 0);
	} finally { database.close(); }
});

test("Settings renders notification consent for narrow/wide layout, disables OTP while OFF and retains saved data on failure", async () => {
	const require = createRequire(import.meta.url);
	const React = require("react");
	const { renderToStaticMarkup } = require("react-dom/server");
	let states: any[] = [], cursor = 0, effects: (() => void)[] = [];
	const saved = { id: mailboxId, name: "Example", email: mailboxId, settings: { fromName: "Example", agentSystemPrompt: "Keep", showSendingActions: false } };
	let mailbox: any = saved, isError = false, failing = false, writes: any[] = [], toasts: any[] = [];
	const mocks: Record<string, any> = {
		"react": { ...React, useState: (value: any) => { const i = cursor++; if (!(i in states)) states[i] = value; return [states[i], (next: any) => { states[i] = next; }]; }, useEffect: (callback: () => void) => { effects.push(callback); } },
		"react-router": { useParams: () => ({ mailboxId }), Link: ({ children, to }: any) => React.createElement("a", { href: to }, children) },
		"@phosphor-icons/react": { RobotIcon: () => null, ArrowCounterClockwiseIcon: () => null },
		"@cloudflare/kumo": {
			Checkbox: ({ label, ...props }: any) => React.createElement("label", null, label, React.createElement("input", { type: "checkbox", checked: props.checked, disabled: props.disabled, readOnly: true })),
			Button: ({ children, loading, variant, ...props }: any) => React.createElement("button", props, children),
			Input: ({ label, ...props }: any) => React.createElement("label", null, label, React.createElement("input", { ...props, readOnly: true })),
			Badge: ({ children }: any) => React.createElement("span", null, children), Loader: () => React.createElement("span", null, "Loading"),
			useKumoToastManager: () => ({ add: (value: any) => toasts.push(value) }),
		},
		"~/queries/mailboxes": { useMailbox: () => ({ data: mailbox, isError, refetch() {} }), useUpdateMailbox: () => ({ mutateAsync: async (value: any) => { if (failing) throw new Error("synthetic save failure"); writes.push(value); } }) },
	};
	const code = ts.transpileModule(readFileSync(new URL("../app/routes/settings.tsx", import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
	const module = { exports: {} as any };
	new Function("require", "module", "exports", code)((id: string) => id in mocks ? mocks[id] : require(id), module, module.exports);
	const render = () => { cursor = 0; effects = []; return module.exports.default(); };
	function find(tree: any, predicate: (element: any) => boolean): any {
		if (!tree || typeof tree !== "object") return undefined;
		if (predicate(tree)) return tree;
		for (const child of React.Children.toArray(tree.props?.children)) { const result = find(child, predicate); if (result) return result; }
	}
	mailbox = undefined;
	assert.match(renderToStaticMarkup(render()), /Loading/);
	isError = true;
	assert.match(renderToStaticMarkup(render()), /Could not load settings/);
	mailbox = saved; isError = false;
	render(); effects.forEach((effect) => effect());
	let tree = render();
	assert.match(tree.props.className, /px-4.*md:px-8/);
	const checkbox = (label: string) => find(tree, (e) => e.props?.label === label);
	assert.equal(checkbox("Enable notifications").props.checked, false);
	assert.equal(checkbox("Include verification codes").props.checked, false);
	assert.equal(checkbox("Include verification codes").props.disabled, true);
	assert.equal(checkbox("Include Japanese AI summary").props.checked, false);
	assert.equal(checkbox("Include Japanese AI summary").props.disabled, true);
	checkbox("Enable notifications").props.onCheckedChange(true);
	tree = render();
	assert.equal(checkbox("Include verification codes").props.disabled, false);
	checkbox("Include verification codes").props.onCheckedChange(true);
	checkbox("Include Japanese AI summary").props.onCheckedChange(true);
	tree = render();
	const save = () => find(tree, (e) => e.props?.children === "Save Changes").props.onClick();
	failing = true;
	await save();
	assert.equal(writes.length, 0);
	assert.equal(saved.settings.agentSystemPrompt, "Keep");
	assert.equal((saved.settings as any).notificationsEnabled, undefined);
	assert.equal(toasts.at(-1).title, "Failed to save settings");
	failing = false;
	tree = render();
	await save();
	assert.equal(writes[0].settings.notificationsEnabled, true);
	assert.equal(writes[0].settings.includeVerificationCodes, true);
	assert.equal(writes[0].settings.summariesEnabled, true);
	assert.equal(writes[0].settings.showSendingActions, false);
	assert.equal(writes[0].settings.agentSystemPrompt, "Keep");
	find(tree, (e) => e.props?.children === "Reset to default").props.onClick();
	tree = render();
	await save();
	const serialized = JSON.parse(JSON.stringify(writes.at(-1).settings));
	const b = bucket(saved.settings);
	await saveMailboxSettings(b as any, mailboxId, serialized);
	assert.equal(b.value().agentSystemPrompt, "");
	assert.equal(b.value().notificationsEnabled, true);
	assert.equal(b.value().showSendingActions, false);
});
