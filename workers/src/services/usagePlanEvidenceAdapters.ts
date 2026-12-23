import { applicationQuotaBucketsSeconds } from '@timeonchrome/app-runtime-contracts/source-statistics';
import { buildAuditDeviceAccountFromSegments, compareDeviceAccountAudit } from '../../../extension/core/account-reconciliation-v2.js';
import { hashDeviceAccountValue, validateDeviceAccountRows } from '../../../extension/core/device-account-v2.js';
import { hashUsageSegmentContent } from '../../../extension/core/usage-segment-integrity.js';
import { matchesWebCorrectionStats } from './accountReconciliationV2';
import { canonicalHash, validSeconds, WEB_PLAN_TOLERANCE_SECONDS } from './usagePlanEvidence.mjs';
import type { DeviceAccountManifestV2 } from './profileAccountsV2';
import type { UsageAccountingCorrection } from './usageAccountingCorrections';

type Scope = { accountId:string;profileId:string;date:string;effectiveRevision:string;now:number };
type ProjectionRow = { id:string;seconds:number;endMs:number;category:string|null;originalCategory:string|null;quotaBucket:string;duplicateWeb:boolean };
const DAY = 86400000;
const MAX_MEMBER_CANDIDATES=16;
const projectionId=/^[a-zA-Z0-9:_-]{1,128}$/;
const categories=new Set(['study','composite','unclassified','rest','blocked','other']);
const explicitBuckets=new Set(['study','composite','rest','other']);
type ExcludedFact={id:string;seconds:number};
export type WebMembers={members:any[];excluded?:any;correctionStatsMatched:boolean};
const hash = /^[a-f0-9]{64}$/;
const webCategory = (value: string) => ({
  pending_composite:'unclassified',restricted:'rest',restrictedEntertainment:'rest',rejected:'rest',
}[value] ?? value);
function ordered(rows: ProjectionRow[]) {
  return [...rows].sort((a,b)=>a.id.localeCompare(b.id));
}
async function stamped<T extends object>(scope: Scope, source: T, rows: ProjectionRow[], excluded?:ExcludedFact) {
  return {...source,accountId:scope.accountId,profileId:scope.profileId,date:scope.date,effectiveRevision:scope.effectiveRevision,
    projectionHash:await canonicalHash({effectiveRevision:scope.effectiveRevision,rows:ordered(rows),...(excluded?{excluded}:{})}),
    ...(excluded?{excluded}:{}),
    published:true,complete:true,originalVerified:true,rows};
}

function validFact(fact:any,scope:Scope,account:DeviceAccountManifestV2) {
  const start=Date.parse(scope.date+'T00:00:00+08:00');
  return typeof fact?.id==='string'&&projectionId.test(fact.id)&&fact.date===scope.date&&validSeconds(fact.durationSeconds)&&fact.durationSeconds<=DAY/1000&&
    validSeconds(fact.startMs)&&validSeconds(fact.endMs)&&fact.startMs>=start&&fact.startMs<=fact.endMs&&
    fact.endMs<=Math.min(account.generatedAt,start+DAY);
}

