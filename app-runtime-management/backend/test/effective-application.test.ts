import {env} from 'cloudflare:workers';
import {expect,it} from 'vitest';
import {createUsageAccountV2,APPLICATION_FIXED_IDENTITY_SECONDS_ALGORITHM,type UsageAccountRowV2 as Row} from '@timeonchrome/app-runtime-contracts/usage-account';
import {validateEffectiveUsageWeek,type ApplicationEvidence,type EvidenceGroup} from '@timeonchrome/app-runtime-contracts/effective-usage';
import {prepareApplicationWeek,readPreparedWeek} from '../src/effectiveApplicationHistory';
import {beijingWeek,effectiveConsumers} from '../src/effectiveGate';
import {appPolicyEtag,putNativeApplicationChanges} from '../src/appPolicy';
import {receiveNativeApplicationObjects} from '../src/nativeApplicationObjects';
import {routeV2} from '../src/v2Routes';
import {sha256Hex} from '../src/crypto';
import {effectiveApplicationDay,projectApplication} from '../src/effectiveApplication';
import {readApplicationQuotaBuckets,readApplicationQuotaBucketsSources} from '../src/sourceStatistics';
import {readApplicationIdentityUsage} from '../src/applicationProductProjections';

const db=env.RUNTIME_DB,week='2026-12-14',date='2026-12-15',start=Date.parse(date+'T00:00:00+08:00'),now=start+3600000;
const local='u'.repeat(40),peer='v'.repeat(40),query={schemaVersion:2 as const,source:'application' as const,
  scope:'all' as const,fromDate:week,toDate:date};
const dayStart=(d:string)=>Date.parse(d+'T00:00:00+08:00');
const group=(members:number[],seconds:number,window=0,confirmedTails:number[]=[]):EvidenceGroup=>
  ({hour:0,window,members,seconds,confirmedTails});
const mixed=[group([1,2,3],30),group([1],30),group([3],20)];

async function basis(child:string|undefined,d=date,revision=1,combined=true,classification='unclassified',policyVersions=[1],pairOnly=false){
  const total=combined?80:60;
  const rows:Row[]=[];
  function pair(kind:'subject'|'category'|'total',key:string,duration:number,label?:string){
    for(const hour of [null,0])rows.push({kind,hour,duration,category:kind==='category'?key:null,
      subjectKey:kind==='subject'?key:null,displayName:kind==='subject'?key:null,
      ...(kind==='subject'?{classifications:label?[label]:[]}:{} )});
  }
  pair('total','',total);
  for(let h=1;h<24;h++)rows.push({kind:'total',duration:0,hour:h,category:null,subjectKey:null,displayName:null});
  pair('subject','app-a',pairOnly?30:60,classification);
  if(pairOnly)pair('subject','app-b',30,classification);
  pair('category',classification,60);
  if(combined){
    pair('subject','app-0',0);
    pair('subject','app-b',30,classification);
    pair('subject','app-c',50,'other');
    pair('category','other',50);
  }
  return createUsageAccountV2({schemaVersion:2,sourceKind:'application',timezone:'Asia/Shanghai',date:d,revision,
    ...(child===undefined?{}:{childId:child}),generatedAtMs:dayStart(d)+3600000,settledThroughMs:dayStart(d)+3600000,
    algorithmVersion:APPLICATION_FIXED_IDENTITY_SECONDS_ALGORITHM,policyVersions,associationVersion:null,
    correctionVersion:0,rawFactCount:combined?3:pairOnly?2:1,rawFactHash:await sha256Hex(d+revision),complete:true,reasonCodes:[],
    durationUnit:'seconds',applicationUsage:{nonSpecialTotal:60,nonSpecialCategories:{[classification]:60},
      specialTotal:combined?20:0,complete:true,reasonCodes:[]}},rows);
}

async function fixture(activeWeek=true,priorActive=true){
  const machineId=crypto.randomUUID(),accountId=crypto.randomUUID(),child=crypto.randomUUID(),token=crypto.randomUUID();
  const scope={machineId,localUserId:local,assignmentVersion:1};
  await db.prepare(`INSERT INTO runtime_machines_v2(id,account_id,platform,token_hash,last_seen_at_ms,created_at_ms,updated_at_ms)
    VALUES(?1,?2,'windows',?3,0,0,0)`).bind(machineId,accountId,await sha256Hex(token)).run();
  for(const user of [local,peer])await db.prepare(`INSERT INTO runtime_user_assignments_v2
    VALUES(?1,?2,1,?3,1,'override',0,0)`).bind(machineId,user,child).run();
  const observed=dayStart(week)-3600000;
  await receiveNativeApplicationObjects(db,{machineId,accountId,platform:'windows',displayName:null,defaultChildId:null,
    desiredPolicyVersion:1,appliedPolicyVersion:0,policyState:'pending',revoked:false},{
    schemaVersion:1,childId:child,localUserId:local,assignmentVersion:1,
    items:['app-a','app-b','app-c'].map(nativeId=>({nativeId,revision:1,observedAtMs:observed,
      presentations:[{name:nativeId,origin:'scan',status:null,evidence:[]}]}))},observed);
  const save=(version:number,nativeId:string,classification:string,at=now,specialApplication=false)=>
    putNativeApplicationChanges(db,accountId,child,appPolicyEtag(version),{
      nativeApplicationChanges:[{target:{machineId,nativeId},classification,specialApplication}]},at,{
        RUNTIME_DB:db, GUARDIAN_COMPUTER_USAGE:{fetch:async()=>Response.json({
          active:true,ready:true,week:beijingWeek(at)})}
      } as unknown as Env);
  if(priorActive)await save(0,'app-c','other',observed,true);
  else await putNativeApplicationChanges(db,accountId,child,appPolicyEtag(0),{
    nativeApplicationChanges:[{target:{machineId,nativeId:'app-c'},classification:'other',specialApplication:true}]},observed);
  // 已启用周的投影用例，首次安全保存不再负责查询周标记。
  if(activeWeek)await db.prepare('INSERT OR IGNORE INTO effective_app_week_v1 VALUES(?,?,?)').bind(accountId,child,week).run();
  async function publish(d=date,rev=1,combined=true,user=local,versions=[1],pairOnly=false,omitChild=false){
    const snapshot=await basis(omitChild?undefined:child,d,rev,combined,'unclassified',versions,pairOnly);
    const id=crypto.randomUUID(),hash=snapshot.manifest.manifestHash;
    await db.prepare(`INSERT INTO runtime_application_account_manifests_v1
      (id,machine_id,local_user_id,assignment_version,account_id,child_id,date,revision,manifest_hash,manifest_json,state,created_at_ms,received_at_ms)
      VALUES(?1,?2,?3,1,?4,?5,?6,?7,?8,?9,'received',?10,?10)`)
      .bind(id,machineId,user,accountId,child,d,rev,hash,JSON.stringify(snapshot.manifest),now).run();
    for(const c of snapshot.chunks)await db.prepare(`INSERT INTO runtime_application_account_chunks_v1
      (manifest_id,chunk_index,chunk_hash,rows_json) VALUES(?,?,?,?)`).bind(id,c.chunkIndex,c.chunkHash,JSON.stringify(c.rows)).run();
    await db.prepare(`INSERT INTO runtime_application_account_publications_v1
      (machine_id,local_user_id,assignment_version,account_id,child_id,date,revision,manifest_id,source_revision,published_at_ms)
      VALUES(?1,?2,1,?3,?4,?5,?6,?7,?8,?9) ON CONFLICT(machine_id,local_user_id,assignment_version,date)
      DO UPDATE SET revision=excluded.revision,manifest_id=excluded.manifest_id,source_revision=excluded.source_revision`)
      .bind(machineId,user,accountId,child,d,rev,id,hash,now).run();
    return {id,snapshot};
  }
  const request=(body?:unknown,version=1,suffix='')=>routeV2(new Request('https://test/v2/machines/effective-usage'+
    (body?'-evidence':'')+'/v1?localUserId='+local+'&assignmentVersion='+version+(body?'':'&weekStart='+week)+suffix,{
    method:body?'POST':'GET',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:body?JSON.stringify(body):undefined}),env,now);
  const get=async()=>validateEffectiveUsageWeek(await(await request())!.json(),{
    source:'application',sourceId:machineId,localUserId:local,assignmentVersion:1,childId:child,weekStart:week});
  const read=()=>readApplicationQuotaBuckets(db,accountId,child,query,undefined,now);
  return {get,request,save,publish,read,scope,accountId,child,token};
}

