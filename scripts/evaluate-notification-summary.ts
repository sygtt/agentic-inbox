// SPDX-License-Identifier: Apache-2.0
// Offline evaluator: no fetch, credentials or model calls. Only synthetic records.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { SUMMARY_MODELS, validateSummary } from "../workers/notification-delivery/summary.ts";
const rates = [[9091,27273,0.1,0.3],[1542,10158,0.017,0.112]] as const;
export function estimate(model: string, input: number, output: number) {
 const i=SUMMARY_MODELS.indexOf(model as typeof SUMMARY_MODELS[number]);
 if(i<0 || !Number.isFinite(input) || !Number.isFinite(output) || input<0 || output<0)throw Error("invalid_usage");
 const r=rates[i];return{neurons:(input*r[0]+output*r[1])/1e6,usd:(input*r[2]+output*r[3])/1e6};
}
/** Caller retains no model text here; semantic review is supplied separately. */
export function evaluate(records: unknown, fixtures: readonly {id:string;checks:string[]}[]) {
 if(!Array.isArray(records) || records.length>100)throw Error("invalid_records");
 return records.map(r=>{
  const fixture=fixtures.find(f=>f.id===r?.fixtureId);
  if(!fixture || !SUMMARY_MODELS.includes(r.model) || r.synthetic!==true || !["mock","measured"].includes(r.source))throw Error("invalid_record");
  const measured=r.source==="measured";
  const elapsed=measured && typeof r.elapsedMs==="number" && Number.isFinite(r.elapsedMs) && r.elapsedMs>=0?r.elapsedMs:null;
  const usage=measured && Number.isSafeInteger(r.inputTokens) && Number.isSafeInteger(r.outputTokens)?estimate(r.model,r.inputTokens,r.outputTokens):null;
  const semantic=Array.isArray(r.checks) && r.checks.length===fixture.checks.length && r.checks.every((v:unknown)=>typeof v==="boolean")?r.checks:null;
  return{fixtureId:fixture.id,model:r.model,source:r.source,formatAccepted:validateSummary(r.response)!==undefined,semanticChecks:semantic,elapsedMs:elapsed,estimatedUsage:usage};
 });
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
 const fixtures=JSON.parse(readFileSync(new URL("../docs/qa/issue-84/fixtures.json",import.meta.url),"utf8"));
 if(!process.argv[2])console.log(JSON.stringify({status:"not_measured",modelSelected:null,fixtureCount:fixtures.length,models:SUMMARY_MODELS,illustrativeTokens:{input:1000,output:100},estimates:SUMMARY_MODELS.map(model=>({model,...estimate(model,1000,100)}))},null,2));
 else console.log(JSON.stringify(evaluate(JSON.parse(readFileSync(process.argv[2],"utf8")),fixtures),null,2));
}