/** 只验证云端已经发布的成员。多一条时仅用可见候选做有界的哈希匹配。 */
export async function readPublishedWebPlanMembers(scope:Scope,account:DeviceAccountManifestV2,raw:any[]):Promise<WebMembers|null> {
  const start=Date.parse(scope.date+'T00:00:00+08:00');
  if(account.profileId!==scope.profileId||account.date!==scope.date||!account.complete||account.lossCount!==0||
    !hash.test(account.rawFactHash)||!hash.test(account.statsHash)||!validSeconds(account.generatedAt)||
    account.generatedAt<start||account.generatedAt>scope.now||account.committedAt<account.generatedAt||
    account.committedAt>scope.now||!validSeconds(account.rawFactCount)||raw.length>20000||
    raw.length<account.rawFactCount||raw.length>account.rawFactCount+1||
    new Set(raw.map(row=>row?.id)).size!==raw.length||raw.some(row=>!validFact(row,scope,account)))return null;
  if(account.rawFactCount===0&&(!account.manifestVerified||raw.length!==0))return null;
  const stats=validateDeviceAccountRows(account.rows,account.date);
  if(!stats.ok||await hashDeviceAccountValue(account.rows)!==account.statsHash)return null;

  let members=raw,excluded:any;
  if(raw.length===account.rawFactCount+1) {
    const difference=raw.reduce((sum,fact)=>sum+fact.durationSeconds,0)-stats.totalSeconds;
    if(!account.manifestVerified||!validSeconds(difference)||!difference||difference>WEB_PLAN_TOLERANCE_SECONDS)return null;
    let fullAudit:Awaited<ReturnType<typeof buildAuditDeviceAccountFromSegments>>;
    try {fullAudit=await buildAuditDeviceAccountFromSegments(account.date,raw);}catch{return null;}
    const delta=compareDeviceAccountAudit({...account,totalSeconds:stats.totalSeconds},fullAudit);
    const domains=delta.rowDifferences.filter(row=>row.bucket.kind==='daily_domain');
    if(domains.length!==1||domains[0].deltaSeconds!==difference)return null;
    const route=domains[0].bucket;
    const candidates=raw.filter(fact=>fact.channel==='active'&&fact.durationSeconds===difference&&
      fact.domain===route.subject&&fact.channel===route.channel&&fact.mode===route.mode&&
      fact.endMs>fact.startMs&&explicitBuckets.has(fact.quotaBucketAtTime));
    if(!candidates.length||candidates.length>MAX_MEMBER_CANDIDATES)return null;
    const hashes:Array<{id:string;contentHash:string}>=[];
    for(let offset=0;offset<raw.length;offset+=64)hashes.push(...await Promise.all(
      raw.slice(offset,offset+64).map(async fact=>({id:fact.id as string,contentHash:await hashUsageSegmentContent(fact)}))));
    hashes.sort((left,right)=>left.id.localeCompare(right.id));
    for(const candidate of candidates){
      if(await hashDeviceAccountValue(hashes.filter(fact=>fact.id!==candidate.id))!==account.rawFactHash)continue;
      if(excluded)return null;
      excluded=candidate;
    }
    if(!excluded)return null;
    members=raw.filter(fact=>fact.id!==excluded.id);
  }
  try {
    const audit=await buildAuditDeviceAccountFromSegments(account.date,members);
    const compared=compareDeviceAccountAudit({...account,totalSeconds:stats.totalSeconds},audit);
    if(!compared.rawFactHashMatched||compared.rawFactCountDelta!==0||compared.totalSecondsDelta!==0||
      compared.rowDifferenceCount!==0)return null;
    return {members,excluded,correctionStatsMatched:matchesWebCorrectionStats(account,audit,compared,members)};
  } catch {return null;}
}

/** 当天网页没有结算截止。计划只消费同一发布和已核对更正下的可信成员。 */
export async function adaptPublishedWebPlanFacts(scope: Scope, input: {
  account:DeviceAccountManifestV2; head:{manifestId:string;revision:number;rawFactHash:string;statsHash:string};
  raw:any[]; corrections:UsageAccountingCorrection[]; effectiveRevision:string; coverageVerified:boolean;
  proof?:WebMembers|null;
}) {
  const {account,head,raw,corrections}=input;
  if(!input.coverageVerified||input.effectiveRevision!==scope.effectiveRevision||
    account.manifestId!==head.manifestId||account.revision!==head.revision||account.rawFactHash!==head.rawFactHash||
    account.statsHash!==head.statsHash)return null;
  const proof=input.proof===undefined?await readPublishedWebPlanMembers(scope,account,raw):input.proof;
  if(!proof||corrections.some(change=>change.segmentId===proof.excluded?.id))return null;
  const byId=new Map(corrections.map(item=>[item.segmentId,item]));
  if(byId.size!==corrections.length) return null;
  const rows: ProjectionRow[]=[];
  for(const fact of proof.members) {
    const change=byId.get(fact.id);
    const bucket=fact.quotaBucketAtTime||fact.mode;
    if(change) {
      if(change.profileId!==account.profileId || change.deviceId!==account.deviceId || change.date!==account.date ||
        change.channel!==fact.channel || change.domain!==fact.domain || change.startMs!==fact.startMs || change.endMs!==fact.endMs ||
        change.durationSeconds!==fact.durationSeconds || change.originalMode!==fact.mode ||
        (change.originalQuotaBucket||change.originalMode)!==bucket ||
        (change.originalTargetClassification??null)!==(fact.targetClassificationAtTime??null)) return null;
      byId.delete(fact.id);
    }
    const counted=fact.channel==='active' && fact.durationSeconds>0;
    const unknown=counted&&fact.targetClassificationAtTime==null;
    if(unknown&&(!account.manifestVerified||!explicitBuckets.has(fact.quotaBucketAtTime)||
      (change&&change.effectiveTargetClassification==null)))return null;
    const original=counted?unknown?null:webCategory(fact.targetClassificationAtTime):'other';
    const category=counted&&change?webCategory(change.effectiveTargetClassification):original;
    const quotaBucket=counted?webCategory(bucket):'other';
    if((original!==null&&!categories.has(original))||(category!==null&&!categories.has(category))||
      (!explicitBuckets.has(quotaBucket)&&quotaBucket!=='unclassified'))return null;
    rows.push({id:fact.id,seconds:counted?fact.durationSeconds:0,endMs:fact.endMs,
      originalCategory:original,category,quotaBucket,duplicateWeb:false});
  }
  if(byId.size) return null;
  return stamped(scope,{kind:'web',source:account.deviceId,manifestId:account.manifestId,
    revision:account.revision,rawHash:account.rawFactHash,factCount:account.rawFactCount,
    evidenceCutoffMs:account.generatedAt},rows,proof.excluded?{id:proof.excluded.id,seconds:proof.excluded.durationSeconds}:undefined);
}