it('P0 有效投影中未改类的禁止与改成受限的重叠成员仅入休息一次，特殊独占时段不入桶',async()=>{
  const {manifest,rows}=await basis('synthetic',date,1,true,'blocked');
  const rules=[{native_id:'app-b',classification:'restrictedEntertainment',version:2,at_ms:now}];
  const special=new Set(['app-c']);
  const request=projectApplication(manifest,rows,rules,undefined,special)!.request!;
  const result=projectApplication(manifest,rows,rules,{...request,schemaVersion:1,complete:true,reasonCodes:[],groups:mixed},special)!;
  expect(result.day).toMatchObject({complete:true,totalSeconds:80,specialSeconds:20,buckets:{rest:60,other:0}});
  expect(result.usage?.nonSpecialCategories.restrictedEntertainment).toBe(60);
  const changed=projectApplication(manifest,rows,[...rules,{...rules[0],native_id:'app-a',classification:'study',version:3}],
    {...request,schemaVersion:1,complete:true,reasonCodes:[],groups:mixed},special)!;
  expect(changed.day.buckets).toMatchObject({study:60,rest:30,other:0});
});

it('拉黑时间落在小时内，全部时长归休息且不要求退出回执',async()=>{
  const {manifest,rows}=await basis('synthetic',date,1,false,'blocked');
  const original=structuredClone({manifest,rows});
  const result=projectApplication(manifest,rows,[{native_id:'app-a',classification:'blocked',version:2,at_ms:start+30000}])!;
  expect(result.request).toBeUndefined();
  expect(result.day).toMatchObject({complete:true,totalSeconds:60,buckets:{rest:60,other:0},
    applicationHours:[{hour:0,categories:{blocked:60}}],
    changes:[{fromBucket:'other',toBucket:'rest',seconds:60}]});
  expect({manifest,rows}).toEqual(original);
});

it('同一逻辑桶并发只计一次，保留管理标签并集，原贡献不一致拒绝发布',async()=>{
  const {manifest,rows}=await basis('synthetic',date,1,true,'study');
  const special=new Set(['app-c']);
  const rules=['composite','unclassified'].map((classification,i)=>({
    native_id:i?'app-b':'app-a',classification,at_ms:now,version:i+1}));
  const request=projectApplication(manifest,rows,rules,undefined,special)!.request!;
  const evidence:ApplicationEvidence={...request,schemaVersion:1,complete:true,reasonCodes:[],groups:mixed};
  const p=projectApplication(manifest,rows,rules,evidence,special)!;
  expect(p.day).toMatchObject({buckets:{composite:60},specialSeconds:20,totalSeconds:80,
    applicationHours:[{categories:{composite:60,unclassified:30,other:50}}]});
  expect(projectApplication(manifest,rows,rules,evidence,new Set(['app-b']))!.day)
    .toMatchObject({complete:false,reasonCodes:['ORIGINAL_UNION_MISMATCH']});
  expect(projectApplication(manifest,rows,rules,{...evidence,groups:[group([1,2],30),group([1],30),group([3],20)]},special)!.day)
    .toMatchObject({complete:false,reasonCodes:['EVIDENCE_DIMENSION_MISMATCH']});
});

it('按发生周决定，主动取消分类与恢复原分类均发出更新版本，零变更同样下发小时',async()=>{
  const f=await fixture();
  await f.publish(week,1,false);
  expect((await f.get()).days).toEqual([]);
  await f.save(1,'app-a','study');
  const classified=await f.get();
  expect(classified.days[0]).toMatchObject({changes:[{fromBucket:'composite',toBucket:'study',seconds:60}]});
  await f.save(2,'app-a','blocked');
  const blocked=await f.get();
  expect(blocked.days[0]).toMatchObject({buckets:{rest:60},applicationHours:[{categories:{blocked:60}}]});
  await f.save(3,'app-a','restrictedEntertainment');
  const restored=await f.get();
  expect(restored.days[0]).toMatchObject({buckets:{rest:60},applicationHours:[{categories:{restrictedEntertainment:60}}]});
  await f.save(4,'app-a','unclassified');
  const cleared=await f.get();
  expect(cleared.days[0]).toMatchObject({changes:[],buckets:{composite:60},applicationHours:[{categories:{unclassified:60}}]});
  expect(cleared.revision).toBeGreaterThan(restored.revision);
  await expect(f.save(5,'app-a','unclassified')).rejects.toMatchObject({code:'INVALID_NATIVE_APPLICATION_CONFIGURATION'});
  expect(await f.get()).toEqual(cleared);
  await f.publish('2026-12-13',1,false);
  const previous=await readApplicationIdentityUsage(db,f.accountId,f.child,dayStart(week)-86400000,dayStart(week));
  expect(previous.categories).toEqual([{classification:'unclassified',duration:60}]);
});

it('真实路由绑定原发布及对象，整周待核验，部分证据升级、重放、换版和排除来源',async()=>{
  const f=await fixture();
  await f.publish(week,1,false);
  const {id}=await f.publish();
  await f.publish(date,1,false,peer);
  const original=()=>db.prepare('SELECT manifest_json FROM runtime_application_account_manifests_v1 WHERE id=?').bind(id).first();
  const before=await original();
  await f.save(1,'app-a','blocked');
  const pending=await f.get(),request=pending.evidenceRequests![0];
  expect(request.objects).toEqual(['app-0','app-a','app-b','app-c']);
  expect(pending.days.map(d=>[d.complete,d.changes])).toEqual([[false,[]],[false,[]]]);
  expect((await f.read()).days.every(d=>!d.complete&&d.reasonCodes.includes('EFFECTIVE_USAGE_INCOMPLETE'))).toBe(true);
  const evidence:ApplicationEvidence={...request,schemaVersion:1,complete:true,reasonCodes:[],groups:mixed};
  await expect(f.request({...evidence,objects:evidence.objects.slice(1)})).rejects.toMatchObject({code:'INVALID_EVIDENCE'});
  await expect(f.request({...evidence,groups:[group([1],60)]})).rejects.toMatchObject({code:'EVIDENCE_MISMATCH'});
  await expect(f.request(evidence,2)).rejects.toMatchObject({status:403});
  await expect(f.request(undefined,1,'&childId=other')).rejects.toMatchObject({status:400});
  const partial={...evidence,complete:false,reasonCodes:['INCOMPLETE'],groups:[]};
  expect((await f.request(partial))!.status).toBe(200);
  expect((await f.get()).days[1].complete).toBe(false);
  expect(await(await f.request(evidence))!.json()).toEqual({ok:true});
  const weekReady=await f.get();
  expect(weekReady.revision).toBeGreaterThan(pending.revision);
  expect(weekReady.days.map(d=>d.complete)).toEqual([true,true]);
  expect(weekReady.days[1]).toMatchObject({specialSeconds:20,totalSeconds:80,buckets:{rest:60,composite:30},
    applicationHours:[{hour:0,categories:{blocked:60,other:50,unclassified:30},
      subjects:[{objectKey:'app-a',classifications:['blocked']},{objectKey:'app-b',classifications:['unclassified']},
        {objectKey:'app-c',classifications:['other']}]}]});
  expect((await f.request(evidence))!.status).toBe(200);
  expect(await f.get()).toEqual(weekReady);
  await expect(f.request(partial)).rejects.toMatchObject({status:409});
  const combined=await f.read();
  expect(combined.days.map(d=>d.bucketsSeconds.rest)).toEqual([60,120]);
  const split=await readApplicationQuotaBucketsSources(db,f.accountId,f.child,query,f.scope,now);
  expect(split.local!.days[1].bucketsSeconds).toEqual({study:0,composite:30,rest:60});
  expect(split.other!.days[1].bucketsSeconds).toEqual({study:0,composite:0,rest:60});
  const page=await readApplicationIdentityUsage(db,f.accountId,f.child,dayStart(week),start+86400000);
  expect(page).toMatchObject({complete:true,totalDuration:200,applicationUsage:{nonSpecialTotal:180,
    nonSpecialCategories:{restrictedEntertainment:180,composite:30},specialTotal:20}});
  expect(page.applications.find(a=>a.target?.nativeId==='app-a')!.classifications).toEqual(['blocked']);
  expect(page.days[1].hours.find(r=>r.target?.nativeId==='app-a')!.effectiveUsage).toEqual(splitUsage(120,0));
  expect(await original()).toEqual(before);
  await f.publish(date,2);
  await expect(f.request(evidence)).rejects.toMatchObject({code:'INVALID_EVIDENCE'});
  expect((await f.get()).days.every(d=>!d.complete)).toBe(true);
});

