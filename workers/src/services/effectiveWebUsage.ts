import type {Env} from '../db/middleware';
import {resolveEffectiveBucket,validateEffectiveUsageWeek,type EffectiveDay,type Bucket,type Decision} from '@timeonchrome/app-runtime-contracts/effective-usage';
import {buildAuditDeviceAccountFromSegments,compareDeviceAccountAudit} from '../../../extension/core/account-reconciliation-v2.js';
import {validateDeviceAccountRows} from '../../../extension/core/device-account-v2.js';
import {splitSegmentByLocalHour} from '../../../extension/core/usage-segments.js';
import {readRawSegments} from './accountReconciliationV2';
import type {WebMembers} from './usagePlanEvidenceAdapters';
import {readManifestAccountV2,type DeviceAccountManifestV2} from './profileAccountsV2';
import {AUTO_RESTRICTED_REASON,correctionHourSlices,getBeijingWeekForTimestamp,listUsageAccountingCorrections,type UsageAccountingCorrection} from './usageAccountingCorrections';

type Rule={id:number;at_ms:number;decision:Decision;host:string|null;request_id:string|null;client_id:string|null};
const HOUR=3600000;
const valid=(v:string):v is Bucket=>['study','composite','rest','other'].includes(v);
const host=(s:string)=>s.trim().toLowerCase().replace(/^(www|m)\./,'').replace(/\.+$/,'');
export function configuredBlockedHosts(config:Record<string,unknown>) {
  const lists=Array.isArray(config.customBlockedSites)?config.customBlockedSites:[];
  const rules=Array.isArray(config.siteClassificationRulesV1)?config.siteClassificationRulesV1:[];
  return [...new Set([...lists,...rules.filter(r=>r?.targetType==='host'&&r.decision==='blocked')
    .map(r=>r.normalizedValue||r.targetValue)].filter((value):value is string=>typeof value==='string'&&!!value.trim()).map(host))];
}

export function webDecisionChanges(previous:any,next:any,fields:any,reset:unknown){
  const keys={customStudyList:'study',customCompositeList:'composite',customRestrictedEntertainmentList:'restricted',customBlockedSites:'blocked'};
  function collect(config:any){
    const values=new Map<string,string>();
    for(const [key,c] of Object.entries(keys))for(const item of config[key]||[])
      if(typeof item==='string')values.set(host(item),c);
    for(const item of config.siteClassificationRulesV1||[]){
      const value=item.normalizedValue||item.targetValue;
      if(item.targetType==='host'&&value&&['study','composite','reject','blocked'].includes(item.decision))
        values.set(host(value),item.decision==='reject'?'restricted':item.decision);
    }
    for(const item of config.siteUsageClassificationRulesV1||[])if(item.targetType==='host'&&item.classification==='other'&&(item.normalizedValue||item.targetValue))
      values.set(host(item.normalizedValue||item.targetValue),'other');
    return values;
  }
  const before=collect(previous),after=collect(next);
  const out=[...after].filter(([k,c])=>before.get(k)!==c && (Object.entries(keys).some(([key,label])=>
    label===c&&Array.isArray(fields[key])&&fields[key].some((v:unknown)=>typeof v==='string'&&host(v)===k))
    || c==='other'&&Array.isArray(fields.siteUsageClassificationRulesV1)
    || Array.isArray(fields.siteClassificationRulesV1)&&fields.siteClassificationRulesV1.some((v:any)=>v?.targetType==='host'&&host(v.normalizedValue||v.targetValue||'')===k))).map(([host,decision])=>({host,decision}));
  if(Array.isArray(reset))for(const value of new Set(reset)){
    if(typeof value!=='string'||!before.has(host(value))||after.has(host(value))||out.some(r=>r.host===host(value)))continue;
    const name=host(value);
    if(Object.keys(keys).every(k=>Array.isArray(fields[k]))||Array.isArray(fields.siteUsageClassificationRulesV1)&&before.get(name)==='other')
      out.push({host:name,decision:'unclassified'});
  }
  return out;
}

