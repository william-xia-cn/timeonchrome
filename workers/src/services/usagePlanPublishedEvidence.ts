import type { Env } from '../db/middleware';
import { addDays } from './usagePlanCalendar.mjs';
import { readRawSegments } from './accountReconciliationV2';
import { projectWeb } from './effectiveWebUsage';
import { configuredWebUsageRollout } from './effectiveGate';
import { readManifestAccountV2 } from './profileAccountsV2';
import { canonicalHash, validSeconds } from './usagePlanEvidence.mjs';
import { adaptPublishedApplicationPlanFacts, adaptPublishedWebPlanFacts, readPublishedWebPlanMembers } from './usagePlanEvidenceAdapters';

export type PublishedEvidenceEnv=Env & {
  USAGE_PLAN_PUBLISHED_EVIDENCE_ENABLED?:string;
  RUNTIME_COMPUTER_USAGE?:{fetch?(request:Request):Promise<Response>};
};
type Scope={accountId:string;profileId:string;weekStart:string;through:string};
type Head={date:string;device_id:string;manifest_id:string;revision:number;raw_fact_hash:string;stats_hash:string;generated_at:number;zero_has_raw:number};
type Device={id:string;created_at:number;unbound_at:number|null;last_seen:number|null};
type Limits={signal:AbortSignal;deadline:number};
type Sequence={through_date:string;fingerprint:string;sequence:number};
type WebState={version:number;revision:number;activated:number|null};
type AppSnapshot=Parameters<typeof adaptPublishedApplicationPlanFacts>[1]['snapshot'];
type RuntimeReply={accountId:string;childId:string;fromDate:string;toDate:string;basis:string;revision:number;
  days?: Array<{date:string;snapshot:AppSnapshot|null;lowerBoundSnapshot?:AppSnapshot}>};

const DAY=86400000, SILENCE_MS=7*DAY, hex=/^[a-f0-9]{64}$/;
const dayStart=(date:string)=>Date.parse(date+'T00:00:00+08:00');

async function readWebBasis(env:PublishedEvidenceEnv,scope:Scope,withSequence=false){
  const {accountId,profileId,weekStart,through}=scope;
  const [identity,heads,devices,activity,cursor]=await env.DB.batch([
    env.DB.prepare(`SELECT p.version,COALESCE(k.revision,0) AS revision,w.activated_at AS activated FROM profiles p
      LEFT JOIN effective_web_clock_v1 k ON k.profile_id=p.id
      LEFT JOIN effective_web_week_v1 w ON w.profile_id=p.id AND w.week=?3
      WHERE p.account_id=?1 AND p.id=?2`).bind(accountId,profileId,weekStart),
    env.DB.prepare(`SELECT h.date,h.device_id,h.manifest_id,h.revision,h.raw_fact_hash,h.stats_hash,h.generated_at,
      CASE WHEN m.raw_fact_count=0 THEN EXISTS (
        SELECT 1 FROM usage_segments_v1 s WHERE s.profile_id=h.profile_id AND s.device_id=h.device_id AND s.date=h.date
      ) ELSE 0 END AS zero_has_raw
      FROM device_account_heads_v2 h LEFT JOIN device_account_manifests_v2 m ON m.id=h.manifest_id
      WHERE h.profile_id=? AND h.date BETWEEN ? AND ? ORDER BY h.date,h.device_id LIMIT 65`).bind(profileId,weekStart,through),
    env.DB.prepare(`SELECT id,created_at,unbound_at,last_seen FROM devices
      WHERE profile_id=? AND (created_at IS NULL OR created_at<?) ORDER BY id LIMIT 129`)
      .bind(profileId,dayStart(through)+DAY),
    env.DB.prepare(`WITH heads AS (SELECT date,device_id FROM device_account_heads_v2
        WHERE profile_id=?1 AND date BETWEEN ?2 AND ?3)
      SELECT date FROM usage_segments_v1 s WHERE profile_id=?1 AND date BETWEEN ?2 AND ?3
        AND NOT EXISTS (SELECT 1 FROM heads h WHERE h.date=s.date AND h.device_id=s.device_id)
      UNION
      SELECT date FROM device_account_manifests_v2 s WHERE profile_id=?1 AND date BETWEEN ?2 AND ?3
        AND NOT EXISTS (SELECT 1 FROM heads h WHERE h.date=s.date AND h.device_id=s.device_id)
      UNION
      SELECT date FROM device_account_sync_events_v2 s WHERE profile_id=?1 AND date BETWEEN ?2 AND ?3
        AND NOT EXISTS (SELECT 1 FROM heads h WHERE h.date=s.date AND h.device_id=s.device_id)
      ORDER BY date`).bind(profileId,weekStart,through),
    ...(withSequence?[env.DB.prepare(`SELECT through_date,fingerprint,sequence FROM usage_plan_evidence_sequence_v1
      WHERE profile_id=?`).bind(profileId)]:[]),
  ]);
  const state=identity.results[0] as WebState|undefined;
  if(!state||!validSeconds(state.revision)||!validSeconds(state.version)||
    heads.results.length>64||devices.results.length>128||
    (state.activated===null&&configuredWebUsageRollout(env,profileId,weekStart)))throw Error('PLAN_WEB_BASIS_UNAVAILABLE');
  const activityDates=activity.results.map(row=>(row as {date:string}).date);
  const deviceDays=(devices.results as Device[]).map(({last_seen,...device})=>[
    device,validSeconds(last_seen)?Math.floor((last_seen!+28800000)/DAY):null,
  ]);
  return {state,heads:heads.results as Head[],devices:devices.results as Device[],activityDates,
    cursor:cursor?.results[0] as Sequence|undefined,
    basis:JSON.stringify([state,heads.results,deviceDays,activityDates])};
}