it('缺原版本或原策略身份模糊时不以最新配置补齐，原总量仍可核对',async()=>{
  const f=await fixture();
  await f.publish(date,1,false,local,[1,999]);
  await f.save(1,'app-a','study');
  const unknown=await f.get();
  expect(unknown.days[0]).toMatchObject({complete:false,totalSeconds:60,reasonCodes:['SPECIAL_MEMBERSHIP_UNKNOWN']});
  expect(unknown.evidenceRequests).toEqual([]);
  const stale=await readApplicationIdentityUsage(db,f.accountId,f.child,start,start+86400000);
  expect(stale).toMatchObject({complete:false,totalDuration:null,availableTotalDuration:60});
  expect(stale.days[0].reasonCodes).toContain('EFFECTIVE_USAGE_INCOMPLETE');
  await f.publish(date,2,false);
  expect((await f.get()).days[0]).toMatchObject({complete:true,buckets:{study:60}});
});

const splitUsage=(rest:number,other:number,specialSeconds=0)=>({buckets:{study:0,composite:0,rest,other},specialSeconds});

it('并发取证只按原始成员秒数，旧尾段字段的增减不会推进修订',async()=>{
  const f=await fixture();
  await f.publish();
  await f.save(1,'app-a','blocked',start+30000);
  const initial=await f.get(),request=initial.evidenceRequests![0];
  expect(request.boundariesMs).toEqual([]);
  const send=(groups:EvidenceGroup[])=>f.request({...request,schemaVersion:1,complete:true,reasonCodes:[],groups});
  expect((await send(mixed))!.status).toBe(200);
  const ready=await f.get();
  expect(ready.days[0]).toMatchObject({complete:true,buckets:{rest:60,other:0},totalSeconds:80,specialSeconds:20});
  expect((await send([group([1,2,3],30,0,[1]),...mixed.slice(1)]))!.status).toBe(200);
  expect(await f.get()).toEqual(ready);
  expect((await f.read()).days[1].bucketsSeconds.rest).toBe(60);
  await expect(send([group([1,2,3],29),group([1],31),group([3],20)])).rejects.toMatchObject({code:'EVIDENCE_MISMATCH'});
});

it('并发成员保持去重，旧尾段证明可合并为相同事实',async()=>{
  const f=await fixture();await f.publish();
  await f.save(1,'app-a','blocked',start-1000);await f.save(2,'app-b','blocked',start-1000);
  const req=(await f.get()).evidenceRequests![0];
  const pair=(n:number,tails:number[])=>group([1,2,3],n,0,tails);
  const send=(...groups:EvidenceGroup[])=>f.request({...req,schemaVersion:1,complete:true,reasonCodes:[],
    groups:[...groups,group([1],30,0,[1]),group([3],20)]});
  expect((await send(pair(10,[1]),pair(10,[2]),pair(10,[])))!.status).toBe(200);
  expect((await send(pair(10,[1,2]),pair(20,[])))!.status).toBe(200);
  expect((await send(pair(10,[1,2]),pair(20,[1])))!.status).toBe(200);
  expect((await send(pair(30,[1])))!.status).toBe(200);
  expect((await send(pair(30,[1,2])))!.status).toBe(200);
  const page=await readApplicationIdentityUsage(db,f.accountId,f.child,start,start+86400000);
  expect(page).toMatchObject({complete:true,totalDuration:80,applicationUsage:{nonSpecialTotal:60,specialTotal:20}});
  const rows=page.days[0].hours;
  const item=(id:string)=>rows.find(r=>r.target?.nativeId===id)!;
  expect(item('app-a').effectiveUsage).toEqual(splitUsage(60,0));
  expect(item('app-b').effectiveUsage).toEqual(splitUsage(30,0));
  expect(item('app-c').effectiveUsage).toEqual(splitUsage(0,0,50));
  expect(item('app-0').effectiveUsage).toEqual(splitUsage(0,0));
  expect(rows.filter(row=>row.kind!=='subject').every(row=>!('effectiveUsage' in row))).toBe(true);
  expect(page.applications.every(row=>!('effectiveUsage' in row))).toBe(true);
});

it('两个黑名单对象同一小时分别入休息，管理标签及发布修订保留',async()=>{
  const f=await fixture();
  await f.save(1,'app-a','blocked',start+30000);
  await f.save(2,'app-b','blocked',start+60000);
  const pages=[];
  for(const i of [0,1]){
    await f.publish(date,i+1,false,local,[1],true);
    const req=(await f.get()).evidenceRequests![0];
    expect(req.objects).toEqual(['app-a','app-b']);
    const evidence={...req,schemaVersion:1,complete:true,reasonCodes:[],groups:[group([i],30),group([1-i],30,0,[1-i])]};
    expect((await f.request(evidence))!.status).toBe(200);
    const page=await readApplicationIdentityUsage(db,f.accountId,f.child,start,start+86400000);
    expect(page).toMatchObject({complete:true,totalDuration:60,applicationUsage:{nonSpecialCategories:{restrictedEntertainment:60,other:0}}});
    const hours=page.days[0].hours;
    for(const index of [0,1])expect(hours.find(r=>r.target?.nativeId===req.objects[index]))
      .toMatchObject({duration:30,classifications:['blocked'],effectiveUsage:splitUsage(30,0)});
    pages.push(page);
  }
  expect(pages[0].applications).toEqual(pages[1].applications);
  expect(pages[0].revision).not.toBe(pages[1].revision);
});

it('真实 D1 条件写拒绝并发覆盖、撤销和旧分配，同目标混合未核来源不能借用已知拆分',async()=>{
  const f=await fixture(),{id,snapshot}=await f.publish(date,1,true);
  await f.save(1,'app-a','blocked',start+30000);
  const req=(await f.get()).evidenceRequests![0];
  const body=(tails:number[]):ApplicationEvidence=>({...req,schemaVersion:1,complete:true,reasonCodes:[],
    groups:[group([1,2,3],30,0,tails),...mixed.slice(1)]});
  // 暂停在预读之后、真实条件写之前，确定性地交错另一次同来源提交。
  const competing={prepare(sql:string){
    const statement=db.prepare(sql);
    if(!sql.startsWith('INSERT INTO effective_app_evidence_v1'))return statement;
    return {bind(...args:unknown[]){return {async run(){
      expect((await f.request(body([1])))!.status).toBe(200);
      return statement.bind(...args).run();
    }};}};
  }} as D1Database;
  await expect(effectiveApplicationDay(competing,f.accountId,f.child,{machine_id:f.scope.machineId,local_user_id:local,
    assignment_version:1,manifest_id:id},snapshot.manifest,snapshot.rows,body([]))).rejects.toMatchObject({code:'STALE_EVIDENCE'});
  expect((await f.get()).days[0]).toMatchObject({complete:true,buckets:{rest:60,other:0}});
  const item=async()=> (await readApplicationIdentityUsage(db,f.accountId,f.child,start,start+86400000))
    .days[0].hours.find(row=>row.target?.nativeId==='app-a')!;
  expect((await item()).effectiveUsage).toEqual(splitUsage(60,0));
  await f.publish(date,1,true,peer);
  expect(await item()).toMatchObject({duration:120,effectiveUsage:null});
  await db.prepare(`INSERT INTO runtime_user_assignments_v2 VALUES(?1,?2,2,?3,1,'override',0,0)`)
    .bind(f.scope.machineId,local,f.child).run();
  await expect(f.request(body([1]))).rejects.toMatchObject({status:403});
});