function applies(r:Rule,s:any){
  if(r.host){
    if(s.managedTargetType&&!['domain','subdomain'].includes(s.managedTargetType))return false;
    const key=s.managedTargetValue||s.domain||s.fallbackDomain;
    return !!key&&host(key)===host(r.host);
  }
  return ['unclassified','pending_composite'].includes(s.targetClassificationAtTime)&&!!s.targetRuleId && (s.targetRuleId===r.request_id||s.targetRuleId===r.client_id);
}

export function deriveWebDay(account:DeviceAccountManifestV2,raw:any[],rules:Rule[],prior:UsageAccountingCorrection[]){
  const changes:EffectiveDay['changes']=[],intervals:EffectiveDay['intervals']=[];
  const original={study:0,composite:0,rest:0,other:0};
  let totalSeconds=0,unknown=false;
  for(const r of account.rows)if(r.kind==='daily_target'&&r.channel==='active'){
    totalSeconds+=r.durationSeconds;
    const key:string=r.quotaBucket;
    if(valid(key))original[key]+=r.durationSeconds;else if(r.durationSeconds)unknown=true;
  }
  const buckets={...original};
  const base={date:account.date,baseRevision:account.revision,rawFactHash:account.rawFactHash,
    settledThroughMs:Math.min(account.generatedAt,Date.parse(account.date+'T00:00:00+08:00')+24*HOUR),
    totalSeconds,specialSeconds:0};
  const failed=(reason:string)=>({day:{...base,complete:false,reasonCodes:[reason],changes:[],intervals:[],buckets:original} as EffectiveDay,
    corrections:[] as UsageAccountingCorrection[]});
  if(unknown||!account.complete||account.lossCount)return failed('WEB_BASE_INCOMPLETE');
  const dayStart=Date.parse(account.date+'T00:00:00+08:00');
  const corrections:UsageAccountingCorrection[]=[];
  if(new Set(prior.map(c=>c.segmentId)).size!==prior.length)return failed('WEB_SOURCE_CONFLICT');
  const existing=new Map(prior.map(c=>[c.segmentId,c]));
  for(const s of raw){
    if(s.channel!=='active')continue;
    const old=existing.get(s.id);
    const zero=s.durationSeconds===0;
    if(!s.durationSeconds&&(!zero||!old))continue;
    const rule=zero?undefined:[...rules].reverse().find(r=>applies(r,s));
    if(!rule&&!old)continue;
    existing.delete(s.id);
    const from:string=zero?(s.quotaBucketAtTime||s.mode):s.quotaBucketAtTime;
    if(!valid(from))return failed('WEB_ORIGINAL_BUCKET_UNKNOWN');
    if(old&&(old.deviceId!==account.deviceId||old.profileId!==account.profileId||old.date!==s.date||
      old.channel!==s.channel||old.originalTargetClassification!==s.targetClassificationAtTime||
      (old.managedTargetId??null)!==(s.managedTargetId??null)||old.startMs!==s.startMs||old.endMs!==s.endMs||old.durationSeconds!==s.durationSeconds||
      old.originalQuotaBucket!==from||old.originalMode!==s.mode||old.domain!==s.domain))return failed('WEB_SOURCE_CONFLICT');
    if(s.date!==account.date||s.startMs<dayStart||s.endMs>base.settledThroughMs||
      s.endMs<s.startMs||(!zero&&s.endMs===s.startMs))
      return failed('WEB_INTERVAL_UNPROVEN');
    if(zero){
      if(old?.reasonCode!==AUTO_RESTRICTED_REASON||!s.targetRuleId||
        !['pending_composite','unclassified'].includes(s.targetClassificationAtTime)||
        old.effectiveMode!=='rest'||old.effectiveTargetClassification!=='restricted'||old.effectiveQuotaBucket!=='rest')
        return failed('WEB_SOURCE_CONFLICT');
      continue;
    }
    const borrowed=from==='rest'&&['composite','pending_composite','unclassified'].includes(s.targetClassificationAtTime);
    const to=rule?resolveEffectiveBucket(rule.decision,borrowed):old!.effectiveQuotaBucket;
    if(!to||!valid(to))return failed('WEB_EFFECTIVE_BUCKET_UNKNOWN');
    const classification=rule?(rule.decision==='unclassified'?'pending_composite':rule.decision):old!.effectiveTargetClassification;
    if(old&&rule&&old.reasonCode!==AUTO_RESTRICTED_REASON&&
      (old.effectiveQuotaBucket!==to||old.effectiveTargetClassification!==classification))return failed('WEB_MANUAL_CONFLICT');
    const c:UsageAccountingCorrection=rule?{
      id:'web:'+rule.id+':'+s.id,batchId:'web:'+rule.id,segmentId:s.id,profileId:account.profileId,deviceId:account.deviceId,
      date:s.date,domain:s.domain,startMs:s.startMs,endMs:s.endMs,durationSeconds:s.durationSeconds,channel:'active',
      originalMode:s.mode,originalTargetClassification:s.targetClassificationAtTime,originalQuotaBucket:from,
      effectiveMode:to==='other'?s.mode:to,effectiveTargetClassification:classification,effectiveQuotaBucket:to,createdAt:rule.at_ms,managedTargetId:s.managedTargetId
    }:old!;
    if(from===to&&classification===s.targetClassificationAtTime&&s.mode===c.effectiveMode)continue;
    const sourceHours=splitSegmentByLocalHour(s),slices=correctionHourSlices(c);
    if(slices.length!==sourceHours.length||slices.some((slice,i)=>slice.hourKey!==sourceHours[i].hourKey||
      slice.seconds!==sourceHours[i].durationSeconds))return failed('WEB_INTERVAL_UNPROVEN');
    corrections.push(c);
    if(from===to)continue;
    buckets[from]-=s.durationSeconds;buckets[to]+=s.durationSeconds;
    let cursor=s.startMs,seconds=0;
    for(const slice of slices){
      const endMs=Math.min(s.endMs,(Math.floor(cursor/HOUR)+1)*HOUR);
      if(!slice.seconds||slice.seconds>Math.ceil((endMs-cursor)/1000)||endMs<=cursor||endMs>base.settledThroughMs)return failed('WEB_INTERVAL_UNPROVEN');
      intervals.push({segmentId:s.id,startMs:cursor,endMs,seconds:slice.seconds,bucket:to});
      changes.push({segmentId:s.id,objectKey:s.managedTargetId||'fallback:domain:'+s.domain,hour:Number(slice.hourKey.slice(-2)),
        seconds:slice.seconds,fromBucket:from,toBucket:to});
      cursor=endMs;seconds+=slice.seconds;
    }
    if(seconds!==s.durationSeconds||cursor!==s.endMs)return failed('WEB_INTERVAL_UNPROVEN');
  }
  if(existing.size||Object.values(buckets).some(n=>n<0))return failed('WEB_SOURCE_CONFLICT');
  return {day:{...base,complete:true,reasonCodes:[],buckets,changes,intervals} as EffectiveDay,corrections};
}

