import {env} from 'cloudflare:workers';
import {expect,it} from 'vitest';
import {APPLICATION_FIXED_IDENTITY_SECONDS_ALGORITHM,createUsageAccountV2,type UsageAccountRowV2} from '@timeonchrome/app-runtime-contracts/usage-account';
import {readNativeApplicationStatisticsSeconds,readNativeApplicationStatisticsRangeSeconds,createNativeApplicationQuotaReads} from '../src/applicationStatisticsNative';
import {readUsagePlanApplication} from '../src/usagePlanApplication';
import {adjustedHelperUsage} from '../src/windowsHelperAdjustment';

const date='2026-12-29',start=Date.parse(date+'T00:00:00+08:00'),now=start+86400000+5*3600000;
const db=env.RUNTIME_DB,accountId='test-account',childId='test-child';
const scope={accountId,childId,fromDate:'2026-12-28',toDate:'2026-12-30',webActivated:false};
const run=(sql:string,...args:unknown[])=>db.prepare(sql).bind(...args).run();
// 周二双机已发布小时数据。依次为小时、辅助程序、其余应用合计、其他分类。其余对象合并为匿名测试对象。
const samples=[
  [[0,0,13,0],[1,430,344,228],[2,590,25,0],[3,17,92,0],[4,127,183,0],[5,4,2731,1],
   [6,0,1797,0],[12,0,22,13],[13,0,2,0],[15,0,3,0],[20,0,726,0]],
  [[2,2671,200,0],[3,3086,6,0],[4,3471,0,0],[5,3489,5,0],[6,2267,0,0],[12,0,13,0]],
];
async function seed(i:number){
  const machine='device'+i,version=i+1,revision=[45,114][i],id='pub'+i,through=start+[73054,46511][i]*1000;
  const rows:UsageAccountRowV2[]=[];
  let total=0,other=0,helper=0;
  const add=(hour:number|null,h:number,t:number,o:number)=>{
    const row=(kind:UsageAccountRowV2['kind'],duration:number,category:string|null=null,subjectKey:string|null=null)=>{
      if(kind!=='total'&&!duration)return;
      rows.push({kind,hour,category,duration,subjectKey,displayName:subjectKey==='helper'?'PowerToys.MouseWithoutBordersHelper.exe（动态识别）':subjectKey,
        ...(subjectKey?{classifications:[subjectKey==='misc'?'other':'unclassified']}:{})});
    };
    row('total',t);row('category',o,'other');row('category',t-o,'unclassified');
    row('subject',h,null,'helper');row('subject',t-h-o,null,'ordinary');row('subject',o,null,'misc');
  };
  for(let hour=0;hour<24;hour++){
    const [,h,rest,o]=samples[i].find(s=>s[0]===hour)??[hour,0,0,0];
    add(hour,h,h+rest,o);total+=h+rest;helper+=h;other+=o;
  }
  add(null,helper,total,other);
  const {manifest,chunks}=await createUsageAccountV2({schemaVersion:2,sourceKind:'application',durationUnit:'seconds',
    timezone:'Asia/Shanghai',date,childId,revision,generatedAtMs:through,settledThroughMs:through,
    algorithmVersion:APPLICATION_FIXED_IDENTITY_SECONDS_ALGORITHM,policyVersions:[],associationVersion:null,
    correctionVersion:0,rawFactCount:[137,114][i],rawFactHash:'a'.repeat(64),complete:true,reasonCodes:[],
    applicationUsage:{nonSpecialTotal:total,nonSpecialCategories:{unclassified:total-other,...(other?{other}:{})},
      specialTotal:0,complete:true,reasonCodes:[]}},rows);
  await run("INSERT INTO runtime_machines_v2(id,account_id,platform,token_hash,last_seen_at_ms,created_at_ms,updated_at_ms) VALUES (?,?,'windows',?,?,?,?)",
    machine,accountId,machine,through,start,through);
  await run("INSERT INTO runtime_machine_users_v2(machine_id,local_user_id,display_name,first_seen_at_ms,last_seen_at_ms,session_active) VALUES (?,'u','fixture',?,?,1)",machine,start,through);
  await run("INSERT INTO runtime_user_assignments_v2(machine_id,local_user_id,assignment_version,child_id,protected,assignment_source,effective_at_ms,created_at_ms) VALUES (?,'u',?,?,1,'override',?,?)",machine,version,childId,start,start);
  await run(`INSERT INTO runtime_application_account_manifests_v1
    (id,machine_id,local_user_id,assignment_version,account_id,child_id,date,revision,manifest_hash,manifest_json,state,created_at_ms,received_at_ms)
    VALUES (?,?,'u',?,?,?,?,?,?,?,'received',?,?)`,id,machine,version,accountId,childId,date,revision,manifest.manifestHash,JSON.stringify(manifest),through,through);
  for(const c of chunks)await run('INSERT INTO runtime_application_account_chunks_v1 VALUES (?,?,?,?)',id,c.chunkIndex,c.chunkHash,JSON.stringify(c.rows));
  await run("INSERT INTO runtime_application_account_publications_v1 VALUES (?, 'u',?,?,?,?,?,?,?,?)",
    machine,version,accountId,childId,date,revision,id,manifest.manifestHash,through);
  const adjust=(hash=manifest.manifestHash)=>db.prepare("INSERT INTO runtime_helper_adjustments_v1 VALUES (?,?,'helper',?,?,'approved',?)")
    .bind(id,hash,helper,i===0?5:null,now);
  return {adjust,id,rows,manifest};
}