it('原冻结特殊身份与普通并发，禁用后无确认不影响普通并集或假设特殊关闭',async()=>{
  const {manifest,rows}=await basis('synthetic',date,1,true,'study');
  const special=new Set(['app-c']);
  const rules=[{native_id:'app-c',classification:'blocked',version:2,at_ms:start-1000}];
  const req=projectApplication(manifest,rows,rules,undefined,special)!.request!;
  const evidence:ApplicationEvidence={...req,schemaVersion:1,complete:true,reasonCodes:[],groups:mixed};
  const projection=projectApplication(manifest,rows,rules,evidence,special)!;
  expect(projection.request).toBeUndefined();
  expect(projection.usage).toMatchObject({nonSpecialTotal:60,specialTotal:20,nonSpecialCategories:{study:60}});
  expect(projection.day).toMatchObject({complete:true,totalSeconds:80,specialSeconds:20,
    buckets:{study:60,composite:0,rest:0,other:0},changes:[]});
  expect(projection.rows!.find(row=>row.hour===0&&row.subjectKey==='app-c')).toMatchObject({
    classifications:['blocked'],effectiveUsage:splitUsage(0,0,50)});
  const ordinary=[...rules,{native_id:'app-a',classification:'blocked',version:3,at_ms:start-500}];
  expect(projectApplication(manifest,rows,ordinary,evidence,special)).toMatchObject({
    day:{complete:true,buckets:{rest:60,other:0},specialSeconds:20}});
  expect(projectApplication(manifest,rows,rules,evidence,null)!.day)
    .toMatchObject({complete:false,reasonCodes:['SPECIAL_MEMBERSHIP_UNKNOWN']});
  const before=[{...rules[0],at_ms:now}];
  const wrong={...evidence,...projectApplication(manifest,rows,before,undefined,special)!.request!,
    groups:[group([1,2,3],30,0,[3]),...mixed.slice(1)]};
  expect(projectApplication(manifest,rows,before,wrong,special)!.day)
    .toMatchObject({complete:true,buckets:{study:60,rest:0},specialSeconds:20});
});

it('真实路由按冻结策略认定特殊身份，改为禁用后原普通配额和特殊小时仍可核验',async()=>{
  const f=await fixture();
  await f.publish(week);await f.publish();
  await f.save(1,'app-c','blocked',start-1000,false);
  const pending=await f.get();
  for(const req of pending.evidenceRequests!){
    expect((await f.request({...req,schemaVersion:1,complete:true,reasonCodes:[],groups:mixed}))!.status).toBe(200);
  }
  const ready=await f.get();
  expect(ready.evidenceRequests).toEqual([]);
  expect(ready.days.map(d=>[d.complete,d.totalSeconds,d.specialSeconds,d.buckets.composite]))
    .toEqual([[true,80,20,60],[true,80,20,60]]);
  expect((await f.read()).days.map(d=>[d.complete,d.bucketsSeconds.composite])).toEqual([[true,60],[true,60]]);
  const page=await readApplicationIdentityUsage(db,f.accountId,f.child,start,start+86400000);
  expect(page).toMatchObject({complete:true,totalDuration:80,applicationUsage:{nonSpecialTotal:60,specialTotal:20}});
  expect(page.days[0].hours.find(row=>row.target?.nativeId==='app-c')).toMatchObject({
    classifications:['blocked'],duration:50,effectiveUsage:splitUsage(0,0,50)});
});

it('机器实际路由仅接受同版本同修订的一次采用回执',async()=>{
  const f=await fixture();
  await f.publish(week,1,false);
  await f.save(1,'app-a','study');
  await prepareApplicationWeek(db,f.accountId,f.child,week,now);
  const version='2.6.75.0',capability='effective-usage-1.60.1';
  await db.prepare("UPDATE runtime_machines_v2 SET service_version=?1 WHERE id=?2").bind(version,f.scope.machineId).run();
  const target={RUNTIME_DB:db,GUARDIAN_COMPUTER_USAGE:{fetch:async()=>Response.json({week,active:true,ready:true})}} as unknown as Env;
  const call=(body?:unknown)=>routeV2(new Request('https://test/v2/machines/effective-usage'+
    (body?'-ack':'')+'/v1?localUserId='+local+'&assignmentVersion=1'+(body?'':'&weekStart='+week),{
    method:body?'POST':'GET',headers:{authorization:'Bearer '+f.token,'content-type':'application/json',
      'X-Effective-Version':version,'X-Effective-Consumer':capability},
    body:body?JSON.stringify(body):undefined}),target,now);
  async function offer(){
    const res=(await call())!;
    expect(res.status).toBe(200);
    const challenge=res.headers.get('X-Effective-Offer');
    expect(challenge).toMatch(/^[0-9a-f-]{36}$/);
    const {revision,days}=await res.json() as {revision:number;days:unknown[]};
    expect(days.length).toBeGreaterThan(0);
    return {version,capability,challenge,revision,weekStart:week};
  }
  const old=await offer();
  await f.save(2,'app-a','blocked');
  await expect(call(old)).rejects.toMatchObject({code:'STALE_RECEIPT'});
  const current=await offer();
  expect(current.revision).toBeGreaterThan(old.revision);
  await expect(call({...current,version:'2.6.74.0'})).rejects.toMatchObject({code:'STALE_RECEIPT'});
  expect(await (await call(current))!.json()).toEqual({state:'active',revision:current.revision,weekStart:week});
  await expect(call(current)).rejects.toMatchObject({code:'STALE_RECEIPT'});
});

it('R5 断联后首个机器周读补记拉黑，管理明细、周额度与撤销对账，原发布不变',async()=>{
  const f=await fixture(false);
  const {id}=await f.publish(week,1,false);
  const original=()=>db.prepare('SELECT manifest_json FROM runtime_application_account_manifests_v1 WHERE id=?').bind(id).first();
  const frozen=await original();
  let online=false;
  const target={RUNTIME_DB:db,GUARDIAN_COMPUTER_USAGE:{fetch:async(req:Request)=>{
    if(!online)throw Error('offline');
    const body=await req.json() as {lookupWeek?:string};
    expect(body.lookupWeek).toBe(week);
    return Response.json({accountId:f.accountId,childId:f.child,week,activatedAt:dayStart(week),checkedAt:now});
  }}} as unknown as Env;
  const get=async()=>validateEffectiveUsageWeek(await(await routeV2(new Request(
    'https://test/v2/machines/effective-usage/v1?localUserId='+local+'&assignmentVersion=1&weekStart='+week,
    {headers:{authorization:'Bearer '+f.token}}),target,now))!.json(),{
      source:'application',sourceId:f.scope.machineId,localUserId:local,assignmentVersion:1,childId:f.child,weekStart:week});
  const page=()=>readApplicationIdentityUsage(db,f.accountId,f.child,dayStart(week),start+86400000);
  const edit=(version:number,classification:string)=>putNativeApplicationChanges(db,f.accountId,f.child,
    appPolicyEtag(version),{nativeApplicationChanges:[{target:{machineId:f.scope.machineId,nativeId:'app-a'},classification}]},now,target);
  await edit(1,'blocked');
  await expect(get()).rejects.toMatchObject({code:'SOURCE_STATISTICS_UNAVAILABLE'});
  online=true;
  const first=await get();
  expect(first.days[0]).toMatchObject({buckets:{rest:60},applicationHours:[{categories:{blocked:60}}]});
  expect((await page()).applications[0]).toMatchObject({classifications:['blocked'],duration:60});
  expect((await f.read()).days[0].bucketsSeconds.rest).toBe(60);
  expect(await get()).toEqual(first);
  online=false;
  await edit(2,'study');
  const restored=await get();
  expect(restored.days[0]).toMatchObject({buckets:{study:60,rest:0}});
  expect(restored.revision).toBe(first.revision+1);
  expect((await f.read()).days[0].bucketsSeconds.rest).toBe(0);
  expect((await page()).applications[0].classifications).toEqual(['study']);
  expect(await original()).toEqual(frozen);
});

it('机器 GET 补记仅消费已核实版本，等待期间的撤销留给下一轮',async()=>{
  const f=await fixture(false);
  await f.publish(week,1,false);
  await f.save(1,'app-a','blocked');
  let lookups=0;
  const target={RUNTIME_DB:db,GUARDIAN_COMPUTER_USAGE:{fetch:async(req:Request)=>{
    expect(await req.json()).toEqual({accountId:f.accountId,childId:f.child,lookupWeek:week});
    if(++lookups===1)await f.save(2,'app-a','study');
    return Response.json({accountId:f.accountId,childId:f.child,week,activatedAt:dayStart(week),checkedAt:now});
  }}} as unknown as Env;
  const get=()=>routeV2(new Request('https://test/v2/machines/effective-usage/v1?localUserId='+local+
    '&assignmentVersion=1&weekStart='+week,{headers:{authorization:'Bearer '+f.token}}),target,now);
  await expect(get()).rejects.toMatchObject({code:'SOURCE_STATISTICS_UNAVAILABLE'});
  const pending=()=>db.prepare('SELECT version FROM effective_app_safety_pending_v1 WHERE child=?').bind(f.child).all();
  expect((await pending()).results).toEqual([{version:3}]);
  expect(await (await get())!.json()).toMatchObject({days:[{buckets:{study:60,rest:0}}]});
  expect(lookups).toBe(2);
  expect((await pending()).results).toHaveLength(0);
});

