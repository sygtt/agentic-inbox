// SPDX-License-Identifier: Apache-2.0
import { IntegrationRequest, type IntegrationStatus, type IntegrationReply } from "../../shared/integrations.ts";
import type { VerifiedTelegramIntegration } from "../notification-delivery/contracts.ts";
import { hash, nonce, seal, unseal, IntegrationError, type KeyEnv } from "./crypto.ts";
import { telegramApi, validBot } from "./telegram-api.ts";
const TTL = 5 * 60_000;
interface Active { version: number; generation: string; activatedAt: string; botUsername: string; secret: string }
interface Candidate {
 id: string; owner: string; baseVersion: number; createdAt: number; expiresAt: number;
 state: "validating" | "waiting" | "paired" | "tested"; secret?: string; nonceHash?: string;
 botId?: number; botUsername?: string; offset: number; lastPoll: number;
 lock?: string; lockUntil?: number;
}
interface Credentials { token: string; chatId?: string }
interface Snapshot { version: number; active: Active | null; candidate: Candidate | null }
export class IntegrationState {
 private sql: SqlStorage; private env: KeyEnv; private transaction: <T>(f: () => T) => T; private fetcher: typeof fetch; private clock: () => number;
 constructor(sql: SqlStorage, env: KeyEnv, transaction: <T>(f: () => T) => T, fetcher: typeof fetch = fetch, clock = Date.now) {
  this.sql=sql;this.env=env;this.transaction=transaction;this.fetcher=fetcher;this.clock=clock;
  sql.exec("CREATE TABLE IF NOT EXISTS integration_settings (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL)");
  sql.exec("INSERT OR IGNORE INTO integration_settings (id,state) VALUES(1,?)", JSON.stringify({ version: 0, active: null, candidate: null }));
  sql.exec("CREATE TABLE IF NOT EXISTS integration_rate (id INTEGER PRIMARY KEY CHECK(id=1), started INTEGER NOT NULL, count INTEGER NOT NULL, begins INTEGER NOT NULL)");
 }
 private read(): Snapshot { return JSON.parse(this.sql.exec<{state:string}>("SELECT state FROM integration_settings WHERE id=1").one().state); }
 private write(s: Snapshot) { this.sql.exec("UPDATE integration_settings SET state=? WHERE id=1", JSON.stringify(s)); }
 private limited(begin: boolean) {
  this.transaction(() => {
   const now = this.clock();
   const rows = this.sql.exec<{started:number;count:number;begins:number}>("SELECT * FROM integration_rate WHERE id=1").toArray();
   const r = rows[0] && now - rows[0].started < 15*60_000 ? rows[0] : { started: now, count: 0, begins: 0 };
   if (r.count >= 120 || (begin && r.begins >= 5)) throw new IntegrationError("rate_limited");
   this.sql.exec("INSERT OR REPLACE INTO integration_rate VALUES(1,?,?,?)", r.started, r.count+1, r.begins+(begin?1:0));
  });
 }
 cleanup() { this.expire(); }
 private expire() {
  this.transaction(() => { const s=this.read(); if(s.candidate && s.candidate.expiresAt <= this.clock()){s.candidate=null;this.write(s);} });
 }
 async getIntegration(): Promise<VerifiedTelegramIntegration | null> {
  const a = this.read().active; if (!a) return null;
  const c = await unseal<Credentials>(this.env, a.secret, `active:${a.generation}`);
  // Read again after decryption to reject concurrent disconnect/change.
  if (this.read().active?.generation !== a.generation) return null;
  if (!c.chatId || !/^\d{1,20}$/.test(c.chatId) || !/^\d{5,20}:[A-Za-z0-9_-]{20,100}$/.test(c.token)) throw new IntegrationError("credential_unreadable");
  return { generation:a.generation, activatedAt:a.activatedAt, botToken:c.token, chatId:c.chatId, chatType:"private" };
 }
 private status(owner: string): IntegrationStatus {
  const s = this.read(); const c = s.candidate;
  return { version:s.version, connected:!!s.active, ...(s.active?{botUsername:s.active.botUsername,activatedAt:s.active.activatedAt}:{}),
   ...(c?.owner===owner?{ candidate:{id:c.id,botUsername:c.botUsername,state:c.state,expiresAt:c.expiresAt} }:{}), };
 }
 private candidate(owner:string,id:string): Candidate {
  const c=this.read().candidate;
  if (!c || c.id!==id || c.owner!==owner || c.expiresAt<=this.clock()) throw new IntegrationError("candidate_expired_or_changed");
  return c;
 }
 private update(c:Candidate, fn:(s:Snapshot, live:Candidate)=>void) {
  this.transaction(()=>{const s=this.read();const live=s.candidate;
   if(!live || live.id!==c.id || live.owner!==c.owner || live.expiresAt<=this.clock() || live.lock!==c.lock || s.version!==c.baseVersion) throw new IntegrationError("candidate_expired_or_changed");
   fn(s,live);this.write(s);
  });
 }
 async manage(session:string,input:unknown):Promise<IntegrationReply> {
  try {
   if(!/^[A-Za-z0-9_-]{43}$/.test(session)) throw new IntegrationError("session_required");
   const parsed=IntegrationRequest.safeParse(input);if(!parsed.success)throw new IntegrationError("invalid_request");
   const cmd=parsed.data; const owner=await hash(session);this.expire();
   if(cmd.action==="status") {
    const status=this.status(owner);
    try {await this.getIntegration();}catch{status.credentialError="credential_unavailable";}
    return {ok:true,status};
   }
   // Revocation must remain available even when other mutations are rate-limited.
   if(cmd.action!=="disconnect")this.limited(cmd.action==="begin");
   if(cmd.action==="begin") {
    const c:Candidate={id:crypto.randomUUID(),owner,baseVersion:cmd.version,createdAt:this.clock(),expiresAt:this.clock()+TTL,state:"validating",offset:0,lastPoll:0};
    this.transaction(()=>{const s=this.read();if(s.version!==cmd.version || s.candidate)throw new IntegrationError("configuration_conflict");s.candidate=c;this.write(s);});
    try {
     const initialSecret=await seal(this.env,{token:cmd.token},`candidate:${c.id}`);
     const bot=await telegramApi(cmd.token,"getMe",{},this.fetcher);if(!validBot(bot))throw new IntegrationError("invalid_bot");
     const webhook=await telegramApi(cmd.token,"getWebhookInfo",{},this.fetcher);
     if(typeof webhook?.url!=="string")throw new IntegrationError("invalid_bot");
     if(webhook.url)throw new IntegrationError("webhook_present");
     const updates=await telegramApi(cmd.token,"getUpdates",{offset:-1,limit:1,timeout:0,allowed_updates:["message"]},this.fetcher);
     if(!Array.isArray(updates) || updates.some(u=>!Number.isSafeInteger(u.update_id) || u.update_id<0))throw new IntegrationError("invalid_updates");
     const n=nonce(), secret=initialSecret, nonceHash=await hash(n);
     this.update(c,(_s,live)=>Object.assign(live,{secret,nonceHash,botId:bot.id,botUsername:bot.username,state:"waiting",offset:updates.length?Math.max(...updates.map(u=>u.update_id))+1:0}));
     return {ok:true,status:{...this.status(owner),pairingUrl:`https://t.me/${bot.username}?start=${n}`}};
    } catch(e) {
     this.transaction(()=>{const s=this.read();if(s.candidate?.id===c.id){s.candidate=null;this.write(s);}});throw e;
    }
   }
   if(cmd.action==="disconnect") {
    this.transaction(()=>{const s=this.read();if(s.version!==cmd.version)throw new IntegrationError("configuration_conflict");s.version++;s.active=null;s.candidate=null;this.write(s);});
    return {ok:true,status:this.status(owner)};
   }
   const c=this.candidate(owner,cmd.candidateId);
   if(cmd.action==="cancel") {this.update(c,(s)=>{s.candidate=null;});return {ok:true,status:this.status(owner)};}
   if(cmd.action==="commit") {
    if(c.state!=="tested" || !c.secret)throw new IntegrationError("test_required");
    const secret=await unseal<Credentials>(this.env,c.secret,`candidate:${c.id}`);
    if(!secret.chatId)throw new IntegrationError("pair_required");
    const generation=crypto.randomUUID(), encrypted=await seal(this.env,secret,`active:${generation}`);
    this.update(c,(s,live)=>{if(live.state!=="tested" || live.lock && (live.lockUntil??0)>this.clock())throw new IntegrationError("operation_busy");s.version++;s.active={version:s.version,generation,activatedAt:new Date(this.clock()).toISOString(),botUsername:live.botUsername!,secret:encrypted};s.candidate=null;});
    return {ok:true,status:this.status(owner)};
   }
   // One short poll/test at a time, persisted across DO restarts.
   const lock=crypto.randomUUID();
   this.update(c,(_s,live)=>{
    if(live.lock && (live.lockUntil??0)>this.clock())throw new IntegrationError("operation_busy");
    if(cmd.action==="poll" && this.clock()-live.lastPoll<3000)throw new IntegrationError("poll_too_soon");
    live.lock=lock;live.lockUntil=this.clock()+30_000;live.lastPoll=this.clock();
   });
   c.lock=lock;
   try {
    const secret=await unseal<Credentials>(this.env,c.secret!,`candidate:${c.id}`);
    if(cmd.action==="poll") {
     if(c.state!=="waiting")throw new IntegrationError("pair_already_received");
     const bot=await telegramApi(secret.token,"getMe",{},this.fetcher);
     if(!validBot(bot) || bot.id!==c.botId || bot.username!==c.botUsername)throw new IntegrationError("bot_changed");
     const updates=await telegramApi(secret.token,"getUpdates",{offset:c.offset,limit:100,timeout:0,allowed_updates:["message"]},this.fetcher);
     if(!Array.isArray(updates) || updates.length>100)throw new IntegrationError("invalid_updates");
     let offset=c.offset, chatId:string|undefined;
     for(const u of updates) {
      if(!Number.isSafeInteger(u.update_id) || u.update_id<0)throw new IntegrationError("invalid_updates");
      if(u.update_id<c.offset)continue;offset=Math.max(offset,u.update_id+1);
      const m=u.message;
      if(m?.chat?.type!=="private" || !Number.isSafeInteger(m.chat.id) || m.chat.id<=0 || m.from?.id!==m.chat.id || m.from?.is_bot!==false || !Number.isInteger(m.date) || m.date<Math.floor(c.createdAt/1000) || m.date*1000>this.clock()+1000 || typeof m.text!=="string")continue;
      const match=/^\/start ([A-Za-z0-9_-]{43})$/.exec(m.text);
      if(match && await hash(match[1])===c.nonceHash) {if(chatId && chatId!==String(m.chat.id))throw new IntegrationError("ambiguous_pair");chatId=String(m.chat.id);}
     }
     const encrypted=chatId?await seal(this.env,{token:secret.token,chatId},`candidate:${c.id}`):c.secret;
     this.update(c,(_s,live)=>{live.offset=offset;live.lock=undefined;live.lockUntil=undefined;if(chatId){live.secret=encrypted;live.state="paired";live.nonceHash=undefined;}});
    } else {
     if((c.state!=="paired" && c.state!=="tested") || !secret.chatId)throw new IntegrationError("pair_required");
     // Cancel/change can invalidate the snapshot while decrypting.
     const current=this.candidate(owner,c.id);if(current.lock!==lock || (current.lockUntil??0)<=this.clock())throw new IntegrationError("operation_busy");if(this.read().version!==c.baseVersion)throw new IntegrationError("configuration_conflict");
     const message=await telegramApi(secret.token,"sendMessage",{chat_id:secret.chatId,text:"Agentic Inbox 接続テスト（架空のメッセージです）",link_preview_options:{is_disabled:true}},this.fetcher);
     if(message?.chat?.type!=="private" || String(message.chat.id)!==secret.chatId || !Number.isSafeInteger(message.message_id))throw new IntegrationError("test_failed");
     this.update(c,(_s,live)=>{live.state="tested";live.lock=undefined;live.lockUntil=undefined;});
    }
   } catch(e) {
    try {this.update(c,(s)=>{s.candidate=null;});} catch {/* cancelled or expired */}
    throw e;
   }
   return {ok:true,status:this.status(owner)};
  } catch(e) { return {ok:false,error:e instanceof IntegrationError?e.code:"storage_unavailable"}; }
 }
}
