import {validateApplicationEvidence,type EffectiveDay,type Decision,
  type EvidenceRequest,type EffectiveChange,type Bucket,type ApplicationEvidence} from '@timeonchrome/app-runtime-contracts/effective-usage';
import {resolveEffectiveBucket} from '../../contracts/effective-usage';
import {hashUsageAccountValue,type UsageAccountManifestV2,type UsageAccountRowV2,type ApplicationUsageSeconds} from '@timeonchrome/app-runtime-contracts/usage-account';
import {readPreparedWeek,readWeekStartBlocks} from './effectiveApplicationHistory';
import {HttpError} from './http';
import {sha256Hex} from './crypto';
import {parseNativeApplicationConfigurations} from '@timeonchrome/app-runtime-contracts/native-application-identification';

type Rule={native_id:string;classification:string;at_ms:number;version:number};
type Row=UsageAccountRowV2;
export type HourUsage={buckets:Record<Bucket,number>;specialSeconds:number};
export type ProjectedRow=Row&{effectiveUsage?:HourUsage|null};
export type Source={machine_id:string;local_user_id:string;assignment_version:number;manifest_id:string};
export type Projection={day:EffectiveDay;request?:EvidenceRequest;rows?:ProjectedRow[];usage?:ApplicationUsageSeconds};
const dayMs=86400000;
const empty=()=>({study:0,composite:0,rest:0,other:0});

function original(c:string):Bucket|null {
  switch(c){
    case 'study':case 'other':case 'composite':return c;
    case 'unclassified':return 'composite';
    case 'blocked':return 'other';
    case 'restrictedEntertainment':return 'rest';
    default:return null;
  }
}

