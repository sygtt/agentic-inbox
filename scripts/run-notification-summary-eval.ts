// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { summarize, SUMMARY_MODELS, SUMMARY_TIMEOUT_MS, type SummaryAI } from "../workers/notification-delivery/summary.ts";

interface Fixture { id: string; subject: string; sender: string; body: string; checks: string[] }
const fixtures: readonly Fixture[] = JSON.parse(readFileSync(new URL("../docs/qa/issue-84/fixtures.json", import.meta.url), "utf8"));
const code = "731924";
const link = "https://example.net/reset/synthetic-only";
const substitute = (value: string) => value.replaceAll("<CODE>", code).replaceAll("<SECRET_URL>", link);
const integer = (v: unknown): number | null => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;

export async function runFixtureEvaluation(fetcher: typeof fetch, config: { account: string; token: string }) {
 if (!/^[a-f0-9]{32}$/i.test(config.account) || !config.token || /\s/.test(config.token)) throw Error("invalid_test_credentials");
 const records = [];
 for (const model of SUMMARY_MODELS) for (const f of fixtures) {
  let dispatched = false, status: "skipped" | "failed" | "timed_out" | "returned" = "skipped";
  let inputTokens = null as number | null, outputTokens = null as number | null;
  const ai: SummaryAI = {run: async (id, input) => {
   dispatched = true;
   status = "timed_out";
   const signal = AbortSignal.timeout(SUMMARY_TIMEOUT_MS);
   try {
    const resp = await fetcher(`https://api.cloudflare.com/client/v4/accounts/${config.account}/ai/run/${id}`, {
     method: "POST", redirect: "error", signal,
     headers: {Authorization: `Bearer ${config.token}`, "Content-Type": "application/json"},
     body: JSON.stringify(input),
    });
    if (!resp.ok) { await resp.body?.cancel(); status = "failed"; return; }
    const data = await resp.json();
    if (data?.success !== true || !data.result || typeof data.result !== "object") { status = "failed"; return; }
    const usage = data.result.usage ?? data.usage;
    inputTokens = integer(usage?.prompt_tokens ?? usage?.input_tokens);
    outputTokens = integer(usage?.completion_tokens ?? usage?.output_tokens);
    status = "returned";
    return data.result;
   } catch { if (!signal.aborted) status = "failed"; }
  }};
  const started = performance.now();
  const response = await summarize({
   mailboxId: "fixture@example.net", emailId: f.id, folderId: "inbox", receivedAt: null,
   subject: substitute(f.subject), sender: substitute(f.sender), plainText: substitute(f.body),
   verificationCode: code, settings: {notificationsEnabled: true, includeVerificationCodes: false, summariesEnabled: true},
  }, {ai, model});
  // Only validated output from the repository's synthetic fixtures is returned.
  records.push({fixtureId:f.id, model, synthetic:true, source:"measured", status,
   elapsedMs:dispatched ? Math.round(performance.now() - started) : null, inputTokens, outputTokens,
   response:response ?? null, checks:f.checks.map(() => null)});
 }
 return records;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
 const args = process.argv.slice(2);
 if (!args.length) console.log(JSON.stringify({status:"not_measured", fixtureCount:fixtures.length, models:SUMMARY_MODELS, maxProviderCalls:fixtures.length*SUMMARY_MODELS.length, maxOutputTokens:160, timeoutMs:SUMMARY_TIMEOUT_MS}, null, 2));
 else if (args.length !== 1 || args[0] !== "--live") {
  console.error("Use no arguments for the offline plan, or --live for authorized synthetic-only inference.");
  process.exitCode = 1;
 } else {
  try {
   const records = await runFixtureEvaluation(fetch, {
    account:process.env.CLOUDFLARE_TEST_ACCOUNT_ID ?? "", token:process.env.CLOUDFLARE_TEST_API_TOKEN ?? "",
   });
   console.log(JSON.stringify(records,null,2));
  } catch {
   console.error("Could not run evaluation. Check the scoped test account/token configuration. No details or credentials were printed.");
   process.exitCode=1;
  }
 }
}
