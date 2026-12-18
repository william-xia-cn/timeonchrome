import type { Env } from '../db/middleware';
import { addDays } from './usagePlanCalendar.mjs';
import { readRawSegments } from './accountReconciliationV2';
import { projectWeb } from './effectiveWebUsage';
import { configuredWebUsageRollout } from './effectiveGate';
import { readManifestAccountV2 } from './profileAccountsV2';
import { canonicalHash, validSeconds } from './usagePlanEvidence.mjs';
import { adaptPublishedApplicationPlanFacts, adaptPublishedWebPlanFacts } from './usagePlanEvidenceAdapters';

export type PublishedEvidenceEnv=Env & {
  USAGE_PLAN_PUBLISHED_EVIDENCE_ENABLED?:string;
  RUNTIME_COMPUTER_USAGE?:{fetch?(request:Request):Promise<Response>};
};
type Scope={accountId:string;profileId:string;weekStart:string;through:string};
type Head={date:string;device_id:string;manifest_id:string;revision:number;raw_fact_hash:string;stats_hash:string;generated_at:number};
type Device={id:string;created_at:number;unbound_at:number|null;status:string};
type WebState={version:number;revision:number;activated:number|null};
type AppSnapshot=Parameters<typeof adaptPublishedApplicationPlanFacts>[1]['snapshot'];
type RuntimeReply={accountId:string;childId:string;fromDate:string;toDate:string;basis:string;revision:number;
  days?: Array<{date:string;snapshot:AppSnapshot|null}>};

const DAY=86400000, hex=/^[a-f0-9]{64}$/;
const dayStart=(date:string)=>Date.parse(date+'T00:00:00+08:00');

async function readWebBasis(env:PublishedEvidenceEnv,scope:Scope){
  const {accountId,profileId,weekStart,through}=scope;
  const [identity,heads,devices]=await env.DB.batch([
    env.DB.prepare(`SELECT p.version,COALESCE(k.revision,0) AS revision,w.activated_at AS activated FROM profiles p
      LEFT JOIN effective_web_clock_v1 k ON k.profile_id=p.id
      LEFT JOIN effective_web_week_v1 w ON w.profile_id=p.id AND w.week=?3
      WHERE p.account_id=?1 AND p.id=?2`).bind(accountId,profileId,weekStart),
    env.DB.prepare(`SELECT date,device_id,manifest_id,revision,raw_fact_hash,stats_hash,generated_at FROM device_account_heads_v2
      WHERE profile_id=? AND date BETWEEN ? AND ? ORDER BY date,device_id LIMIT 65`).bind(profileId,weekStart,through),
    env.DB.prepare(`SELECT id,created_at,unbound_at,COALESCE(status,'bound') AS status FROM devices
      WHERE profile_id=? AND (created_at IS NULL OR created_at<?) ORDER BY id LIMIT 129`)
      .bind(profileId,dayStart(through)+DAY),
  ]);
  const state=identity.results[0] as WebState|undefined;
  if(!state||!validSeconds(state.revision)||!validSeconds(state.version)||
    heads.results.length>64||devices.results.length>128||
    (state.activated===null&&configuredWebUsageRollout(env,profileId,weekStart)))throw Error('PLAN_WEB_BASIS_UNAVAILABLE');
  const deviceIds=new Set((devices.results as Device[]).map(row=>row.id));
  if((heads.results as Head[]).some(head=>!deviceIds.has(head.device_id)))throw Error('PLAN_WEB_BINDING_UNAVAILABLE');
  return {state,heads:heads.results as Head[],devices:devices.results as Device[],
    basis:JSON.stringify([state,heads.results,devices.results])};
}

async function application(env:PublishedEvidenceEnv,scope:Scope,webActivated:boolean,basis?:string) {
  const {accountId,profileId:childId,weekStart:fromDate,through:toDate}=scope;
  const response=await env.RUNTIME_COMPUTER_USAGE?.fetch?.(new Request('https://runtime-capability/readUsagePlanApplication',{
    method:'POST',headers:{'content-type':'application/json'},signal:AbortSignal.timeout(5000),
    body:JSON.stringify({accountId,childId,fromDate,toDate,webActivated,basis}),
  }));
  if(!response?.ok)throw Error('PLAN_APPLICATION_BASIS_UNAVAILABLE');
  const data=await response.json<RuntimeReply>();
  if(data?.accountId!==accountId||data.childId!==childId||data.fromDate!==fromDate||data.toDate!==toDate||
    !hex.test(data.basis)||!validSeconds(data.revision)||(basis!==undefined&&basis!==data.basis))
    throw Error('PLAN_APPLICATION_SCOPE_MISMATCH');
  return data;
}

