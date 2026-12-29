// 只连接内存中的 Guardian 和临时 D1。两个 Chrome 客户端的存储与身份分别模拟。
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createWebHistoricalRepairFixture,buildHistoricalFixturePackage} from './web-historical-repair-fixture.mjs';
const require=createRequire(import.meta.url);
const {fixture,json}=require('../unit/ledger-binding-isolation.test.js');
const {renderStatus}=require('../unit/device-recovery.test.js');
const DAY=86400000;
const today=new Date(Date.now()+28800000).toISOString().slice(0,10);
const previous=new Date(Date.parse(today)-DAY).toISOString().slice(0,10);
const weekOf=date=>new Date(Date.parse(date)-(new Date(date).getUTCDay()+6)%7*DAY).toISOString().slice(0,10);
const sim=await createWebHistoricalRepairFixture({seed:false,pairedWindows:true});
const {db,proof,dispatchDevice}=sim;
const identity={platform:'windows',browser:'chrome',chromeIdentityId:'fixture-shared',extensionVersion:'1.7.83.1'};
const A={device_id:proof.deviceId,profile_id:proof.profileId,device_token:'synthetic-repair-fixture-device-token'};
const parent='/profiles/'+proof.profileId+'/device-recovery-requests/v1';
const post=(path,body,credential)=>dispatchDevice({path:'/device/'+path,body,credential,method:'POST'});
const tick=async credential=>(await post('heartbeat',{},credential)).status;
const events=[];
function client(version,initial={privacy_consent_v1:{accepted:true,policyVersion:'2026-06-22'}}){
  const extensionRoot=version==='1.7.83.1'? process.env.PAIR_SECOND_EXTENSION_ROOT : process.env.PAIR_EXTENSION_ROOT;
  const f=fixture(initial,{windows:true,identity:identity.chromeIdentityId,version,extensionRoot});
  f.hook(async req=>{
    const u=new URL(req.url);
    const r=await dispatchDevice({path:u.pathname+u.search,method:req.method,headers:req.headers,
      body:req.body??undefined,credential:req.headers.Authorization?.slice(7)??null});
    events.push({version,path:u.pathname.split('/manifests/')[0],date:req.body?.date,
      revision:req.body?.revision,status:r.status,code:r.data.code});
    return json(r.data,r.status);
  });
  return f;
}
const history=async()=> (await dispatchDevice({path:parent,credential:null})).data.recoveryRequests;
const decide=(id,action,deviceId)=>dispatchDevice({path:parent+'/'+id,method:'PATCH',credential:null,
  body:{action,deviceId,confirmedDeviceId:deviceId}});
