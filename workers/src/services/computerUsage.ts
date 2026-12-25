import {webGate,runtimeActivationGate,lookupApplicationWeek} from './effectiveGate';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { mergeComputerUsage, withComputerUsageRevision,
  computerUsageReadPage, type ComputerUsageResult,
  type ComputerApplicationSource, type ComputerWebSource,
  projectComputerUsageStatisticsV2, type ComputerUsageStatisticsSourceV2 } from '@timeonchrome/app-runtime-contracts/computer-usage';
import type { Env } from '../db/middleware';
import { readManifestAccountV2 } from './profileAccountsV2';
import { webDisplayClassification } from './webDisplayClassification';
import { projectCompositeDailyRows } from './compositePageCorrections';
import {projectWeb,effectiveStatsRows} from './effectiveWebUsage';
import { applyCorrectionsToV1StatsRows } from './usageAccountingCorrections';
import { generateToken } from '../db/middleware';
import { statsRouter } from '../routes/stats';
import { readDailyRestReminderForChild, readSharedAccessPolicyV2ForChild } from '../routes/profiles';
import { readMachineUsagePlanExecution } from './usagePlanMachine';
import { createSharedWebMachineScope, readSharedWebVerificationKey } from './sharedWebSourceBinding';
import { validateQuotaBucketsQuery,validateQuotaBucketsSnapshot } from '@timeonchrome/app-runtime-contracts/source-statistics';
import { readWebQuotaBuckets,readSourceStatisticsResponse } from './sourceStatistics';
import displayBuckets from '@timeonchrome/app-runtime-contracts/web-usage-buckets';

