import {parseUsageAccountRowsV2,verifyUsageAccountManifestV2,validateUsageAccountDimensions,validateUsageAccountDimensionsV2,
  hashUsageAccountValue,APPLICATION_FIXED_IDENTITY_SECONDS_ALGORITHM,type ApplicationUsageSeconds} from '@timeonchrome/app-runtime-contracts/usage-account';
import {HttpError} from './http';
import {decisionQuery,policyQuery,effectiveApplicationDay,effectiveRevision,pendingGroup,type Projection,type EffectiveWeekReads,type Source,type HourUsage,type ProjectedRow} from './effectiveApplication';
import type {ApplicationEvidence} from '@timeonchrome/app-runtime-contracts/effective-usage';
import { isReadableApplicationAccountSnapshot } from './applicationAccountPublication';
import {readSettledApplicationWeek,type SafetyWeek} from './effectiveGate';
import {weekStartBlocks,weekStartQuery,type PolicyVersion} from './effectiveApplicationHistory';
import {retirementTable,retirementRecord,type ApplicationLedgerRetirement,readApplicationLedgerRetirement, isV3OnlyApplicationManifest } from './applicationLedgerRetirement';
import {nativeApplicationManagementTargetKey,type NativeApplicationManagementTarget} from '@timeonchrome/app-runtime-contracts/native-application-identification';
import {adjustedHelperUsage,type HelperAdjustment} from './windowsHelperAdjustment';
type Publication=HelperAdjustment&{date:string;manifest_id:string;revision:number;machine_id:string;local_user_id:string;
  assignment_version:number;manifest_json:string;manifest_hash:string};
type Filters={display?:boolean;machineId?:string;localUserId?:string;platform?:string;fixedIdentityOnly?:boolean;emptyAsZero?:boolean;
  effective?:{result?:Projection;post?:ApplicationEvidence;accepted?:boolean};
  groupStatus?:Map<string,boolean>;
  planGroupReady?:(head:Source)=>Promise<boolean>;
  planSignal?:AbortSignal;
  quotaRead?:boolean;rejectReadFailure?:boolean;onlySource?:{machineId:string;localUserId:string;assignmentVersion:number};
  excludeSources?:ReadonlyArray<{machineId:string;localUserId:string;assignmentVersion:number}>};
type StatisticsRow=ProjectedRow&{target?:NativeApplicationManagementTarget};

function validHour(usage:HourUsage|null|undefined,duration:number):usage is HourUsage{
  if(!usage?.buckets)return false;
  const {study,composite,rest,other}=usage.buckets;
  const seconds=[study,composite,rest,other,usage.specialSeconds];
  return seconds.every(n=>Number.isSafeInteger(n)&&n>=0)&&seconds.reduce((a,b)=>a+b,0)===duration;
}

// 允许纯旧来源维持旧形状；新旧混合或任一来源未核实时，不能按管理分类补齐缺失秒数。
function mergeHour(prior:StatisticsRow|undefined,current:HourUsage|null|undefined,duration:number){
  if(current===undefined&&prior?.effectiveUsage===undefined)return undefined;
  if(!validHour(current,duration))return null;
  if(!prior)return current;
  const prev=prior.effectiveUsage;
  if(!validHour(prev,prior.duration))return null;
  const a=prev.buckets,b=current.buckets;
  const merged={buckets:{study:a.study+b.study,composite:a.composite+b.composite,rest:a.rest+b.rest,other:a.other+b.other},
    specialSeconds:prev.specialSeconds+current.specialSeconds};
  return validHour(merged,prior.duration+duration)?merged:null;
}
const DAY=86400000,OFFSET=8*3600000;
// 固定身份统计对每个有普通成员的秒累计一次 nonSpecialTotal，对该秒每个不同普通标签各计一次。
// 普通标签覆盖全部普通秒。并集至少为普通总秒减去其余标签之和，至多为两标签之和与普通总秒的较小值。
// 若其他标签也有交叠，小时分类（含特殊，故只作上界）还可约束两标签可能重叠的秒数。
function originalQuotaUsage(usage:ApplicationUsageSeconds,rows:StatisticsRow[],settled:boolean):ApplicationUsageSeconds{
  const {blocked=0,restrictedEntertainment:rest=0,...others}=usage.nonSpecialCategories;
  if(!blocked)return usage;
  const total=usage.nonSpecialTotal,upper=Math.min(total,rest+blocked);
  let lower=Math.max(rest,blocked,total-Object.values(others).reduce((n,v)=>n+v,0));
  if(lower<upper){
    const r=Array<number>(24).fill(0),b=Array<number>(24).fill(0);
    for(const row of rows)if(row.kind==='category'&&row.hour!==null){
      if(row.category==='restrictedEntertainment')r[row.hour]=row.duration;
      if(row.category==='blocked')b[row.hour]=row.duration;
    }
    if(r.reduce((n,v)=>n+v,0)>=rest&&b.reduce((n,v)=>n+v,0)>=blocked)
      lower=Math.max(lower,rest+blocked-r.reduce((n,v,h)=>n+Math.min(v,b[h]),0));
  }
  const valid=settled&&usage.complete&&total+usage.specialTotal===rows.find(r=>r.kind==='total'&&r.hour===null)?.duration
    &&lower<=upper;
  const exact=valid&&lower===upper;
  return {...usage,nonSpecialCategories:{...others,restrictedEntertainment:valid?lower:Math.max(rest,blocked)},
    ...(!exact&&{complete:false,reasonCodes:[...usage.reasonCodes,'APPLICATION_REST_UNION_UNCONFIRMED','EFFECTIVE_USAGE_INCOMPLETE']})};
}