type ActiveEvidence = {id:string;startMs:number;endMs:number;durationSeconds:number;timezone:string;quotaBucketAtTime:Bucket};

type PlanPublicationReader=(head:{date:string;device_id:string;manifest_id:string})=>
  Promise<{account:DeviceAccountManifestV2|null;raw:any[];proof:WebMembers|null}>;
export async function projectWeb(env:Env,childId:string,from:string,to:string,sourceId?:string,includeActiveEvidence=false,planRead?:PlanPublicationReader){
  let activeEvidence:ActiveEvidence[]|undefined;
  const weekStart=getBeijingWeekForTimestamp(Date.parse(from+'T00:00:00+08:00')).weekStart;
  const end=getBeijingWeekForTimestamp(Date.parse(to+'T00:00:00+08:00')).weekEnd;
  const readClock=async()=>Number(await env.DB.prepare('SELECT revision FROM effective_web_clock_v1 WHERE profile_id=?').bind(childId).first('revision')??0);
  const revision=await readClock();
  const currentWeek=getBeijingWeekForTimestamp(Date.now()).weekStart;
  const readCurrentProfile=()=>currentWeek>=weekStart&&currentWeek<=end?env.DB.prepare(`SELECT p.config,p.version FROM profiles p
    JOIN effective_web_week_v1 w ON w.profile_id=p.id AND w.week=?2 WHERE p.id=?1`)
    .bind(childId,currentWeek).first<{config:string;version:number}>():Promise.resolve(null);
  // 即使只读一天或一台设备，也先检查同周完整发布组。最后才按授权范围裁剪结果。
  const readPrior=()=>listUsageAccountingCorrections(env,childId,{from:weekStart,to:end});
  const readRules=async()=>(await env.DB.prepare(`SELECT * FROM effective_web_decisions_v1 WHERE profile_id=? AND at_ms>=? AND at_ms<? ORDER BY at_ms,id`)
    .bind(childId,Date.parse(weekStart+'T00:00:00+08:00'),Date.parse(end+'T00:00:00+08:00')+86400000).all<Rule>()).results;
  const [currentProfile,prior,rules]=planRead?await Promise.all([readCurrentProfile(),readPrior(),readRules()])
    :[await readCurrentProfile(),await readPrior(),await readRules()] as const;
  if(currentProfile){
    // Explicit current blocks apply to this week, including any set before activation.
    const at_ms=Date.parse(currentWeek+'T00:00:00+08:00');
    for(const name of configuredBlockedHosts(JSON.parse(currentProfile.config)))
      rules.unshift({id:0,at_ms,decision:'blocked',host:name,request_id:null,client_id:null});
  }
  const affected=new Map<DeviceAccountManifestV2,EffectiveDay>();
  const inScope=(date:string,id:string)=>date>=from&&date<=to&&(!sourceId||id===sourceId);
  const weekOf=(date:string)=>getBeijingWeekForTimestamp(Date.parse(date+'T00:00:00+08:00')).weekStart;
  const decisions=new Map<string,Rule[]>();
  for(const r of rules){
    const key=getBeijingWeekForTimestamp(r.at_ms).weekStart;
    if(!decisions.has(key))decisions.set(key,[]);
    decisions.get(key)!.push(r);
  }
  const pending:Array<{week:string;account:DeviceAccountManifestV2;day:EffectiveDay;corrections:UsageAccountingCorrection[]}>=[];
  const failed=new Set<string>();
  const corrections:UsageAccountingCorrection[]=[];
  const missing:{deviceId:string;date:string}[]=[];
  if(rules.length){
    // 有精确原段但尚无设备日发布，不能签发虚构的 revision/hash 或回退到同域聚合行。
    const unreported=await env.DB.prepare(`SELECT DISTINCT s.device_id AS deviceId,s.date,s.domain,
      s.managed_target_type AS managedTargetType,s.managed_target_value AS managedTargetValue,
      s.target_classification_at_time AS targetClassificationAtTime,s.target_rule_id AS targetRuleId
      FROM usage_segments_v1 s WHERE s.profile_id=? AND s.date BETWEEN ? AND ?
       AND s.channel='active' AND s.duration_seconds>0 AND NOT EXISTS (
        SELECT 1 FROM device_account_heads_v2 h WHERE h.profile_id=s.profile_id AND h.device_id=s.device_id AND h.date=s.date
       ) LIMIT 4097`).bind(childId,weekStart,end).all<{deviceId:string;date:string}>();
    if(unreported.results.length>4096)throw new Error('WEB_EFFECTIVE_SOURCE_LIMIT');
    for(const row of unreported.results){
      const week=weekOf(row.date);
      if(!decisions.get(week)?.some(r=>applies(r,row)))continue;
      failed.add(week);
      if(inScope(row.date,row.deviceId)&&!missing.some(m=>m.deviceId===row.deviceId&&m.date===row.date))
        missing.push({deviceId:row.deviceId,date:row.date});
    }
  }
  if(rules.length||prior.length){
    const heads=await env.DB.prepare(`SELECT date,device_id,manifest_id FROM device_account_heads_v2
      WHERE profile_id=? AND date BETWEEN ? AND ? ORDER BY date,device_id LIMIT 65`)
      .bind(childId,weekStart,end).all<{date:string;device_id:string;manifest_id:string}>();
    if(heads.results.length>64)throw new Error('WEB_EFFECTIVE_SOURCE_LIMIT');
    for(const c of prior){
      if(heads.results.some(h=>h.date===c.date&&h.device_id===c.deviceId))continue;
      // 没有 V2 基础发布时仅保留旧来源既有更正，不把待发布原段并入本次统计。
      if(inScope(c.date,c.deviceId))corrections.push(c);
    }
    for(const h of heads.results){
      const week=weekOf(h.date);
      const relevant=decisions.get(week)??[];
      const old=prior.filter(c=>c.date===h.date&&c.deviceId===h.device_id);
      if(!relevant.length&&!old.length)continue;
      const prepared=await planRead?.(h);
      const account=prepared?prepared.account:await readManifestAccountV2(env,h.manifest_id);
      if(!account||account.profileId!==childId||account.deviceId!==h.device_id||account.date!==h.date)throw new Error('WEB_HEAD_MISMATCH');
      const raw=prepared?prepared.proof?.members??prepared.raw:await readRawSegments(env,childId,h.device_id,h.date,account.generatedAt);
      const touches=(s:any)=>s.channel==='active'&&relevant.some(r=>applies(r,s));
      const hit=old.length>0||raw.some(touches);
      let matched:boolean;
      if(prepared){
        const excluded=prepared.proof?.excluded;
        // 若被排除的账有更正规则或更正记录，不能把争议从计划中静默拿掉。
        matched=!!prepared.proof&&(excluded
          ?!touches(excluded)&&!old.some(change=>change.segmentId===excluded.id)
          :prepared.proof.strictStatsMatched);
      }else{
        const audit=await buildAuditDeviceAccountFromSegments(h.date,raw);
        matched=compareDeviceAccountAudit({rows:account.rows,rawFactCount:account.rawFactCount,rawFactHash:account.rawFactHash,
          statsHash:account.statsHash,totalSeconds:validateDeviceAccountRows(account.rows,h.date).totalSeconds},audit).matched;
      }
      if(!hit&&matched)continue;
      const result=deriveWebDay(matched?account:{...account,complete:false},raw,relevant,old);
      if(!result.day.complete)failed.add(week);
      if(includeActiveEvidence&&from===to&&account.deviceId===sourceId&&account.date===from&&result.day.complete){
        // 只保留本次认证设备、单日、已核对原发布哈希的主用量，不携带名称和网址。
        activeEvidence=raw.filter(s=>s.channel==='active'&&s.durationSeconds>0)
          .map(({id,startMs,endMs,durationSeconds,timezone,quotaBucketAtTime})=>
            ({id,startMs,endMs,durationSeconds,timezone,quotaBucketAtTime}));
      }
      pending.push({week,account,...result});
    }
  }
  for(const {week,account,day,corrections:items} of pending){
    if(!inScope(day.date,account.deviceId))continue;
    if(failed.has(week)){
      // 未通过的整组只保留原统计，不把历史更正和本次草稿交叉使用。
      const base=day.complete?deriveWebDay({...account,complete:false},[],[],[]).day:day;
      if(day.complete)base.reasonCodes=['WEB_EFFECTIVE_GROUP_INCOMPLETE'];
      affected.set(account,base);
    }else{
      affected.set(account,day);
      corrections.push(...items);
    }
  }
  if(revision!==await readClock()||currentProfile?.version!==(await readCurrentProfile())?.version)throw new Error('WEB_EFFECTIVE_SOURCE_CHANGED');
  return {days:[...affected.values()],corrections,revision,affected,hasDecisions:rules.length>0,missing,activeEvidence};
}