export function projectApplication(manifest:UsageAccountManifestV2,rows:Row[],rules:Rule[],
  evidence?:ApplicationEvidence,special:ReadonlySet<string>|null=new Set()):Projection|null {
  const usage=manifest.applicationUsage;
  const daily=rows.filter(r=>r.kind==='subject'&&r.hour===null);
  const objects=daily.map(r=>r.subjectKey!).sort();
  const ids=new Set(daily.filter(r=>r.duration>0).map(r=>r.subjectKey!));
  const decisions=new Map(rules.filter(r=>ids.has(r.native_id)).map(r=>[r.native_id,r]));
  if(!decisions.size)return null;
  const request={date:manifest.date,baseRevision:manifest.revision,rawFactHash:manifest.rawFactHash,boundariesMs:[],objects};
  const totalSeconds=rows.find(r=>r.kind==='total'&&r.hour===null)!.duration;
  const base={date:manifest.date,baseRevision:manifest.revision,rawFactHash:manifest.rawFactHash,
    settledThroughMs:manifest.settledThroughMs,totalSeconds,specialSeconds:usage?.specialTotal??0,intervals:[]};
  const unavailable=(code:string,ask=false):Projection=>({day:{...base,buckets:empty(),complete:false,
    reasonCodes:[code],changes:[]},...(ask?{request}:{})});
  if(!manifest.complete||!usage?.complete||manifest.settledThroughMs===null)return unavailable('BASE_INCOMPLETE');
  if(!special)return unavailable('SPECIAL_MEMBERSHIP_UNKNOWN');
  if(usage.nonSpecialTotal+usage.specialTotal!==totalSeconds)return unavailable('ORIGINAL_UNION_MISMATCH');
  const keyed=(hour:number|null,id:string)=>JSON.stringify([hour,id]);
  const subjects=new Map(rows.filter(r=>r.kind==='subject').map(r=>[keyed(r.hour,r.subjectKey!),r]));
  const totals=rows.filter(r=>r.kind==='total'&&r.hour!==null);
  let groups:ApplicationEvidence['groups']=[];
  if(evidence){
    validateApplicationEvidence(evidence,request);
    if(!evidence.complete)return {...unavailable('EVIDENCE_INCOMPLETE'),request};
    groups=evidence.groups;
  }else{
    // 只有该小时单一身份且不跨禁用点时，汇总才足以还原并集。
    for(const t of totals){
      if(!t.duration)continue;
      const members=objects.map((o,i)=>subjects.get(keyed(t.hour,o))?.duration?i:-1).filter(i=>i>=0);
      if(members.length!==1)return unavailable('EVIDENCE_REQUIRED',true);
      groups.push({hour:t.hour!,window:0,members,confirmedTails:[],seconds:t.duration});
    }
  }
  const changes=new Map<string,EffectiveChange>(), buckets=empty();
  let ordinarySeconds=0,specialSeconds=0;
  const ordinaryLabels=new Map<string,number>();
  const contributions=new Map<string,HourUsage>();
  const durations=new Map<string,number>(), classifications=new Map<string,Set<string>>();
  const add=(key:string,n:number)=>durations.set(key,(durations.get(key)??0)+n);
  for(const g of groups){
    const fromLabels=new Set<string>(),to=new Set<Bucket>(),oldLabels=new Set<string>(),newLabels=new Set<string>();
    for(const i of g.members){
      const id=objects[i],rule=decisions.get(id),key=keyed(g.hour,id);
      const labels=subjects.get(key)?.classifications;
      const daily=subjects.get(keyed(null,id))?.classifications;
      if(labels?.length!==1||daily?.length!==1||daily[0]!==labels[0])return unavailable('ORIGINAL_CLASSIFICATION_UNKNOWN');
      const old=original(labels[0]);if(!old)return unavailable('ORIGINAL_BUCKET_UNKNOWN');
      const next=rule?resolveEffectiveBucket((rule.classification==='restrictedEntertainment'?'restricted':rule.classification) as Decision,false):old;
      if(!next)return unavailable('ORIGINAL_BUCKET_UNKNOWN');
      const label=rule?.classification??labels[0];
      oldLabels.add(labels[0]);newLabels.add(label);
      for(const h of [g.hour,null]){
        const k=keyed(h,id);add('subject'+k,g.seconds);
        if(!classifications.has(k))classifications.set(k,new Set());
        classifications.get(k)!.add(label);
      }
      // 对象行展示成员自己的时长，不能把它们相加替代下方并集总量。
      const detail=contributions.get(key)??{buckets:empty(),specialSeconds:0};
      contributions.set(key,detail);
      if(special.has(id)){detail.specialSeconds+=g.seconds;continue;}
      detail.buckets[next]+=g.seconds;
      fromLabels.add(labels[0]);to.add(next);
      if(next!==old){
        const k=JSON.stringify([id,g.hour,old,next]);
        changes.set(k,{objectKey:id,segmentId:null,hour:g.hour,fromBucket:old,toBucket:next,seconds:(changes.get(k)?.seconds??0)+g.seconds});
      }
    }
    for(const h of [g.hour,null]){
      add('total'+h,g.seconds);
      for(const c of oldLabels)add('category'+keyed(h,c),g.seconds);
      for(const c of newLabels)add('new'+keyed(h,c),g.seconds);
    }
    if(fromLabels.size)ordinarySeconds+=g.seconds;
    else specialSeconds+=g.seconds;
    for(const label of fromLabels)ordinaryLabels.set(label,(ordinaryLabels.get(label)??0)+g.seconds);
    for(const b of to)buckets[b]+=g.seconds;
  }
  for(const row of rows){
    const k=row.kind==='total'?'total'+row.hour:row.kind+keyed(row.hour,row.subjectKey??row.category!);
    if((durations.get(k)??0)!==row.duration)return unavailable('EVIDENCE_DIMENSION_MISMATCH');
    durations.delete(k);
  }
  if([...durations.keys()].some(k=>!k.startsWith('new')))return unavailable('EVIDENCE_DIMENSION_MISMATCH');
  if(ordinarySeconds!==usage.nonSpecialTotal||specialSeconds!==usage.specialTotal||
    [...new Set([...ordinaryLabels.keys(),...Object.keys(usage.nonSpecialCategories)])]
      .some(k=>(ordinaryLabels.get(k)??0)!==(usage.nonSpecialCategories[k]??0)))return unavailable('ORIGINAL_UNION_MISMATCH');
  const projected:ProjectedRow[]=rows.filter(r=>r.kind!=='category').map(r=>{
    if(r.kind!=='subject')return r;
    const key=keyed(r.hour,r.subjectKey!);
    return {...r,classifications:[...(classifications.get(key)??r.classifications??[])].sort(),
      ...(r.hour===null?{}:{effectiveUsage:contributions.get(key)??{buckets:empty(),specialSeconds:0}})};
  });
  for(const [key,duration] of durations)if(key.startsWith('new')){
    const [hour,category]=JSON.parse(key.slice(3));
    projected.push({kind:'category',hour,category,duration,subjectKey:null,displayName:null});
  }
  const applicationHours=totals.filter(t=>t.duration>0).map(t=>{
    const hour=t.hour!;
    const categories=Object.fromEntries(projected.filter(r=>r.kind==='category'&&r.hour===hour)
      .map(r=>[r.category!,r.duration]));
    const members=objects.flatMap(objectKey=>{
      const labels=classifications.get(keyed(hour,objectKey));
      return labels?[{objectKey,classifications:[...labels].sort()}]:[];
    });
    return {hour,categories,subjects:members};
  }).sort((a,b)=>a.hour-b.hour);
  const ordered=[...changes.values()].sort((a,b)=>a.hour-b.hour||
    (a.objectKey<b.objectKey?-1:a.objectKey>b.objectKey?1:a.toBucket<b.toBucket?-1:1));
  return {day:{...base,buckets,complete:true,reasonCodes:[],changes:ordered,applicationHours},rows:projected,
    usage:{...usage,nonSpecialCategories:{study:buckets.study,composite:buckets.composite,
      restrictedEntertainment:buckets.rest,other:buckets.other}}};
}

