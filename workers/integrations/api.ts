// SPDX-License-Identifier: Apache-2.0
import type { Hono } from "hono";
import type { MailboxContext } from "../lib/mailbox";
import { IntegrationRequest } from "../../shared/integrations.ts";
import { getCookie, setCookie } from "hono/cookie";
import { nonce } from "./crypto.ts";
const COOKIE = "inbox_integration_session";
// This API is mounted only behind the existing top-level Access middleware.
export function registerIntegrationRoutes(app: Hono<MailboxContext>) {
 app.all("/api/v1/integrations/telegram", async c => {
  c.header("Cache-Control", "no-store"); c.header("Pragma", "no-cache"); c.header("Referrer-Policy", "no-referrer");
  const binding=c.env.NOTIFICATION_ADMIN;
  if(!binding)return c.json({ok:false,error:"integration_unavailable"},503);
  if(c.req.header("Sec-Fetch-Site")==="cross-site")return c.json({ok:false,error:"same_origin_required"},403);
  let session=getCookie(c,COOKIE);
  if(c.req.method==="GET") {
   if(!session || !/^[A-Za-z0-9_-]{43}$/.test(session)) {
    session=nonce();setCookie(c,COOKIE,session,{httpOnly:true,secure:new URL(c.req.url).protocol==="https:",sameSite:"Strict",path:"/api/v1/integrations/telegram",maxAge:3600});
   }
   try{return c.json(await binding.manage(session,{action:"status"}));}catch{return c.json({ok:false,error:"integration_unavailable"},503);}
  }
  if(c.req.method!=="POST")return c.json({ok:false,error:"method_not_allowed"},405);
  if(c.req.header("Origin")!==new URL(c.req.url).origin)return c.json({ok:false,error:"same_origin_required"},403);
  if(!session || !/^[A-Za-z0-9_-]{43}$/.test(session))return c.json({ok:false,error:"session_required"},403);
  if(c.req.header("Content-Type")?.split(";")[0].trim().toLowerCase()!=="application/json")return c.json({ok:false,error:"json_required"},415);
  const reader=c.req.raw.body?.getReader();if(!reader)return c.json({ok:false,error:"invalid_request"},400);
  try {
   let size=0;const chunks:Uint8Array[]=[];
   while(true){const r=await reader.read();if(r.done)break;size+=r.value.byteLength;if(size>2048){await reader.cancel();return c.json({ok:false,error:"body_too_large"},413);}chunks.push(r.value);}
   const bytes=new Uint8Array(size);let offset=0;for(const part of chunks){bytes.set(part,offset);offset+=part.length;}
   const cmd=IntegrationRequest.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
   if(!cmd.success || cmd.data.action==="status")return c.json({ok:false,error:"invalid_request"},400);
   const reply=await binding.manage(session,cmd.data);
   return c.json(reply,reply.ok?200:409);
  } catch{return c.json({ok:false,error:"integration_unavailable"},503);}
 });
}