function mergeApplicationUsage(values:Array<ApplicationUsageSeconds|undefined|null>):ApplicationUsageSeconds|null {
  const readable=values.filter((value):value is ApplicationUsageSeconds=>!!value);
  if(!readable.length&&values.length)return null;
  const sum=(a:number,b:number)=>{const value=a+b;if(!Number.isSafeInteger(value))throw new HttpError(503,'APPLICATION_STATISTICS_DURATION_OVERFLOW','统计时长超出安全范围。');return value;};
  const result:ApplicationUsageSeconds={nonSpecialTotal:0,nonSpecialCategories:{},specialTotal:0,complete:true,reasonCodes:[]};
  for(const value of readable){
    result.nonSpecialTotal=sum(result.nonSpecialTotal,value!.nonSpecialTotal);
    result.specialTotal=sum(result.specialTotal,value!.specialTotal);
    for(const [category,duration]of Object.entries(value!.nonSpecialCategories))result.nonSpecialCategories[category]=sum(result.nonSpecialCategories[category]??0,duration);
    result.complete=result.complete&&value!.complete;result.reasonCodes.push(...value!.reasonCodes);
  }
  if(readable.length!==values.length){result.complete=false;result.reasonCodes.push('APPLICATION_QUOTA_USAGE_INCOMPLETE');}
  result.reasonCodes=[...new Set(result.reasonCodes)].sort();return result;
}
// 按同一机器、用户、分配和周绑定所有受影响日期，每次范围读取只核验一次其余日期。
// 内部 effective 模式只取单日候选，不递归，也不会向统计入口泄漏部分更新。
async function groupReady(db:D1Database,account:string,child:string,date:string,head:Source,
  cache=new Map<string,boolean>()):Promise<boolean>{
  const day=new Date(date+'T00:00:00Z');
  const monday=day.getTime()-(day.getUTCDay()+6)%7*DAY;
  const iso=(time:number)=>new Date(time).toISOString().slice(0,10);
  const onlySource={machineId:head.machine_id,localUserId:head.local_user_id,assignmentVersion:head.assignment_version};
  const key=JSON.stringify([account,child,onlySource,monday]);
  if(cache.has(key))return cache.get(key)!;
  const dates=await db.prepare(`SELECT date FROM runtime_application_account_publications_v1
    WHERE account_id=? AND child_id=? AND machine_id=? AND local_user_id=? AND assignment_version=?
    AND date>=? AND date<? AND date<>? ORDER BY date`)
    .bind(account,child,head.machine_id,head.local_user_id,head.assignment_version,iso(monday),iso(monday+7*DAY),date)
    .all<{date:string}>();
  for(const other of dates.results){
    const effective:NonNullable<Filters['effective']>={};
    await readNativeApplicationStatisticsSeconds(db,account,child,other.date,{onlySource,fixedIdentityOnly:true,effective});
    if(effective.result&&!effective.result.day.complete){cache.set(key,false);return false;}
  }
  cache.set(key,true);
  return true;
}

function publicationQuery(db:D1Database,account:string,child:string,date:string,to:string,filters:Filters){
  return db.prepare(`SELECT p.date,p.manifest_id,p.revision,p.machine_id,p.local_user_id,p.assignment_version,
      snapshot.manifest_json,snapshot.manifest_hash,
      adj.native_id AS helper_id,adj.expected_seconds AS helper_seconds,adj.keep_hour
    FROM runtime_application_account_publications_v1 p
    JOIN runtime_application_account_manifests_v1 snapshot ON snapshot.id=p.manifest_id
    JOIN runtime_machines_v2 machine ON machine.id=p.machine_id
    LEFT JOIN runtime_helper_adjustments_v1 adj ON machine.platform='windows' AND adj.manifest_id=p.manifest_id
      AND adj.manifest_hash=snapshot.manifest_hash AND NOT EXISTS
        (SELECT 1 FROM runtime_helper_retractions_v1 r WHERE r.manifest_id=adj.manifest_id)
    WHERE p.account_id=?1 AND p.child_id=?2 AND p.date BETWEEN ?3 AND ?10 AND machine.account_id=?1
      AND snapshot.account_id=?1 AND snapshot.child_id=?2 AND snapshot.date=p.date
      AND snapshot.machine_id=p.machine_id AND snapshot.local_user_id=p.local_user_id
      AND snapshot.assignment_version=p.assignment_version AND snapshot.revision=p.revision
      AND (?4 IS NULL OR p.machine_id=?4) AND (?5 IS NULL OR p.local_user_id=?5)
      AND (?6 IS NULL OR machine.platform=?6)
      AND (?7 IS NULL OR (p.machine_id=?7 AND p.local_user_id=?8 AND p.assignment_version=?9))
    ORDER BY p.date,p.machine_id,p.local_user_id,p.assignment_version LIMIT ?11`)
    .bind(account,child,date,filters.machineId??null,filters.localUserId??null,filters.platform??null,
      filters.onlySource?.machineId??null,filters.onlySource?.localUserId??null,filters.onlySource?.assignmentVersion??null,to,date===to?101:701);
}
function readPublications(db:D1Database,account:string,child:string,date:string,to:string,filters:Filters){
  return publicationQuery(db,account,child,date,to,filters).all<Publication>();
}