it('R5 首次启用从不可变策略恢复本周 Zen 式拉黑，复用统计和终端证据接口',async()=>{
  const f=await fixture(false);
  const {id}=await f.publish(week,1,false);
  const original=()=>db.prepare('SELECT manifest_json,manifest_hash FROM runtime_application_account_manifests_v1 WHERE id=?').bind(id).first();
  const frozen=await original();
  const save=(version:number,change:object,at:number)=>putNativeApplicationChanges(db,f.accountId,f.child,
    appPolicyEtag(version),{nativeApplicationChanges:[{target:{machineId:f.scope.machineId,nativeId:'app-a'},...change}]},at);
  const at=start+1000;
  await save(1,{classification:'blocked'},at);
  await save(2,{dailyQuotaMinutes:50},at+1);
  expect((await f.get()).days).toEqual([]);
  await Promise.all([prepareApplicationWeek(db,f.accountId,f.child,week,now),prepareApplicationWeek(db,f.accountId,f.child,week,now)]);
  const recorded=()=>db.prepare(`SELECT version,classification,at_ms FROM effective_app_decisions_v1
    WHERE account=? AND child=? AND at_ms>=? ORDER BY version`).bind(f.accountId,f.child,dayStart(week)).all().then(r=>r.results);
  expect(await recorded()).toEqual([{version:2,classification:'blocked',at_ms:at}]);
  const used=await f.get();
  expect(used.days[0]).toMatchObject({totalSeconds:60,buckets:{rest:60}});
  expect((await f.read()).days[0].bucketsSeconds.rest).toBe(60);
  const stored=await original();
  expect(stored).toEqual(frozen);

  // The Guardian prepares history before setting its active marker. A save
  // crossing that window must still be recorded by the normal policy path.
  const envForSave={RUNTIME_DB:db,GUARDIAN_COMPUTER_USAGE:{fetch:async()=>{throw Error('offline');}}} as unknown as Env;
  await putNativeApplicationChanges(db,f.accountId,f.child,appPolicyEtag(3),{
    nativeApplicationChanges:[{target:{machineId:f.scope.machineId,nativeId:'app-a'},classification:'unclassified'}]},at+2,envForSave);
  expect(await recorded()).toEqual([{version:2,classification:'blocked',at_ms:at},
    {version:4,classification:'unclassified',at_ms:at+2}]);
  expect((await f.get()).days[0]).toMatchObject({totalSeconds:60,buckets:{composite:60,rest:0}});
  expect((await f.read()).days[0].bucketsSeconds.rest).toBe(0);
  expect(await original()).toEqual(frozen);
});

it('R5 首次启用拒绝损坏或冲突历史，原子回滚，连续改类可无重复恢复',async()=>{
  const f=await fixture(false);
  const write=(version:number,classification:string,at:number)=>putNativeApplicationChanges(db,f.accountId,f.child,
    appPolicyEtag(version),{nativeApplicationChanges:[{target:{machineId:f.scope.machineId,nativeId:'app-a'},classification}]},at);
  await write(1,'study',start+1000);
  await write(2,'blocked',start+2000);
  await write(3,'other',start+3000);
  const prepare=()=>prepareApplicationWeek(db,f.accountId,f.child,week,now);
  const get=()=>readPreparedWeek(db,f.accountId,f.child,week);
  const row=await db.prepare(`SELECT payload_hash FROM runtime_child_app_policy_versions_v1
    WHERE child_id=? AND version=3`).bind(f.child).first<string>('payload_hash');
  const setHash=(hash:string)=>db.prepare(`UPDATE runtime_child_app_policy_versions_v1 SET payload_hash=?
    WHERE child_id=? AND version=3`).bind(hash,f.child).run();
  await setHash('bad');
  await expect(prepare()).rejects.toThrow('Invalid application policy hash');
  expect(await get()).toBeNull();
  await setHash(row!);
  await db.prepare(`INSERT INTO effective_app_decisions_v1 VALUES(?,?,?,'app-a','blocked',?,3)`)
    .bind(f.accountId,f.child,f.scope.machineId,start+2001).run();
  await expect(prepare()).rejects.toThrow();
  expect(await get()).toBeNull();
  await db.prepare('DELETE FROM effective_app_decisions_v1 WHERE child=?').bind(f.child).run();
  await prepare();await prepare();
  expect(await get()).toBeTruthy();
  expect((await db.prepare(`SELECT version,classification,at_ms FROM effective_app_decisions_v1
    WHERE child=? ORDER BY version`).bind(f.child).all()).results).toEqual([
      {version:2,classification:'study',at_ms:start+1000},{version:3,classification:'blocked',at_ms:start+2000},
      {version:4,classification:'other',at_ms:start+3000}]);
  await prepareApplicationWeek(db,f.accountId,f.child,'2026-12-21',now+604800000);
  expect((await db.prepare('SELECT count(*) AS n FROM effective_app_decisions_v1 WHERE child=?').bind(f.child).first('n'))).toBe(3);
});

it('周初已有黑名单也按休息投影，撤销只改当周派生桶',async()=>{
  const f=await fixture(false);
  const at=dayStart(week);
  await putNativeApplicationChanges(db,f.accountId,f.child,appPolicyEtag(1),{
    nativeApplicationChanges:[{target:{machineId:f.scope.machineId,nativeId:'app-a'},classification:'blocked'}]},at-500);
  await f.publish(week,1,false);
  await prepareApplicationWeek(db,f.accountId,f.child,week,now);
  expect((await f.get()).days[0]).toMatchObject({buckets:{rest:60,other:0},totalSeconds:60});
  await f.save(2,'app-a','study');
  expect((await f.get()).days[0]).toMatchObject({buckets:{study:60,rest:0},totalSeconds:60});
});

it('首次准备合读周初与首八个版本，跨页仍验证全部变更',async()=>{
  const f=await fixture(false);
  for(let version=1;version<=9;version++)await putNativeApplicationChanges(db,f.accountId,f.child,
    appPolicyEtag(version),{nativeApplicationChanges:[{target:{machineId:f.scope.machineId,nativeId:'app-a'},
      classification:version%2?'study':'blocked'}]},start+version);
  const observed=observeEffectiveDb();
  await prepareApplicationWeek(observed.scoped.RUNTIME_DB,f.accountId,f.child,week,now);
  expect(observed.counts.calls).toBe(3);
  const {results}=await db.prepare('SELECT version,at_ms FROM effective_app_decisions_v1 WHERE child=? ORDER BY version')
    .bind(f.child).all<{version:number;at_ms:number}>();
  expect(results.filter(r=>r.at_ms<dayStart(week))).toEqual([{version:1,at_ms:dayStart(week)-3600000}]);
  expect(results.filter(r=>r.at_ms>=dayStart(week)).map(r=>r.version)).toEqual([2,3,4,5,6,7,8,9,10]);
});

it('R5 首次启用与并发保存核对最新版本，未验证的版本不能获准备标记',async()=>{
  const f=await fixture(false);
  const edit=(version:number,classification:string)=>putNativeApplicationChanges(db,f.accountId,f.child,
    appPolicyEtag(version),{nativeApplicationChanges:[{target:{machineId:f.scope.machineId,nativeId:'app-a'},classification}]},
    start+version*1000);
  await edit(1,'blocked');
  let intercepted=false;
  const racing=new Proxy(db,{get(target,property){
    if(property==='batch')return async (statements:D1PreparedStatement[])=>{
      if(!intercepted){intercepted=true;await edit(2,'study');}
      return target.batch(statements);
    };
    const value=Reflect.get(target,property);
    return typeof value==='function'?value.bind(target):value;
  }});
  await prepareApplicationWeek(racing,f.accountId,f.child,week,now);
  expect(await readPreparedWeek(db,f.accountId,f.child,week)).toBeNull();
  expect(await db.prepare('SELECT 1 FROM effective_app_decisions_v1 WHERE child=? AND at_ms>=?')
    .bind(f.child,dayStart(week)).first()).toBeNull();
  await prepareApplicationWeek(db,f.accountId,f.child,week,now);
  expect(await readPreparedWeek(db,f.accountId,f.child,week)).toBeTruthy();
  expect((await db.prepare('SELECT version,classification FROM effective_app_decisions_v1 WHERE child=? AND at_ms>=? ORDER BY version')
    .bind(f.child,dayStart(week)).all()).results).toEqual([{version:2,classification:'blocked'},{version:3,classification:'study'}]);
});