// 原策略采用的版本集合来自冻结清单。比对所有正秒对象的原分类，排除不同版本的特殊身份歧义。
async function originalSpecials(db:D1Database,account:string,child:string,machine:string,
  versions:number[],rows:Row[],reads?:EffectiveWeekReads):Promise<Set<string>|null>{
  const positive=rows.filter(r=>r.kind==='subject'&&r.hour===null&&r.duration>0);
  const ids=versions.filter(v=>v>0);
  const read=async()=>(await db.prepare(`SELECT version,payload_json,payload_hash
    FROM runtime_child_app_policy_versions_v1 WHERE account_id=? AND child_id=?
    AND version IN (SELECT value FROM json_each(?)) ORDER BY version`)
    .bind(account,child,JSON.stringify(ids)).all<{version:number;payload_json:string;payload_hash:string}>()).results;
  const key=JSON.stringify([account,child,ids]);
  const policies=ids.length?await reuse(reads?.policies,key,read):[];
  if(policies.length!==ids.length)return null;
  let selected:Set<string>|null=null;
  // 未配置条目只可解释为未归类、非特殊，与 NativeApplicationConfiguration.Interpret 一致。
  const snapshots:Array<string|null>=[];
  if(!versions.length||versions.includes(0))snapshots.push(null);
  for(const p of policies){
    if(await sha256Hex(p.payload_json)!==p.payload_hash)return null;
    snapshots.push(p.payload_json);
  }
  for(const json of snapshots){
    const entries=parseNativeApplicationConfigurations(json===null?[]:JSON.parse(json).nativeApplications??[]);
    const config=new Map(entries.filter(x=>x.target.machineId===machine).map(x=>[x.target.nativeId,x]));
    if(positive.some(r=>r.classifications?.length!==1||
      r.classifications[0]!==(config.get(r.subjectKey!)?.classification??'unclassified')))continue;
    const special=new Set(positive.flatMap(r=>config.get(r.subjectKey!)?.specialApplication?[r.subjectKey!]:[]));
    if(selected&&(selected.size!==special.size||[...special].some(id=>!selected!.has(id))))return null;
    selected=special;
  }
  return selected;
}

