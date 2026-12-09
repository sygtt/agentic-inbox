// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { IntegrationState } from "../workers/integrations/state.ts";
import { nonce, seal, unseal } from "../workers/integrations/crypto.ts";
import { telegramApi } from "../workers/integrations/telegram-api.ts";
import { registerIntegrationRoutes } from "../workers/integrations/api.ts";

function setup() {
 const db=new DatabaseSync(":memory:");
 const sql:any={exec(q:string,...params:any[]){const s=db.prepare(q);const rows=s.columns().length?s.all(...params):(s.run(...params),[]);return {one:()=>{assert.equal(rows.length,1);return rows[0];},toArray:()=>rows};}};
 const transaction=<T>(fn:()=>T)=>{db.exec("BEGIN");try{const r=fn();db.exec("COMMIT");return r;}catch(e){db.exec("ROLLBACK");throw e;}};
 const env={NOTIFICATION_MASTER_KEY:btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))),NOTIFICATION_KEY_VERSION:"test-v1"};
 const token=String(10000+123)+":"+nonce(),session=nonce(),other=nonce(),chat=100+17;
 let clock=Date.parse("2026-01-01T00:00:00Z"),updates:any[]=[],hook="",fail="",before:((method:string)=>Promise<void>)|undefined;
 const requests:any[]=[];
 const fetcher:typeof fetch=async(url,options)=>{const method=String(url).split("/").at(-1)!;const body=JSON.parse(options!.body as string);requests.push({method,body});if(before)await before(method);if(fail===method)throw Error("untrusted error with credential");
  const result=method==="getMe"?{id:10000+123,is_bot:true,username:"synthetic_test_bot"}:method==="getWebhookInfo"?{url:hook}:method==="getUpdates"?(body.offset===-1?[]:updates):{message_id:1,chat:{id:chat,type:"private"}};
  return Response.json({ok:true,result});};
 const state=new IntegrationState(sql,env,transaction,fetcher,()=>clock);
 const cmd=(input:any,s=session)=>state.manage(s,input);
 async function begin(version=0){const r=await cmd({action:"begin",token,version});assert.equal(r.ok,true,JSON.stringify(r));if(!r.ok)throw Error();return r.status;}
 async function pair(status:any){clock+=4000;updates=[{update_id:2,message:{date:Math.floor(clock/1000),text:"/start "+new URL(status.pairingUrl).searchParams.get("start"),chat:{id:chat,type:"private"},from:{id:chat,is_bot:false}}}];return cmd({action:"poll",candidateId:status.candidate.id});}
 async function activate(version=0){const s=await begin(version);assert.equal((await pair(s)).ok,true);assert.equal((await cmd({action:"test",candidateId:s.candidate!.id})).ok,true);const r=await cmd({action:"commit",candidateId:s.candidate!.id});assert.equal(r.ok,true);return r;}
 return{db,sql,env,state,cmd,begin,pair,activate,token,session,other,chat,requests,advance:(ms:number)=>clock+=ms,updates:(u:any[])=>updates=u,hook:(v:string)=>hook=v,fail:(m:string)=>fail=m,before:(fn:any)=>before=fn,dump:()=>String((db.prepare("SELECT state FROM integration_settings").get() as any).state)};
}

test("AES-GCM uses distinct IVs, purpose and key versions; malformed/missing/wrong keys fail closed",async()=>{
 const h=setup();try{const a=await seal(h.env,{token:h.token},"candidate:a"),b=await seal(h.env,{token:h.token},"candidate:a");assert.notEqual(a,b);assert.ok(!a.includes(h.token));assert.equal((await unseal<any>(h.env,a,"candidate:a")).token,h.token);
 for(const env of [{},{...h.env,NOTIFICATION_MASTER_KEY:"bad"},{...h.env,NOTIFICATION_KEY_VERSION:"v2"},{...h.env,NOTIFICATION_MASTER_KEY:btoa("x".repeat(32))}])await assert.rejects(unseal(env,a,"candidate:a"));
 await assert.rejects(unseal(h.env,a,"active:a"));const box=JSON.parse(a);box.data="A"+box.data.slice(1);await assert.rejects(unseal(h.env,JSON.stringify(box),"candidate:a"));
 }finally{h.db.close();}
});

