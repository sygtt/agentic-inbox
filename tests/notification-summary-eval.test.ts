// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import {test} from "node:test";

test("live evaluation uses only checked-in fixtures and fixed Cloudflare API options", async () => {
 const {runFixtureEvaluation} = await import("../scripts/run-notification-summary-eval.ts");
 const requests: string[] = [];
 const mocked:typeof fetch = async (url, init) => {
  assert.ok(String(url).startsWith("https://api.cloudflare.com/client/v4/accounts/"));
  assert.equal(init?.method, "POST"); assert.equal(init?.redirect, "error");
  const input = JSON.parse(String(init?.body)); assert.equal(input.max_tokens, 160);
  assert.ok(!JSON.stringify(input).includes("synthetic-only"));
  requests.push(String(url));
  return Response.json({success:true,result:{response:"架空の確認です。",usage:{prompt_tokens:127,completion_tokens:12}}});
 };
 const records = await runFixtureEvaluation(mocked,{account:"a".repeat(32),token:"synthetic-test-token"});
 assert.equal(records.length,20); assert.equal(requests.length,18);
 assert.equal(records.filter(r=>r.status==="skipped" && r.elapsedMs===null).length,2);
 assert.equal(records.filter(r=>r.inputTokens===127 && r.outputTokens===12).length,18);
 assert.ok(!JSON.stringify(records).includes("synthetic-test-token"));
 await assert.rejects(()=>runFixtureEvaluation(mocked,{account:"invalid",token:""}), /invalid_test_credentials/);
});