/** 仅把已发布事实投影为计划占用证据。读路径不激活、不补记、不确认采用。 */
export async function readPublishedUsagePlanEvidence(env:PublishedEvidenceEnv,scope:Scope,now:number) {
  const web=await readWebBasis(env,scope);
  const webActivated=web.state.activated!==null;
  const [app,effective]=await Promise.all([
    application(env,scope,webActivated),
    projectWeb(env,scope.profileId,scope.weekStart,scope.through),
  ]);
  const dates=[];
  for(let date=scope.weekStart;date<=scope.through;date=addDays(date,1))dates.push(date);
  if(dates.length>7||effective.revision!==web.state.revision||!app.days||app.days.length!==dates.length||
    app.days.some((row,index)=>row?.date!==dates[index]))throw Error('PLAN_EVIDENCE_BASIS_MISMATCH');

  const dayOrdinal=(dayStart(scope.through)+28800000)/DAY;
  const executionSequence=2*(web.state.revision+app.revision+web.state.version)+dayOrdinal+Number(webActivated);
  if(!validSeconds(executionSequence))throw Error('PLAN_EVIDENCE_SEQUENCE_OVERFLOW');
  const effectiveRevision='published:'+await canonicalHash([scope,web.state,app.revision]);
  const days=[];
  let rawBudget=20000;
  for(const [index,date] of dates.entries()){
    const missing={date,coverageComplete:false,emptyKinds:[],expected:[],manifests:[]};
    const heads=web.heads.filter(head=>head.date===date);
    const appDay=app.days[index].snapshot;
    if(!heads.length||!appDay){days.push(missing);continue;}
    const sources=new Set(heads.map(head=>head.device_id));
    const through=Math.min(dayStart(date)+DAY,Math.max(...heads.map(head=>head.generated_at)));
    if(web.devices.some(device=>!validSeconds(device.created_at)||(device.created_at<through&&
      (device.unbound_at===null||device.unbound_at>dayStart(date))&&!sources.has(device.id)))||
      effective.missing.some(item=>item.date===date)||effective.days.some(day=>day.date===date&&!day.complete)||
      effective.corrections.some(item=>item.date===date&&!sources.has(item.deviceId))){
      days.push(missing);continue;
    }

    const dayScope={accountId:scope.accountId,profileId:scope.profileId,date,effectiveRevision,now};
    const appManifest=await adaptPublishedApplicationPlanFacts(dayScope,{snapshot:appDay,accountId:scope.accountId,
      profileId:scope.profileId,date,scope:'all',effectiveRevision,authorityVerified:true});
    if(!appManifest){days.push(missing);continue;}

    const manifests=[];
    for(const head of heads) {
      const account=await readManifestAccountV2(env,head.manifest_id);
      if(!account||account.deviceId!==head.device_id||account.generatedAt!==head.generated_at)
        throw Error('PLAN_WEB_PUBLICATION_UNAVAILABLE');
      if(!validSeconds(account.rawFactCount)||account.rawFactCount>rawBudget)break;
      rawBudget-=account.rawFactCount;
      const raw=await readRawSegments(env,scope.profileId,head.device_id,date,account.generatedAt);
      const corrections=effective.corrections.filter(row=>row.date===date&&row.deviceId===head.device_id);
      const projected=await adaptPublishedWebPlanFacts(dayScope,{account,head:{manifestId:head.manifest_id,revision:head.revision,
        rawFactHash:head.raw_fact_hash,statsHash:head.stats_hash},raw,corrections,effectiveRevision,coverageVerified:true});
      if(!projected)break;
      manifests.push(projected);
    }
    if(manifests.length!==heads.length){days.push(missing);continue;}
    const combined=[...manifests,appManifest];
    const expected=combined.map(({kind,source,manifestId,revision,rawHash,factCount,projectionHash,evidenceCutoffMs})=>
      ({kind,source,manifestId,revision,rawHash,factCount,projectionHash,evidenceCutoffMs}));
    days.push({date,coverageComplete:true,emptyKinds:[],expected,manifests:combined});
  }

  // Runtime 的最终 SELECT 落在两次相同的 Guardian 读视图之间。
  if(web.basis!==(await readWebBasis(env,scope)).basis)throw Error('PLAN_WEB_BASIS_CHANGED');
  const currentApp=await application(env,scope,webActivated,app.basis);
  if(currentApp.revision!==app.revision||web.basis!==(await readWebBasis(env,scope)).basis)
    throw Error('PLAN_EVIDENCE_BASIS_CHANGED');
  return {...scope,effectiveRevision,executionSequence,days};
}
