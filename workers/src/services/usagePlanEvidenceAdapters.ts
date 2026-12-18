import { applicationQuotaBucketsSeconds } from '@timeonchrome/app-runtime-contracts/source-statistics';
import { buildAuditDeviceAccountFromSegments, compareDeviceAccountAudit } from '../../../extension/core/account-reconciliation-v2.js';
import { hashDeviceAccountValue, validateDeviceAccountRows } from '../../../extension/core/device-account-v2.js';
import { canonicalHash, validSeconds } from './usagePlanEvidence.mjs';
import type { DeviceAccountManifestV2 } from './profileAccountsV2';
import type { UsageAccountingCorrection } from './usageAccountingCorrections';

type Scope = { accountId:string;profileId:string;date:string;effectiveRevision:string;now:number };
type ProjectionRow = { id:string;seconds:number;endMs:number;category:string;originalCategory:string;quotaBucket:string;duplicateWeb:boolean };
const DAY = 86400000;
const hash = /^[a-f0-9]{64}$/;
const webCategory = (value: string) => ({
  pending_composite:'unclassified',restricted:'rest',restrictedEntertainment:'rest',rejected:'rest',
}[value] ?? value);
function ordered(rows: ProjectionRow[]) {
  return [...rows].sort((a,b)=>a.id.localeCompare(b.id));
}
async function stamped<T extends object>(scope: Scope, source: T, rows: ProjectionRow[]) {
  return {...source,accountId:scope.accountId,profileId:scope.profileId,date:scope.date,effectiveRevision:scope.effectiveRevision,
    projectionHash:await canonicalHash({effectiveRevision:scope.effectiveRevision,rows:ordered(rows)}),
    published:true,complete:true,originalVerified:true,rows};
}

/** 当天的网页汇总未提供结算截止。仅接收该设备日发布头、完整原段及其有效更正。 */
export async function adaptPublishedWebPlanFacts(scope: Scope, input: {
  account:DeviceAccountManifestV2; head:{manifestId:string;revision:number;rawFactHash:string;statsHash:string};
  raw:any[]; corrections:UsageAccountingCorrection[]; effectiveRevision:string; coverageVerified:boolean;
}) {
  const {account,head,raw,corrections}=input;
  const start=Date.parse(scope.date+'T00:00:00+08:00');
  if(!input.coverageVerified || input.effectiveRevision!==scope.effectiveRevision ||
    account.profileId!==scope.profileId || account.date!==scope.date || !account.complete || account.lossCount!==0 ||
    account.manifestId!==head.manifestId || account.revision!==head.revision || account.rawFactHash!==head.rawFactHash ||
    account.statsHash!==head.statsHash || !hash.test(account.rawFactHash) || !hash.test(account.statsHash) ||
    !validSeconds(account.generatedAt) || account.generatedAt<start || account.generatedAt>scope.now ||
    account.committedAt<account.generatedAt || account.committedAt>scope.now ||
    raw.length!==account.rawFactCount || raw.length>20000 || new Set(raw.map(row=>row.id)).size!==raw.length) return null;

  let audit: Awaited<ReturnType<typeof buildAuditDeviceAccountFromSegments>>;
  try {audit=await buildAuditDeviceAccountFromSegments(account.date,raw);}
  catch {return null;}
  const stats=validateDeviceAccountRows(account.rows,account.date);
  if(!stats.ok || await hashDeviceAccountValue(account.rows)!==account.statsHash) return null;
  const comparison=compareDeviceAccountAudit({...account,totalSeconds:stats.totalSeconds},audit);
  if(!comparison.rawFactHashMatched || comparison.rawFactCountDelta!==0 ||
    comparison.totalSecondsDelta!==0 || comparison.rowDifferenceCount!==0) return null;

  const byId=new Map(corrections.map(item=>[item.segmentId,item]));
  if(byId.size!==corrections.length) return null;
  const rows: ProjectionRow[]=[];
  for(const fact of raw) {
    if(!validSeconds(fact.durationSeconds) || !validSeconds(fact.startMs) || !validSeconds(fact.endMs) ||
      fact.startMs<start || fact.startMs>fact.endMs || fact.endMs>Math.min(account.generatedAt,start+DAY) ||
      fact.date!==scope.date) return null;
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
    const original=counted?webCategory(fact.targetClassificationAtTime):'other';
    const category=counted?webCategory(change?.effectiveTargetClassification??fact.targetClassificationAtTime):'other';
    rows.push({id:fact.id,seconds:counted?fact.durationSeconds:0,endMs:fact.endMs,
      originalCategory:original,category,quotaBucket:counted?webCategory(bucket):'other',duplicateWeb:false});
  }
  if(byId.size) return null;
  return stamped(scope,{kind:'web',source:account.deviceId,manifestId:account.manifestId,
    revision:account.revision,rawHash:account.rawFactHash,factCount:account.rawFactCount,
    evidenceCutoffMs:account.generatedAt},rows);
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