const stats=async (credential,day)=>(await dispatchDevice({path:'/device/accounts/v2/status?date='+day+'&includeRawFacts=1',credential})).data;
const assertQueue=async(f,n)=>assert.equal((await f.ledger.getPendingUsageSegments()).pendingCount,n);
try{
  assert.equal((await post('identity-link',identity,A.device_token)).data.identityLinked,true);
  const fresh=await post('recover/bootstrap',identity,null);
  assert.equal(fresh.status,202);
  assert.equal(fresh.data.device_token,undefined);
  assert.equal(await tick(A.device_token),200);
  assert.equal((await decide(fresh.data.recoveryRequestId,'ignore')).status,200);
  const b=client('1.7.83.1');
  await b.cloud.sendHeartbeat();
  const initial=(await history()).filter(r=>r.status==='pending');
  assert.equal(initial.length,1);
  assert.equal(initial[0].targetLocked,false);
  assert.ok(!b.values.cloud_device_token);
  assert.equal((await decide(initial[0].id,'create_new')).status,200);
  b.advance(300001);
  await b.cloud.sendHeartbeat();
  const B={device_id:b.values.cloud_device_id,profile_id:b.values.cloud_profile_id,device_token:b.values.cloud_device_token};
  assert.ok(B.device_id && B.device_id!==A.device_id && B.device_token && B.device_token!==A.device_token);
  assert.equal(B.profile_id,A.profile_id);
  assert.equal(await tick(A.device_token),200);
  assert.equal(await tick(B.device_token),200);
  console.log('首次同身份配对为新设备，双方独立心跳 200');
  const offset=Date.now()-Date.parse(previous+'T19:00:00+08:00');
  let a=client('1.7.83.2');
  a.advance(-offset);
  assert.equal((await a.bind(A)).success,true);
  // 只在建模阶段设置现场前置条件，后续完全走实际请求。
  const empty=await buildHistoricalFixturePackage([],previous,1,Date.now()-offset-60000);
  assert.equal((await sim.uploadPackage(empty)).data.publishStatus,'published');
  await db.prepare('UPDATE devices SET device_token=? WHERE id=?').bind('fixture-previous-issuer',A.device_id).run();
  await a.settle(A,offset);
  await assertQueue(a,1);
  await a.cloud.uploadUsageSegmentsV1({enabled:true});
  assert.equal(events.at(-1).status,401);
  a.advance(offset);
  await a.settle(A,30000);
  await assertQueue(a,2);
  const raw=structuredClone(a.values.usage_segments_v1);
  await a.cloud.sendHeartbeat();
  assert.equal((await history()).filter(r=>r.status==='pending').length,0);
  a=client('1.7.83.2',structuredClone(a.values));
  a.advance(300001);
  await a.cloud.sendHeartbeat();
  const requests=(await history()).filter(r=>r.status==='pending');
  console.log('401 后重启',events.slice(-4),requests.length);
  assert.equal(requests.length,1);
  assert.match(await renderStatus(a.values),/等待家长确认/);
  const request=requests[0];
  assert.equal(request.targetLocked,true);
  assert.deepEqual(request.candidates.map(x=>x.id),[A.device_id]);
  assert.equal((await decide(request.id,'approve',B.device_id)).status,409);
  assert.equal((await decide(request.id,'create_new')).status,409);
  assert.equal(await tick(B.device_token),200);
  assert.equal((await decide(request.id,'approve',A.device_id)).status,200);
  assert.equal(await tick('fixture-previous-issuer'),200);
  assert.equal(a.values.cloud_device_token,A.device_token);
  assert.deepEqual(structuredClone(a.values.usage_segments_v1),raw);
  let followups=0;
  a.advance(300001);
  await a.cloud.sendHeartbeat(async()=>{followups++});
  assert.equal(followups,1);
  assert.equal(a.values.cloud_device_id,A.device_id);
  assert.equal(a.values.cloud_profile_id,A.profile_id);
  assert.equal(a.values.cloud_device_recovery_state_v1.status,'recovered');
  assert.equal(await tick('fixture-previous-issuer'),401);
  assert.equal(await tick(B.device_token),200);
  assert.equal(await tick(a.values.cloud_device_token),200);
  assert.equal(Object.keys(a.values.ledger_binding_archives_v1||{}).length,0);
  assert.match(await renderStatus(a.values),/恢复后心跳已通过/);
  assert.equal(events.filter(e=>e.path==='/device/recover/targeted').length,1);
  assert.equal(events.filter(e=>e.path==='/device/recover/bootstrap'&&e.version==='1.7.83.2').length,0);
  await b.settle(B,10000);
  await b.cloud.syncUsageStatsByDateWatermarkV1({enabled:true});
  await assertQueue(b,0);
  const headB=await stats(B.device_token,today);
  assert.equal(headB.rawFactCount,1);
  assert.equal(headB.publishedRevision,1);
  let first;
  for(let round=1;round<=3;round++){
    a.advance(300001);
    const result=await a.cloud.syncUsageStatsByDateWatermarkV1({enabled:true});
    assert.equal(result.errors?.length||0,0);
    const token=a.values.cloud_device_token;
    const heads=await Promise.all([previous,today].map(day=>stats(token,day)));
    console.log('轮次',round,'日版本',heads.map(h=>h.publishedRevision),'错误',result.errors?.map(e=>String(e).slice(0,80)));
    await assertQueue(a,0);
    for(const [index,day] of [previous,today].entries()){
      const head=heads[index];
      assert.equal(head.revision,index===0?2:1);
      assert.equal(head.rawFactCount,1);
      assert.equal(head.publishedManifestId,head.manifestId);
      assert.equal(head.currentRawFactHash,undefined);
      const rawDay=await db.prepare('SELECT count(*) n, sum(duration_seconds) s FROM usage_segments_v1 WHERE device_id=? AND date=?').bind(A.device_id,day).first();
      assert.deepEqual(rawDay,{n:1,s:5});
      const check=(await dispatchDevice({path:'/device/stats-integrity/v1?date='+day,credential:token})).data;
      for(const name of ['usageSegments','dailyStats','targetStats','hourlyStats','hourlyTargetStats']){
        assert.equal(check[name].seconds,5);
        assert.equal(check[name].count,1);
      }
      assert.equal(check.complete,true);
    }
    const weeks=[];
    for(const week of new Set([weekOf(previous),weekOf(today)])){
      const snap=async credential=>(await dispatchDevice({path:'/device/accounts/v2/snapshot?weekStart='+week,credential})).data;
      const [x,y]=await Promise.all([snap(token),snap(B.device_token)]);
      const expected=(week===weekOf(previous)?5:0)+(week===weekOf(today)?10:0);
      assert.equal(x.profileTotal.totalSeconds,expected);
      assert.deepEqual(x.profileTotal,y.profileTotal);
      const w=await db.prepare('SELECT generation,device_version_vector_json v FROM profile_account_week_generations_v2 WHERE week_start=? ORDER BY generation DESC LIMIT 1').bind(week).first();
      const vector=JSON.parse(w.v);
      const expectedRows=[[A,previous,2],[A,today,1],[B,today,1]].filter(([,date])=>weekOf(date)===week);
      assert.equal(vector.length,expectedRows.length);
      for(const [who,date,rev] of expectedRows) assert.ok(vector.some(v=>v.deviceId===who.device_id&&v.date===date&&v.revision===rev));
      weeks.push([week,w.generation,expected]);
    }
    if(!first)first=weeks;
    assert.deepEqual(weeks,first);
    assert.deepEqual(await stats(B.device_token,today),headB);
    console.log('双端周版本与合计秒',weeks);
  }
  assert.equal(events.filter(e=>e.code==='DEVICE_ACCOUNT_REVISION_CONFLICT').length,1);
  assert.equal(events.filter(e=>e.path==='/device/accounts/v2/manifests'&&e.revision===2).length,1);
  assert.equal(await tick(B.device_token),200);
  console.log('PASS 双机同身份、自然心跳定向恢复、跨日原段、空日纠正、日周版本与三次幂等');
}finally{await sim.close()}
