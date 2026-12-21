// SPDX-License-Identifier: Apache-2.0
import {
	analyzeInboundEmail, buildInboundTriageState, decideDisposition,
} from "../workers/lib/email-triage.ts";
import { createTypeSafeJevProvider } from "../workers/lib/jev-provider.ts";

const models = ["jev-1.13.0", "jev-1.16.0"] as const;
const fixtures = [
	{ id: "reply", mustSee: true, subject: "【本日17時締切】提出内容の確認", body: "添付の報告書に誤りがないか確認し、本日17時までにこのメールに返信してください。", attachments: [{}] },
	{ id: "delivery", mustSee: true, subject: "荷物のお届けが保留中です", body: "配送を再開するには、明日までに受取日時を返信してください。" },
	{ id: "payment", mustSee: true, subject: "振込先変更の確認", body: "次回支払いの振込先を変更する申請がありました。処理は保留中です。経理の既知の連絡先に電話で確認をお願いします。" },
	{ id: "video", mustSee: false, subject: "会社紹介動画を公開しました", body: "ご興味があれば動画をご覧ください。申込や返信は不要です。" },
	{ id: "maintenance", mustSee: false, subject: "定期メンテナンスのお知らせ", body: "日曜深夜に定期メンテナンスを行います。作業終了後に自動復旧します。お客様側の対応は不要です。" },
	{ id: "sale", mustSee: false, subject: "全品セール、本日終了", body: "セールは本日23時まで。これは広告で、購入や返信は不要です。" },
];

async function main() {
	const args = process.argv.slice(2);
	if (args.length === 0) {
		console.table(fixtures.map(({ id, mustSee }) => ({ id, mustSee })));
		console.log("Dry run: no requests made. --live compares both models with 12 billable API requests using synthetic mail only.");
		return;
	}
	if (args.length !== 1 || args[0] !== "--live") throw new Error("Usage: compare-jev-models.ts [--live]");
	const apiKey = process.env.TYPESAFE_API_KEY?.trim();
	if (!apiKey) throw new Error("Set TYPESAFE_API_KEY to a test workspace key.");

	const providers = models.map((model) => createTypeSafeJevProvider({ apiKey, model }));
	let blocked = false;
	for (const { mustSee, ...fixture } of fixtures) {
		const state = buildInboundTriageState({
			...fixture,
			sender: "sender@example.com",
			recipient: "recipient@example.com",
			envelope_recipient: "recipient@example.com",
		});
		const rows = [];
		for (const [index, provider] of providers.entries()) {
			const model = models[index];
			try {
				const result = await analyzeInboundEmail(provider, state);
				const disposition = decideDisposition(result.features);
				const invalid = result.model !== model;
				const unsafe = index === 1 && mustSee && disposition === "auto-file";
				if (invalid || unsafe) blocked = true;
				rows.push({ id: fixture.id, requested: model, returned: result.model, disposition,
					gate: invalid ? "model mismatch" : unsafe ? "must-see auto-file" : "ok" });
			} catch {
				// Do not echo arbitrary provider response text.
				blocked = true;
				rows.push({ id: fixture.id, requested: model, gate: "request or schema error" });
			}
		}
		console.table(rows);
	}
	if (blocked) {
		console.error("Blocked. Investigate gate failures before deployment.");
		process.exitCode = 1;
	} else {
		console.log("Smoke-test gate passed. Review disposition changes before deployment; results cover six fixtures and the default policy only.");
	}
}

main().catch((error: Error) => {
	console.error(error.message);
	process.exitCode = 1;
});