test("private pairing requires synthetic test and explicit commit; metadata never returns credentials; disconnect wipes them",async()=>{
 const h=setup();try{const s=await h.begin();assert.match(s.pairingUrl!,/^https:\/\/t.me\/synthetic_test_bot\?start=[A-Za-z0-9_-]{43}$/);assert.equal(await h.state.getIntegration(),null);assert.ok(!h.dump().includes(h.token));
 assert.equal((await h.cmd({action:"commit",candidateId:s.candidate!.id})).ok,false);assert.equal((await h.pair(s)).ok,true);
 assert.equal((await h.cmd({action:"commit",candidateId:s.candidate!.id})).ok,false);assert.equal((await h.cmd({action:"test",candidateId:s.candidate!.id})).ok,true);
 const result=await h.cmd({action:"commit",candidateId:s.candidate!.id});assert.equal(result.ok,true);assert.ok(!JSON.stringify(result).includes(h.token));assert.ok(!JSON.stringify(result).includes(String(h.chat)));const active=await h.state.getIntegration();assert.equal(active?.chatId,String(h.chat));assert.equal(active?.botToken,h.token);assert.ok(!h.dump().includes(h.token));
 assert.equal((await h.cmd({action:"commit",candidateId:s.candidate!.id})).ok,false);assert.equal((await h.cmd({action:"disconnect",version:0})).ok,false);assert.equal((await h.cmd({action:"disconnect",version:1})).ok,true);assert.equal(await h.state.getIntegration(),null);assert.equal(JSON.parse(h.dump()).active,null);
 }finally{h.db.close();}
});

test("nonce mismatch, group, stale update, another session and replay never select a chat",async()=>{
 const h=setup();try{const s=await h.begin();const id=s.candidate!.id;assert.equal((await h.cmd({action:"poll",candidateId:id},h.other)).ok,false);const other=await h.cmd({action:"status"},h.other);assert.ok(other.ok&&!other.status.candidate);
 h.advance(4000);const n=new URL(s.pairingUrl!).searchParams.get("start");h.updates([
 {update_id:1,message:{date:1767225604,text:"/start "+nonce(),chat:{id:h.chat,type:"private"},from:{id:h.chat,is_bot:false}}},
 {update_id:2,message:{date:1767225604,text:"/start "+n,chat:{id:h.chat,type:"group"},from:{id:h.chat,is_bot:false}}},
 {update_id:3,message:{date:1767225500,text:"/start "+n,chat:{id:h.chat,type:"private"},from:{id:h.chat,is_bot:false}}},
 ]);const result=await h.cmd({action:"poll",candidateId:id});assert.ok(result.ok&&result.status.candidate?.state==="waiting");assert.equal((await h.cmd({action:"test",candidateId:id})).ok,false);assert.equal(await h.state.getIntegration(),null);
 }finally{h.db.close();}
});

test("expiry/cancel and failed replacement preserve old active generation; stale switches fail",async()=>{
 const h=setup();try{await h.activate();const active=await h.state.getIntegration();const s=await h.begin(1);h.advance(300001);assert.equal((await h.cmd({action:"poll",candidateId:s.candidate!.id})).ok,false);assert.equal((await h.state.getIntegration())?.generation,active?.generation);
 const s2=await h.begin(1);assert.equal((await h.cmd({action:"cancel",candidateId:s2.candidate!.id})).ok,true);h.hook("https://example.net/webhook");const bad=await h.cmd({action:"begin",token:h.token,version:1});assert.deepEqual(bad,{ok:false,error:"webhook_present"});assert.equal((await h.state.getIntegration())?.generation,active?.generation);h.hook("");
 const s3=await h.begin(1);await h.pair(s3);h.fail("sendMessage");assert.equal((await h.cmd({action:"test",candidateId:s3.candidate!.id})).ok,false);assert.equal((await h.state.getIntegration())?.generation,active?.generation);assert.equal(JSON.parse(h.dump()).candidate,null);
 }finally{h.db.close();}
});

test("one candidate and one bounded poll survive concurrent requests; disconnect invalidates in-flight work",async()=>{
 const h=setup();try{let release!:()=>void;const gate=new Promise<void>(r=>release=r);let entered!:()=>void;const entry=new Promise<void>(r=>entered=r);h.before(async(m:string)=>{if(m==="getMe"){entered();await gate;}});
 const start=h.cmd({action:"begin",token:h.token,version:0});await entry;assert.equal((await h.cmd({action:"begin",token:h.token,version:0},h.other)).ok,false);assert.equal((await h.cmd({action:"disconnect",version:0})).ok,true);release();assert.equal((await start).ok,false);assert.equal(await h.state.getIntegration(),null);h.before(undefined);
 const s=await h.begin(1);h.advance(4000);let releasePoll!:()=>void;const pg=new Promise<void>(r=>releasePoll=r);let pe!:()=>void;const eg=new Promise<void>(r=>pe=r);h.before(async(m:string)=>{if(m==="getUpdates"){pe();await pg;}});
 const poll=h.cmd({action:"poll",candidateId:s.candidate!.id});await eg;assert.deepEqual(await h.cmd({action:"poll",candidateId:s.candidate!.id}),{ok:false,error:"operation_busy"});releasePoll();assert.equal((await poll).ok,true);h.before(undefined);
 assert.deepEqual(await h.cmd({action:"poll",candidateId:s.candidate!.id}),{ok:false,error:"poll_too_soon"});
 }finally{h.db.close();}
});

