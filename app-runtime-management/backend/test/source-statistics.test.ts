import {env,exports} from 'cloudflare:workers';
import {expect,it} from 'vitest';
import {createUsageAccount,createUsageAccountV2,APPLICATION_FIXED_IDENTITY_SECONDS_ALGORITHM,type UsageAccountRowV2} from '@timeonchrome/app-runtime-contracts/usage-account';
import {readApplicationQuotaBuckets,readApplicationQuotaBucketsWithState,readApplicationQuotaBucketsSources} from '../src/sourceStatistics';
import {readNativeApplicationStatisticsSeconds,readNativeApplicationStatisticsRangeSeconds} from '../src/applicationStatisticsNative';
import {applicationSharedQuotaSourceKey} from '../src/applicationSharedQuota';
import {sha256Hex} from '../src/crypto';
import {routeV2} from '../src/v2Routes';
import {RuntimeComputerUsageService} from '../src/computerUsageService';
import fixedNativeGenerated from './application-fixed-native-generated.json';
import fixedZeroNativeGenerated from './application-fixed-zero-native-generated.json';

const date='2026-10-07',start=Date.parse(date+'T00:00:00+08:00'),now=start+3600000;
const user='a'.repeat(64),peer='b'.repeat(64);
async function fixture(scope?:{account:string;child:string}){
  const machine=crypto.randomUUID(),account=scope?.account??crypto.randomUUID(),child=scope?.child??crypto.randomUUID(),token=crypto.randomUUID();
  await env.RUNTIME_DB.prepare(`INSERT INTO runtime_machines_v2(id,account_id,platform,token_hash,last_seen_at_ms,created_at_ms,updated_at_ms)
    VALUES(?1,?2,'windows',?3,?4,?4,?4)`).bind(machine,account,await sha256Hex(token),now).run();
  for(const local of [user,peer])await env.RUNTIME_DB.prepare(`INSERT INTO runtime_user_assignments_v2
    (machine_id,local_user_id,assignment_version,child_id,protected,assignment_source,effective_at_ms,created_at_ms)
    VALUES(?1,?2,1,?3,1,'default',?4,?4)`).bind(machine,local,child,start).run();
  return {machine,account,child,token};
}
// 真实冻结清单/分块/发布表的隔离fixture；本轮不重验已经通过的上传生产链。
async function seedPublished(f:Awaited<ReturnType<typeof fixture>>,local:string,total=600,revision=1,special=false,
  options:{usage?:'missing'|'partial'|'legacy';assignmentVersion?:number;oldSchema2?:boolean}={}){
  const row=(hour:number|null,duration:number):UsageAccountRowV2=>({kind:'total',hour,duration,category:null,subjectKey:null,displayName:null});
  const base={sourceKind:'application' as const,timezone:'Asia/Shanghai' as const,date,revision,generatedAtMs:now,settledThroughMs:now,
    algorithmVersion:options.usage==='legacy'?'windows-application-v1':options.oldSchema2?'windows-application-v3-only-seconds-v1':APPLICATION_FIXED_IDENTITY_SECONDS_ALGORITHM,policyVersions:[],associationVersion:null,correctionVersion:0,
    rawFactCount:1,rawFactHash:'a'.repeat(64),complete:true,reasonCodes:[]};
  const rows=[row(null,total),...Array.from({length:24},(_,h)=>row(h,h===0?total:0))];
  const snapshot=options.usage==='legacy'?await createUsageAccount({...base,schemaVersion:1,durationUnit:'milliseconds'},rows):
    await createUsageAccountV2({...base,schemaVersion:2,durationUnit:'seconds',childId:f.child,
      ...(options.usage==='missing'?{}:{applicationUsage:{nonSpecialTotal:special?0:total,nonSpecialCategories:special?{}:{study:total},
        specialTotal:special?total:0,complete:options.usage!=='partial',reasonCodes:options.usage==='partial'?['NATIVE_LEGACY_SELECTION_UNAVAILABLE']:[]}})},rows);
  return storePublished(f,local,snapshot,date,revision,options.assignmentVersion??1,now);
}
async function storePublished(f:Awaited<ReturnType<typeof fixture>>,local:string,
  snapshot:Awaited<ReturnType<typeof createUsageAccount | typeof createUsageAccountV2>>,
  date:string,revision:number,assignment:number,now:number){
  const id=crypto.randomUUID();
  await env.RUNTIME_DB.prepare(`INSERT INTO runtime_application_account_manifests_v1
    (id,machine_id,local_user_id,assignment_version,account_id,child_id,date,revision,manifest_hash,manifest_json,state,created_at_ms,received_at_ms)
    VALUES(?1,?2,?3,?11,?4,?5,?6,?7,?8,?9,'received',?10,?10)`)
    .bind(id,f.machine,local,f.account,f.child,date,revision,snapshot.manifest.manifestHash,JSON.stringify(snapshot.manifest),now,assignment).run();
  for(const c of snapshot.chunks)await env.RUNTIME_DB.prepare(`INSERT INTO runtime_application_account_chunks_v1
    (manifest_id,chunk_index,chunk_hash,rows_json) VALUES(?1,?2,?3,?4)`).bind(id,c.chunkIndex,c.chunkHash,JSON.stringify(c.rows)).run();
  await env.RUNTIME_DB.prepare(`INSERT INTO runtime_application_account_publications_v1
    (machine_id,local_user_id,assignment_version,account_id,child_id,date,revision,manifest_id,source_revision,published_at_ms)
    VALUES(?1,?2,?10,?3,?4,?5,?6,?7,?8,?9) ON CONFLICT(machine_id,local_user_id,assignment_version,date)
    DO UPDATE SET revision=excluded.revision,manifest_id=excluded.manifest_id,source_revision=excluded.source_revision`)
    .bind(f.machine,local,f.account,f.child,date,revision,id,snapshot.manifest.manifestHash,now,assignment).run();
  return id;
}
// 机器路由测试使用固定北京时间和临时生成的家庭。只允许当前夹具的只读查询。
function machineEnv(f:Awaited<ReturnType<typeof fixture>>,readWeb?:(request:Request)=>Promise<Response>){
  const guardian={fetch:async(request:Request)=>{
    const path=new URL(request.url).pathname;
    if(path==='/readSourceStatistics'&&readWeb)return readWeb(request);
    if(path!=='/effectiveGate'||request.method!=='POST')return new Response(null,{status:404});
    expect(await request.json()).toEqual({accountId:f.account,childId:f.child,activate:false});
    return Response.json({active:false,ready:false,week:'2026-10-05'});
  }} as typeof env.GUARDIAN_COMPUTER_USAGE;
  return {...env,GUARDIAN_COMPUTER_USAGE:guardian};
}