async function publishSequence(env:PublishedEvidenceEnv,scope:Scope,cursor:Sequence|undefined,
  fingerprint:string,minimum:number,policyVersion:number,limits?:Limits) {
  limits?.signal.throwIfAborted();
  if(cursor&&(!validSeconds(cursor.sequence)||cursor.through_date>scope.through))
    throw Error('PLAN_EVIDENCE_SEQUENCE_CHANGED');
  if(cursor?.through_date===scope.through&&cursor.fingerprint===fingerprint&&cursor.sequence>=minimum)
    return cursor.sequence;
  const sequence=Math.max(minimum,(cursor?.sequence??0)+1);
  if(!validSeconds(sequence))throw Error('PLAN_EVIDENCE_SEQUENCE_OVERFLOW');
  // 不更新时间的重复读不会写库；并行读只能替换自己开始时读到的那一版。
  // 在同一写事务内核对胜方，避免从读副本或随后变化的视图复用库中序号。
  const [write,read]=await env.DB.batch<Pick<Sequence,'sequence'>>([
    env.DB.prepare(`INSERT INTO usage_plan_evidence_sequence_v1
      (profile_id,through_date,fingerprint,sequence)
      SELECT p.id,?3,?4,?5 FROM profiles p WHERE p.id=?1 AND p.account_id=?2
      AND (?6 IS NULL OR EXISTS (SELECT 1 FROM usage_plan_evidence_sequence_v1 WHERE profile_id=p.id AND sequence=?6))
      ON CONFLICT(profile_id) DO UPDATE SET through_date=excluded.through_date,fingerprint=excluded.fingerprint,sequence=excluded.sequence
      WHERE usage_plan_evidence_sequence_v1.sequence=?6 AND usage_plan_evidence_sequence_v1.through_date<=excluded.through_date`)
      .bind(scope.profileId,scope.accountId,scope.through,fingerprint,sequence,cursor?.sequence??null),
    env.DB.prepare(`SELECT s.sequence FROM usage_plan_evidence_sequence_v1 s JOIN profiles p ON p.id=s.profile_id
      WHERE p.id=?1 AND p.account_id=?2 AND s.through_date=?3 AND s.fingerprint=?4 AND p.version=?5`)
      .bind(scope.profileId,scope.accountId,scope.through,fingerprint,policyVersion),
  ]);
  limits?.signal.throwIfAborted();
  if(write.success&&read.success) {
    const winner=read.results[0]?.sequence;
    if(write.meta.changes===1)return sequence;
    if(write.meta.changes===0&&validSeconds(winner)&&winner>=sequence)return winner;
  }
  throw Error('PLAN_EVIDENCE_SEQUENCE_CHANGED');
}

async function application(env:PublishedEvidenceEnv,scope:Scope,webActivated:boolean,basis?:string,limits?:Limits,display=false,includeBudgetProof=false) {
  const {accountId,profileId:childId,weekStart:fromDate,through:toDate}=scope;
  const signal=limits?.signal??AbortSignal.timeout(5000);
  signal.throwIfAborted();
  const response=await env.RUNTIME_COMPUTER_USAGE?.fetch?.(new Request('https://runtime-capability/readUsagePlanApplication',{
    method:'POST',headers:{'content-type':'application/json',
      ...(display?{'X-Usage-Plan-Display':'1'}:{}),
      ...(includeBudgetProof?{'X-Usage-Plan-Budget-Proof':'1'}:{}),
      ...(limits?{'X-Usage-Plan-Deadline-Ms':String(limits.deadline)}:{})},signal,
    body:JSON.stringify({accountId,childId,fromDate,toDate,webActivated,basis}),
  }));
  if(!response?.ok)throw Error('PLAN_APPLICATION_BASIS_UNAVAILABLE');
  const data=await response.json<RuntimeReply>();
  signal.throwIfAborted();
  if(data?.accountId!==accountId||data.childId!==childId||data.fromDate!==fromDate||data.toDate!==toDate||
    !hex.test(data.basis)||!validSeconds(data.revision)||(basis!==undefined&&basis!==data.basis))
    throw Error('PLAN_APPLICATION_SCOPE_MISMATCH');
  return data;
}