type Chunk={chunk_index:number;rows_json:string};
type VerifiedManifest=Awaited<ReturnType<typeof verifyUsageAccountManifestV2>>;
type WeekMaterial=Map<Publication,{manifest:VerifiedManifest;chunks:Chunk[]}>;
type QuotaSourceMaterial={manifest:VerifiedManifest;rows:StatisticsRow[];projection:Projection|null};
type QuotaReuse={
  material:Map<Publication,QuotaSourceMaterial>;
  remember:(head:Publication,value:QuotaSourceMaterial,encodedChars:number)=>void;
  only:boolean;
  signal?:AbortSignal;
};
function chunkQuery(db:D1Database,id:string){
  return db.prepare(`SELECT chunk_index,rows_json FROM runtime_application_account_chunks_v1
    WHERE manifest_id=?1 ORDER BY chunk_index LIMIT 100`).bind(id);
}

async function planWeekMaterial(db:D1Database,account:string,child:string,start:number,publications:Publication[],
  hasLedger:boolean,withBaseline:boolean,hasRules:boolean,prefetchChunkLimit?:number){
  const ids=new Set<number>();
  const batch:D1PreparedStatement[]=[];
  const enqueue=(statement:D1PreparedStatement)=>batch.push(statement)-1;
  const ledger=hasLedger?enqueue(retirementRecord(db,account)):-1;
  const baseline=withBaseline?enqueue(weekStartQuery(db,account,child,start)):-1;
  // 只对授权清单预取。无效或非固定身份的清单仍交给原来的逐日校验，不让它们扩展策略查询。
  const material:WeekMaterial=new Map();
  const byId=new Map<string,Chunk[]>();
  for(const head of publications){
    const value=JSON.parse(head.manifest_json);
    if(!isV3OnlyApplicationManifest(value,child)||value.algorithmVersion!==APPLICATION_FIXED_IDENTITY_SECONDS_ALGORITHM)continue;
    const manifest=await verifyUsageAccountManifestV2(value);
    if(manifest.revision!==head.revision||manifest.manifestHash!==head.manifest_hash||manifest.date!==head.date)continue;
    const chunks:Chunk[]=[];
    material.set(head,{manifest,chunks});
    byId.set(head.manifest_id,chunks);
    for(const version of manifest.policyVersions)if(version>0)ids.add(version);
  }
  // 0013 的 (manifest_id,chunk_index) 主键与索引范围约束每份清单至多 100 块。
  const chunkCount=[...material.values()].reduce((n,item)=>n+item.manifest.chunkCount,0);
  const prefetch=byId.size>0&&(prefetchChunkLimit===undefined||chunkCount<=prefetchChunkLimit);
  if(!prefetch)material.clear();
  const chunks=prefetch?enqueue(db.prepare(`SELECT manifest_id,chunk_index,rows_json FROM runtime_application_account_chunks_v1
    WHERE manifest_id IN (SELECT value FROM json_each(?1)) ORDER BY manifest_id,chunk_index`)
    .bind(JSON.stringify([...byId.keys()]))):-1;
  const policies=ids.size&&(hasRules||baseline>=0)?enqueue(policyQuery(db,account,child,[...ids])):-1;
  return {publications,hasLedger,batch,ledger,baseline,policies,material,byId,chunks};
}