export interface ComputerUsageEnv extends Env {
  RUNTIME_COMPUTER_USAGE?: {readApplicationEvidence(accountId:string,childId:string,fromDate:string,toDate:string):Promise<ComputerApplicationSource[]>;
    applicationEvidenceRevision(accountId:string,childId:string,fromDate:string,toDate:string):Promise<string>;
    getApplicationUsage?(accountId:string,childId:string,fromDate:string,toDate:string,secondsOnly?:boolean):Promise<unknown>;
    getApplicationIdentityUsage?(accountId:string,childId:string,fromDate:string,toDate:string):Promise<unknown>;
    fetch?(request:Request):Promise<Response>};
}
async function readRuntime<T>(env:ComputerUsageEnv,operation:'applicationEvidenceRevision'|'readApplicationEvidence'|'getApplicationUsage'|'getApplicationIdentityUsage',accountId:string,childId:string,fromDate:string,toDate:string,secondsOnly=false):Promise<T> {
  const service=env.RUNTIME_COMPUTER_USAGE;
  if(!service)throw new Error('APPLICATION_SERVICE_UNAVAILABLE');
  if(service.fetch){
    const response=await service.fetch(new Request(`https://runtime-capability/${operation}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({accountId,childId,fromDate,toDate,
      ...(operation==='getApplicationUsage'&&secondsOnly?{secondsOnly:true}:{})})}));
    const value=await response.json();
    if(!response.ok)throw new Error(String((value as {code?:string}).code||'APPLICATION_SOURCE_UNAVAILABLE'));
    return value as T;
  }
  if(operation==='getApplicationUsage'){
    if(!service.getApplicationUsage)throw new Error('APPLICATION_RPC_UNAVAILABLE');
    return await service.getApplicationUsage(accountId,childId,fromDate,toDate,secondsOnly) as T;
  }
  const method=service[operation];
  if(!method)throw new Error('APPLICATION_RPC_UNAVAILABLE');
  return await method.call(service,accountId,childId,fromDate,toDate) as T;
}
const DAY=86400000;
const sha=async(value:string)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))),byte=>byte.toString(16).padStart(2,'0')).join('');
export function validateComputerUsageRange(from:string,to:string) {
  const start=Date.parse(`${from}T00:00:00+08:00`),end=Date.parse(`${to}T00:00:00+08:00`);
  const valid=(date:string,time:number)=>/^\d{4}-\d{2}-\d{2}$/.test(date)&&Number.isFinite(time)
    &&new Date(time+8*3600000).toISOString().slice(0,10)===date;
  if(!valid(from,start)||!valid(to,end)||end<start||end-start>6*DAY)throw new Error('INVALID_RANGE');
  return {start,end};
}
const classification=(value:unknown)=>({restricted:'restrictedEntertainment',pending_composite:'unclassified',rejected:'blocked'}[String(value)]||String(value||'unknown'));

/** Read authority first; intervals only verify/support display overlap, never replace V2 statistics. */
type WebDisplay={daily:any[];hourly:any[];effectiveRevision?:number;deviceId?:string;restore?:boolean};
type PublishedHead={device_id:string;date:string;manifest_id:string};
export async function readComputerWebEvidence(env:ComputerUsageEnv,accountId:string,childId:string,from:string,to:string,includeIntervals=true,display?:WebDisplay):Promise<Array<ComputerWebSource & {quotaRows?:Array<{quotaBucket:unknown;mode?:unknown;duration:number}>}>> {
  const {start,end}=validateComputerUsageRange(from,to);
  const devices=await env.DB.prepare('SELECT id,device_name FROM devices WHERE profile_id=? ORDER BY id LIMIT 101')
    .bind(childId).all<{id:string;device_name:string}>();
  if((devices.results?.length??0)>100)throw new Error('COMPUTER_USAGE_SOURCE_LIMIT');
  const sources:Array<ComputerWebSource & {quotaRows?:Array<{quotaBucket:unknown;mode?:unknown;duration:number}>}>=[];
  let projection:Awaited<ReturnType<typeof projectWeb>>|undefined;
  // 仅云端秒统计走发布索引。旧区间证据接口仍独立，不改变历史账或设备读写。
  const today=new Date(Date.now()+8*3600000).toISOString().slice(0,10);
  const last=to<today?to:today;
  const readHeads=async()=>{
    if(from>last)return [];
    const result=await env.DB.prepare(`SELECT device_id,date,manifest_id FROM device_account_heads_v2
      WHERE profile_id=? AND date BETWEEN ? AND ? ORDER BY device_id,date LIMIT 701`)
      .bind(childId,from,last).all<PublishedHead>();
    if(result.results.length>700)throw new Error('COMPUTER_USAGE_SOURCE_LIMIT');
    return result.results.filter(row=>!display?.deviceId||row.device_id===display.deviceId);
  };
  const registered=new Map(devices.results.map(device=>[device.id,device]));
  if(display?.deviceId&&!registered.has(display.deviceId))throw new Error('CHILD_NOT_FOUND');
  const publishedHeads=includeIntervals?null:await readHeads();
  if(publishedHeads?.some(row=>!registered.has(row.device_id)))throw new Error('WEB_ACCOUNT_SCOPE_CONFLICT');
  const lookup=new Map(publishedHeads?.map((row,index)=>[row.device_id+'|'+row.date,{...row,index}]));
  if(publishedHeads){
    projection=await projectWeb(env,childId,from,to,display?.deviceId);
    if(display)display.effectiveRevision=projection.revision;
    if(projection.missing.length)throw new Error('WEB_EFFECTIVE_INCOMPLETE');
  }
  // 每次只预取相邻的三个已发布设备日，限制清单和分块同时驻留的数量。
  const pending=new Map<string,ReturnType<typeof readManifestAccountV2>>();
  async function publishedAccount(index:number){
    const heads=publishedHeads!;
    for(const item of heads.slice(index,index+3)){
      const id=item.manifest_id;
      if(pending.has(id))continue;
      const checked=[...projection!.affected.keys()].find(account=>account.manifestId===id);
      pending.set(id,checked?Promise.resolve(checked):readManifestAccountV2(env,id).catch(()=>null));
    }
    const id=heads[index].manifest_id,account=await pending.get(id);
    pending.delete(id);
    return account;
  }
  const displayBudget={left:10000};
  let remaining=10000; // Combined with Runtime's 10k budget, never exceeds shared 20k.
  for(const device of devices.results??[])for(let day=start;day<=end;day+=DAY) {
    const date=new Date(day+8*3600000).toISOString().slice(0,10);
    const indexed=lookup.get(device.id+'|'+date);
    if(publishedHeads&&!indexed)continue;
    const sourceGroupKey=`web:${await sha(`${accountId}\n${device.id}`)}`,key=`${sourceGroupKey}:${date}`;
    const base={key,sourceGroupKey,computerKey:null,computerName:device.device_name||'网页设备',revision:'missing',correctionRevision:'missing',
      settledAtMs:null,complete:false,statisticsComplete:false,reasons:[] as string[],totalMs:null,categoriesMs:{},intervals:[]};
    try {
    const head=indexed??await env.DB.prepare('SELECT manifest_id FROM device_account_heads_v2 WHERE profile_id=? AND device_id=? AND date=?')
      .bind(childId,device.id,date).first<{manifest_id:string}>();
    if(!head){
      // Reuse the existing daily target/domain authority and its approved corrections.
      // These are alternative projections, never two additive copies of usage.
      const target=await env.DB.prepare('SELECT * FROM target_stats_v1 WHERE profile_id=? AND device_id=? AND date=? ORDER BY target_key,channel,mode,quota_bucket').bind(childId,device.id,date).all<Record<string,unknown>>();
      const targetRows=target.results??[];
      const domain=targetRows.length?null:await env.DB.prepare('SELECT * FROM stats_v1 WHERE profile_id=? AND device_id=? AND date=? ORDER BY domain,channel,mode').bind(childId,device.id,date).all<Record<string,unknown>>();
      const raw=targetRows.length?targetRows:domain?.results??[];
      // Registration is not a daily statistics source. A successful empty read
      // contributes no source (not a synthetic zero or an unavailable account).
      // Existing manifests, legacy rows and actual read failures remain visible,
      // including historical statistics from devices that have since unbound.
      if(!raw.length)continue;
      const effective=projection??=await projectWeb(env,childId,from,to);
      const missing=effective.missing.some(m=>m.deviceId===device.id&&m.date===date);
      const changes=effective.corrections.filter(c=>c.date===date&&c.deviceId===device.id);
      const corrected=applyCorrectionsToV1StatsRows(raw,changes,targetRows.length?'daily_target':'daily_domain').filter(row=>row.channel==='active');
      const categoriesMs:Record<string,number>={};
      for(const row of corrected){const category=classification(row.target_classification_at_time??row.mode);categoriesMs[category]=(categoriesMs[category]??0)+Number(row.duration_seconds)*1000;}
      sources.push({...base,revision:await sha(JSON.stringify(raw)),correctionRevision:await sha(JSON.stringify(changes)),
        settledAtMs:Math.max(...raw.map(row=>Number(row.last_seen_at??row.updated_at??0))),statisticsComplete:!missing,
        historyQuality:'bestEffort',reasons:missing?['WEB_EFFECTIVE_BASE_MISSING']:['HISTORICAL_SOURCE_BEST_EFFORT'],
        totalMs:corrected.reduce((sum,row)=>sum+Number(row.duration_seconds)*1000,0),categoriesMs,
        quotaRows:corrected.map(row=>({quotaBucket:row.quota_bucket,mode:row.mode,duration:Number(row.duration_seconds)}))});continue;
    }
    const account=indexed?await publishedAccount(indexed.index):await readManifestAccountV2(env,head.manifest_id);
    if(!account||account.profileId!==childId||account.deviceId!==device.id||account.date!==date)throw new Error('WEB_ACCOUNT_SCOPE_CONFLICT');
    const effective=projection??=await projectWeb(env,childId,from,to);
    const published=[...effective.affected.keys()].find(a=>a.deviceId===device.id&&a.date===date);
    const day=published?effective.affected.get(published):undefined;
    if(day&&(day.baseRevision!==account.revision||day.rawFactHash!==account.rawFactHash))throw new Error('SOURCE_VERSION_CHANGED');
    const corrections={revision:await sha(JSON.stringify([head.manifest_id,effective.revision])),items:effective.corrections.filter(c=>c.deviceId===device.id&&c.date===date).map(c=>({
      ...c,targetKey:c.managedTargetId||'fallback:domain:'+c.domain,originalClassification:c.originalTargetClassification,
      effectiveClassification:c.effectiveTargetClassification}))};
    const corrected=projectCompositeDailyRows(account,corrections.items);
    const totalMs=account.rows.filter(row=>row.kind==='daily_domain'&&row.channel==='active').reduce((sum,row)=>sum+row.durationSeconds*1000,0);
    const categoriesMs:Record<string,number>={};
    for(const row of corrected.filter(row=>row.channel==='active')){
      const category=classification(row.targetClassificationAtTime);
      categoriesMs[category]=(categoriesMs[category]||0)+row.durationSeconds*1000;
    }
    const rows=includeIntervals?await env.DB.prepare(`SELECT id,start_ms,end_ms,duration_seconds,domain,target_classification_at_time FROM usage_segments_v1
      WHERE profile_id=? AND device_id=? AND date=? AND channel='active' AND duration_seconds>0
      AND end_ms<=? AND uploaded_at<=? ORDER BY start_ms,end_ms,id LIMIT ?`)
      .bind(childId,device.id,date,account.generatedAt,account.committedAt,remaining+1)
      .all<{id:string;start_ms:number;end_ms:number;duration_seconds:number;domain:string;target_classification_at_time:string}>():{results:[]};
    const reasons=[...base.reasons,...(day?.reasonCodes??[]),...(!account.complete||account.lossCount?['WEB_ACCOUNT_INCOMPLETE']:[]),
      ...((rows.results?.length??0)>remaining?['WEB_EVIDENCE_LIMIT']:[])];
    const correctionById=new Map(corrections.items.map(item=>[item.segmentId,item]));
    const labels=new Map<string,string>();
    const intervals:ComputerWebSource['intervals']=[];
    for(const row of (rows.results??[]).slice(0,remaining)) {
      let subjectKey=labels.get(row.domain);
      if(!subjectKey){subjectKey=await sha(`${accountId}\nweb\n${row.domain}`);labels.set(row.domain,subjectKey);}
      intervals.push({startMs:Number(row.start_ms),endMs:Number(row.end_ms),creditedMs:Number(row.duration_seconds)*1000,
        classification:classification(correctionById.get(row.id)?.effectiveClassification??row.target_classification_at_time),subjectKey,label:row.domain});
    }
    remaining-=intervals.length;
    const current=indexed??await env.DB.prepare('SELECT manifest_id FROM device_account_heads_v2 WHERE profile_id=? AND device_id=? AND date=?')
      .bind(childId,device.id,date).first<{manifest_id:string}>();
    if(current?.manifest_id!==head.manifest_id)reasons.push('SOURCE_VERSION_CHANGED');
    if(display){
      // 复用目标日/小时的既有更正适配器，限定在本次校验通过的设备日。
      const days=new Map([[account,day]]);
      const changes=effective.corrections.filter(c=>c.deviceId===device.id&&c.date===date);
      const rows=(kind:'daily_target'|'hourly_target')=>applyCorrectionsToV1StatsRows(
        effectiveStatsRows([],days,kind),changes,kind).filter(row=>row.channel==='active');
      const original={daily:rows('daily_target'),hourly:from===to?rows('hourly_target'):[]};
      const restored=display.restore?await webDisplayClassification(env,account,original,changes,displayBudget):original;
      display.daily.push(...restored.daily);
      display.hourly.push(...restored.hourly);
    }
    sources.push({...base,revision:`${account.revision}:${account.statsHash}`,correctionRevision:corrections.revision,
      quotaRows:corrected.filter(row=>row.channel==='active').map(row=>({quotaBucket:row.quotaBucket,mode:row.mode,duration:row.durationSeconds})),
      settledAtMs:account.generatedAt,complete:account.complete&&!account.lossCount&&reasons.length===0,
      statisticsComplete:day?.complete!==false&&account.complete&&!account.lossCount&&!reasons.includes('SOURCE_VERSION_CHANGED'),
      reasons,totalMs,categoriesMs,intervals});
    }catch{sources.push({...base,reasons:['WEB_SOURCE_UNAVAILABLE']});}
  }
  if(publishedHeads){
    const [after,clock]=await Promise.all([readHeads(),env.DB.prepare(
      'SELECT revision FROM effective_web_clock_v1 WHERE profile_id=?').bind(childId).first<number>('revision')]);
    if(JSON.stringify(after)!==JSON.stringify(publishedHeads)||Number(clock??0)!==projection?.revision)
      throw new Error('WEB_SOURCE_VERSION_CHANGED');
  }
  return sources;
}

/** 已发布统计为唯一用量来源，原段只核实展示分类。 */
export async function readComputerWebStatisticsSeconds(env:ComputerUsageEnv,accountId:string,childId:string,from:string,to:string,deviceId?:string,restore=true) {
  const targets:WebDisplay={daily:[],hourly:[],deviceId,restore};
  const sources=await readComputerWebEvidence(env,accountId,childId,from,to,false,targets);
  const summary=await webSummary(sources);
  const days=await Promise.all([...new Set(sources.map(row=>row.key.slice(-10)))].map(async date=>
    [date,await webSummary(sources.filter(row=>row.key.endsWith(':'+date)))] as const));
  const {restore:internal,...visible}=targets;
  return {...summary,targets:{...visible,webDayVersions:Object.fromEntries(days.map(([date,data])=>[date,data.revision]))},
    days:Object.fromEntries(days)};
}
async function webSummary(sources:Awaited<ReturnType<typeof readComputerWebEvidence>>){
  const seconds=(ms:number)=>{
    if(!Number.isSafeInteger(ms)||ms<0||ms%1000)throw new Error('WEB_STATISTICS_UNIT_INVALID');
    return ms/1000;
  };
  const add=(a:number,b:number)=>{const result=a+b;if(!Number.isSafeInteger(result))throw new Error('WEB_STATISTICS_DURATION_OVERFLOW');return result;};
  let availableTotalDuration:number|null=null;
  const categories=new Map<string,number>();
  for(const source of sources){
    if(source.totalMs===null)continue;
    availableTotalDuration=add(availableTotalDuration??0,seconds(source.totalMs));
    for(const [classification,value]of Object.entries(source.categoriesMs))
      categories.set(classification,add(categories.get(classification)??0,seconds(value)));
  }
  // 展示适配中的成功空读取为0；不改变网页账户、原统计或发布路径。
  if(sources.length===0)availableTotalDuration=0;
  const complete=sources.every(source=>(source.statisticsComplete??source.complete)&&source.totalMs!==null);
  return {durationUnit:'seconds',revision:await sha(JSON.stringify(sources.map(source=>({key:source.key,
    revision:source.revision,correctionRevision:source.correctionRevision,statisticsComplete:source.statisticsComplete,reasons:source.reasons})))),
    complete,totalDuration:complete?availableTotalDuration:null,availableTotalDuration,
    categories:[...categories].map(([classification,duration])=>({classification,duration})),
    displayBuckets:displayBuckets.rowsResult(sources.flatMap(source=>source.quotaRows??[]),complete&&sources.every(source=>Array.isArray(source.quotaRows)))};
}

type DisplayApplication=ComputerUsageStatisticsSourceV2 & {days?:Array<{date:string;complete:boolean;
  totalDuration:number|null;display?:{revision:string;applicationUsage:ComputerUsageStatisticsSourceV2['applicationUsage']}}>};
/** Independent authority reads followed by a display projection; no mixed-source quota query. */
export async function readComputerUsageStatisticsSummarySeconds(env:ComputerUsageEnv,accountId:string,childId:string,from:string,to:string,mainConsole=false) {
  validateComputerUsageRange(from,to);
  const owned=await env.DB.prepare('SELECT id FROM profiles WHERE id=? AND account_id=?').bind(childId,accountId).first();
  if(!owned)throw new Error('CHILD_NOT_FOUND');
  const errors:string[]=[];
  const failure=(kind:'WEB'|'APPLICATION',error:unknown)=>{
    const message=error instanceof Error?error.message:'';
    errors.push(new RegExp(`^${kind}_[A-Z0-9_]{1,64}$`).test(message)?message:`${kind}_SOURCE_UNAVAILABLE`);
    return null;
  };
  const [web,application]=await Promise.all([
    readComputerWebStatisticsSeconds(env,accountId,childId,from,to,undefined,mainConsole).catch(error=>failure('WEB',error)),
    readRuntime<ComputerUsageStatisticsSourceV2 & {model:string;childId:string;fromDate:string;toDate:string}>(env,'getApplicationIdentityUsage',accountId,childId,from,to)
      .then(value=>value.model==='program-instance-v1'&&value.childId===childId
        &&value.durationUnit==='seconds'&&value.fromDate===from&&value.toDate===to
        ?value:null).catch(error=>failure('APPLICATION',error)),
  ]);
  const summary=projectComputerUsageStatisticsV2({fromDate:from,toDate:to,web,application});
  const result={...summary,reasonCodes:[...new Set([...summary.reasonCodes,...errors])].sort()};
  const daily:Record<string,unknown>={};
  const empty=await webSummary([]);
  const appDays=(application as DisplayApplication|null)?.days??[];
  for(const date of new Set([...appDays.map(day=>day.date),...Object.keys(web?.days??{})])){
    if(date<from||date>to)continue;
    const day=appDays.find(entry=>entry.date===date);
    const source=web?(web.days[date]??empty):null;
    const app=day?.display?{...application!,...day.display,complete:day.complete,totalDuration:day.complete?day.totalDuration:null,
      availableTotalDuration:day.totalDuration,categories:[]}:null;
    const projected=projectComputerUsageStatisticsV2({fromDate:date,toDate:date,web:source,application:app});
    daily[date]={totals:projected.totals,complete:projected.complete,sourceStatus:projected.sourceStatus,
      displayBuckets:displayBuckets.combine(source?.displayBuckets,displayBuckets.application(app)),
      ...(!mainConsole&&web?.complete&&from!==to?{webDisplay:independentDisplay('web',date,date,
        web.targets.daily.filter(row=>row.date===date),[])}:{})};
  }
  const webDisplay=web?.complete?(mainConsole?web.targets:
    independentDisplay('web',from,to,web.targets.daily,web.targets.hourly)):null;
  return {...result,daily,webDisplay,webDayVersions:web?.targets.webDayVersions,revision:`computer-v2:${await sha(JSON.stringify({accountId,childId,result}))}`,
    displayBuckets:displayBuckets.combine(web?.displayBuckets,displayBuckets.application(application)),
    applicationSnapshot:application};
}

export async function readComputerUsage(env:ComputerUsageEnv,accountId:string,childId:string,from:string,to:string,_computer?:string,summaryOnly=false) {
  validateComputerUsageRange(from,to);
  const owned=await env.DB.prepare('SELECT id FROM profiles WHERE id=? AND account_id=?').bind(childId,accountId).first();
  if(!owned)throw new Error('CHILD_NOT_FOUND');
  // Small immutable source headers invalidate the bounded cache; pagination does
  // not reread the full interval window when source versions have not changed.
  const fingerprint=async()=>{
    const [heads,evidence,corrections,application]=await Promise.all([
      env.DB.prepare('SELECT device_id,date,manifest_id FROM device_account_heads_v2 WHERE profile_id=? AND date>=? AND date<=? ORDER BY device_id,date LIMIT 701').bind(childId,from,to).all(),
      env.DB.prepare('SELECT COUNT(*) AS count,MAX(updated_at) AS lastChange FROM usage_segments_v1 WHERE profile_id=? AND date>=? AND date<=?').bind(childId,from,to).first(),
      env.DB.prepare('SELECT revision FROM effective_web_clock_v1 WHERE profile_id=?').bind(childId).first(),
      env.RUNTIME_COMPUTER_USAGE?readRuntime<string>(env,'applicationEvidenceRevision',accountId,childId,from,to):Promise.resolve(undefined),
    ]);
    if((heads.results?.length??0)>700)throw new Error('COMPUTER_USAGE_SOURCE_LIMIT');
    return sha(JSON.stringify({model:'computer-projection-v6',heads:heads.results,evidence,corrections,application}));
  };
  let version:string|null=null;
  // Keep the former optional machine selector for wire compatibility, but this
  // projection is now always the whole Child aggregate.
  const scopeKey=await sha(JSON.stringify([accountId,childId,from,to]));
  const cacheKey=(kind:'summary'|'details')=>`computer-projection-v6:${scopeKey}:${version}:${kind}`;
  try {
    version=await fingerprint();
    const cached=await env.CONFIG_CACHE.get<ComputerUsageResult>(cacheKey(summaryOnly?'summary':'details'),'json');
    if(cached?.schemaVersion===1&&cached.fromDate===from&&cached.toDate===to)return cached;
  }catch{ /* Source failures remain isolated below; a cache is not authority. */ }
  const unavailable=(key:string,reason:string)=>({key,computerKey:null,computerName:'来源暂不可用',revision:'unavailable',
    correctionRevision:'unavailable',settledAtMs:null,complete:false,statisticsComplete:false,reasons:[reason],totalMs:null,categoriesMs:{},intervals:[]});
  const webRead=readComputerWebEvidence(env,accountId,childId,from,to)
    .catch(()=>[unavailable('web:unavailable','WEB_SOURCE_UNAVAILABLE')] as ComputerWebSource[]);
  const appRead=(async():Promise<ComputerApplicationSource[]>=>{try { return env.RUNTIME_COMPUTER_USAGE
    ?await readRuntime<ComputerApplicationSource[]>(env,'readApplicationEvidence',accountId,childId,from,to)
    :[{...unavailable('application:unavailable','APPLICATION_SERVICE_UNAVAILABLE'),associationVersion:'unavailable'}]; }
  catch(error) {
    const message=error&&typeof error==='object'&&'message' in error?String(error.message):'';
    const code=/^APPLICATION_(DATABASE_MEMORY_LIMIT|CHILD_UNAVAILABLE|SCOPE_UNAVAILABLE|SCHEMA_UNAVAILABLE|RPC_CANCELED|RPC_UNAVAILABLE|SOURCE_UNAVAILABLE)$/.test(message)?message
      :/SQLITE_NOMEM|out of memory/i.test(message)?'APPLICATION_DATABASE_MEMORY_LIMIT'
      :/CHILD_NOT_FOUND|Child was not found/i.test(message)?'APPLICATION_CHILD_UNAVAILABLE'
      :/no such (table|column)/i.test(message)?'APPLICATION_SCHEMA_UNAVAILABLE'
      :/hung|never generate a response|canceled/i.test(message)?'APPLICATION_RPC_CANCELED'
      :/not a function|does not implement/i.test(message)?'APPLICATION_RPC_UNAVAILABLE':'APPLICATION_SOURCE_UNAVAILABLE';
    console.error(JSON.stringify({event:'computer_application_read_failed',code}));
    return [{...unavailable('application:unavailable',code),associationVersion:'unavailable'}];
  }})();
  const [web,applications]=await Promise.all([webRead,appRead]);
  let stable=false;
  if(version){try{stable=await fingerprint()===version;if(!stable)for(const source of [...web,...applications]){
    source.complete=false;source.statisticsComplete=false;source.reasons.push('SOURCE_VERSION_CHANGED');
  }}catch{ /* No cache publication when freshness cannot be verified. */ }}
  const result=await withComputerUsageRevision(mergeComputerUsage({fromDate:from,toDate:to,web,applications}));
  const summary=computerUsageReadPage(result,'summary');
  // Cache generated views, not sources that must be merged again on every read.
  // A summary hit never transfers/parses the potentially large detail generation.
  if(stable&&!result.reasons.some(code=>/UNAVAILABLE|PENDING|STALE|SOURCE_VERSION_CHANGED|MEMORY_LIMIT/.test(code))){try{
    await Promise.all((['summary','details'] as const).map(async kind=>{
      const payload=JSON.stringify(kind==='summary'?summary:result);
      if(payload.length<=2000000)await env.CONFIG_CACHE.put(cacheKey(kind),payload,{expirationTtl:300});
    }));
  }catch{ /* KV failures cannot fail or change authoritative source reads. */ }}
  return summaryOnly?summary:result;
}

/** Only callers granted this entrypoint binding can reach the cross-cloud read capability. */
export class ComputerUsageService extends WorkerEntrypoint<ComputerUsageEnv> {
  async fetch(request:Request):Promise<Response> {
    const operation=new URL(request.url).pathname;
    if(request.method!=='POST'||!['/effectiveGate','/verifyChildAccess','/readSharedAccessPolicy','/readDailyRestReminder',
      '/createSharedWebMachineScope','/readSharedWebVerificationKey','/readSourceStatistics','/readMachineUsagePlanExecution'].includes(operation))
      return Response.json({code:'METHOD_NOT_ALLOWED'},{status:405});
    const reader=request.body?.getReader();
    if(!reader)return Response.json({code:'INVALID_SCOPE'},{status:400});
    const chunks:Uint8Array[]=[];let length=0;
    while(true){const chunk=await reader.read();if(chunk.done)break;length+=chunk.value.byteLength;
      if(length>2048){await reader.cancel();return Response.json({code:'INVALID_SCOPE'},{status:400});}chunks.push(chunk.value);}
    const bytes=new Uint8Array(length);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
    const body=new TextDecoder().decode(bytes);
    let input:Record<string,unknown>;
    try {input=JSON.parse(body);}catch{return Response.json({code:'INVALID_SCOPE'},{status:400});}
    if(operation==='/readSharedWebVerificationKey'){
      if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).length) return Response.json({code:'INVALID_SCOPE'},{status:400});
      try{return Response.json(await readSharedWebVerificationKey(this.env),{headers:{'cache-control':'no-store'}});}
      catch{return Response.json({code:'WEB_SOURCE_BINDING_UNAVAILABLE'},{status:503});}
    }
    if(!input||['accountId','childId'].some(key=>typeof input[key]!=='string'||!String(input[key]).length||String(input[key]).length>200))return Response.json({code:'INVALID_SCOPE'},{status:400});
    try {
      if(operation==='/readMachineUsagePlanExecution') return await readMachineUsagePlanExecution(this.env,input,Date.now(),
        request.headers.get('X-Usage-Plan-Deadline-Ms'),request.signal,request.headers.get('Accept'));
      if(operation==='/effectiveGate'){
        if(Object.keys(input).length===3 && 'lookupWeek' in input)
          return await lookupApplicationWeek(this.env.DB,String(input.accountId),String(input.childId),input.lookupWeek,Date.now());
        if(Object.keys(input).length!==3||typeof input.activate!=='boolean')return Response.json({code:'INVALID_SCOPE'},{status:400});
        const child=String(input.childId),account=String(input.accountId);
        if(input.activate){
          const gate=await runtimeActivationGate(this.env,child,account,Date.now());
          return gate?Response.json(gate,{headers:{'cache-control':'no-store'}})
            :Response.json({code:'CHILD_NOT_FOUND'},{status:404});
        }
        if(!await this.env.DB.prepare('SELECT id FROM profiles WHERE id=? AND account_id=?').bind(child,account).first())
          return Response.json({code:'CHILD_NOT_FOUND'},{status:404});
        return Response.json(await webGate(this.env,child,Date.now(),input.activate,account),{headers:{'cache-control':'no-store'}});
      }
      if(operation==='/readSourceStatistics') {
        const accountId=String(input.accountId),childId=String(input.childId),query=validateQuotaBucketsQuery(input.query);
        const owned=await this.env.DB.prepare('SELECT id FROM profiles WHERE id=? AND account_id=?').bind(childId,accountId).first();
        if(!owned)return Response.json({code:'CHILD_NOT_FOUND'},{status:404});
        if(query.scope!=='all')return Response.json({code:'SOURCE_STATISTICS_INVALID'},{status:400});
        const value=query.source==='web'?await readWebQuotaBuckets(this.env,childId,query)
          :this.env.RUNTIME_COMPUTER_USAGE?.fetch?await readSourceStatisticsResponse(await this.env.RUNTIME_COMPUTER_USAGE.fetch(
            new Request('https://runtime-capability/getApplicationSourceStatistics',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({accountId,childId,query})})))
          :null;
        if(!value)throw new Error('SOURCE_STATISTICS_UNAVAILABLE');
        const expected={source:query.source,childId,fromDate:query.fromDate,toDate:query.toDate};
        return Response.json(validateQuotaBucketsSnapshot(value,expected),{headers:{'cache-control':'no-store'}});
      }
      if(operation==='/createSharedWebMachineScope'){
        return Response.json(await createSharedWebMachineScope(this.env,input),{headers:{'cache-control':'no-store'}});
      }
      if(operation==='/readDailyRestReminder'){
        if(input.schemaVersion!==1 || Object.keys(input).length!==3)
          return Response.json({code:'INVALID_SCOPE'},{status:400});
        const reminder=await readDailyRestReminderForChild(this.env.DB,String(input.accountId),String(input.childId),
          this.env.SHARED_ACCESS_EXECUTION_ENABLED === 'true');
        return reminder ? Response.json({reminder},{headers:{'cache-control':'no-store'}})
          :Response.json({code:'CHILD_NOT_FOUND'},{status:404});
      }
      if(operation==='/readSharedAccessPolicy'){
        if(input.schemaVersion!==2)
          return Response.json({code:'INVALID_SHARED_ACCESS_QUERY'},{status:400});
        const read=readSharedAccessPolicyV2ForChild;
        const policy=await read(this.env.DB,String(input.accountId),String(input.childId),this.env.SHARED_ACCESS_EXECUTION_ENABLED === 'true');
        return policy?Response.json({policy}):Response.json({code:'CHILD_NOT_FOUND'},{status:404});
      }
      const owned=await this.env.DB.prepare('SELECT id FROM profiles WHERE id=? AND account_id=?').bind(input.childId,input.accountId).first();
      return Response.json({owned:!!owned});
    }catch(error){
      if(operation==='/readSourceStatistics')return Response.json({code:error instanceof Error&&error.message==='SOURCE_STATISTICS_INVALID'?'SOURCE_STATISTICS_INVALID':'SOURCE_STATISTICS_UNAVAILABLE'},
        {status:error instanceof Error&&error.message==='SOURCE_STATISTICS_INVALID'?400:503});
      const bindingCode=error instanceof Error?error.message:'';
      if(operation==='/createSharedWebMachineScope'
        &&/^(WEB_SOURCE_(SCOPE_MISMATCH|PROOF_EXPIRED|PROOF_SIGNATURE_INVALID|BINDING_UNAVAILABLE)|SHARED_ACCESS_ASSIGNMENT_UNAVAILABLE|SOURCE_SCOPE_LIMIT|INVALID_WEB_SOURCE_(SCOPE|PROOF|BINDING|KEY))$/.test(bindingCode)){
        const status=bindingCode.startsWith('INVALID_')?400:bindingCode==='WEB_SOURCE_PROOF_SIGNATURE_INVALID'?403
          :['WEB_SOURCE_SCOPE_MISMATCH','WEB_SOURCE_PROOF_EXPIRED','SHARED_ACCESS_ASSIGNMENT_UNAVAILABLE'].includes(bindingCode)?409:503;
        return Response.json({code:bindingCode},{status});
      }
      const code=error instanceof Error&&error.message==='INVALID_DATE'?'INVALID_DATE'
        :operation==='/readDailyRestReminder'?'DAILY_REST_REMINDER_UNAVAILABLE'
        :operation==='/readSharedAccessPolicy'?'SHARED_ACCESS_POLICY_UNAVAILABLE'
          :'APPLICATION_SCOPE_UNAVAILABLE';
      return Response.json({code},{status:code==='INVALID_DATE'?400:503});
    }
  }
  async getComputerUsage(accountId:string,childId:string,from:string,to:string,computer?:string,summaryOnly=false){return readComputerUsage(this.env,accountId,childId,from,to,computer,summaryOnly);}
  async getComputerUsageStatisticsSeconds(accountId:string,childId:string,from:string,to:string){
    return readComputerUsageStatisticsSummarySeconds(this.env,accountId,childId,from,to);
  }
  async getIndependentUsage(accountId:string,childId:string,from:string,to:string,source:string) {
    return readIndependentUsage(this.env,accountId,childId,from,to,source);
  }
}
export async function readIndependentUsage(env:ComputerUsageEnv,accountId:string,childId:string,from:string,to:string,source:string,secondsOnly=false,identityModel=false) {
    validateComputerUsageRange(from,to);
    if(!['application','web','media'].includes(source))throw new Error('INVALID_SOURCE');
    if(identityModel&&(source!=='application'||!secondsOnly))throw new Error('INVALID_SOURCE');
    const owned=await env.DB.prepare('SELECT id FROM profiles WHERE id=? AND account_id=?').bind(childId,accountId).first();
    if(!owned)throw new Error('CHILD_NOT_FOUND');
    if(source==='application'){
      if(identityModel)return readRuntime(env,'getApplicationIdentityUsage',accountId,childId,from,to);
      if(!env.RUNTIME_COMPUTER_USAGE?.fetch&&!env.RUNTIME_COMPUTER_USAGE?.getApplicationUsage)throw new Error('APPLICATION_RPC_UNAVAILABLE');
      return readRuntime(env,'getApplicationUsage',accountId,childId,from,to,secondsOnly);
    }
    if(source==='web'){
      const web=await readComputerWebStatisticsSeconds(env,accountId,childId,from,to,undefined,false);
      if(!web.complete)throw new Error('WEB_STATISTICS_UNAVAILABLE');
      return independentDisplay(source,from,to,web.targets.daily,web.targets.hourly);
    }
    // Invoke the already-authorized read routes in-process. The token never leaves
    // this capability method, and avoids maintaining a second correction algorithm.
    const token=await generateToken({account_id:accountId,exp:Math.floor(Date.now()/1000)+30},env.JWT_SECRET);
    const read=async(path:string)=>{
      const response=await statsRouter.handle(new Request(`https://internal/profiles/${encodeURIComponent(childId)}/${path}/v1?${new URLSearchParams({from,to})}`,{headers:{Authorization:`Bearer ${token}`}}),env);
      if(!response.ok)throw new Error('WEB_STATISTICS_UNAVAILABLE');
      return ((await response.json()) as {stats:Record<string,unknown>[]}).stats;
    };
    return independentDisplay(source,from,to,await read('media-stats'),await read('hourly-media-stats'));
}
function independentDisplay(source:string,from:string,to:string,daily:Record<string,unknown>[],hourly:Record<string,unknown>[]){
    const relevant=(rows:Record<string,unknown>[])=>source==='media'?rows:rows.filter(row=>row.channel==='active');
    const categories=new Map<string,number>(),products=new Map<string,{displayName:string;classification:string;durationMs:number}>(),buckets=new Map<number,number>();
    let totalDurationMs=0;
    const category=(row:Record<string,unknown>)=>source==='media'?String(row.media_class):classification(row.target_classification_at_time??row.mode);
    for(const row of relevant(daily)){
      const ms=Number(row.duration_seconds)*1000,kind=category(row);totalDurationMs+=ms;categories.set(kind,(categories.get(kind)??0)+ms);
      const key=String(row.target_key??row.domain)+'\n'+kind,product=products.get(key)??{displayName:String(row.managed_target_label_at_time||row.fallback_domain||row.domain||'未知网站'),classification:kind,durationMs:0};product.durationMs+=ms;products.set(key,product);
      if(from!==to){const start=Date.parse(`${row.date}T00:00:00+08:00`);buckets.set(start,(buckets.get(start)??0)+ms);}
    }
    if(from===to)for(const row of relevant(hourly)){const start=Date.parse(`${row.date}T${String(row.hour).padStart(2,'0')}:00:00+08:00`);if(Number.isFinite(start))buckets.set(start,(buckets.get(start)??0)+Number(row.duration_seconds)*1000);}
    return {source,fromDate:from,toDate:to,totalDurationMs,
      ...(source==='web'?{quotaRows:relevant(daily).map(row=>({
        quotaBucket:row.quota_bucket||row.mode,duration:Number(row.duration_seconds)
      }))}:{}),
      categories:[...categories].map(([classification,durationMs])=>({classification,durationMs})),
      buckets:[...buckets].sort((a,b)=>a[0]-b[0]).map(([startAtMs,durationMs])=>({startAtMs,durationMs})),applications:[...products.values()].sort((a,b)=>b.durationMs-a.durationMs)};
}