// 使用与生产相同的清单、分块和日发布指针。小时分布与身份合成，逐日分类及截止采用脱敏对账向量。
it('P0 application/all legacy 两日禁止与受限并集只计一次，替换修订不叠加',async()=>{
  const f=await fixture({account:'p0-synthetic',child:'child'}),monday='2026-12-14',tuesday='2026-12-15';
  const clock=Date.parse('2026-12-16T04:31:00+08:00');
  const guardian={fetch:async(request:Request)=>{
    expect(new URL(request.url).pathname).toBe('/effectiveGate');
    expect(await request.json()).toMatchObject({accountId:f.account,childId:f.child});
    return Response.json({week:monday,active:false,ready:false});
  }} as typeof env.GUARDIAN_COMPUTER_USAGE;
  const service='2.6.75.0',capability='effective-usage-1.60.1';
  await env.RUNTIME_DB.prepare('UPDATE runtime_machines_v2 SET service_version=? WHERE id=?').bind(service,f.machine).run();
  const headers={authorization:'Bearer '+f.token,'content-type':'application/json',
    'X-Effective-Consumer':capability,'X-Effective-Version':service};
  const adopt=async()=>{
    const call=async(body?:unknown)=>routeV2(new Request('https://test/v2/machines/effective-usage'+
      (body?'-ack':'')+'/v1?localUserId='+user+'&assignmentVersion=1'+(body?'':'&weekStart='+monday),{
      method:body?'POST':'GET',headers,body:body?JSON.stringify(body):undefined}),{...env,GUARDIAN_COMPUTER_USAGE:guardian},clock);
    const res=(await call())!,challenge=res.headers.get('X-Effective-Offer');
    const week=await res.json() as {revision:number;days:unknown[]};
    expect(week.days).toEqual([]);
    expect(challenge).toMatch(/^[0-9a-f-]{36}$/);
    const ack=await call({version:service,capability,challenge,revision:week.revision,weekStart:monday});
    expect(await ack!.json()).toMatchObject({state:'legacy',revision:week.revision});
  };
  const read=async(scope='all',version=1,client:Record<string,string>=headers,at=clock)=>{
    const res=await routeV2(new Request(`https://test/v2/machines/source-statistics?localUserId=${user}&assignmentVersion=${version}`,{
      method:'POST',headers:client,
      body:JSON.stringify({...bucketsQuery,scope,fromDate:monday,toDate:tuesday})}),{...env,GUARDIAN_COMPUTER_USAGE:guardian},at);
    expect(res!.status).toBe(200);
    expect(res!.headers.get('X-Application-Quota-Source-State')).toBe('available');
    return res!.text();
  };
  const publish=async(revision:number,restrictedEntertainment:number,blocked:number,specialTotal:number,cutoff:string)=>{
    const d=revision===269?monday:tuesday,settledThroughMs=Date.parse(cutoff+'+08:00');
    const nonSpecialCategories={restrictedEntertainment,blocked,study:revision===269?632:8031,
      other:revision===269?942:revision===233?1328:1330,unclassified:revision===269?0:50};
    const nonSpecialTotal=Object.values(nonSpecialCategories).reduce((n,v)=>n+v,0),rows:UsageAccountRowV2[]=[];
    const hours=Array<number>(24).fill(0);
    let hour=0;
    for(const [label,seconds] of Object.entries({...nonSpecialCategories,other:nonSpecialCategories.other+specialTotal})){
      const add=(hour:number|null,duration:number)=>{
        rows.push({kind:'category',hour,duration,category:label,subjectKey:null,displayName:null},
          {kind:'subject',hour,duration,category:null,subjectKey:label,displayName:label,classifications:[label]});
      };
      if(!seconds)continue;
      add(null,seconds);
      for(let remaining=seconds;remaining>0;remaining-=3600){
        hours[hour]=Math.min(remaining,3600);add(hour,hours[hour]);hour++;
      }
    }
    const total=(hour:number|null,duration:number)=>rows.push({kind:'total',hour,duration,category:null,subjectKey:null,displayName:null});
    total(null,nonSpecialTotal+specialTotal);hours.forEach((s,h)=>total(h,s));
    const snapshot=await createUsageAccountV2({schemaVersion:2,sourceKind:'application',timezone:'Asia/Shanghai',date:d,revision,
      childId:f.child,generatedAtMs:settledThroughMs,settledThroughMs,algorithmVersion:APPLICATION_FIXED_IDENTITY_SECONDS_ALGORITHM,
      policyVersions:[1],associationVersion:null,correctionVersion:0,rawFactCount:hour,rawFactHash:await sha256Hex(d+revision),
      complete:true,reasonCodes:[],durationUnit:'seconds',applicationUsage:{nonSpecialTotal,nonSpecialCategories,
        specialTotal,complete:true,reasonCodes:[]}},rows);
    await storePublished(f,user,snapshot,d,revision,1,clock);
    return settledThroughMs;
  };
  const first=await publish(269,9934,13285,13949,'2026-12-15T00:00:00');
  const check=async(rev:number,rest:number,cutoff:number)=>{
    if(rev===233)expect(JSON.parse(await read('all',1,{authorization:headers.authorization,'content-type':'application/json'})).days[0].complete).toBe(true);
    await expect(read()).rejects.toMatchObject({status:409});
    await adopt();
    const raw=await read();
    expect(await read()).toBe(raw);
    const body=JSON.parse(raw);
    const day=(date:string,rest:number,settledThroughMs:number)=>({date,bucketsSeconds:{rest,study:date===monday?632:8031,composite:date===monday?0:50},
      complete:true,reasonCodes:[],settledThroughMs});
    expect(body.days).toEqual([day(monday,23219,first),day(tuesday,rest,cutoff)]);
    expect(body.days[0].bucketsSeconds.rest+body.days[1].bucketsSeconds.rest).toBe(rev===233?28655:28805);
    console.log('P0-APPLICATION-ALL-r'+rev+' '+raw);
  };
  await check(233,5436,await publish(233,5421,15,20579,'2026-12-15T22:58:02.673'));
  await check(246,5586,await publish(246,5571,15,22471,'2026-12-15T23:52:55.847'));
  expect(JSON.parse(await read('other')).days.map((d:{bucketsSeconds:{rest:number}})=>d.bucketsSeconds.rest)).toEqual([0,0]);
  await expect(read('all',2)).rejects.toMatchObject({status:403});
  const unchanged=await readNativeApplicationStatisticsSeconds(env.RUNTIME_DB,f.account,f.child,tuesday);
  expect(unchanged.applicationUsage).toMatchObject({nonSpecialCategories:{restrictedEntertainment:5571,blocked:15},specialTotal:22471});
  expect(unchanged.references.map(r=>r.revision)).toEqual([246]);
  await expect(read('all',1,headers,clock+300000)).rejects.toMatchObject({status:409});
  await expect(read('all',1,{...headers,'X-Effective-Version':'2.6.74.0'})).rejects.toMatchObject({status:409});
  // 同小时 60 秒娱乐和 50 秒禁止。仅此两类时并集可证为 100；多一类学习时只能证明至少 80。
  for(const [revision,study] of [[247,0],[248,20],[249,20],[250,0]]){
    const separate=revision===249,invalid=revision===250;
    const rows:UsageAccountRowV2[]=[];
    const pair=(category:string|null,duration:number)=>{
      for(const hour of [null,separate&&category==='blocked'?1:0])
        rows.push({kind:category?'category':'total',hour,category,subjectKey:null,displayName:null,
          duration:separate&&category===null&&hour===0?60:duration});
    };
    pair(null,separate?110:100);pair('blocked',50);pair('restrictedEntertainment',60);if(study)pair('study',study);
    for(let h=1;h<24;h++)rows.push({kind:'total',hour:h,category:null,subjectKey:null,displayName:null,duration:separate&&h===1?50:0});
    const snapshot=await createUsageAccountV2({schemaVersion:2,sourceKind:'application',timezone:'Asia/Shanghai',date:tuesday,
      revision,childId:f.child,generatedAtMs:clock,settledThroughMs:1797349975847,algorithmVersion:APPLICATION_FIXED_IDENTITY_SECONDS_ALGORITHM,
      policyVersions:[1],associationVersion:null,correctionVersion:0,rawFactCount:3,rawFactHash:await sha256Hex(tuesday+revision),
      complete:true,reasonCodes:[],durationUnit:'seconds',applicationUsage:{nonSpecialTotal:separate?110:invalid?90:100,nonSpecialCategories:{blocked:50,restrictedEntertainment:60,study},
        specialTotal:0,complete:true,reasonCodes:[]}},rows);
    await storePublished(f,user,snapshot,tuesday,revision,1,clock);
    await adopt();
    const raw=await read(),days=JSON.parse(raw).days;
    expect(days[0]).toMatchObject({complete:true,bucketsSeconds:{rest:23219}});
    expect(days[1]).toMatchObject({complete:!invalid&&(!study||separate),bucketsSeconds:{rest:invalid?60:separate?110:study?80:100}});
    if(invalid||study&&!separate){
      expect(days[1].reasonCodes).toEqual(expect.arrayContaining(['EFFECTIVE_USAGE_INCOMPLETE','APPLICATION_REST_UNION_UNCONFIRMED']));
      if(!invalid)console.log('P0-APPLICATION-ALL-partial '+raw);
    }
  }
  // 跨服务读取期间替换发布并重新 ACK。结束时的新 ACK 也不能给上一轮响应作证。
  const web={...bucketsQuery,source:'web',fromDate:monday,toDate:tuesday};
  const racingGuardian={fetch:async(request:Request)=>{
    if(new URL(request.url).pathname!=='/readSourceStatistics')return guardian.fetch(request);
    await publish(251,5571,15,22471,'2026-12-15T23:52:55.847');
    await adopt();
    return Response.json({schemaVersion:2,durationUnit:'seconds',source:'web',childId:f.child,
      fromDate:monday,toDate:tuesday,readAtMs:clock,days:[monday,tuesday].map(date=>({date,complete:true,reasonCodes:[],
        settledThroughMs:null,bucketsSeconds:{rest:0,study:0,composite:0}}))});
  }} as typeof env.GUARDIAN_COMPUTER_USAGE;
  await expect(routeV2(new Request(`https://test/v2/machines/source-statistics?localUserId=${user}&assignmentVersion=1`,
    {method:'POST',headers,body:JSON.stringify(web)}),{...env,GUARDIAN_COMPUTER_USAGE:racingGuardian},clock))
    .rejects.toMatchObject({status:409,code:'SOURCE_STATISTICS_CONTEXT_CHANGED'});
  expect(JSON.parse(await read()).days[1].bucketsSeconds.rest).toBe(5586);
  // 更换版本触发旧登记删除，协商端仍需重新确认。
  await env.RUNTIME_DB.prepare("UPDATE runtime_machines_v2 SET service_version='2.6.76.0' WHERE id=?").bind(f.machine).run();
  await expect(read()).rejects.toMatchObject({status:409});
});