/** 仅把已发布事实投影为计划占用证据。读路径不激活、不补记、不确认采用。 */
export async function readPublishedUsagePlanEvidence(env:PublishedEvidenceEnv,scope:Scope,now:number,forExecution=false,limits?:Limits,display=false,includeBudgetProof=false) {
  limits?.signal.throwIfAborted();
  const web=await readWebBasis(env,scope,forExecution);
  const webActivated=web.state.activated!==null;
  // 只复用本次固定来源集。请求内失败不得回落到另一清单。
  const materials=new Map<string,ReturnType<typeof loadPublication>>();
  let rawBudget=20000;
  async function loadPublication(head:Pick<Head,'date'|'device_id'|'manifest_id'>) {
    limits?.signal.throwIfAborted();
    const account=await readManifestAccountV2(env,head.manifest_id,true);
    if(!account||account.profileId!==scope.profileId||account.deviceId!==head.device_id||account.date!==head.date)
      throw Error('PLAN_WEB_PUBLICATION_UNAVAILABLE');
    if(!validSeconds(account.rawFactCount)||account.rawFactCount>rawBudget)
      throw Error('PLAN_WEB_RAW_LIMIT');
    rawBudget-=account.rawFactCount;
    limits?.signal.throwIfAborted();
    // 多读第二个越界样本，防止真实多两条被截成可容忍的单条。
    const raw=await readRawSegments(env,scope.profileId,head.device_id,head.date,account.generatedAt,account.rawFactCount+2);
    const proof=await readPublishedWebPlanMembers({...scope,date:head.date,effectiveRevision:'',now},account,raw);
    return {account,raw,proof};
  }
  function publication(head:Pick<Head,'date'|'device_id'|'manifest_id'>) {
    let value=materials.get(head.manifest_id);
    if(!value){value=loadPublication(head);materials.set(head.manifest_id,value);}
    return value;
  }
  async function prefetch() {
    for(let offset=0;offset<web.heads.length;offset+=6)
      await Promise.all(web.heads.slice(offset,offset+6).map(publication));
  }
  const [app,effective]=await Promise.all([
    application(env,scope,webActivated,undefined,limits,display,includeBudgetProof),
    projectWeb(env,scope.profileId,scope.weekStart,scope.through,undefined,false,publication),
    prefetch(),
  ]);
  const dates=[];
  for(let date=scope.weekStart;date<=scope.through;date=addDays(date,1))dates.push(date);
  if(dates.length>7||effective.revision!==web.state.revision||!app.days||app.days.length!==dates.length||
    app.days.some((row,index)=>row?.date!==dates[index]))throw Error('PLAN_EVIDENCE_BASIS_MISMATCH');

  const dayOrdinal=(dayStart(scope.through)+28800000)/DAY;
  const legacySequence=2*(web.state.revision+app.revision+web.state.version)+dayOrdinal+Number(webActivated);
  if(!validSeconds(legacySequence))throw Error('PLAN_EVIDENCE_SEQUENCE_OVERFLOW');
  const effectiveRevision='published:'+await canonicalHash([scope,web.state,app.revision]);
  const days=[];
  const webManifests=new Map<string,Awaited<ReturnType<typeof adaptPublishedWebPlanFacts>>>();
  for(const head of web.heads) {
    const {account,raw,proof}=await publication(head);
    if(account.generatedAt!==head.generated_at)throw Error('PLAN_WEB_PUBLICATION_UNAVAILABLE');
    const corrections=effective.corrections.filter(row=>row.date===head.date&&row.deviceId===head.device_id);
    const dayScope={accountId:scope.accountId,profileId:scope.profileId,date:head.date,effectiveRevision,now};
    // 空发布覆盖的同设备日有任何后到原段，就必须等新发布重新核定。
    const blocked=head.zero_has_raw!==0||
      [...effective.affected].some(([source,day])=>source.manifestId===head.manifest_id&&!day.complete);
    const data=blocked?null:await adaptPublishedWebPlanFacts(dayScope,{account,head:{manifestId:head.manifest_id,revision:head.revision,
      rawFactHash:head.raw_fact_hash,statsHash:head.stats_hash},raw,proof,corrections,effectiveRevision,coverageVerified:true});
    webManifests.set(head.manifest_id,data);
  }
  const weeklyPublishers=new Set(web.heads.filter(head=>webManifests.get(head.manifest_id)).map(head=>head.device_id));
  for(const [index,date] of dates.entries()){
    const heads=web.heads.filter(head=>head.date===date);
    const appDay=app.days[index].snapshot;
    const sources=new Set(heads.map(head=>head.device_id));
    const through=heads.length?Math.min(dayStart(date)+DAY,Math.max(...heads.map(head=>head.generated_at))):0;
    const missingWeb=web.activityDates.includes(date)||web.devices.some(device=>{
      if(sources.has(device.id))return false;
      if(!validSeconds(device.created_at))return true;
      if(device.created_at>=through||(device.unbound_at!==null&&device.unbound_at<=dayStart(date)))return false;
      if(!validSeconds(device.last_seen)||device.last_seen!<device.created_at||device.last_seen!>now)return true;
      const start=dayStart(date);
      return weeklyPublishers.has(device.id)?device.last_seen!>=start&&device.last_seen!<start+DAY:
        device.last_seen!>=dayStart(scope.weekStart)-SILENCE_MS;
    })||
      effective.missing.some(item=>item.date===date)||effective.days.some(day=>day.date===date&&!day.complete)||
      effective.corrections.some(item=>item.date===date&&!sources.has(item.deviceId));

    const dayScope={accountId:scope.accountId,profileId:scope.profileId,date,effectiveRevision,now};
    const appManifest=appDay&&await adaptPublishedApplicationPlanFacts(dayScope,{snapshot:appDay,accountId:scope.accountId,
      profileId:scope.profileId,date,scope:'all',effectiveRevision,authorityVerified:true});
    // 缺其他分配的发布时只提供独立下限，不能提升整日覆盖或进入原有的摘要、统计和预览。
    const partial=includeBudgetProof&&appDay===null?app.days[index].lowerBoundSnapshot:null;
    const partialApplication=partial&&await adaptPublishedApplicationPlanFacts(dayScope,{snapshot:partial,accountId:scope.accountId,
      profileId:scope.profileId,date,scope:'all',effectiveRevision,authorityVerified:true});
    const manifests=heads.map(head=>webManifests.get(head.manifest_id)).filter(item=>item!=null);
    const combined=appManifest?[...manifests,appManifest]:manifests;
    const expected=combined.map(({kind,source,manifestId,revision,rawHash,factCount,projectionHash,evidenceCutoffMs})=>
      ({kind,source,manifestId,revision,rawHash,factCount,projectionHash,evidenceCutoffMs}));
    days.push({date,coverageComplete:!!appManifest&&heads.length>0&&!missingWeb&&manifests.length===heads.length,
      emptyKinds:[],expected,manifests:combined,
      ...(partialApplication?{partialApplication}:{}),
      ...(display?{applicationHours:(appDay as {displayHours?:unknown}|null)?.displayHours,
        members:new Map(await Promise.all(heads.map(async head=>[head.manifest_id,
          (await publication(head)).proof?.members] as const)))}:{})});
  }

  // Runtime 的最终 SELECT 落在两次相同的 Guardian 读视图之间。
  limits?.signal.throwIfAborted();
  if(web.basis!==(await readWebBasis(env,scope)).basis)throw Error('PLAN_WEB_BASIS_CHANGED');
  const currentApp=await application(env,scope,webActivated,app.basis,limits);
  if(currentApp.revision!==app.revision||web.basis!==(await readWebBasis(env,scope)).basis)
    throw Error('PLAN_EVIDENCE_BASIS_CHANGED');
  limits?.signal.throwIfAborted();
  const executionSequence=forExecution
    ?await publishSequence(env,scope,web.cursor,
      await canonicalHash(['verified-bucket-exhaustion-v2',effectiveRevision,days.map(day=>[day.date,day.coverageComplete,day.expected])]),
      legacySequence+1,web.state.version,limits)
    :legacySequence;
  return {...scope,effectiveRevision,executionSequence,days,writeGuard:{
    week:scope.weekStart,through:scope.through,webRevision:web.state.revision,activated:web.state.activated,
    heads:web.heads.map(({date,device_id,manifest_id,revision,raw_fact_hash,stats_hash})=>
      [date,device_id,manifest_id,revision,raw_fact_hash,stats_hash]),
  }};
}