test("activation changes generation and cutoff, storage failure rolls back and corrupt keys never expose active credentials",async()=>{
 const h=setup();try{await h.activate();const old=await h.state.getIntegration();await h.activate(1);const fresh=await h.state.getIntegration();assert.notEqual(old?.generation,fresh?.generation);assert.ok(fresh!.activatedAt>old!.activatedAt);
 h.db.exec("CREATE TRIGGER fail_settings BEFORE UPDATE ON integration_settings BEGIN SELECT RAISE(ABORT,'synthetic failure'); END;");assert.deepEqual(await h.cmd({action:"disconnect",version:2}),{ok:false,error:"storage_unavailable"});assert.equal((await h.state.getIntegration())?.generation,fresh?.generation);h.db.exec("DROP TRIGGER fail_settings");h.env.NOTIFICATION_MASTER_KEY=btoa("x".repeat(32));await assert.rejects(h.state.getIntegration());const status=await h.cmd({action:"status"});assert.ok(status.ok&&status.status.credentialError);assert.equal((await h.cmd({action:"disconnect",version:2})).ok,true);
 }finally{h.db.close();}
});

test("begin rate cap persists and invalid input never calls Telegram",async()=>{
 const h=setup();try{assert.equal((await h.cmd({action:"begin",token:"bad",version:0})).ok,false);assert.equal(h.requests.length,0);for(let i=0;i<5;i++){const s=await h.begin();await h.cmd({action:"cancel",candidateId:s.candidate!.id});}assert.deepEqual(await h.cmd({action:"begin",token:h.token,version:0}),{ok:false,error:"rate_limited"});h.advance(15*60_000+1);assert.equal((await h.cmd({action:"begin",token:h.token,version:0})).ok,true);
 }finally{h.db.close();}
});

test("disconnect remains available after the general rate cap and rejects stale versions",async()=>{
 const h=setup();try{await h.activate();
 while((h.db.prepare("SELECT count FROM integration_rate WHERE id=1").get() as any).count<120)await h.cmd({action:"cancel",candidateId:crypto.randomUUID()});
 assert.deepEqual(await h.cmd({action:"cancel",candidateId:crypto.randomUUID()}),{ok:false,error:"rate_limited"});
 assert.deepEqual(await h.cmd({action:"disconnect",version:0}),{ok:false,error:"configuration_conflict"});assert.notEqual(await h.state.getIntegration(),null);
 const requests=h.requests.length;
 assert.equal((await h.cmd({action:"disconnect",version:1})).ok,true);assert.equal(await h.state.getIntegration(),null);assert.equal(JSON.parse(h.dump()).candidate,null);assert.equal(h.requests.length,requests);
 }finally{h.db.close();}
});

test("API enforces origin/session/JSON/body bounds and no-store, forwarding only validated commands",async()=>{
 const app=new Hono<any>();registerIntegrationRoutes(app);const calls:any[]=[];const env:any={NOTIFICATION_ADMIN:{manage:async(...v:any[])=>{calls.push(v);return{ok:true,status:{connected:false,version:0}};}}};
 const url="https://inbox.example.com/api/v1/integrations/telegram";
 const get=await app.request(url,{},env);assert.equal(get.headers.get("Cache-Control"),"no-store");const cookie=get.headers.get("Set-Cookie")!;assert.match(cookie,/HttpOnly/i);assert.match(cookie,/Secure/i);assert.match(cookie,/SameSite=Strict/i);const value=cookie.split(";")[0];
 const post=(body:any,headers:any={})=>app.request(url,{method:"POST",headers:{"Content-Type":"application/json",Origin:"https://inbox.example.com",Cookie:value,...headers},body:typeof body==="string"?body:JSON.stringify(body)},env);
 assert.equal((await post({action:"disconnect",version:0},{Origin:"https://evil.example"})).status,403);
 assert.equal((await post({action:"disconnect",version:0},{Cookie:""})).status,403);
 assert.equal((await post({action:"disconnect",version:0},{"Sec-Fetch-Site":"cross-site"})).status,403);
 assert.equal((await post("x".repeat(2049))).status,413);assert.equal((await post({action:"disconnect",version:0,extra:true})).status,400);assert.equal((await post({action:"disconnect",version:0})).status,200);assert.equal(calls.length,2);
});

test("Telegram API caps response, rejects redirects and errors without raw descriptions",async()=>{
 const h=setup();try{for(const response of [Response.json({ok:false,description:h.token}),Response.json({ok:false},{status:409}),new Response("x".repeat(65537))])await assert.rejects(telegramApi(h.token,"getMe",{},async(_u,init)=>{assert.equal(init?.redirect,"error");return response;}),e=>!String(e).includes(h.token));
 }finally{h.db.close();}
});