function observeEffectiveDb(afterHeads?:()=>Promise<void>,timed:boolean|number=false,
  hooks:{afterAuth?:()=>void;onBatch?:()=>void}={}){
  const counts={rounds:0,sql:0,calls:0,table:0,retirement:0,heads:0,chunks:0,gate:0};
  // 模拟同一轮内并发发出的 D1 请求共用一个延迟窗口。SQL 和对 D1 的实际调用单独计数。
  let window:Promise<void>|undefined;
  function latency(){
    if(!timed)return Promise.resolve();
    if(!window){
      counts.rounds++;
      window=new Promise<void>(resolve=>setTimeout(()=>{window=undefined;resolve();},typeof timed==='number'?timed:10));
    }
    return window;
  }
  const sqlText=new Map<D1PreparedStatement,string>();
  async function observe(sql:string){
    if(sql.includes('AS effective_revision'))hooks.afterAuth?.();
    if(sql.includes('sqlite_master')&&sql.includes('ledger_retirements'))counts.table++;
    if(sql.includes('FROM runtime_application_ledger_retirements_v1'))counts.retirement++;
    if(sql.includes('FROM runtime_application_account_chunks_v1'))counts.chunks++;
    if(sql.includes('FROM runtime_application_account_publications_v1 p')){
      counts.heads++;if(counts.heads===1)await afterHeads?.();
    }
  }
  const originals=new Map<D1PreparedStatement,D1PreparedStatement>();
  function wrap(statement:D1PreparedStatement,sql:string):D1PreparedStatement{
    const wrapped=new Proxy(statement,{get(target,key){
      if(key==='bind')return (...args:unknown[])=>wrap(target.bind(...args),sql);
      if(key==='all'||key==='run'||key==='first'||key==='raw')return async(...args:unknown[])=>{
        counts.sql++;counts.calls++;await latency();
        const result=await Reflect.apply(Reflect.get(target,key),target,args);
        await observe(sql);
        return result;
      };
      return Reflect.get(target,key);
    }});
    sqlText.set(wrapped,sql);
    originals.set(wrapped,statement);
    return wrapped;
  }
  const target=new Proxy(db,{get(conn,key){
    if(key==='prepare')return (sql:string)=>wrap(conn.prepare(sql),sql);
    if(key==='batch')return (list:D1PreparedStatement[])=>{
      hooks.onBatch?.();
      counts.sql+=list.length;counts.calls++;
      return latency().then(async()=>{
        const values=await conn.batch(list.map(x=>originals.get(x)??x));
        for(const item of list)await observe(sqlText.get(item)??'');
        return values;
      });
    };
    const fn=Reflect.get(conn,key);
    return typeof fn==='function'?fn.bind(conn):fn;
  }});
  const scoped={RUNTIME_DB:target,GUARDIAN_COMPUTER_USAGE:{fetch:async()=>{
    counts.gate++;return Response.json({week,active:true,ready:true});
  }}} as unknown as Env;
  return {scoped,counts};
}

it('机器 GET 同一来源七日读取保留逐日依据和 ACK，区分 SQL 与 D1 调用',async()=>{
  const f=await fixture(),version='0.1.95.0',capability='effective-usage-1.60.1';
  await db.prepare('UPDATE runtime_machines_v2 SET service_version=? WHERE id=?').bind(version,f.scope.machineId).run();
  const dates=Array.from({length:7},(_,i)=>'2026-12-'+(14+i));
  for(const [index,d] of dates.entries())await f.publish(d,index+1,false);
  await f.publish(week,1,true,peer);
  await f.save(1,'app-a','study');
  await prepareApplicationWeek(db,f.accountId,f.child,week,now);
  const call=(target:Env,ack?:unknown,auth:string=f.token)=>routeV2(new Request('https://test/v2/machines/effective-usage'+
    (ack?'-ack':'')+'/v1?localUserId='+local+'&assignmentVersion=1'+(ack?'':'&weekStart='+week),{
    method:ack?'POST':'GET',headers:{authorization:'Bearer '+auth,'content-type':'application/json',
      'X-Effective-Version':version,'X-Effective-Consumer':capability},
    body:ack?JSON.stringify(ack):undefined}),target,now);
  const denied=observeEffectiveDb();
  await expect(call(denied.scoped,undefined,'invalid')).rejects.toMatchObject({status:401});
  expect(denied.counts.heads).toBe(0);
  const get=observeEffectiveDb(undefined,true),ack=observeEffectiveDb(undefined,true);
  const res=(await call(get.scoped))!;
  expect(res.status).toBe(200);
  const result=validateEffectiveUsageWeek(await res.json(),{source:'application',sourceId:f.scope.machineId,
    localUserId:local,assignmentVersion:1,childId:f.child,weekStart:week});
  expect(result.days.map(day=>[day.date,day.totalSeconds,day.complete])).toEqual(dates.map(d=>[d,60,true]));
  const challenge=res.headers.get('X-Effective-Offer');
  const receipt={version,capability,challenge,revision:result.revision,weekStart:week};
  expect(await (await call(ack.scoped,receipt))!.json()).toMatchObject({state:'active'});
  expect(ack.counts).toMatchObject({sql:5,calls:4,rounds:4,gate:1});
  const {sourceId,childId,...stable}=result;
  // 同一请求内两天共用策略 1，第三天引用不存在的冻结版本。缺失日期不得补零。
  const sparse=await fixture();
  await sparse.publish(week,1,false);
  await sparse.publish(date);
  await sparse.save(1,'app-a','blocked');
  const sample=observeEffectiveDb(undefined,true);
  const sparseBody=await (await call(sample.scoped,undefined,sparse.token))!.json();
  expect(sparseBody).toEqual(await sparse.get());
  await sparse.publish('2026-12-17',1,false,local,[1,999]);
  const mixedWeek=await sparse.get();
  expect(mixedWeek.days.map(day=>day.date)).toEqual([week,date,'2026-12-17']);
  expect(mixedWeek.days[2].reasonCodes).toContain('SPECIAL_MEMBERSHIP_UNKNOWN');
  expect(mixedWeek.evidenceRequests?.map(request=>request.date)).toEqual([date]);
  const windows=get.counts.rounds+ack.counts.rounds;
  expect(windows).toBe(8);
  for(const ms of [120,175]){
    console.log('R5 route D1 only',JSON.stringify({ms,windows,d1:windows*ms,remaining:3000-windows*ms}));
  }
  console.log('R5 sparse',JSON.stringify(sample.counts));
  console.log('R5 route',JSON.stringify({get:get.counts,ack:ack.counts,digest:await sha256Hex(JSON.stringify(stable))}));
  expect(get.counts).toMatchObject({table:1,retirement:1,heads:1,chunks:1,sql:12});
  // 同一合成七日、未优化路由的完整响应摘要，只去除随机机器与孩子标识。
  expect(await sha256Hex(JSON.stringify(stable))).toBe('43be1df635549fc65cb43219fc7b71a38570e94ef2293937ad36eaaaf3352f77');
  expect(get.counts.calls).toBe(4);
  expect(sample.counts.calls).toBeLessThanOrEqual(6);
  await expect(call(ack.scoped,receipt)).rejects.toMatchObject({code:'STALE_RECEIPT'});
  await db.prepare('INSERT INTO runtime_application_ledger_retirements_v1 VALUES(?,?,?,?)')
    .bind(f.accountId,now,'a'.repeat(64),'[]').run();
  const retired=observeEffectiveDb();
  expect(await (await call(retired.scoped))!.json()).toEqual(result);
  const changed=observeEffectiveDb(async()=>{await f.publish(date,9,false);});
  await expect(call(changed.scoped)).rejects.toMatchObject({code:'EFFECTIVE_SCOPE_CHANGED'});
  const revoked=observeEffectiveDb(async()=>{await db.prepare('UPDATE runtime_user_assignments_v2 SET protected=0,child_id=NULL WHERE machine_id=? AND local_user_id=?').bind(f.scope.machineId,local).run();});
  await expect(call(revoked.scoped)).rejects.toMatchObject({code:'EFFECTIVE_SCOPE_CHANGED'});
});