// 仅机器 GET，调用者已核实当前周与受保护分配。两批查询之间的发布变化由路由末尾复核。
export async function readEffectiveSourceWeek(env:Env,account:string,child:string,
  dates:string[],onlySource:NonNullable<Filters['onlySource']>,pending?:SafetyWeek[]){
  const db=env.RUNTIME_DB,week=dates[0],start=Date.parse(week+'T00:00:00+08:00');
  const filters={onlySource,fixedIdentityOnly:true};
  const {fresh,plan}=await readSettledApplicationWeek(env,account,child,week,[
    db.prepare('SELECT revision FROM effective_app_clock_v1 WHERE account=? AND child=?').bind(account,child),
    retirementTable(db),publicationQuery(db,account,child,week,dates[6],filters),
    decisionQuery(db,account,child,onlySource.machineId,start),
    db.prepare('SELECT 1 FROM effective_app_week_history_v1 WHERE account=? AND child=? AND week=?').bind(account,child,week)
  ],pending,async()=>{
    // Guardian 核实原周时仅预读当前授权来源的发布索引和表存在性。
    // 退役记录、周初依据、实际分块和策略只在补记完成后与最新索引同批读取。
    const [schema,index]=await db.batch([retirementTable(db),publicationQuery(db,account,child,week,dates[6],filters)]);
    return index.results.length?planWeekMaterial(db,account,child,start,index.results as Publication[],
      !!schema.results.length,true,true):null;
  });
  const [clock,table,heads,decisions,history,...prefetched]=fresh;
  const revision=Number((clock.results[0] as {revision:number}|undefined)?.revision??0);
  if(!heads.results.length)return {revision,projections:[]};
  const reads:EffectiveWeekReads={rules:decisions.results as EffectiveWeekReads['rules'],baseline:[]};
  // 逐行比对全部字段（含来源、修订、哈希和清单原文）。变化时完全丢弃预取，按新索引重新查询。
  const matched=plan&&plan.hasLedger===!!table.results.length&&JSON.stringify(plan.publications)===JSON.stringify(heads.results);
  const {publications,batch,ledger,baseline,policies,material,byId,chunks}=matched?plan:await planWeekMaterial(
    db,account,child,start,heads.results as Publication[],!!table.results.length,!!history.results.length,!!reads.rules.length);
  const values=matched?prefetched:batch.length?await db.batch(batch):[];
  const retirement=(values[ledger]?.results[0] as ApplicationLedgerRetirement|undefined)??null;
  if(history.results.length&&baseline>=0&&material.size)reads.baseline=await weekStartBlocks(
    (values[baseline].results[0] as PolicyVersion|undefined)??null,onlySource.machineId,start);
  if(policies>=0)reads.policies=values[policies].results as EffectiveWeekReads['policies'];
  if(chunks>=0)for(const row of values[chunks].results as (Chunk&{manifest_id:string})[]){
    byId.get(row.manifest_id)!.push(row);
  }
  const results=await Promise.allSettled(dates.map(async date=>{
    const effective:NonNullable<Filters['effective']>={};
    await readNativeApplicationStatisticsSeconds(db,account,child,date,{...filters,effective},
      {heads:publications.filter(h=>h.date===date),retirement,reads,material});
    return effective.result;
  }));
  const projections=results.flatMap(result=>{
    if(result.status==='rejected')throw result.reason;
    return result.value?[result.value]:[];
  });
  return {revision,projections};
}

/** 计划读取复用同周发布索引和已验证分块。调用者固定并复核可见发布头。 */
export async function readUsagePlanNativeDays(db:D1Database,account:string,child:string,week:string,through:string,prepared:boolean,signal?:AbortSignal){
  const start=Date.parse(week+'T00:00:00+08:00');
  const end=new Date(start+6*DAY+OFFSET).toISOString().slice(0,10);
  signal?.throwIfAborted();
  const [index,schema,decisions]=await db.batch([
    publicationQuery(db,account,child,week,end,{fixedIdentityOnly:true}),
    retirementTable(db),
    db.prepare(`SELECT machine AS machine_id,native_id,classification,at_ms,version FROM effective_app_decisions_v1
      WHERE account=? AND child=? AND at_ms>=? AND at_ms<? ORDER BY version,native_id LIMIT 4097`)
      .bind(account,child,start,start+7*DAY),
  ]);
  const heads=index.results as Publication[];
  const days=new Map<string,Awaited<ReturnType<typeof readNativeApplicationStatisticsSeconds>>>();
  if(heads.length>700||decisions.results.length>4096)
    throw new HttpError(503,'APPLICATION_STATISTICS_SOURCE_LIMIT','统计来源超过单次读取限制。');
  if(!heads.length)return {heads,days};
  // 大范围保留逐块读取，避免把整周大清单装成一份 D1 结果。
  const withMaterial=heads.length<=16&&heads.reduce((total,head)=>total+head.manifest_json.length,0)<=256*1024;
  const materialPlan=await planWeekMaterial(db,account,child,start,withMaterial?heads:[],!!schema.results.length,
    prepared,!!decisions.results.length,32);
  signal?.throwIfAborted();
  const values=materialPlan.batch.length?await db.batch(materialPlan.batch):[];
  const retirement=(values[materialPlan.ledger]?.results[0] as ApplicationLedgerRetirement|undefined)??null;
  const rules=decisions.results as (EffectiveWeekReads['rules'][number]&{machine_id:string})[];
  const reads=new Map<string,EffectiveWeekReads>();
  for(const machine of new Set(heads.map(head=>head.machine_id))){
    reads.set(machine,{rules:rules.filter(rule=>rule.machine_id===machine),
      baseline:prepared?await weekStartBlocks((values[materialPlan.baseline]?.results[0] as PolicyVersion|undefined)??null,machine,start):[],
      ...(withMaterial&&materialPlan.policies>=0?{policies:values[materialPlan.policies].results as EffectiveWeekReads['policies']}:{})});
  }
  if(materialPlan.chunks>=0)for(const row of values[materialPlan.chunks].results as (Chunk&{manifest_id:string})[]){
    materialPlan.byId.get(row.manifest_id)!.push(row);
  }
  const groupStatus=new Map<string,Promise<boolean>>();
  const batch={retirement,reads,material:materialPlan.material};
  const byDate=new Map<string,Publication[]>();
  for(const head of heads){
    const items=byDate.get(head.date)??[];
    items.push(head);
    byDate.set(head.date,items);
  }
  const planGroupReady=(head:Source)=>{
    const key=JSON.stringify([head.machine_id,head.local_user_id,head.assignment_version]);
    let check=groupStatus.get(key);
    if(!check){
      const peers=heads.filter(peer=>peer.machine_id===head.machine_id&&
        peer.local_user_id===head.local_user_id&&peer.assignment_version===head.assignment_version);
      check=Promise.all(peers.map(async peer=>{
        signal?.throwIfAborted();
        const effective:NonNullable<Filters['effective']>={};
        await readNativeApplicationStatisticsSeconds(db,account,child,peer.date,{fixedIdentityOnly:true,effective,planSignal:signal},
          {...batch,heads:[peer]});
        return !effective.result||effective.result.day.complete;
      })).then(values=>values.every(Boolean));
      groupStatus.set(key,check);
    }
    return check;
  };
  const entries=[...byDate].filter(([date])=>date<=through);
  for(let index=0;index<entries.length;index+=withMaterial?7:2){
    signal?.throwIfAborted();
    await Promise.all(entries.slice(index,index+(withMaterial?7:2)).map(async ([date,heads])=>{
      days.set(date,await readNativeApplicationStatisticsSeconds(db,account,child,date,
        {quotaRead:true,fixedIdentityOnly:true,rejectReadFailure:true,planGroupReady,planSignal:signal},{...batch,heads}));
    }));
  }
  return {heads,days};
}