test("candidate test cannot send after disconnect/cancel during decrypt and API failures discard candidate",async()=>{
 const h=setup();try{const s=await h.begin();await h.pair(s);const id=s.candidate!.id;
 const testing=h.cmd({action:"test",candidateId:id});const cancelled=h.cmd({action:"cancel",candidateId:id});await cancelled;await testing;
 assert.equal(h.requests.filter(r=>r.method==="sendMessage").length,0);assert.equal(await h.state.getIntegration(),null);
 h.fail("getUpdates");assert.equal((await h.cmd({action:"begin",token:h.token,version:0})).ok,false);assert.equal(JSON.parse(h.dump()).candidate,null);
 }finally{h.db.close();}
});

test("expiry cleanup removes candidate ciphertext but leaves active configuration and delivery tables unchanged",async()=>{
 const h=setup();try{await h.activate();const active=await h.state.getIntegration();await h.begin(1);h.advance(300001);h.state.cleanup();assert.equal(JSON.parse(h.dump()).candidate,null);assert.equal((await h.state.getIntegration())?.generation,active?.generation);
 }finally{h.db.close();}
});

test("integration screen renders loading, error, empty, pairing, expiry, success and disconnect confirmation without stored credentials",async()=>{
 const { createRequire }=await import("node:module"),{readFileSync}=await import("node:fs"),{renderToStaticMarkup}=await import("react-dom/server"), React=await import("react"),ts=await import("typescript");
 const require=createRequire(import.meta.url);let state:any[]=[];let index=0;
 const mocks:any={react:{useEffect:()=>{},useState:()=>[state[index++],()=>{}]},"react-router":{Link:({children,to}:any)=>React.createElement("a",{href:to},children)},"@cloudflare/kumo":{Button:({children,...props}:any)=>React.createElement("button",props,children),Input:({label,...props}:any)=>React.createElement("label",{},label,React.createElement("input",props))}};
 const code=ts.transpileModule(readFileSync(new URL("../app/routes/integrations.tsx",import.meta.url),"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText;
 const module={exports:{} as any};new Function("require","module","exports",code)((id:string)=>id in mocks?mocks[id]:require(id),module,module.exports);
 function render(status:any,busy=false,error="",confirm=false,now=1000){index=0;state=[status,busy,error,"",confirm,now,""];return renderToStaticMarkup(React.createElement(module.exports.default));}
 assert.match(render(null,true),/処理中/);assert.match(render(null,false,"synthetic error"),/role="alert"/);assert.match(render({version:0,connected:false}),/未接続/);assert.match(render({version:0,connected:false}),/type="password"/);
 for(const [step,label] of [["validating","Botを検証中"],["waiting","ペアリング待ち"],["paired","個人チャットを確認"],["tested","テスト成功"]])assert.match(render({version:0,connected:false,candidate:{id:"synthetic",state:step,expiresAt:2000}}),new RegExp(label));
 assert.match(render({version:0,connected:false,candidate:{id:"synthetic",state:"waiting",expiresAt:500}}),/期限切れ/);
 const connected=render({version:1,connected:true,botUsername:"synthetic_test_bot"});assert.match(connected,/接続済み/);assert.match(connected,/連携を再設定/);assert.ok(!connected.includes("copy"));assert.match(render({version:1,connected:true},false,"",true),/連携を解除しますか/);
});

test("additive integration initialization and old-version reinitialization preserve existing delivery tombstones",async()=>{
 const {DeliveryLedger}=await import("../workers/notification-delivery/ledger.ts");
 const db=new DatabaseSync(":memory:");const sql:any={exec(q:string,...params:any[]){const s=db.prepare(q);const r=s.columns().length?s.all(...params):(s.run(...params),[]);return Object.assign(r,{one:()=>r[0],toArray:()=>r});}};
 const transaction=<T>(f:()=>T)=>{db.exec("BEGIN");try{const result=f();db.exec("COMMIT");return result;}catch(e){db.exec("ROLLBACK");throw e;}};
 try{const old=new DeliveryLedger(sql),claim=old.claim("synthetic-event",1000);assert.equal(claim.state,"claimed");if(claim.state!=="claimed")throw Error();old.finish("synthetic-event",claim.claim.owner,"delivered",null,1000);
 const settings=new IntegrationState(sql,{},transaction);assert.equal((await settings.manage(nonce(),{action:"status"})).ok,true);assert.equal(old.claim("synthetic-event",2000).state,"terminal");const rollback=new DeliveryLedger(sql);assert.equal(rollback.claim("synthetic-event",2000).state,"terminal");
 }finally{db.close();}
});