type ApplicationReference={manifestId:string;revision:number;hash:string;settledThroughMs:number|null};
type ApplicationRead={
  complete:boolean; reasonCodes?:string[]; references:ApplicationReference[];
  applicationUsage:{complete:boolean;reasonCodes?:string[];nonSpecialCategories:Record<string,number>;nonSpecialTotal:number;specialTotal:number};
};

/** 接受 Runtime 已核定的 application/all 非特殊分类并集。三项预算桶来源于现有纯函数。 */
export async function adaptPublishedApplicationPlanFacts(scope: Scope, input:{
  snapshot:ApplicationRead;accountId:string;profileId:string;date:string;scope:'all';
  effectiveRevision:string;authorityVerified:boolean;emptyConfirmed?:boolean;
}) {
  const {snapshot}=input;
  const usage=snapshot?.applicationUsage;
  const start=Date.parse(scope.date+'T00:00:00+08:00'), end=start+DAY;
  if(input.authorityVerified!==true || input.scope!=='all' || input.accountId!==scope.accountId ||
    input.profileId!==scope.profileId || input.date!==scope.date || input.effectiveRevision!==scope.effectiveRevision ||
    snapshot?.complete!==true || snapshot.reasonCodes?.length || usage?.complete!==true || usage.reasonCodes?.length ||
    !usage.nonSpecialCategories || !validSeconds(usage.nonSpecialTotal) || !validSeconds(usage.specialTotal) ||
    Object.entries(usage.nonSpecialCategories).some(([key,seconds])=>
      !['study','composite','unclassified','restrictedEntertainment','other','blocked'].includes(key) || !validSeconds(seconds)) ||
    Object.values(usage.nonSpecialCategories).reduce((sum,seconds)=>sum+seconds,0)!==usage.nonSpecialTotal ||
    Number(usage.nonSpecialCategories.blocked||0)>0 || !Array.isArray(snapshot.references) || snapshot.references.length>128 ||
    snapshot.references.some(ref=>!ref || typeof ref.manifestId!=='string'))
    return null;
  const refs = [...snapshot.references].sort((a,b)=>a.manifestId.localeCompare(b.manifestId));
  if (new Set(refs.map(ref=>ref.manifestId)).size!==refs.length ||
    refs.some(ref=>!ref.manifestId || !validSeconds(ref.revision) || ref.revision===0 || !hash.test(ref.hash) ||
      !validSeconds(ref.settledThroughMs) || ref.settledThroughMs!<start || ref.settledThroughMs!>Math.min(scope.now,end)) ||
    (!refs.length && !(input.emptyConfirmed===true && usage.nonSpecialTotal===0 && usage.specialTotal===0))) return null;
  const buckets=applicationQuotaBucketsSeconds(usage.nonSpecialCategories);
  if(Object.values(buckets).reduce((sum,n)=>sum+n,0)>usage.nonSpecialTotal) return null;
  const explained={...buckets,other:usage.nonSpecialCategories.other??0};
  const manifestHash=await canonicalHash({refs,explained,effectiveRevision:scope.effectiveRevision});
  // 可证的空清单以自然日起点标定证据范围，不合成一份来源结算回执。
  const cutoff=refs.length?Math.max(...refs.map(ref=>ref.settledThroughMs!)):start;
  const rows=Object.entries(explained).map(([kind,seconds])=>({
    id:'union:'+kind,seconds,category:kind,originalCategory:kind,quotaBucket:kind,endMs:cutoff,duplicateWeb:false,
  }));
  return stamped(scope,{kind:'application',source:'application-all',manifestId:'union:'+manifestHash,
    revision:Math.max(1,...refs.map(ref=>ref.revision)),rawHash:manifestHash,factCount:refs.length,
    evidenceCutoffMs:cutoff,nonSpecialUnion:true},rows);
}