async function ackFixture(sticky=true,prepared=true){
  const f=await fixture(sticky),version='0.1.95.0',capability='effective-usage-1.60.1';
  await db.prepare('UPDATE runtime_machines_v2 SET service_version=? WHERE id=?').bind(version,f.scope.machineId).run();
  if(prepared)await prepareApplicationWeek(db,f.accountId,f.child,week,now);
  const target=observeEffectiveDb();
  const call=(body?:unknown)=>routeV2(new Request('https://test/v2/machines/effective-usage'+
    (body?'-ack':'')+'/v1?localUserId='+local+'&assignmentVersion=1'+(body?'':'&weekStart='+week),{
    method:body?'POST':'GET',headers:{authorization:'Bearer '+f.token,'content-type':'application/json',
      'X-Effective-Version':version,'X-Effective-Consumer':capability},
    body:body?JSON.stringify(body):undefined}),target.scoped,now);
  const response=(await call())!;
  const {revision}=await response.json() as {revision:number};
  const challenge=response.headers.get('X-Effective-Offer');
  expect(challenge).toMatch(/^[0-9a-f-]{36}$/);
  // 以下计数只包含 ACK，排除生成挑战的 GET。
  const counts=target.counts;
  counts.sql=counts.calls=counts.gate=0;
  const ack=async()=>await (await call({version,capability,challenge,revision,weekStart:week}))!.json();
  const guardian=(reply:(body:Record<string,unknown>)=>Promise<Response>)=>{
    target.scoped.GUARDIAN_COMPUTER_USAGE={fetch:async(request:Request)=>{
      target.counts.gate++;
      const body=await request.json() as Record<string,unknown>;
      expect(body).toMatchObject({accountId:f.accountId,childId:f.child});
      return reply(body);
    }} as unknown as Env['GUARDIAN_COMPUTER_USAGE'];
  };
  return {f,ack,guardian,revision,counts:target.counts};
}

it('ACK 同一挑战并发只有一次采用且只触发一次 Guardian',async()=>{
  const {ack,counts,revision}=await ackFixture();
  const results=await Promise.allSettled([ack(),ack()]);
  expect(results.filter(r=>r.status==='fulfilled')).toEqual([{status:'fulfilled',value:{state:'active',revision,weekStart:week}}]);
  expect(results.filter(r=>r.status==='rejected')).toMatchObject([{reason:{code:'STALE_RECEIPT'}}]);
  expect(counts.gate).toBe(1);
});

it.each(['revision','revoke','assignment','version','safety'])('ACK 等待 Guardian 时 %s 改变须拒绝',async(kind)=>{
  const {f,ack,guardian,counts}=await ackFixture();
  let changed=false;
  guardian(async body=>{
    expect(body.activate).toBe(true);
    if(kind==='revision')await f.publish(week,2,false);
    if(kind==='revoke')await db.prepare('UPDATE runtime_machines_v2 SET revoked_at_ms=? WHERE id=?').bind(now,f.scope.machineId).run();
    if(kind==='version')await db.prepare("UPDATE runtime_machines_v2 SET service_version='0.1.96.0' WHERE id=?").bind(f.scope.machineId).run();
    if(kind==='assignment')await db.prepare("INSERT INTO runtime_user_assignments_v2 VALUES(?,?,2,?,1,'override',?,?)")
      .bind(f.scope.machineId,local,crypto.randomUUID(),now,now).run();
    if(kind==='safety')await db.prepare("INSERT INTO effective_app_safety_pending_v1(account,child,week,machine,native_id,classification,at_ms,version) VALUES(?,?,?,?,'app-a','blocked',?,1)")
      .bind(f.accountId,f.child,week,f.scope.machineId,now).run();
    changed=true;
    return Response.json({week,active:true,ready:true});
  });
  await expect(ack()).rejects.toMatchObject({code:'STALE_RECEIPT'});
  expect(changed).toBe(true);
  expect(counts.gate).toBe(1);
});

it.each([
  {sticky:false,prepared:false,active:false,ready:false,state:'legacy'},
  {sticky:false,prepared:false,active:false,ready:false,preparing:true,state:'pending'},
  {sticky:true,prepared:true,active:false,ready:false,state:'pending'},
  {sticky:true,prepared:false,active:true,ready:true,state:'pending'},
  {sticky:true,prepared:true,active:true,ready:false,state:'pending'},
  {sticky:false,prepared:true,active:true,ready:true,state:'active'},
])('ACK 本周状态 $state，已标记 $sticky，历史 $prepared，启用 $active，就绪 $ready',async row=>{
  const {f,ack,guardian,revision,counts}=await ackFixture(row.sticky,row.prepared);
  guardian(async()=>Response.json({week,active:row.active,ready:row.ready,preparing:row.preparing}));
  expect(await ack()).toEqual({state:row.state,revision,weekStart:week});
  expect(counts.gate).toBe(1);
  if(!row.sticky&&row.active)expect(counts).toMatchObject({sql:6,calls:5});
  const mark=await db.prepare('SELECT 1 FROM effective_app_week_v1 WHERE account=? AND child=? AND week=?')
    .bind(f.accountId,f.child,week).first();
  expect(!!mark).toBe(row.sticky||row.active);
});

it('ACK Guardian 失败保持 pending，重放拒绝',async()=>{
  const {ack,guardian,counts}=await ackFixture();
  guardian(async()=>new Response(null,{status:503}));
  expect(await ack()).toMatchObject({state:'pending'});
  await expect(ack()).rejects.toMatchObject({code:'STALE_RECEIPT'});
  expect(counts.gate).toBe(1);
});

it('ACK 等待历史准备后可读取刚生成的本周标记',async()=>{
  const {f,ack,guardian}=await ackFixture(true,false);
  guardian(async()=>{
    await prepareApplicationWeek(db,f.accountId,f.child,week,now);
    return Response.json({week,active:true,ready:true});
  });
  expect(await ack()).toMatchObject({state:'active'});
  expect(await readPreparedWeek(db,f.accountId,f.child,week)).toBeTruthy();
});

it('ACK 先补记上一周安全决定，修订前进后拒绝旧确认',async()=>{
  const {f,ack,guardian,counts}=await ackFixture();
  const last='2026-12-07',at=dayStart(week)-3600000;
  await db.prepare("INSERT INTO effective_app_safety_pending_v1(account,child,week,machine,native_id,classification,at_ms,version) VALUES(?,?,?,?,'app-a','blocked',?,1)")
    .bind(f.accountId,f.child,last,f.scope.machineId,at).run();
  const operations:string[]=[];
  guardian(async input=>{
    if(input.lookupWeek===last){
      operations.push('lookup');
      return Response.json({accountId:f.accountId,childId:f.child,week:last,activatedAt:dayStart(last),checkedAt:at});
    }
    operations.push('activate');
    return Response.json({week,active:true,ready:true});
  });
  await expect(ack()).rejects.toMatchObject({code:'STALE_RECEIPT'});
  expect(operations).toEqual(['lookup','activate']);
  expect(counts).toMatchObject({gate:2,sql:10,calls:7});
  expect(await db.prepare('SELECT 1 FROM effective_app_decisions_v1 WHERE account=? AND child=? AND at_ms=?')
    .bind(f.accountId,f.child,at).first()).toBeTruthy();
});

it('GET 未参与预取的清单使用自己的策略版本，退役后仍按原范围过滤',async()=>{
  const f=await fixture();
  await f.save(1,'app-b','study');
  await f.publish(week,1,false);
  await f.publish(date,1,false,local,[2],false,true);
  await f.save(2,'app-a','study');
  const before=await f.get();
  expect(before.days.map(d=>[d.date,d.complete,d.totalSeconds])).toEqual([[week,true,60],[date,true,60]]);
  await db.prepare('INSERT INTO runtime_application_ledger_retirements_v1 VALUES(?,?,?,?)')
    .bind(f.accountId,now,'a'.repeat(64),'[]').run();
  expect((await f.get()).days).toEqual([before.days[0]]);
});

it.each(['expire','swap'])('机器鉴权后凭据变化 %s 不签发或消费挑战',async kind=>{
  const {f,revision,ack}=await ackFixture(),version='0.1.95.0',capability='effective-usage-1.60.1';
  const old=()=>db.prepare('SELECT challenge,adopted FROM effective_app_client_v1 WHERE machine=? AND local_user=?')
    .bind(f.scope.machineId,local).first<{challenge:string;adopted:number|null}>();
  const issued=(await old())!;
  const other=kind==='swap'?(await fixture()).token:crypto.randomUUID();
  const receipt={version,capability,challenge:issued.challenge,revision,weekStart:week};
  for(const body of [undefined,receipt]){
    const req=new Request('https://test/v2/machines/effective-usage'+(body?'-ack':'')+
      '/v1?localUserId='+local+'&assignmentVersion=1'+(body?'':'&weekStart='+week),{
      method:body?'POST':'GET',headers:{authorization:'Bearer '+f.token,'content-type':'application/json',
        'X-Effective-Version':version,'X-Effective-Consumer':capability},body:body?JSON.stringify(body):undefined});
    const observed=observeEffectiveDb(undefined,false,{afterAuth:()=>req.headers.set('authorization','Bearer '+other)});
    await expect(routeV2(req,observed.scoped,now)).rejects.toMatchObject({code:kind==='swap'?'EFFECTIVE_SCOPE_CHANGED':'UNAUTHORIZED'});
    expect(observed.counts.gate).toBe(0);
    expect(await old()).toEqual(issued);
  }
  expect(await ack()).toMatchObject({state:'active'});
});

