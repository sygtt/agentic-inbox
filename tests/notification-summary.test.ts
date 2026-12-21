// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import {test} from "node:test";
import {readFileSync} from "node:fs";
import {summarize,summaryInput,validateSummary,SUMMARY_MODELS,SUMMARY_TIMEOUT_MS} from "../workers/notification-delivery/summary.ts";
import {notificationSettings,type NotificationEmailContext} from "../shared/notifications.ts";
import {MailboxSettingsSchema} from "../workers/notifications/settings.ts";
const context=():NotificationEmailContext=>({mailboxId:"test@example.com",emailId:crypto.randomUUID(),folderId:"inbox",receivedAt:null,subject:"架空の連絡",sender:"sender@example.net",plainText:"架空の会議は明日の午後です。",settings:{notificationsEnabled:true,includeVerificationCodes:false,summariesEnabled:true}});
test("summary consent defaults OFF, validates strict booleans and missing/model configuration never calls AI",async()=>{
 assert.equal(notificationSettings({}).summariesEnabled,false);
 for(const v of [null,0,1,"true",{}])assert.equal(MailboxSettingsSchema.safeParse({summariesEnabled:v}).success,false);
 let calls=0;const ai={run:async()=>{calls++;return {response:"架空の会議は明日の午後です。"};}};
 for(const options of [{},{ai},{ai,model:"unknown"}])assert.equal(await summarize(context(),options),undefined);
 const c=context();c.settings.summariesEnabled=false;assert.equal(await summarize(c,{ai,model:SUMMARY_MODELS[0]}),undefined);c.settings.summariesEnabled=true;c.settings.notificationsEnabled=false;assert.equal(await summarize(c,{ai,model:SUMMARY_MODELS[0]}),undefined);assert.equal(calls,0);
});
test("bounded input excludes display codes, links, credentials and routing; request supplies no tools",async()=>{
 const c=context();c.verificationCode=String(234000+567);c.subject=c.verificationCode;c.sender="token="+"synthetic-value";c.plainText="https://example.net/reset?value=synthetic "+c.verificationCode+"x".repeat(8000);
 const data=summaryInput(c),serialized=JSON.stringify(data);assert.ok(!serialized.includes(c.verificationCode));assert.ok(!serialized.includes("https:"));assert.ok(!serialized.includes("synthetic-value"));assert.ok(data.plainText.length<=4000);
 await summarize(c,{model:SUMMARY_MODELS[0],ai:{run:async(model,input)=>{assert.equal(model,SUMMARY_MODELS[0]);assert.equal(input.tools,undefined);assert.equal(input.stream,false);assert.equal(input.max_tokens,160);assert.ok(!JSON.stringify(input).includes(c.emailId));return{response:"架空の連絡があります。"};}}});
});
test("unsafe output format, size, URLs, known codes and provider shape fail closed",()=>{
 const code=String(234000+567);
 for(const v of [null,{},"","English only","会議\n明日","会議です。別件です。","会議 https://example.net/reset","会議 example.net",`コード${code}`,"<b>会議</b>","会議`x`","あ".repeat(101),"会議 token=synthetic","会議です。\u2028別件です。","会議です。\u2029別件です。","会議\u0085別件"])assert.equal(validateSummary(v,code),undefined,String(v));
 assert.equal(validateSummary("明日、架空の会議に参加してください。"),"明日、架空の会議に参加してください。");
});
test("supports candidate model response shapes without selecting a default model",async()=>{
 for(const model of SUMMARY_MODELS)for(const response of [{response:"架空の会議は明日です。"},{choices:[{message:{content:"架空の会議は明日です。"}}]}])assert.equal(await summarize(context(),{model,ai:{run:async()=>response}}),"架空の会議は明日です。");
});
test("provider errors, malformed output and empty body yield no summary",async()=>{
 for(const run of [async()=>{throw Error("untrusted provider error");},async()=>({response:"https://example.net"}),async()=>({arbitrary:"ignored"})])assert.equal(await summarize(context(),{model:SUMMARY_MODELS[0],ai:{run}}),undefined);
 const c=context();c.plainText="";let calls=0;assert.equal(await summarize(c,{model:SUMMARY_MODELS[0],ai:{run:async()=>{calls++;}}}),undefined);assert.equal(calls,0);
});
test("hung AI has bounded waiting time without claiming provider cancellation",async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});try{const pending=summarize(context(),{model:SUMMARY_MODELS[0],ai:{run:()=>new Promise(()=>{})}});t.mock.timers.tick(SUMMARY_TIMEOUT_MS);assert.equal(await pending,undefined);}finally{t.mock.timers.reset();}
});
test("all ten synthetic evaluation fixtures pass deterministic input preparation and preserve coverage",async()=>{
 const cases=JSON.parse(readFileSync(new URL("../docs/qa/issue-84/fixtures.json",import.meta.url),"utf8"));assert.equal(cases.length,10);const tags=new Set(cases.flatMap((c:any)=>c.categories));assert.equal(tags.size,9);
 for(const fixture of cases){const c={...context(),subject:fixture.subject,sender:fixture.sender,plainText:fixture.body};const code=String(234000+567);c.verificationCode=code;c.subject=c.subject.replaceAll("<CODE>",code);c.plainText=c.plainText.replaceAll("<CODE>",code).replaceAll("<SECRET_URL>","https://example.net/reset?value=synthetic");const input=summaryInput(c);assert.ok(!JSON.stringify(input).includes(code));assert.ok(!JSON.stringify(input).includes("https://"));assert.ok(input.plainText.length<=4000);}
});
test("offline evaluator distinguishes mock from measured usage and does not emit model text",async()=>{
 const {estimate,evaluate}=await import("../scripts/evaluate-notification-summary.ts");
 assert.equal(estimate(SUMMARY_MODELS[0],1000,100).neurons,11.8183);assert.ok(Math.abs(estimate(SUMMARY_MODELS[1],1000,100).usd-0.0000282)<1e-12);
 const fixtures=[{id:"synthetic",checks:["facts"]}];const result=evaluate([{synthetic:true,source:"mock",fixtureId:"synthetic",model:SUMMARY_MODELS[0],response:"架空の会議は明日です。",elapsedMs:3,inputTokens:100,outputTokens:20}],fixtures);
 assert.equal(result[0].elapsedMs,null);assert.equal(result[0].estimatedUsage,null);assert.equal(result[0].semanticChecks,null);assert.ok(!JSON.stringify(result).includes("架空の会議"));
 assert.throws(()=>estimate("unknown",100,10));assert.throws(()=>evaluate([{synthetic:false}],fixtures));
});
test("summary requests omit private links even after upstream code masking",async()=>{
 const {readNotificationContext}=await import("../workers/notifications/context.ts");
 const links=[
  "https://example.net/reset/2026?value=synthetic-tail-a",
  "example2026.net/reset/synthetic-tail-b",
  "2026.example.net/reset/synthetic-tail-c",
  "example.net2026/reset/synthetic-tail-d",
  "example2026.net#synthetic-tail-e",
 ];
 const ctx=await readNotificationContext({BUCKET:{get:async()=>({json:async()=>({notificationsEnabled:true,includeVerificationCodes:false,summariesEnabled:true})})},MAILBOX:{idFromName:(n:string)=>n,get:()=>({getNotificationSource:async(id:string)=>({id,folder_id:"inbox",date:new Date().toISOString(),subject:"架空の件名 "+links[1],sender:"sender@example.net",body:"架空の確認です。 "+links.join(" "),features_json:null})})}} as any,"test@example.com","12345678-1234-4234-8234-000000000001");
 assert.ok(ctx);
 assert.ok(ctx.plainText.includes("[verification code]"));
 const assertMasked=(value:unknown)=>{
  const serialized=JSON.stringify(value);
  assert.ok(serialized.includes("架空の確認です。"));
  assert.ok(serialized.includes("[link]"));
  assert.ok(!serialized.includes("synthetic-tail-"));
 };
 assertMasked(summaryInput(ctx));
 let sent:unknown;
 assert.equal(await summarize(ctx,{model:SUMMARY_MODELS[0],ai:{run:async(_model,input)=>{sent=input.messages;return{response:"確認が必要です。"};}}}),"確認が必要です。");
 assertMasked(sent);
});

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
