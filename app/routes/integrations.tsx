// SPDX-License-Identifier: Apache-2.0
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { Button, Input } from "@cloudflare/kumo";
import type { IntegrationCommand, IntegrationReply, IntegrationStatus } from "../../shared/integrations";
const endpoint="/api/v1/integrations/telegram";
const errors:Record<string,string>={webhook_present:"このBotにはWebhookがあります。専用Botを利用するか、管理者が設定を確認してください。",candidate_expired_or_changed:"候補が期限切れ、または別の操作で変更されました。再読み込みしてください。",rate_limited:"操作回数の上限です。しばらく待ってください。",poll_too_soon:"3秒以上待ってから確認してください。",configuration_conflict:"別の設定操作があります。再読み込みしてください。",key_unavailable:"通知Workerの暗号鍵設定を確認してください。",credential_unreadable:"保存済み連携を復号できません。鍵を確認し、必要なら再接続してください。"};
export default function Integrations() {
 const [status,setStatus]=useState<IntegrationStatus|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(""),[token,setToken]=useState(""),[confirm,setConfirm]=useState(false),[now,setNow]=useState(Date.now());
 const [pairingUrl,setPairingUrl]=useState("");
 async function run(command?:IntegrationCommand) {
  setBusy(true);setError("");
  try {
   const r=await fetch(endpoint,{method:command?"POST":"GET",cache:"no-store",headers:command?{"Content-Type":"application/json"}:undefined,body:command?JSON.stringify(command):undefined});
   const reply=await r.json() as IntegrationReply;
   if(!reply.ok)throw new Error(errors[reply.error]??"操作に失敗しました。再読み込みして接続状態を確認してください。");
   setStatus(reply.status);setPairingUrl(reply.status.pairingUrl??(reply.status.candidate?.state==="waiting"?pairingUrl:""));setConfirm(false);
  }catch(e){setError(e instanceof Error?e.message:"操作に失敗しました。");}finally{setToken("");setBusy(false);}
 }
 useEffect(()=>{void run();const t=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(t);},[]);
 const candidate=status?.candidate,expired=!!candidate&&candidate.expiresAt<=now;
 return <main className="mx-auto max-w-xl p-4 space-y-4"><Link to="/">ホーム</Link><h1 className="text-2xl">連携設定</h1><h2>Telegram</h2>
  <p>全メールボックスで一つの個人チャットを共有します。各メールボックスの通知設定は別に有効化してください。</p>
  {busy&&<p role="status">処理中…</p>}{error&&<p role="alert">{error}</p>}
  {!status&&!busy&&<p>接続状態を取得できませんでした。</p>}
  {status&&<><p>{status.connected?`接続済み: @${status.botUsername}`:"未接続"}</p>{status.credentialError&&<p role="alert">暗号鍵または保存済み資格情報を確認し、必要なら解除して再接続してください。</p>}
   {candidate?<section className="space-y-3"><p>{expired?"ペアリング期限切れ":candidate.state==="validating"?"Botを検証中":candidate.state==="waiting"?"ペアリング待ち":candidate.state==="paired"?"個人チャットを確認しました。テスト通知を送ってください。":"テスト成功。接続の確定が必要です。"}</p>
    {candidate.state==="waiting"&&!expired&&<>{pairingUrl?<a href={pairingUrl} target="_blank" rel="noreferrer">Telegramで開始する</a>:<p>リンクは作成時のみ表示されます。リンクを失った場合は取消してやり直してください。</p>}<Button disabled={busy} onClick={()=>void run({action:"poll",candidateId:candidate.id})}>開始メッセージを確認</Button></>}
    {(candidate.state==="paired"||candidate.state==="tested")&&!expired&&<Button disabled={busy} onClick={()=>void run({action:"test",candidateId:candidate.id})}>架空のテスト通知を送信</Button>}
    {candidate.state==="tested"&&!expired&&<Button disabled={busy} onClick={()=>void run({action:"commit",candidateId:candidate.id})}>この個人チャットに接続を確定</Button>}
    <Button disabled={busy} onClick={()=>{setPairingUrl("");void run(expired?undefined:{action:"cancel",candidateId:candidate.id});}}>{expired?"状態を再読み込み":"候補を取消"}</Button><p>確定するまで既存の連携は維持されます。リンクを他の人へ共有しないでください。</p>
   </section>:<form className="space-y-3" onSubmit={e=>{e.preventDefault();const value=token;setToken("");void run({action:"begin",token:value,version:status.version});}}><Input label="Bot Token" type="password" autoComplete="off" value={token} onChange={e=>setToken(e.target.value)} required maxLength={121}/><Button type="submit" disabled={busy||!token}>{status.connected?"連携を再設定":"Botを検証してペアリングを開始"}</Button><p>保存済みTokenは表示しません。リンクの有効期間は5分です。</p></form>}
   {status.connected&&<div>{confirm?<><p>連携を解除しますか？待機通知は停止しますが、送信開始済みの通知は取り消せません。</p><Button disabled={busy} onClick={()=>void run({action:"disconnect",version:status.version})}>解除する</Button><Button onClick={()=>setConfirm(false)}>戻る</Button></>:<Button disabled={busy} onClick={()=>setConfirm(true)}>連携を解除</Button>}</div>}
  </>}<Button disabled={busy} onClick={()=>void run()}>状態を再読み込み</Button>
 </main>;
}