// 使用同一次审计的段集。分页只截断输出，不能截断有效桶和整组校验。
export async function effectiveIntervalPage(env:Env,profileId:string,deviceId:string,date:string,
  expectedRevision:number,anchorAtMs:number,offset:number){
  const result=await projectWeb(env,profileId,date,date,deviceId,true);
  const [account]=result.affected.keys();
  const [day]=result.days;
  const rows=result.activeEvidence;
  if(result.revision!==expectedRevision||result.missing.length||!account||!day?.complete||!rows||
    result.affected.size!==1||account.committedAt>anchorAtMs||rows.length>10000||offset>rows.length)return null;
  const replacements=new Map(result.corrections.map(c=>[c.segmentId,c.effectiveQuotaBucket]));
  const buckets={study:0,composite:0,rest:0,other:0};
  const start=Date.parse(date+'T00:00:00+08:00');
  rows.sort((a,b)=>a.startMs-b.startMs||a.endMs-b.endMs||(a.id<b.id?-1:a.id>b.id?1:0));
  const items=[];
  for(const [index,row] of rows.entries()){
    const {startMs,endMs,durationSeconds,timezone}=row;
    const quotaBucket=replacements.get(row.id)??row.quotaBucketAtTime;
    if(!valid(quotaBucket)||startMs<start||endMs>start+24*HOUR||endMs<=startMs||
      endMs>account.generatedAt||durationSeconds>Math.ceil((endMs-startMs)/1000))return null;
    buckets[quotaBucket]+=durationSeconds;
    if(index>=offset&&index<offset+100)items.push({startMs,endMs,durationSeconds,timezone,quotaBucket});
  }
  if(Object.values(buckets).reduce((sum,v)=>sum+v,0)!==day.totalSeconds||
    (Object.keys(buckets) as Bucket[]).some(k=>buckets[k]!==day.buckets[k]))return null;
  // 锚点前必须已能读到整份证据。头或决定版本在本次读取期间变化时不返回旧页。
  const current=await env.DB.prepare(`SELECT 1 FROM device_account_heads_v2 h
    JOIN effective_web_clock_v1 c ON h.profile_id=c.profile_id
    WHERE h.profile_id=? AND h.device_id=? AND h.date=? AND h.manifest_id=? AND c.revision=?
      AND NOT EXISTS (SELECT 1 FROM usage_segments_v1 s
        WHERE s.profile_id=h.profile_id AND s.device_id=h.device_id AND s.date=h.date
          AND s.created_at<=? AND s.channel='active' AND s.duration_seconds>0
          AND (s.uploaded_at IS NULL OR s.uploaded_at>? OR s.timezone IS NULL OR s.timezone=''))`)
    .bind(profileId,deviceId,date,account.manifestId,expectedRevision,account.generatedAt,anchorAtMs).first();
  if(!current)return null;
  return {items,total:rows.length,revision:`effective:${expectedRevision}:${day.baseRevision}:${day.rawFactHash}`,
    nextOffset:offset+items.length<rows.length?offset+items.length:null};
}