it.each(['republish','failure'])('待补时预读发布索引 %s 仍按补记后当前版本读取',async kind=>{
  const f=await fixture(false);
  await f.publish(week,1,false);
  await f.save(1,'app-a','blocked');
  const observed=observeEffectiveDb(async()=>{
    if(kind==='failure')throw Error('prefetch failed');
    await f.publish(week,2,false);
  });
  observed.scoped.GUARDIAN_COMPUTER_USAGE={fetch:async()=>Response.json({
    accountId:f.accountId,childId:f.child,week,activatedAt:dayStart(week),checkedAt:now
  })} as unknown as Env['GUARDIAN_COMPUTER_USAGE'];
  const result=await routeV2(new Request('https://test/v2/machines/effective-usage/v1?localUserId='+local+
    '&assignmentVersion=1&weekStart='+week,{headers:{authorization:'Bearer '+f.token}}),observed.scoped,now);
  const actual=await result!.json();
  expect(actual).toEqual(await f.get());
  expect(actual).toMatchObject({days:[{baseRevision:kind==='failure'?1:2,buckets:{rest:60}}]});
  expect(observed.counts.heads).toBe(2);
});

it.each(['active','activate','history','safety','both'])('整轮高延迟：七日 GET 与同一挑战 ACK %s',async scenario=>{
  const cold=scenario==='history',first=cold||scenario==='activate'||scenario==='both',safety=scenario==='safety'||scenario==='both';
  const f=await fixture(!first,!safety),version='0.1.95.0',capability='effective-usage-1.60.1';
  for(let i=0;i<7;i++)await f.publish('2026-12-'+(14+i),i+1,false);
  if(safety)await f.save(1,'app-a','blocked',dayStart(week)-30000);
  if(first&&!safety)await putNativeApplicationChanges(db,f.accountId,f.child,appPolicyEtag(1),{
    nativeApplicationChanges:[{target:{machineId:f.scope.machineId,nativeId:'app-a'},classification:'study'}]},now);
  else if(!safety)await f.save(1,'app-a','study');
  if(!cold)await prepareApplicationWeek(db,f.accountId,f.child,week,now);
  await db.prepare("UPDATE runtime_machines_v2 SET platform='macos',service_version=? WHERE id=?")
    .bind(version,f.scope.machineId).run();
  await db.prepare('UPDATE runtime_user_assignments_v2 SET protected=0,child_id=NULL WHERE machine_id=? AND local_user_id=?')
    .bind(f.scope.machineId,peer).run();
  const wait=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
  // 耗时测量只加到测试代理。Guardian 按 SQLite 私有入口对应场景的读写顺序建模，不访问线上。
  const latency=175;
  let lookingUp=false,overlap=false;
  const get=observeEffectiveDb(undefined,latency,{onBatch:()=>{if(lookingUp)overlap=true;}});
  const ack=observeEffectiveDb(undefined,latency);
  const consumers=observeEffectiveDb(undefined,latency);
  let guardian=0;
  const guardianCall=async()=>{guardian++;await wait(latency);};
  get.scoped.GUARDIAN_COMPUTER_USAGE={fetch:async(req:Request)=>{
    // 两个代理分别完整等待。只有实际观察到并行启动才合计为一个窗口。
    lookingUp=true;
    expect(await req.json()).toEqual({accountId:f.accountId,childId:f.child,lookupWeek:'2026-12-07'});
    await guardianCall();
    lookingUp=false;
    return Response.json({accountId:f.accountId,childId:f.child,week:'2026-12-07',
      activatedAt:dayStart('2026-12-07'),checkedAt:now});
  }} as unknown as Env['GUARDIAN_COMPUTER_USAGE'];
  ack.scoped.GUARDIAN_COMPUTER_USAGE={fetch:async(req:Request)=>{
    expect(await req.json()).toEqual({accountId:f.accountId,childId:f.child,activate:true});
    await guardianCall(); // 档案归属、周标记和首次启用前检查
    const clients=await effectiveConsumers(consumers.scoped.RUNTIME_DB,{
      accountId:f.accountId,childId:f.child,week,windows:'2.6.75.0',macos:version,prepareHistory:true
    },now);
    expect(clients).toEqual({week,count:1,ok:!cold,historyReady:!cold});
    if(!clients.ok)return Response.json({week,active:false,ready:false,preparing:true});
    await guardianCall(); // 回调之后复核网页端
    if(first)await guardianCall(); // 启用周标记写入
    return Response.json({week,active:true,ready:clients.ok});
  }} as unknown as Env['GUARDIAN_COMPUTER_USAGE'];
  const call=(body?:unknown)=>routeV2(new Request('https://test/v2/machines/effective-usage'+
    (body?'-ack':'')+'/v1?localUserId='+local+'&assignmentVersion=1'+(body?'':'&weekStart='+week),{
    method:body?'POST':'GET',headers:{authorization:'Bearer '+f.token,'content-type':'application/json',
      'X-Effective-Version':version,'X-Effective-Consumer':capability},body:body?JSON.stringify(body):undefined
  }),body?ack.scoped:get.scoped,now);
  const t0=Date.now();
  const res=(await call())!,challenge=res.headers.get('X-Effective-Offer');
  const {revision,days}=await res.json() as {revision:number;days:unknown[]};
  const t1=Date.now();
  expect(days).toHaveLength(cold?0:7);
  expect(challenge).toMatch(/^[0-9a-f-]{36}$/);
  const confirm=call({version,capability,challenge,revision,weekStart:week});
  if(cold)await expect(confirm).rejects.toMatchObject({code:'STALE_RECEIPT'});
  else expect(await (await confirm)!.json()).toEqual({state:'active',weekStart:week,revision});
  const t2=Date.now();
  expect(await readPreparedWeek(db,f.accountId,f.child,week)).toBeTruthy();
  if(cold){
    expect(await db.prepare('SELECT 1 FROM effective_app_week_v1 WHERE child=? AND week=?').bind(f.child,week).first()).toBeNull();
    const next=await f.get();
    expect(next.revision).toBeGreaterThan(revision);
    expect(next.days).toHaveLength(7);
  }
  if(safety)expect(await db.prepare('SELECT 1 FROM effective_app_decisions_v1 WHERE child=? AND version=2')
    .bind(f.child).first()).toBeTruthy();
  expect(overlap).toBe(safety);
  const windows=get.counts.rounds+ack.counts.rounds+consumers.counts.rounds+guardian-Number(overlap);
  console.log('R5 route delayed',JSON.stringify({scenario,windows,get:get.counts.calls,getSql:get.counts.sql,ack:ack.counts.calls,ackSql:ack.counts.sql,callback:consumers.counts.calls,guardian,getMs:t1-t0,ackMs:t2-t1,totalMs:t2-t0,remaining:3000-(t2-t0),
    afterNetworkAllowance:3000-(t2-t0)-200}));
  // CI 调度可能影响墙钟，仅锁住数据库轮次和模拟预算，不冒充生产 SLA。
  expect(windows).toBe(({active:11,activate:13,history:12,safety:12,both:14})[scenario]);
},10000);

it('GET 批读仍拒绝有效格式的无效凭据、旧分配和缺失分块',async()=>{
  const f=await fixture();
  const {id}=await f.publish(week,1,false);
  await f.publish(date,2,false);
  const scope=observeEffectiveDb();
  await expect(routeV2(new Request('https://test/v2/machines/effective-usage/v1?localUserId='+local+'&assignmentVersion=1&weekStart='+week,
    {headers:{authorization:'Bearer '+crypto.randomUUID()}}),scope.scoped,now)).rejects.toMatchObject({status:401});
  expect(scope.counts.heads).toBe(0);
  await expect(f.request(undefined,1,'&localUserId='+local)).rejects.toMatchObject({status:400});
  await expect(f.request(undefined,2)).rejects.toMatchObject({status:403});
  await db.prepare('DELETE FROM runtime_application_account_chunks_v1 WHERE manifest_id=?').bind(id).run();
  await expect(f.get()).rejects.toMatchObject({code:'APPLICATION_STATISTICS_CHUNKS_MISSING'});
});