const query={source:'application' as const,scope:'all' as const,fromDate:date,toDate:date};
const bucketsQuery={schemaVersion:2 as const,...query};
it('current bucket, RPC and public usage exclude old schema2 but retain valid fixed sources and unchanged stored input',async()=>{
  const f=await fixture({account:'seconds-cache-account',child:'seconds-cache-child'});
  const oldId=await seedPublished(f,user,900,1,false,{oldSchema2:true});await seedPublished(f,peer,200);
  const before=await env.RUNTIME_DB.prepare('SELECT manifest_json FROM runtime_application_account_manifests_v1 WHERE id=?').bind(oldId).first();
  expect((await readNativeApplicationStatisticsSeconds(env.RUNTIME_DB,f.account,f.child,date)).applicationUsage!.nonSpecialTotal,'independent low-level read remains explicitly unchanged').toBe(1100);
  const expected={bucketsSeconds:{study:200,composite:0,rest:0},complete:false};
  const current=await readApplicationQuotaBuckets(env.RUNTIME_DB,f.account,f.child,bucketsQuery,undefined,now);
  expect(current.days[0]).toMatchObject(expected);expect(await readApplicationQuotaBuckets(env.RUNTIME_DB,f.account,f.child,bucketsQuery,undefined,now)).toEqual(current);
  const wire=new Request('https://runtime-capability/getApplicationSourceStatistics',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({accountId:f.account,childId:f.child,query:bucketsQuery})});
  expect(await(await exports.RuntimeComputerUsageService.fetch(wire)).json()).toMatchObject({days:[expected]});
  const rpc=new RuntimeComputerUsageService({} as ExecutionContext,env);
  expect(await rpc.getApplicationUsage(f.account,f.child,date,date,true)).toMatchObject({complete:false,totalDuration:null,availableTotalDuration:200,applicationUsage:{nonSpecialTotal:200}});
  expect(await rpc.getApplicationUsage(f.account,f.child,date,date)).toMatchObject({totalDurationMs:null,availableTotalDurationMs:200000});
  expect(await rpc.readApplicationEvidence(f.account,f.child,date,date)).toMatchObject([{totalMs:200000}]);
  const fingerprint=await rpc.applicationEvidenceRevision(f.account,f.child,date,date);
  const token=crypto.randomUUID().replaceAll('-','')+'current-read-session',readAt=Date.now();
  expect(/^RuntimeSession [A-Za-z0-9_-]{43,256}$/.test('RuntimeSession '+token)).toBe(true);
  await env.RUNTIME_DB.prepare('INSERT INTO runtime_browser_sessions_v1(token_hash,account_id,children_json,created_at_ms,expires_at_ms,last_used_at_ms) VALUES(?1,?2,?3,?4,?5,?4)')
    .bind(await sha256Hex(token),f.account,JSON.stringify([{id:f.child,name:'合成孩子'}]),readAt,readAt+60000).run();
  const request=new Request(`https://runtime.test/v2/module/app-usage?childId=${f.child}&fromMs=${start}&toMs=${start+86400000}&durationUnit=seconds`,{headers:{authorization:`RuntimeSession ${token}`}});
  expect(await(await routeV2(request,env,readAt))!.json()).toMatchObject({complete:false,totalDuration:null,availableTotalDuration:200});
  expect(await env.RUNTIME_DB.prepare('SELECT manifest_json FROM runtime_application_account_manifests_v1 WHERE id=?').bind(oldId).first()).toEqual(before);
  await seedPublished(f,user,100,2,false,{oldSchema2:true});
  expect(await rpc.applicationEvidenceRevision(f.account,f.child,date,date),'old model revision is not a current cache authority').toBe(fingerprint);
  expect((await readApplicationQuotaBuckets(env.RUNTIME_DB,f.account,f.child,bucketsQuery,undefined,now)).days[0]).toMatchObject(expected);
  await seedPublished(f,peer,10,2);
  expect((await readApplicationQuotaBuckets(env.RUNTIME_DB,f.account,f.child,bucketsQuery,undefined,now)).days[0]!.bucketsSeconds.study).toBe(10);
});
it('range keeps 600 confirmed seconds when the next day has no records; repeated reads and decreases replace',async()=>{
  const f=await fixture();await seedPublished(f,user,600);
  const read=()=>readNativeApplicationStatisticsRangeSeconds(env.RUNTIME_DB,f.account,f.child,start,start+2*86400000);
  const first=await read();
  expect(first).toMatchObject({complete:true,totalDuration:600,availableTotalDuration:600});
  expect(first.applicationUsage!.nonSpecialTotal).toBe(600);
  expect(first.days[1]).toMatchObject({complete:true,totalDuration:0,reasonCodes:[],settledThroughMs:null});
  expect(await read()).toEqual(first);
  await seedPublished(f,user,100,2);
  expect((await read()).applicationUsage!.nonSpecialTotal).toBe(100);
});
it('a sole damaged application source still fails instead of manufacturing a complete zero',async()=>{
  const f=await fixture();const id=await seedPublished(f,user,600);
  await env.RUNTIME_DB.prepare('DELETE FROM runtime_application_account_chunks_v1 WHERE manifest_id=?1').bind(id).run();
  await expect(readApplicationQuotaBuckets(env.RUNTIME_DB,f.account,f.child,bucketsQuery,undefined,now))
    .rejects.toMatchObject({code:'APPLICATION_STATISTICS_CHUNKS_MISSING'});
  const range=await readNativeApplicationStatisticsRangeSeconds(env.RUNTIME_DB,f.account,f.child,start-86400000,start+86400000);
  expect(range.days[1]).toMatchObject({complete:false,totalDuration:null,reasonCodes:['APPLICATION_STATISTICS_CHUNKS_MISSING']});
  const buckets=await readApplicationQuotaBuckets(env.RUNTIME_DB,f.account,f.child,{...bucketsQuery,fromDate:'2026-10-06'},undefined,now);
  expect(buckets.days[0]).toMatchObject({complete:true,bucketsSeconds:{study:0,composite:0,rest:0}});
  expect(buckets.days[1]).toMatchObject({complete:false,reasonCodes:['APPLICATION_STATISTICS_CHUNKS_MISSING']});
});
it('quota-only partial reading retains confirmed buckets when another source lacks classification or uses legacy units',async()=>{
  for(const missing of ['missing','legacy'] as const){
    const f=await fixture();await seedPublished(f,user,600);await seedPublished(f,peer,200,1,false,{usage:missing});
    const ordinaryBefore=await readNativeApplicationStatisticsSeconds(env.RUNTIME_DB,f.account,f.child,date);
    expect(ordinaryBefore!.applicationUsage!.nonSpecialTotal).toBe(600);
    const buckets=await readApplicationQuotaBuckets(env.RUNTIME_DB,f.account,f.child,bucketsQuery,undefined,now);
    expect(buckets.days[0]).toMatchObject({bucketsSeconds:{study:600,composite:0,rest:0},complete:false});
    expect(buckets.days[0]!.reasonCodes).toContain('APPLICATION_QUOTA_USAGE_INCOMPLETE');
    if(missing==='legacy')expect(buckets.days[0]!.reasonCodes).toContain('LEGACY_STATISTICS_UNIT');
    expect(await readNativeApplicationStatisticsSeconds(env.RUNTIME_DB,f.account,f.child,date)).toEqual(ordinaryBefore);
    expect(await readApplicationQuotaBuckets(env.RUNTIME_DB,f.account,f.child,bucketsQuery,undefined,now)).toEqual(buckets);
    await seedPublished(f,user,100,2);
    expect((await readApplicationQuotaBuckets(env.RUNTIME_DB,f.account,f.child,bucketsQuery,undefined,now)).days[0])
      .toMatchObject({bucketsSeconds:{study:100,composite:0,rest:0},complete:false});
  }
});
it('source details read exact self and preserve same-machine users and assignment versions independently',async()=>{
  const f=await fixture(),own={machineId:f.machine,localUserId:user,assignmentVersion:1};
  await seedPublished(f,user,600,1,false,{usage:'partial'});await seedPublished(f,peer,200);
  await env.RUNTIME_DB.prepare(`INSERT INTO runtime_user_assignments_v2
    (machine_id,local_user_id,assignment_version,child_id,protected,assignment_source,effective_at_ms,created_at_ms)
    VALUES(?1,?2,2,?3,1,'default',?4,?4)`).bind(f.machine,user,f.child,start+1000).run();
  await seedPublished(f,user,40,1,false,{assignmentVersion:2});
  const details=await readApplicationQuotaBucketsSources(env.RUNTIME_DB,f.account,f.child,bucketsQuery,own,now);
  expect(details.local!.days[0]).toMatchObject({bucketsSeconds:{study:600,composite:0,rest:0},complete:false});
  expect(details.local!.days[0]!.reasonCodes).toContain('NATIVE_LEGACY_SELECTION_UNAVAILABLE');
  expect(details.otherState).toBe('available');
  expect(details.other!.days[0]).toMatchObject({bucketsSeconds:{study:240,composite:0,rest:0},complete:true});
  const all=await readApplicationQuotaBuckets(env.RUNTIME_DB,f.account,f.child,bucketsQuery,undefined,now);
  expect(all.days[0]!.bucketsSeconds.study).toBe(840);
  expect(await readApplicationQuotaBucketsSources(env.RUNTIME_DB,f.account,f.child,bucketsQuery,own,now)).toEqual(details);
  await seedPublished(f,user,10,2,false,{usage:'partial'});
  const replaced=await readApplicationQuotaBucketsSources(env.RUNTIME_DB,f.account,f.child,bucketsQuery,own,now);
  expect(replaced.local!.days[0]!.bucketsSeconds.study).toBe(10);
  expect(replaced.other).toEqual(details.other);
  const foreign=await readApplicationQuotaBucketsSources(env.RUNTIME_DB,'foreign-account',f.child,bucketsQuery,own,now);
  expect(foreign.local!.days[0]).toMatchObject({complete:true,bucketsSeconds:{study:0,composite:0,rest:0}});
  expect(foreign.otherState).toBe('available');expect(foreign.other!.days[0].bucketsSeconds.study).toBe(0);
});
it('successful empty source reads are zero without a daily upload requirement',async()=>{
  const f=await fixture(),own={machineId:f.machine,localUserId:user,assignmentVersion:1};
  await seedPublished(f,user,20);
  const unknown=await readApplicationQuotaBucketsSources(env.RUNTIME_DB,f.account,f.child,bucketsQuery,own,now);
  expect(unknown.otherState).toBe('available');expect(unknown.other!.days[0]).toMatchObject({complete:true,bucketsSeconds:{study:0,composite:0,rest:0}});
  expect(unknown.local!.days[0]).toMatchObject({complete:true,bucketsSeconds:{study:20,composite:0,rest:0}});
  await env.RUNTIME_DB.prepare('DELETE FROM runtime_user_assignments_v2 WHERE machine_id=?1 AND local_user_id=?2')
    .bind(f.machine,peer).run();
  const none=await readApplicationQuotaBucketsSources(env.RUNTIME_DB,f.account,f.child,bucketsQuery,own,now);
  expect(none.otherState).toBe('available');expect(none.other).toEqual(unknown.other);expect(none.local).toEqual(unknown.local);
  const absent=await readApplicationQuotaBucketsSources(env.RUNTIME_DB,f.account,f.child,bucketsQuery,
    {...own,assignmentVersion:3},now);
  expect(absent.local!.days[0]).toMatchObject({complete:true,bucketsSeconds:{study:0,composite:0,rest:0}});
  expect(absent.other!.days[0]!.bucketsSeconds.study).toBe(20);
});
it('corrupt sources are excluded without discarding valid buckets; cross-child manifests still reject',async()=>{
  const f=await fixture();await seedPublished(f,user,600);
  const corruptId=await seedPublished(f,peer,200,1,false,{usage:'missing'});
  await env.RUNTIME_DB.prepare(`UPDATE runtime_application_account_chunks_v1
    SET rows_json=replace(rows_json,'200','201') WHERE manifest_id=?1`).bind(corruptId).run();
  const partial=await readApplicationQuotaBuckets(env.RUNTIME_DB,f.account,f.child,bucketsQuery,undefined,now);
  expect(partial.days[0]).toMatchObject({complete:false,bucketsSeconds:{study:600,composite:0,rest:0}});
  expect(partial.days[0].reasonCodes).toContain('APPLICATION_STATISTICS_HASH_MISMATCH');
  const wrong=await fixture();const id=await seedPublished(wrong,user);
  const foreign=await fixture();const foreignId=await seedPublished(foreign,user);
  const manifest=(await env.RUNTIME_DB.prepare('SELECT manifest_json,manifest_hash FROM runtime_application_account_manifests_v1 WHERE id=?1')
    .bind(foreignId).first<{manifest_json:string;manifest_hash:string}>())!;
  await env.RUNTIME_DB.prepare('UPDATE runtime_application_account_manifests_v1 SET manifest_json=?2,manifest_hash=?3 WHERE id=?1')
    .bind(id,manifest.manifest_json,manifest.manifest_hash).run();
  await expect(readApplicationQuotaBuckets(env.RUNTIME_DB,wrong.account,wrong.child,bucketsQuery,undefined,now))
    .rejects.toMatchObject({code:'APPLICATION_ACCOUNT_CHILD_SCOPE_MISMATCH'});
});
it('other availability distinguishes no source, unreported source, zero and historical assignment without changing local statistics',async()=>{
  const f=await fixture();
  const q={...bucketsQuery,scope:'other' as const},own={machineId:f.machine,localUserId:user,assignmentVersion:1};
  // 有分配但无当天统计是成功空查询，不要求先上传0秒清单。
  expect((await readApplicationQuotaBucketsWithState(env.RUNTIME_DB,f.account,f.child,q,own,now)).sourceState).toBe('available');
  await seedPublished(f,peer,0);
  const zero=await readApplicationQuotaBucketsWithState(env.RUNTIME_DB,f.account,f.child,q,own,now);
  expect(zero.sourceState).toBe('available');expect(zero.snapshot.days[0]).toMatchObject({complete:true,bucketsSeconds:{study:0,composite:0,rest:0}});
  await seedPublished(f,peer,200,2);
  const positive=await readApplicationQuotaBucketsWithState(env.RUNTIME_DB,f.account,f.child,q,own,now);
  expect(positive.sourceState).toBe('available');expect(positive.snapshot.days[0]!.bucketsSeconds.study).toBe(200);
  const empty=await fixture();
  await env.RUNTIME_DB.prepare('DELETE FROM runtime_user_assignments_v2 WHERE machine_id=?1 AND local_user_id=?2').bind(empty.machine,peer).run();
  const request=()=>new Request(`https://runtime.test/v2/machines/source-statistics?localUserId=${user}&assignmentVersion=1`,{
    method:'POST',headers:{authorization:`Bearer ${empty.token}`,'content-type':'application/json'},body:JSON.stringify(q)});
  const response=await routeV2(request(),machineEnv(empty),now);
  expect(response?.headers.get('X-Application-Quota-Source-State')).toBe('available');
  const body=await response!.json() as {days:Array<{complete:boolean;bucketsSeconds:unknown}>};
  expect(body.days[0]).toMatchObject({complete:true,bucketsSeconds:{study:0,composite:0,rest:0}});
  // 其他家庭即使同Child ID、或本家庭其他孩子的设备，均不能污染此来源范围。
  await fixture({account:crypto.randomUUID(),child:empty.child});
  await fixture({account:empty.account,child:crypto.randomUUID()});
  expect((await routeV2(request(),machineEnv(empty),now))?.headers.get('X-Application-Quota-Source-State')).toBe('available');
  // 历史分配后来改绑也仍是该期间的潜在来源；不按最新分配或停用过滤。
  await env.RUNTIME_DB.prepare(`INSERT INTO runtime_user_assignments_v2
    (machine_id,local_user_id,assignment_version,child_id,protected,assignment_source,effective_at_ms,created_at_ms)
    VALUES(?1,?2,1,?3,1,'default',?4,?4), (?1,?2,2,NULL,0,'unprotected',?5,?5)`)
    .bind(empty.machine,peer,empty.child,start-86400000,start+1800000).run();
  expect((await readApplicationQuotaBucketsWithState(env.RUNTIME_DB,empty.account,empty.child,q,
    {machineId:empty.machine,localUserId:user,assignmentVersion:1},now)).sourceState).toBe('available');
  await env.RUNTIME_DB.prepare('UPDATE runtime_user_assignments_v2 SET effective_at_ms=?3 WHERE machine_id=?1 AND local_user_id=?2 AND assignment_version=2')
    .bind(empty.machine,peer,start).run();
  expect((await readApplicationQuotaBucketsWithState(env.RUNTIME_DB,empty.account,empty.child,q,
    {machineId:empty.machine,localUserId:user,assignmentVersion:1},now)).sourceState).toBe('available');
});
it('quota buckets reuse ordinary published statistics, replace decreases and exclude exactly authenticated local source',async()=>{
  const f=await fixture();await seedPublished(f,user);await seedPublished(f,peer,200);
  const ordinary=await readNativeApplicationStatisticsSeconds(env.RUNTIME_DB,f.account,f.child,date);
  const first=await readApplicationQuotaBuckets(env.RUNTIME_DB,f.account,f.child,bucketsQuery,undefined,now);
  expect(first.days[0].bucketsSeconds.study).toBe(ordinary!.applicationUsage!.nonSpecialCategories.study);
  expect(first.days[0].bucketsSeconds.study).toBe(800);
  expect(await readApplicationQuotaBuckets(env.RUNTIME_DB,f.account,f.child,bucketsQuery,undefined,now)).toEqual(first);
  const other=await readApplicationQuotaBuckets(env.RUNTIME_DB,f.account,f.child,{...bucketsQuery,scope:'other'},
    {machineId:f.machine,localUserId:user,assignmentVersion:1},now);
  expect(other.days[0].bucketsSeconds.study).toBe(200);
  await seedPublished(f,user,10,2);
  expect((await readApplicationQuotaBuckets(env.RUNTIME_DB,f.account,f.child,bucketsQuery,undefined,now)).days[0].bucketsSeconds.study).toBe(210);
  const foreign=await readApplicationQuotaBuckets(env.RUNTIME_DB,'foreign-account',f.child,bucketsQuery,undefined,now);
  expect(foreign.days[0]).toMatchObject({complete:true,bucketsSeconds:{study:0,composite:0,rest:0}});
  expect(Object.keys(first).sort()).toEqual(['schemaVersion','durationUnit','source','childId','fromDate','toDate','readAtMs','days'].sort());
});
it('quota bucket machine route derives exclusion without cloud self copy or caller source keys',async()=>{
  const f=await fixture();await seedPublished(f,peer);
  const request=(patch={})=>new Request(`https://runtime.test/v2/machines/source-statistics?localUserId=${user}&assignmentVersion=1`,{
    method:'POST',headers:{authorization:`Bearer ${f.token}`,'content-type':'application/json'},body:JSON.stringify({...bucketsQuery,scope:'other',...patch})});
  expect(await (await routeV2(request(),machineEnv(f),now))?.json()).toMatchObject({schemaVersion:2,childId:f.child,
    days:[{bucketsSeconds:{study:600,composite:0,rest:0},complete:true}]});
  await expect(routeV2(request({ownSourceKeys:['caller']}),env,now)).rejects.toMatchObject({status:400});
  await expect(routeV2(request({childId:'foreign'}),env,now)).rejects.toMatchObject({status:400});
});
it('quota bucket web fallback and Service Binding keep authenticated child boundaries',async()=>{
  const f=await fixture({account:'rpc-boundary-account',child:'rpc-boundary-child'});
  await seedPublished(f,user);
  const call=(accountId=f.account)=>new Request('https://runtime-capability/getApplicationSourceStatistics',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({accountId,childId:f.child,query:bucketsQuery})});
  expect(await(await exports.RuntimeComputerUsageService.fetch(call())).json()).toMatchObject({schemaVersion:2,source:'application',
    days:[{bucketsSeconds:{study:600,composite:0,rest:0}}]});
  expect((await exports.RuntimeComputerUsageService.fetch(call('foreign-account'))).status).toBe(404);
  let rebind=false;
  const scoped=machineEnv(f,async request=>{
    expect(await request.json()).toEqual({accountId:f.account,childId:f.child,query:{...bucketsQuery,source:'web'}});
    if(rebind)await env.RUNTIME_DB.prepare(`INSERT INTO runtime_user_assignments_v2
      (machine_id,local_user_id,assignment_version,child_id,protected,assignment_source,effective_at_ms,created_at_ms)
      VALUES(?1,?2,2,'other-child',1,'override',?3,?3)`).bind(f.machine,user,now).run();
    return Response.json({schemaVersion:2,durationUnit:'seconds',source:'web',childId:f.child,fromDate:date,toDate:date,readAtMs:now,
      days:[{date,bucketsSeconds:{study:600,composite:0,rest:0},settledThroughMs:null,complete:true,reasonCodes:[]}]});
  });
  const request=()=>new Request(`https://runtime.test/v2/machines/source-statistics?localUserId=${user}&assignmentVersion=1`,{
    method:'POST',headers:{authorization:`Bearer ${f.token}`,'content-type':'application/json'},body:JSON.stringify({...bucketsQuery,source:'web'})});
  expect(await(await routeV2(request(),scoped,now))?.json()).toMatchObject({schemaVersion:2,source:'web'});
  rebind=true;
  await expect(routeV2(request(),scoped,now)).rejects.toMatchObject({status:409});
});
it('actual Service Binding keeps legacy aggregate and opt-in source details isolated to current trusted scope',async()=>{
  const f=await fixture({account:'rpc-account',child:'rpc-child'});
  await seedPublished(f,user,600);await seedPublished(f,peer,200);
  const call=(patch:Record<string,unknown>={})=>new Request('https://runtime-capability/getApplicationSourceStatistics',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({accountId:f.account,childId:f.child,query:bucketsQuery,...patch})});
  const aggregate={schemaVersion:2,days:[{bucketsSeconds:{study:800,composite:0,rest:0}}]};
  const legacy=await(await exports.RuntimeComputerUsageService.fetch(call())).json();
  expect(legacy).toMatchObject(aggregate);
  expect(legacy).not.toHaveProperty('snapshot');
  const noSelector=await(await exports.RuntimeComputerUsageService.fetch(call({includeSources:true}))).json();
  expect(noSelector).toMatchObject({snapshot:aggregate,applicationSources:null});
  const applicationScope={applicationSourceKey:await applicationSharedQuotaSourceKey(f.machine,user,1),assignmentVersion:1};
  const trusted=await(await exports.RuntimeComputerUsageService.fetch(call({includeSources:true,applicationScope}))).json();
  expect(trusted).toMatchObject({snapshot:aggregate,applicationSources:{
    local:{days:[{bucketsSeconds:{study:600,composite:0,rest:0}}]},
    other:{days:[{bucketsSeconds:{study:200,composite:0,rest:0}}]},otherState:'available'}});
  const foreignFamily=await fixture({account:crypto.randomUUID(),child:f.child});
  const foreignChild=await fixture({account:f.account,child:crypto.randomUUID()});
  for(const foreign of [foreignFamily,foreignChild]){
    const response=await exports.RuntimeComputerUsageService.fetch(call({includeSources:true,applicationScope:{
      applicationSourceKey:await applicationSharedQuotaSourceKey(foreign.machine,user,1),assignmentVersion:1}}));
    expect(response.status).toBe(200);expect(await response.json()).toMatchObject({snapshot:aggregate,applicationSources:null});
  }
  await env.RUNTIME_DB.prepare(`INSERT INTO runtime_user_assignments_v2
    (machine_id,local_user_id,assignment_version,child_id,protected,assignment_source,effective_at_ms,created_at_ms)
    VALUES(?1,?2,2,?3,1,'override',?4,?4)`).bind(f.machine,user,f.child,now).run();
  expect(await(await exports.RuntimeComputerUsageService.fetch(call({includeSources:true,applicationScope}))).json())
    .toMatchObject({snapshot:aggregate,applicationSources:null});
});
it('actual RPC handler discards attribution after a mid-read rebind while preserving its valid aggregate',async()=>{
  const f=await fixture({account:'empty-account',child:'empty-child'});
  await seedPublished(f,user,600);await seedPublished(f,peer,200);
  let scopeReads=0;
  const database=new Proxy(env.RUNTIME_DB,{get(target,property){
    if(property==='prepare')return(sql:string)=>{
      const statement=target.prepare(sql);
      if(!sql.includes('ORDER BY a.machine_id,a.local_user_id LIMIT 201'))return statement;
      return new Proxy(statement,{get(prepared,key){
        if(key==='bind')return(...values:unknown[])=>{
          const bound=prepared.bind(...values);
          return new Proxy(bound,{get(binding,operation){
            if(operation==='all')return async<T>()=>{
              scopeReads++;
              if(scopeReads===2)await env.RUNTIME_DB.prepare(`INSERT INTO runtime_user_assignments_v2
                (machine_id,local_user_id,assignment_version,child_id,protected,assignment_source,effective_at_ms,created_at_ms)
                VALUES(?1,?2,2,'rebound-child',1,'override',?3,?3)`).bind(f.machine,user,now).run();
              return binding.all<T>();
            };
            const value=Reflect.get(binding,operation);return typeof value==='function'?value.bind(binding):value;
          }});
        };
        const value=Reflect.get(prepared,key);return typeof value==='function'?value.bind(prepared):value;
      }});
    };
    const value=Reflect.get(target,property);return typeof value==='function'?value.bind(target):value;
  }});
  const rpc=new RuntimeComputerUsageService({} as ExecutionContext,{...env,RUNTIME_DB:database});
  const response=await rpc.fetch(new Request('https://runtime-capability/getApplicationSourceStatistics',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({accountId:f.account,childId:f.child,query:bucketsQuery,
      includeSources:true,applicationScope:{applicationSourceKey:await applicationSharedQuotaSourceKey(f.machine,user,1),assignmentVersion:1}})}));
  expect(scopeReads).toBe(2);expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({snapshot:{days:[{bucketsSeconds:{study:800,composite:0,rest:0}}]},applicationSources:null});
});
it('actual RPC handler drops a sidecar read across publication replacement but accepts the stable lower revision',async()=>{
  const f=await fixture({account:'persistent-account',child:'persistent-child'});
  await seedPublished(f,user,600);await seedPublished(f,peer,200);
  let publicationReads=0,scopeReads=0;
  const database=new Proxy(env.RUNTIME_DB,{get(target,property){
    if(property==='prepare')return(sql:string)=>{
      const statement=target.prepare(sql);
      const publication=sql.includes('FROM runtime_application_account_publications_v1 p')&&
        sql.includes('JOIN runtime_application_account_manifests_v1 snapshot ON snapshot.id=p.manifest_id');
      if(!publication&&!sql.includes('ORDER BY a.machine_id,a.local_user_id LIMIT 201'))return statement;
      return new Proxy(statement,{get(prepared,key){
        if(key==='bind')return(...values:unknown[])=>{
          const bound=prepared.bind(...values);
          return new Proxy(bound,{get(binding,operation){
            if(operation==='all')return async<T>()=>{
              // 合计物化后复用发布行。在分项首次解析范围时切换版本，验证修订护栏。
              if(publication)publicationReads++;
              else if(++scopeReads===1)await seedPublished(f,user,100,2);
              return binding.all<T>();
            };
            const value=Reflect.get(binding,operation);return typeof value==='function'?value.bind(binding):value;
          }});
        };
        const value=Reflect.get(prepared,key);return typeof value==='function'?value.bind(prepared):value;
      }});
    };
    const value=Reflect.get(target,property);return typeof value==='function'?value.bind(target):value;
  }});
  const rpc=new RuntimeComputerUsageService({} as ExecutionContext,{...env,RUNTIME_DB:database});
  const scope={applicationSourceKey:await applicationSharedQuotaSourceKey(f.machine,user,1),assignmentVersion:1};
  const call=()=>new Request('https://runtime-capability/getApplicationSourceStatistics',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({accountId:f.account,childId:f.child,
      query:bucketsQuery,includeSources:true,applicationScope:scope})});
  const raced=await rpc.fetch(call());
  expect(raced.status).toBe(200);expect(publicationReads).toBe(1);expect(scopeReads).toBeGreaterThan(0);
  expect(await raced.json()).toMatchObject({snapshot:{days:[{bucketsSeconds:{study:800,composite:0,rest:0}}]},applicationSources:null});
  const stable=await rpc.fetch(call());
  expect(stable.status).toBe(200);expect(publicationReads).toBe(2);
  expect(await stable.json()).toMatchObject({snapshot:{days:[{bucketsSeconds:{study:300,composite:0,rest:0}}]},applicationSources:{
    local:{days:[{bucketsSeconds:{study:100,composite:0,rest:0}}]},
    other:{days:[{bucketsSeconds:{study:200,composite:0,rest:0}}]},otherState:'available'}});
});
async function seedCapturedFixedPublication(f:Awaited<ReturnType<typeof fixture>>,capture:typeof fixedNativeGenerated|typeof fixedZeroNativeGenerated){
  const {manifest,chunks}=capture,id=crypto.randomUUID(),receivedAt=manifest.generatedAtMs+1000;
  expect(manifest.childId).toBe(f.child);
  await env.RUNTIME_DB.prepare(`INSERT INTO runtime_application_account_manifests_v1
    (id,machine_id,local_user_id,assignment_version,account_id,child_id,date,revision,manifest_hash,manifest_json,state,created_at_ms,received_at_ms)
    VALUES(?1,?2,?3,1,?4,?5,?6,?7,?8,?9,'received',?10,?10)`)
    .bind(id,f.machine,user,f.account,f.child,manifest.date,manifest.revision,manifest.manifestHash,JSON.stringify(manifest),receivedAt).run();
  for(const chunk of chunks)await env.RUNTIME_DB.prepare(`INSERT INTO runtime_application_account_chunks_v1
    (manifest_id,chunk_index,chunk_hash,rows_json) VALUES(?1,?2,?3,?4)`)
    .bind(id,chunk.chunkIndex,chunk.chunkHash,JSON.stringify(chunk.rows)).run();
  await env.RUNTIME_DB.prepare(`INSERT INTO runtime_application_account_publications_v1
    (machine_id,local_user_id,assignment_version,account_id,child_id,date,revision,manifest_id,source_revision,published_at_ms)
    VALUES(?1,?2,1,?3,?4,?5,?6,?7,?8,?9)`)
    .bind(f.machine,user,f.account,f.child,manifest.date,manifest.revision,id,manifest.manifestHash,receivedAt).run();
  return receivedAt;
}
it('current buckets consume captured fixed identity statistics without raw facts and preserve partial reasons',async()=>{
  const f=await fixture({account:crypto.randomUUID(),child:fixedNativeGenerated.manifest.childId});
  const receivedAt=await seedCapturedFixedPublication(f,fixedNativeGenerated);
  const capturedQuery={schemaVersion:2 as const,source:'application' as const,scope:'other' as const,
    fromDate:fixedNativeGenerated.manifest.date,toDate:fixedNativeGenerated.manifest.date};
  const own={machineId:f.machine,localUserId:peer,assignmentVersion:1};
  const result=await readApplicationQuotaBuckets(env.RUNTIME_DB,f.account,f.child,capturedQuery,own,receivedAt);
  const native=await readNativeApplicationStatisticsSeconds(env.RUNTIME_DB,f.account,f.child,capturedQuery.fromDate);
  expect(native!.rows.find(row=>row.kind==='total'&&row.hour===null)?.duration).toBe(fixedNativeGenerated.local.knownTotalSeconds);
  expect(result.days[0]).toMatchObject({bucketsSeconds:{study:0,composite:0,rest:0},complete:false,
    settledThroughMs:fixedNativeGenerated.manifest.settledThroughMs});
  expect(result.days[0].reasonCodes).toEqual(expect.arrayContaining([
    'LOCAL_IDENTITYLESS_RECORD_EXCLUDED','APPLICATION_STATISTICS_INCOMPLETE','APPLICATION_QUOTA_USAGE_INCOMPLETE']));
  expect((await env.RUNTIME_DB.prepare('SELECT COUNT(*) AS n FROM runtime_usage_segments_v2 WHERE child_id=?1').bind(f.child).first<{n:number}>())?.n).toBe(0);
});
it('captured fixed identity zero remains a complete available zero in current buckets',async()=>{
  const f=await fixture({account:crypto.randomUUID(),child:fixedZeroNativeGenerated.manifest.childId});
  const receivedAt=await seedCapturedFixedPublication(f,fixedZeroNativeGenerated);
  const result=await readApplicationQuotaBuckets(env.RUNTIME_DB,f.account,f.child,{schemaVersion:2,source:'application',scope:'other',
    fromDate:fixedZeroNativeGenerated.manifest.date,toDate:fixedZeroNativeGenerated.manifest.date},
    {machineId:f.machine,localUserId:peer,assignmentVersion:1},receivedAt);
  expect(result.days[0]).toMatchObject({bucketsSeconds:{study:0,composite:0,rest:0},complete:true,reasonCodes:[]});
});
it('current other excludes exact local source without a cloud copy and retains same machine other user',async()=>{
  const f=await fixture();await seedPublished(f,peer);
  const read=await readApplicationQuotaBuckets(env.RUNTIME_DB,f.account,f.child,{...bucketsQuery,scope:'other'},
    {machineId:f.machine,localUserId:user,assignmentVersion:1},now);
  expect(read.days[0]).toMatchObject({bucketsSeconds:{study:600,composite:0,rest:0},complete:true});
  expect((await env.RUNTIME_DB.prepare('SELECT COUNT(*) AS n FROM runtime_usage_segments_v2 WHERE child_id=?1').bind(f.child).first<{n:number}>())?.n).toBe(0);
});
it('current buckets replace decreasing revisions without duplicate growth or special application use',async()=>{
  const f=await fixture();await seedPublished(f,user);await seedPublished(f,peer,600,1,true);
  const read=()=>readApplicationQuotaBuckets(env.RUNTIME_DB,f.account,f.child,bucketsQuery,undefined,now);
  const first=await read();
  expect(first.days[0]).toMatchObject({bucketsSeconds:{study:600,composite:0,rest:0},complete:true});
  expect(await read()).toEqual(first);
  await seedPublished(f,user,100,2);
  expect((await read()).days[0]).toMatchObject({bucketsSeconds:{study:100,composite:0,rest:0}});
});
it('current missing publication contributes zero without hiding good data or crossing family scope',async()=>{
  const f=await fixture();await seedPublished(f,user);
  expect((await readApplicationQuotaBuckets(env.RUNTIME_DB,f.account,f.child,bucketsQuery,undefined,now)).days[0])
    .toMatchObject({bucketsSeconds:{study:600,composite:0,rest:0},complete:true});
  const foreign=await fixture();
  expect((await readApplicationQuotaBuckets(env.RUNTIME_DB,foreign.account,f.child,bucketsQuery,undefined,now)).days[0])
    .toMatchObject({bucketsSeconds:{study:0,composite:0,rest:0},complete:true});
});
it('machine endpoint preserves auth and precise exclusion while refusing retired schema one queries',async()=>{
  const f=await fixture();await seedPublished(f,peer);
  const request=(token:string=f.token,body:unknown={...bucketsQuery,scope:'other'},version=1)=>new Request(
    `https://runtime.test/v2/machines/source-statistics?localUserId=${user}&assignmentVersion=${version}`,
    {method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify(body)});
  expect(await(await routeV2(request(),machineEnv(f),now))?.json()).toMatchObject({schemaVersion:2,childId:f.child,
    days:[{bucketsSeconds:{study:600,composite:0,rest:0},complete:true}]});
  await expect(routeV2(request('invalid'),env,now)).rejects.toMatchObject({status:401});
  await expect(routeV2(request(f.token,{...bucketsQuery,childId:'caller'}),env,now)).rejects.toMatchObject({status:400});
  await expect(routeV2(request(f.token,{...query,scope:'other',ownSourceKeys:['foreign']}),env,now))
    .rejects.toMatchObject({status:400,code:'SOURCE_STATISTICS_INVALID'});
  await expect(routeV2(request(f.token,undefined,2),env,now)).rejects.toMatchObject({status:403});
});
it('machine rejects retired web source queries before contacting Guardian',async()=>{
  const f=await fixture();let reads=0;
  const guardian={fetch:async()=>{reads++;throw new Error('retired query must not be forwarded');}} as unknown as typeof env.GUARDIAN_COMPUTER_USAGE;
  const request=new Request(`https://runtime.test/v2/machines/source-statistics?localUserId=${user}&assignmentVersion=1`,
    {method:'POST',headers:{authorization:`Bearer ${f.token}`,'content-type':'application/json'},body:JSON.stringify({...query,source:'web'})});
  await expect(routeV2(request,{...env,GUARDIAN_COMPUTER_USAGE:guardian},now))
    .rejects.toMatchObject({status:400,code:'SOURCE_STATISTICS_INVALID'});
  expect(reads).toBe(0);
});
it('daily rest reminder checks current assignment and isolates the existing V2 payload',async()=>{
  const f=await fixture();
  const identity=await createSharedAccessPolicyIdentityV2(projectSharedAccessPolicyV2({},34,now));
  const reminder=projectDailyRestReminderV1({dailyReminderEnabled:true,firstReminderMinutes:90,repeatReminderMinutes:30},identity);
  let reads=0, malformed=false, rebind=false;
  const guardian={fetch:async(request:Request)=>{
    reads++;
    expect(new URL(request.url).pathname).toBe('/readDailyRestReminder');
    expect(await request.json()).toEqual({accountId:f.account,childId:f.child,schemaVersion:1});
    if(rebind)await env.RUNTIME_DB.prepare(`INSERT INTO runtime_user_assignments_v2
      (machine_id,local_user_id,assignment_version,child_id,protected,assignment_source,effective_at_ms,created_at_ms)
      VALUES(?1,?2,2,'other-child',1,'override',?3,?3)`).bind(f.machine,user,now).run();
    return Response.json({reminder:malformed?{...reminder,exit:true}:reminder});
  }} as typeof env.GUARDIAN_COMPUTER_USAGE;
  const read=(extra='',version=1,token:string=f.token)=>routeV2(new Request(
    `https://runtime.test/v2/machines/daily-rest-reminder?localUserId=${user}&assignmentVersion=${version}&schemaVersion=1${extra}`,
    {headers:{authorization:`Bearer ${token}`}}),{...env,GUARDIAN_COMPUTER_USAGE:guardian},now);
  await expect(read('',1,'unregistered')).rejects.toMatchObject({status:401});
  await expect(read('&childId=other')).rejects.toMatchObject({status:400});
  await expect(read('',2)).rejects.toMatchObject({status:403});
  expect(reads).toBe(0);
  const response=await read();
  expect(response?.headers.get('cache-control')).toBe('no-store');
  expect(await response?.json()).toEqual({reminder});
  malformed=true;
  await expect(read()).rejects.toMatchObject({status:503,code:'DAILY_REST_REMINDER_UNAVAILABLE'});
  malformed=false;rebind=true;
  await expect(read()).rejects.toMatchObject({status:409,code:'SHARED_ACCESS_BINDING_CHANGED'});
});
it('machine negotiates the current policy explicitly without upgrading legacy callers',async()=>{
  const f=await fixture();
  let reads=0, malformed=false, rebind=false;
  const guardian={fetch:async(request:Request)=>{
    reads++;
    expect(new URL(request.url).pathname).toBe('/readSharedAccessPolicy');
    expect(await request.json()).toEqual({accountId:f.account,childId:f.child,schemaVersion:2});
    const policy=projectSharedAccessPolicyV2({},34,now);
    if(rebind)await env.RUNTIME_DB.prepare(`INSERT INTO runtime_user_assignments_v2
      (machine_id,local_user_id,assignment_version,child_id,protected,assignment_source,effective_at_ms,created_at_ms)
      VALUES(?1,?2,2,'other-child',1,'override',?3,?3)`).bind(f.machine,user,now).run();
    return Response.json({policy:malformed?{...policy,extra:true}:policy});
  }} as typeof env.GUARDIAN_COMPUTER_USAGE;
  const request=(schema='2',version=1)=>new Request(`https://runtime.test/v2/machines/shared-access-policy?localUserId=${user}&assignmentVersion=${version}&schemaVersion=${schema}`,
    {headers:{authorization:`Bearer ${f.token}`}});
  const options={...env,GUARDIAN_COMPUTER_USAGE:guardian};
  expect(await (await routeV2(request(),options,now))?.json()).toMatchObject({policy:{schemaVersion:2,stage:'legacy',forcedUsePolicyV1:null}});
  await expect(routeV2(request('3'),options,now)).rejects.toMatchObject({status:400});
  await expect(routeV2(request('2',2),options,now)).rejects.toMatchObject({status:403});
  expect(reads).toBe(1);
  malformed=true;
  await expect(routeV2(request(),options,now)).rejects.toMatchObject({status:503,code:'SHARED_ACCESS_POLICY_UNAVAILABLE'});
  malformed=false;rebind=true;
  await expect(routeV2(request(),options,now)).rejects.toMatchObject({status:409,code:'SHARED_ACCESS_BINDING_CHANGED'});
});
it('Runtime Service Binding verifies Guardian ownership and returns only persisted application domain',async()=>{
  const f=await fixture({account:'seconds-source-account',child:'seconds-source-child'});
  await seedPublished(f,user);await seedPublished(f,peer);
  const request=(accountId=f.account)=>new Request('https://runtime-capability/getApplicationSourceStatistics',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({accountId,childId:f.child,query:bucketsQuery})});
  const response=await exports.RuntimeComputerUsageService.fetch(request());
  expect(response.status).toBe(200);expect(await response.json()).toMatchObject({source:'application',durationUnit:'seconds',childId:f.child,
    days:[{bucketsSeconds:{study:1200,composite:0,rest:0},complete:true}]});
  expect((await exports.RuntimeComputerUsageService.fetch(new Request('https://runtime-capability/getApplicationSourceStatistics',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({accountId:f.account,childId:f.child,query})}))).status).toBe(400);
  expect((await exports.RuntimeComputerUsageService.fetch(request('foreign-account'))).status).toBe(404);
  expect((await exports.RuntimeComputerUsageService.fetch(new Request('https://runtime-capability/getApplicationSourceStatistics'))).status).toBe(405);
});
import {projectSharedAccessPolicyV2,createSharedAccessPolicyIdentityV2} from '../../contracts/shared-access';
import {projectDailyRestReminderV1} from '../../contracts/daily-rest-reminder';