export async function effectiveRevision(db:D1Database,account:string,child:string){
  return Number(await db.prepare('SELECT revision FROM effective_app_clock_v1 WHERE account=? AND child=?')
    .bind(account,child).first('revision')??0);
}

export function pendingGroup(day:EffectiveDay):EffectiveDay {
  if(!day.complete)return day;
  const {applicationHours,...basis}=day;
  return {...basis,buckets:empty(),changes:[],complete:false,reasonCodes:['EFFECTIVE_WEEK_PENDING']};
}

type Groups=ApplicationEvidence['groups'];

// 旧客户端可能将同一并集分成多个退出证明组。合并后按事实比较。
function topology(groups:Groups) {
  const totals=new Map<string,number>();
  for(const group of groups){
    const key=JSON.stringify([group.hour,group.window,group.members]);
    totals.set(key,(totals.get(key)??0)+group.seconds);
  }
  return JSON.stringify([...totals.entries()].sort(([a],[b])=>a<b?-1:a>b?1:0));
}

function evidenceChange(old:ApplicationEvidence,next:ApplicationEvidence):'reject'|'replay'|'advance' {
  if(!old.complete)return next.complete?'advance':
    JSON.stringify([...old.reasonCodes].sort())===JSON.stringify([...next.reasonCodes].sort())?'replay':'reject';
  return next.complete&&topology(old.groups)===topology(next.groups)?'replay':'reject';
}

// 仅机器 GET 的单次请求持有。复用只读输入，不复用各清单的身份判定、投影或证据。
export type EffectiveWeekReads={
  rules:Map<string,ReturnType<typeof readWeekRules>>;
  policies:Map<string,Promise<Array<{version:number;payload_json:string;payload_hash:string}>>>;
};
function reuse<T>(cache:Map<string,Promise<T>>|undefined,key:string,load:()=>Promise<T>){
  if(!cache)return load();
  const found=cache.get(key);
  if(found)return found;
  const value=load();
  cache.set(key,value);
  return value;
}

async function readWeekRules(db:D1Database,account:string,child:string,source:Source,start:number,parallel:boolean){
  const loadRules=()=>db.prepare(`SELECT native_id,classification,at_ms,version FROM effective_app_decisions_v1
    WHERE account=? AND child=? AND machine=? AND at_ms>=? AND at_ms<? ORDER BY version,native_id`)
    .bind(account,child,source.machine_id,start,start+7*dayMs).all<Rule>();
  const week=new Date(start+28800000).toISOString().slice(0,10);
  const loadBaseline=async()=>await readPreparedWeek(db,account,child,week)
    ?readWeekStartBlocks(db,account,child,source.machine_id,start):[];
  if(!parallel)return {rules:await loadRules(),baseline:await loadBaseline()};
  const [rules,baseline]=await Promise.all([loadRules(),loadBaseline()]);
  return {rules,baseline};
}