/** 持久化来源统计读取；不加载原账，不调用云端统计重算器。 */
export async function readNativeApplicationStatisticsSeconds(db:D1Database,account:string,child:string,date:string,filters:Filters={},
  batch?:{reads?:EffectiveWeekReads|Map<string,EffectiveWeekReads>;material?:WeekMaterial;heads:Publication[];retirement:Awaited<ReturnType<typeof readApplicationLedgerRetirement>>;quotaReuse?:QuotaReuse}) {
  const reuse=batch?.quotaReuse;
  const signal=filters.planSignal??reuse?.signal;
  signal?.throwIfAborted();
  const retirement=batch?batch.retirement:await readApplicationLedgerRetirement(db,account);
  const initialRevision=filters.effective||batch?null:await effectiveRevision(db,account,child);
  let hasEffective=false;
  const heads=batch?{results:batch.heads}:await readPublications(db,account,child,date,date,filters);
  if(heads.results.length>100)throw new HttpError(503,'APPLICATION_STATISTICS_SOURCE_LIMIT','统计来源超过单次读取限制。');
  const merged=new Map<string,StatisticsRow>(),references:Array<{manifestId:string;revision:number;hash:string;settledThroughMs:number|null}>=[];
  let count=0,legacySourceCount=0;
  let complete=true;
  const reasonCodes=new Set<string>();
  const applicationUsage:Array<ApplicationUsageSeconds|undefined>=[];
  for(const head of heads.results){
    signal?.throwIfAborted();
    // 排除范围由已认证调用者推导；同机器其他用户仍保留。普通统计调用不传此选项。
    if(filters.excludeSources?.some(source=>source.machineId===head.machine_id&&source.localUserId===head.local_user_id
      &&source.assignmentVersion===head.assignment_version))continue;
    try {
    // Map 用本次查询的原行对象作键，没有同一行的验证结果时仍走完整校验。
    const verified=batch?.material?.get(head);
    const cached=reuse?.material.get(head);
    const value=cached?.manifest??verified?.manifest??JSON.parse(head.manifest_json);
    if(filters.fixedIdentityOnly&&value.algorithmVersion!==APPLICATION_FIXED_IDENTITY_SECONDS_ALGORITHM){legacySourceCount++;continue;}
    if(retirement&&!isV3OnlyApplicationManifest(value,child))continue;
    if(value.schemaVersion!==2){legacySourceCount++;continue;}
    if(reuse?.only&&(!cached||cached.projection===undefined))throw Error('APPLICATION_SOURCE_DETAIL_NOT_VERIFIED');
    const manifest=cached?.manifest??verified?.manifest??await verifyUsageAccountManifestV2(value);
    if(manifest.childId!==undefined&&manifest.childId!==child)
      throw new HttpError(503,'APPLICATION_ACCOUNT_CHILD_SCOPE_MISMATCH','统计清单孩子与读取范围不一致。');
    const fixedIdentity=manifest.algorithmVersion===APPLICATION_FIXED_IDENTITY_SECONDS_ALGORITHM;
    if((retirement&&!fixedIdentity?!manifest.complete:!isReadableApplicationAccountSnapshot(manifest))||manifest.date!==date||manifest.sourceKind!=='application'
      ||manifest.revision!==head.revision||manifest.manifestHash!==head.manifest_hash)
      throw new HttpError(503,'APPLICATION_STATISTICS_INVALID_PUBLICATION','已发布统计范围无效。');
    let rows=cached?.rows,encodedChars=0;
    if(!rows){
      const prefetched=verified?.chunks;
      const chunks=prefetched?{results:prefetched}:await chunkQuery(db,head.manifest_id).all<Chunk>();
      if(chunks.results.length!==manifest.chunkCount||chunks.results.some((chunk,index)=>chunk.chunk_index!==index))
        throw new HttpError(503,'APPLICATION_STATISTICS_CHUNKS_MISSING','已发布统计分块不完整。');
      if(reuse&&!reuse.only)encodedChars=head.manifest_json.length+chunks.results.reduce((n,chunk)=>n+chunk.rows_json.length,0);
      rows=parseUsageAccountRowsV2(chunks.results.flatMap(chunk=>JSON.parse(chunk.rows_json)),10000,manifest.algorithmVersion);
      if(rows.length!==manifest.rowCount||await hashUsageAccountValue(rows)!==manifest.rowsHash)
        throw new HttpError(503,'APPLICATION_STATISTICS_HASH_MISMATCH','已发布统计完整性校验失败。');
      validateUsageAccountDimensionsV2(rows,manifest.algorithmVersion);
    }
    complete=complete&&manifest.complete;
    for(const reason of manifest.reasonCodes)reasonCodes.add(reason);
    count+=rows.length;
    if(count>10000)throw new HttpError(503,'APPLICATION_STATISTICS_ROW_LIMIT','统计行超过单次读取限制。');
    references.push({manifestId:head.manifest_id,revision:head.revision,hash:head.manifest_hash,settledThroughMs:manifest.settledThroughMs});
    let projection:Projection|null=null,projectionError=false;
    if(fixedIdentity){
      try{
        signal?.throwIfAborted();
        projection=cached?.projection!==undefined?cached.projection
          :await effectiveApplicationDay(db,account,child,head,manifest,rows,filters.effective?.post,batch?.reads instanceof Map?batch.reads.get(head.machine_id):verified?batch?.reads:undefined);
        if(projection)hasEffective=true;
        if(filters.effective&&projection){
          filters.effective.result=projection;
          filters.effective.accepted=!!filters.effective.post;
        }else if(projection?.day.complete&&!await (filters.planGroupReady?.(head)??groupReady(db,account,child,date,head,filters.groupStatus))){
          projection={day:pendingGroup(projection.day)};
        }
      }catch(error){
        if(filters.effective||filters.rejectReadFailure)throw error;
        projection=null;projectionError=true;
        complete=false;reasonCodes.add('EFFECTIVE_USAGE_INCOMPLETE');
      }
    }
    if(reuse&&!reuse.only&&!projectionError)reuse.remember(head,{manifest,rows,projection},encodedChars);
    if(projection&&!projection.day.complete){
      complete=false;reasonCodes.add('EFFECTIVE_USAGE_INCOMPLETE');
      for(const code of projection.day.reasonCodes)reasonCodes.add(code);
    }
    // 在已验证摘要的原统计之外生成有效读数。缓存只保存原版，避免配额明细复读时二次扣减。
    const adjustment=head.helper_id!=null ? adjustedHelperUsage(rows,manifest.applicationUsage,head,
      fixedIdentity&&manifest.complete&&manifest.childId===child&&manifest.settledThroughMs!==null&&
      !projectionError&&!projection) : null;
    if(adjustment)hasEffective=true;
    const original=adjustment?.usage??manifest.applicationUsage;
    applicationUsage.push(projection?.usage??(filters.quotaRead&&fixedIdentity&&original
      ?originalQuotaUsage(original,adjustment?.rows??rows,manifest.complete&&manifest.settledThroughMs!==null):original));
    const sourceRows:ProjectedRow[]=adjustment?.rows??projection?.rows??rows;
    for(const row of sourceRows){
      const target=fixedIdentity&&row.kind==='subject'?{machineId:head.machine_id,nativeId:row.subjectKey!}:undefined;
      const subjectKey=target?nativeApplicationManagementTargetKey(target):row.subjectKey;
      const key=JSON.stringify([row.kind,row.hour,row.category,subjectKey]),prior=merged.get(key);
      const detail=row.kind==='subject'&&row.hour!==null
        ?mergeHour(prior,projectionError?null:projection?row.effectiveUsage??null:undefined,row.duration):undefined;
      if(prior){
        if(detail!==undefined)prior.effectiveUsage=detail;
        prior.duration+=row.duration;
        if(!Number.isSafeInteger(prior.duration))throw new HttpError(503,'APPLICATION_STATISTICS_DURATION_OVERFLOW','统计时长超出安全范围。');
        if(row.kind==='subject')prior.classifications=[...new Set([...(prior.classifications??[]),...row.classifications!])].sort();
      }else merged.set(key,{...row,subjectKey,...(detail===undefined?{}:{effectiveUsage:detail}),...(target?{target}:{}),...(row.classifications?{classifications:[...row.classifications]}:{})});
    }
    } catch(error) {
      if(filters.effective||filters.rejectReadFailure||reuse?.only)throw error;
      // 校验失败的来源不参加合并；孩子隔离和读取预算不是可降级的来源故障。
      if(error instanceof HttpError&&(/CHILD_SCOPE_MISMATCH$/.test(error.code)
        ||/_(SOURCE_LIMIT|ROW_LIMIT|DURATION_OVERFLOW)$/.test(error.code)))throw error;
      complete=false;
      reasonCodes.add(error instanceof HttpError?error.code:'APPLICATION_STATISTICS_SOURCE_UNAVAILABLE');
    }
  }
  if(initialRevision!==null&&hasEffective&&initialRevision!==await effectiveRevision(db,account,child))
    throw new HttpError(409,'EFFECTIVE_SCOPE_CHANGED','读取期间来源已变化，请重试。');
  if(references.length===0&&reasonCodes.size)
    throw new HttpError(503,[...reasonCodes].sort()[0],'当前范围没有通过校验的应用来源。');
  if(references.length===0&&legacySourceCount===0){
    // 成功空查询是正常0秒，不要求每个登记用户每天上传一份零账。
    merged.set('empty-total',{kind:'total',hour:null,category:null,subjectKey:null,displayName:null,duration:0});
    for(let hour=0;hour<24;hour++)merged.set(`empty-hour-${hour}`,
      {kind:'total',hour,category:null,subjectKey:null,displayName:null,duration:0});
  }
  // 配额只消费已确认的分类贡献；另一来源缺分类或旧单位不清空可读来源。
  // 普通统计与配额读取共用已确认分项，缺项仅影响覆盖状态。
  const quotaUsage=mergeApplicationUsage(applicationUsage);
  if(quotaUsage&&(!complete||legacySourceCount>0||applicationUsage.some(value=>!value))){
    quotaUsage.complete=false;
    quotaUsage.reasonCodes=[...new Set([...quotaUsage.reasonCodes,
      ...reasonCodes,...(legacySourceCount>0?['LEGACY_STATISTICS_UNIT']:[]),
      ...(applicationUsage.some(value=>!value)?['APPLICATION_QUOTA_USAGE_INCOMPLETE']:[])])].sort();
  }
  return {durationUnit:'seconds' as const,rows:[...merged.values()],references,legacySourceCount,
    applicationUsage:quotaUsage,
    complete:complete&&legacySourceCount===0,reasonCodes:[...reasonCodes].sort(),
    revision:await hashUsageAccountValue([references,[...reasonCodes].sort(),[...merged.values()],applicationUsage.map(value=>value??null)])};
}
/** 限同一次授权配额请求。分项只消费合计已核验的发布行和投影。 */
export function createNativeApplicationQuotaReads(db:D1Database,account:string,child:string,retainDetails=false){
  let retirement:Promise<Awaited<ReturnType<typeof readApplicationLedgerRetirement>>>|undefined;
  const heads=new Map<string,Publication[]>();
  const material=new Map<Publication,QuotaSourceMaterial>();
  const groupStatus=new Map<string,boolean>();
  let retainedRows=0,retainedChars=0;
  const remember=(head:Publication,value:QuotaSourceMaterial,encodedChars:number)=>{
    if(!retainDetails||material.has(head))return;
    retainedRows+=value.rows.length+(value.projection?.rows?.length??0);
    retainedChars+=encodedChars;
    if(retainedRows>4000||retainedChars>512*1024){
      retainDetails=false;
      material.clear(); heads.clear();
      return;
    }
    material.set(head,value);
  };
  return async (date:string,filters:Filters,signal?:AbortSignal)=>{
    signal?.throwIfAborted();
    let dayHeads=heads.get(date);
    if(!dayHeads){
      if(signal)throw Error(retainDetails?'APPLICATION_SOURCE_DETAIL_NOT_VERIFIED':'APPLICATION_SOURCE_DETAIL_LIMIT');
      retirement??=readApplicationLedgerRetirement(db,account);
      try{await retirement;}catch(error){retirement=undefined;throw error;}
      dayHeads=(await readPublications(db,account,child,date,date,{})).results;
      if(retainDetails)heads.set(date,dayHeads);
    }
    const retired=await retirement!;
    signal?.throwIfAborted();
    const scope=filters.onlySource;
    if(scope)dayHeads=dayHeads.filter(head=>head.machine_id===scope.machineId&&head.local_user_id===scope.localUserId
      &&head.assignment_version===scope.assignmentVersion);
    return readNativeApplicationStatisticsSeconds(db,account,child,date,{...filters,groupStatus,fixedIdentityOnly:true},
      {heads:dayHeads,retirement:retired,...(retainDetails?{quotaReuse:{material,remember,only:!!signal,signal}}:{})});
  };
}