export function effectiveStatsRows(rows:any[],affected:Map<DeviceAccountManifestV2,EffectiveDay>,kind:string){
  const accounts=[...affected.keys()];
  const retained=rows.filter(row=>!accounts.some(a=>a.deviceId===row.device_id&&a.date===row.date));
  const published=accounts.flatMap(account=>account.rows.filter(r=>r.kind===kind).map(r=>{
    const hour=Number(r.periodKey.slice(-2));
    const hour_start_ms=Date.parse(account.date+'T00:00:00+08:00')+hour*HOUR;
    const {kind,periodKey,...fields}=r;
    const dayStart=Date.parse(account.date+'T00:00:00+08:00');
    return {...Object.fromEntries(Object.entries(fields).map(([key,value])=>[key.replace(/[A-Z]/g,c=>'_'+c.toLowerCase()),value])),
      device_id:account.deviceId,date:account.date,timezone:'Asia/Shanghai',
      ...(kind.startsWith('hourly')?{hour_key:periodKey,hour,hour_start_ms,hour_end_ms:hour_start_ms+HOUR-1}:
        {day_start_ms:dayStart,day_end_ms:dayStart+24*HOUR-1}),
      updated_at:account.generatedAt,last_segment_id:null,...(kind.endsWith('target')?{is_fallback:Number(r.isFallback)}:{})};
  }));
  return [...retained,...published];
}

export function webResponse(childId:string,sourceId:string,weekStart:string,result:Awaited<ReturnType<typeof projectWeb>>){
  const scope={source:'web' as const,childId,sourceId,localUserId:null,assignmentVersion:null,weekStart};
  return validateEffectiveUsageWeek({...scope,schemaVersion:1,revision:result.revision,days:result.days},scope);
}