it('双机完整清单，保留升级后一秒，展示、计划、来源复读、更正撤回一致',async()=>{
  const a=await seed(0),b=await seed(1);
  const read=()=>readNativeApplicationStatisticsSeconds(db,accountId,childId,date);
  const plan=async()=>{
    const result=await readUsagePlanApplication(db,scope,now,undefined,true,true);
    if(!result.days?.[1].snapshot)throw Error('未读到周二计划');
    return {basis:result.basis,revision:result.revision,snapshot:result.days[1].snapshot};
  };
  const original=async()=>JSON.stringify((await db.prepare("SELECT m.manifest_json,c.rows_json FROM runtime_application_account_manifests_v1 m JOIN runtime_application_account_chunks_v1 c ON m.id=c.manifest_id WHERE m.id IN ('pub0','pub1') ORDER BY m.id,c.chunk_index").all()).results);
  const before=await original(),old=await plan();
  expect(old.snapshot.applicationUsage.nonSpecialCategories.unclassified).toBe(22072);
  await expect(a.adjust(b.manifest.manifestHash).run()).rejects.toThrow();
  await db.batch([a.adjust(),b.adjust()]);
  await expect(a.adjust().run()).rejects.toThrow();
  const current=await plan();
  expect(current.revision).toBe(old.revision+2);
  await expect(readUsagePlanApplication(db,{...scope,basis:old.basis},now)).rejects.toThrow();
  expect(current.snapshot.applicationUsage.nonSpecialCategories).toEqual({unclassified:5921,other:242});
  expect(current.snapshot.displayHours?.reduce((sum,h)=>sum+h.compositeSeconds,0)).toBe(5921);
  const day=await read();
  expect(day.applicationUsage?.nonSpecialTotal).toBe(6163);
  expect(day.rows.filter(r=>r.target?.nativeId==='helper'&&r.duration>0).map(r=>[r.target?.machineId,r.hour,r.duration]))
    .toEqual(expect.arrayContaining([['device0',null,1],['device0',5,1]]));
  expect(day.rows.filter(r=>r.target?.nativeId==='helper'&&r.duration>0)).toHaveLength(2);
  const display=await readNativeApplicationStatisticsRangeSeconds(db,accountId,childId,start,start+86400000,{display:true});
  expect(display.totalDuration).toBe(6163);
  const source=createNativeApplicationQuotaReads(db,accountId,childId,true);
  expect((await source(date,{quotaRead:true})).applicationUsage).toEqual(day.applicationUsage);
  expect((await source(date,{quotaRead:true,onlySource:{machineId:'device0',localUserId:'u',assignmentVersion:1}},
    new AbortController().signal)).applicationUsage?.nonSpecialCategories.unclassified).toBe(5697);
  expect((await read()).revision).toBe(day.revision);
  await expect(run("UPDATE runtime_helper_adjustments_v1 SET keep_hour=NULL WHERE manifest_id=?",a.id)).rejects.toThrow();
  // 隔离库模拟原机升版，换清单后不继承前一版更正，第二台仍保留自身更正。
  const {manifestHash, ...params}=a.manifest;
  const {manifest:next,chunks}=await createUsageAccountV2({...params,revision:46},a.rows);
  await run(`INSERT INTO runtime_application_account_manifests_v1
    SELECT 'replacement',machine_id,local_user_id,assignment_version,account_id,child_id,date,46,?,?,
      state,created_at_ms,received_at_ms FROM runtime_application_account_manifests_v1 WHERE id=?`,
    next.manifestHash,JSON.stringify(next),a.id);
  for(const c of chunks)await run('INSERT INTO runtime_application_account_chunks_v1 VALUES (?,?,?,?)','replacement',c.chunkIndex,c.chunkHash,JSON.stringify(c.rows));
  await run("UPDATE runtime_application_account_publications_v1 SET revision=46,manifest_id='replacement',source_revision=? WHERE manifest_id=?",next.manifestHash,a.id);
  expect((await plan()).snapshot.applicationUsage.nonSpecialCategories.unclassified).toBe(7088);
  await run("UPDATE runtime_application_account_publications_v1 SET revision=45,manifest_id=?,source_revision=? WHERE manifest_id='replacement'",a.id,manifestHash);
  expect((await read()).revision).toBe(day.revision);
  await db.batch([a,b].map(o=>db.prepare("INSERT INTO runtime_helper_retractions_v1 VALUES (?,'rollback',?)").bind(o.id,now+1)));
  expect((await plan()).snapshot.applicationUsage).toEqual(old.snapshot.applicationUsage);
  expect(await original()).toBe(before);
  const proof={helper_id:'helper',helper_seconds:1168,keep_hour:5};
  const renamed=(displayName:string)=>a.rows.map(row=>row.subjectKey==='helper'?{...row,displayName}:row);
  const bare='PowerToys.MouseWithoutBordersHelper.exe';
  expect(adjustedHelperUsage(renamed(bare),a.manifest.applicationUsage,proof,true).usage.nonSpecialTotal).toBe(5939);
  for(const name of [bare+'(动态识别)',bare+'（动态识别）.exe','fake-'+bare,bare+'（其他）',bare+' ']){
    expect(()=>adjustedHelperUsage(renamed(name),a.manifest.applicationUsage,proof,true)).toThrow('辅助程序更正依据已变化');
  }
  for(const change of [{helper_id:'foreign'},{helper_seconds:1167},{keep_hour:7}]){
    expect(()=>adjustedHelperUsage(a.rows,a.manifest.applicationUsage,{...proof,...change},true)).toThrow();
  }
  expect(()=>adjustedHelperUsage(a.rows,a.manifest.applicationUsage,proof,false)).toThrow();
  expect(()=>adjustedHelperUsage(a.rows,{...a.manifest.applicationUsage!,specialTotal:1},proof,true)).toThrow();
});