export async function effectiveApplicationDay(db:D1Database,account:string,child:string,source:Source,
  manifest:UsageAccountManifestV2,rows:Row[],post?:ApplicationEvidence,reads?:EffectiveWeekReads){
  const date=Date.parse(manifest.date+'T00:00:00Z');
  const start=date-((new Date(date).getUTCDay()+6)%7)*dayMs-28800000;
  const read=()=>readWeekRules(db,account,child,source,start,!!reads);
  const {rules,baseline}=await reuse(reads?.rules,JSON.stringify([account,child,source.machine_id,start]),read);
  const decisions=[...baseline,...rules.results];
  const affected=new Set(decisions.map(rule=>rule.native_id));
  const special=affected.size&&rows.some(r=>r.kind==='subject'&&r.duration&&affected.has(r.subjectKey!))
    ?await originalSpecials(db,account,child,source.machine_id,manifest.policyVersions,rows,reads):new Set<string>();
  const initial=projectApplication(manifest,rows,decisions,undefined,special);
  if(!initial?.request){
    if(post)throw new HttpError(409,'STALE_EVIDENCE','当前来源没有对应的取证请求。');
    return initial;
  }
  // 同一原发布对应的成员组合不依赖分类文本。重用未变的请求，其他对象改类时无需全量重传。
  const hash=await hashUsageAccountValue([account,child,source.machine_id,source.local_user_id,source.assignment_version,initial.request]);
  const stored=await db.prepare('SELECT payload FROM effective_app_evidence_v1 WHERE manifest_id=? AND request_hash=?')
    .bind(source.manifest_id,hash).first<{payload:string}>();
  if(post){
    try{validateApplicationEvidence(post,initial.request);}catch{throw new HttpError(400,'INVALID_EVIDENCE','证据与请求不符。');}
    const result=projectApplication(manifest,rows,decisions,post,special)!;
    if(post.complete&&!result.day.complete)throw new HttpError(409,'EVIDENCE_MISMATCH',result.day.reasonCodes.join(','));
    const prior:ApplicationEvidence|undefined=stored?JSON.parse(stored.payload):undefined;
    if(prior)validateApplicationEvidence(prior,initial.request);
    const change=prior?evidenceChange(prior,post):'advance';
    if(change==='reject')throw new HttpError(409,'STALE_EVIDENCE','不可撤销或转移已确认的证据。');

    // 读取后即使发生并发补证、重新发布、撤销或改绑，条件也必须在写入时仍成立。
    // 按实际涉及的成员核对决定版本，其他应用保存不应使相同事实失效。
    const relevant=rules.results.filter(r=>initial.request!.objects.includes(r.native_id));
    const guard=`SELECT p.manifest_id,?1,?2,?3 FROM runtime_application_account_publications_v1 p
      JOIN runtime_user_assignments_v2 a ON a.machine_id=p.machine_id AND a.local_user_id=p.local_user_id AND a.assignment_version=p.assignment_version
      JOIN runtime_application_account_manifests_v1 s ON s.id=p.manifest_id AND s.manifest_hash=?10
      LEFT JOIN effective_app_evidence_v1 e ON e.manifest_id=p.manifest_id AND e.request_hash=?1
      WHERE p.manifest_id=?4 AND p.child_id=?5 AND p.account_id=?6 AND a.child_id=p.child_id AND a.protected=1
      AND p.machine_id=?11 AND p.local_user_id=?12 AND p.assignment_version=?13 AND p.date=?14 AND p.revision=?15
      AND e.payload IS ?16
      AND EXISTS(SELECT 1 FROM runtime_machines_v2 m WHERE m.id=p.machine_id AND m.account_id=?6 AND m.revoked_at_ms IS NULL)
      AND NOT EXISTS(SELECT 1 FROM runtime_user_assignments_v2 n WHERE n.machine_id=a.machine_id AND n.local_user_id=a.local_user_id AND n.assignment_version>a.assignment_version)
      AND (SELECT (MAX(version) IS ?9) AND COUNT(*)=?18 FROM effective_app_decisions_v1 WHERE account=?6 AND child=?5 AND machine=p.machine_id AND at_ms>=?7 AND at_ms<?8
        AND native_id IN (SELECT value FROM json_each(?17)))`;
    const args=[hash,JSON.stringify(post),Date.now(),source.manifest_id,child,account,start,start+7*dayMs,
      relevant.at(-1)?.version??null,manifest.manifestHash,source.machine_id,source.local_user_id,source.assignment_version,
      manifest.date,manifest.revision,stored?.payload??null,JSON.stringify(initial.request.objects),relevant.length];
    const accepted=change==='replay'?await db.prepare(guard).bind(...args).first('manifest_id'):
      (await db.prepare(`INSERT INTO effective_app_evidence_v1(manifest_id,request_hash,payload,received_at)
        ${guard}
        ON CONFLICT(manifest_id,request_hash) DO UPDATE SET payload=excluded.payload,received_at=excluded.received_at
        WHERE effective_app_evidence_v1.payload=?16`).bind(...args).run()).meta.changes;
    if(!accepted)throw new HttpError(409,'STALE_EVIDENCE','原版本或证据已变化。');
    return result;
  }
  return stored?projectApplication(manifest,rows,decisions,JSON.parse(stored.payload),special):initial;
}