/** 成功空日期为零；失败日期独立诊断，不丢弃其他日期的已确认秒统计。 */
export async function readNativeApplicationStatisticsRangeSeconds(db:D1Database,account:string,child:string,
  fromMs:number,toMs:number,filters:Filters={}) {
  const retirement=await readApplicationLedgerRetirement(db,account);
  if(!Number.isSafeInteger(fromMs)||!Number.isSafeInteger(toMs)||fromMs<0||toMs<=fromMs
    ||(fromMs+OFFSET)%DAY!==0||(toMs+OFFSET)%DAY!==0||toMs-fromMs>7*DAY)
    throw new HttpError(400,'INVALID_RANGE','秒统计仅支持最多七个北京时间完整日期。');
  const clock=await effectiveRevision(db,account,child);
  const groupStatus=new Map<string,boolean>();
  // 展示读取只查询一次范围索引。逐日清单、分块、哈希、有效更正校验不变。
  const dateKey=(ms:number)=>new Date(ms+OFFSET).toISOString().slice(0,10);
  const last=Math.min(toMs-1,Date.now());
  const publications=filters.display?(last<fromMs?[]:
    (await readPublications(db,account,child,dateKey(fromMs),dateKey(last),filters)).results):null;
  if(publications&&publications.length>700)throw new HttpError(503,'APPLICATION_STATISTICS_SOURCE_LIMIT','统计来源超过单次读取限制。');
  const days:Array<{date:string;snapshot:Awaited<ReturnType<typeof readNativeApplicationStatisticsSeconds>>}>=[];
  for(let cursor=fromMs;cursor<toMs;cursor+=DAY){
    const date=new Date(cursor+OFFSET).toISOString().slice(0,10);
    try {
      days.push({date,snapshot:await readNativeApplicationStatisticsSeconds(db,account,child,date,{...filters,groupStatus},
        publications?{heads:publications.filter(head=>head.date===date),retirement}:undefined)});
    } catch(error) {
      if(error instanceof HttpError&&(/CHILD_SCOPE_MISMATCH$/.test(error.code)
        ||/_(SOURCE_LIMIT|ROW_LIMIT|DURATION_OVERFLOW)$/.test(error.code)))throw error;
      days.push({date,snapshot:{durationUnit:'seconds',rows:[],references:[],legacySourceCount:0,
        applicationUsage:null,complete:false,reasonCodes:[error instanceof HttpError?error.code:'APPLICATION_STATISTICS_SOURCE_UNAVAILABLE'],
        revision:'unavailable'}});
    }
  }
  if(clock!==await effectiveRevision(db,account,child))throw new HttpError(409,'EFFECTIVE_SCOPE_CHANGED','读取期间来源已变化，请重试。');
  if(days.every(day=>day.snapshot?.revision==='unavailable'))
    throw new HttpError(503,days[0].snapshot!.reasonCodes[0],'当前范围的应用统计读取失败。');
  const merged=new Map<string,StatisticsRow>();
  for(const day of days)for(const row of day.snapshot?.rows??[]){
    if(row.hour!==null)continue;
    const key=JSON.stringify([row.kind,row.category,row.subjectKey]),prior=merged.get(key);
    if(prior){
      prior.duration+=row.duration;
      if(!Number.isSafeInteger(prior.duration))throw new HttpError(503,'APPLICATION_STATISTICS_DURATION_OVERFLOW','统计时长超出安全范围。');
      if(row.kind==='subject')prior.classifications=[...new Set([...(prior.classifications??[]),...row.classifications!])].sort();
    }else merged.set(key,{...row,...(row.classifications?{classifications:[...row.classifications]}:{})});
  }
  const complete=days.every(day=>day.snapshot?.complete===true);
  const rows=[...merged.values()];
  // 仅旧RPC选源保留“整段范围没有新版来源”；有已发布来源时空日仍正常补0。
  const noNativeSource=filters.emptyAsZero===false&&days.every(day=>
    day.snapshot?.complete&&day.snapshot.references.length===0&&day.snapshot.legacySourceCount===0);
  const availableTotal=noNativeSource?null:rows.find(row=>row.kind==='total')?.duration??null;
  const applicationUsage=mergeApplicationUsage(days.map(day=>day.snapshot?.applicationUsage));
  return {durationUnit:'seconds' as const,complete,totalDuration:complete?availableTotal:null,
    applicationUsage,
    availableTotalDuration:availableTotal,
    categories:rows.filter(row=>row.kind==='category'),products:rows.filter(row=>row.kind==='subject'),
    days:days.map(({date,snapshot})=>({date,
      ...(filters.display?{display:{revision:snapshot.revision,applicationUsage:snapshot.applicationUsage,
        applications:snapshot.rows.filter(row=>row.kind==='subject'&&row.hour===null).map(row=>({
          subjectKey:row.subjectKey!,target:row.target,displayName:row.displayName!,duration:row.duration,
          classifications:row.classifications!,identified:true}))}}:{}),
      complete:snapshot?.complete===true,
      reasonCodes:!snapshot?[retirement?'APPLICATION_V3_RECORDS_NOT_AVAILABLE':'APPLICATION_STATISTICS_NOT_AVAILABLE']:
        [...new Set([...snapshot.reasonCodes,...(snapshot.legacySourceCount>0?['LEGACY_STATISTICS_UNIT']:[])])].sort(),
      totalDuration:snapshot?.rows.find(row=>row.kind==='total'&&row.hour===null)?.duration??null,
      hours:snapshot?.rows.filter(row=>row.hour!==null)??[],
      settledThroughMs:snapshot?.references.length&&snapshot.references.every(ref=>ref.settledThroughMs!==null)
        ?Math.min(...snapshot.references.map(ref=>ref.settledThroughMs!)):null})),
    revision:await hashUsageAccountValue(days.map(day=>[day.date,day.snapshot?.revision??null]))};
}
