// 脱敏回放。两天平移到最近已结束的周一和周二，复合段按实测总秒数、段数及小时数合成。
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createWebHistoricalRepairFixture,buildHistoricalFixturePackage} from './web-historical-repair-fixture.mjs';
const day=86400000;
const local=new Date(Date.now()+28800000);
const monday=new Date(+local-((local.getUTCDay()+4)%7+2)*day).toISOString().slice(0,10);
const tuesday=new Date(Date.parse(monday)+day).toISOString().slice(0,10);
// 夹具的本地日期固定为该周周三，上传时间仍用真实时钟，避免把已过周一排除在本周复查之外。
const clock=Date.now;
let fixture,json;
try {
  Date.now=()=>Date.parse(monday)+2*day;
  ({fixture,json}=createRequire(import.meta.url)('../unit/ledger-binding-isolation.test.js'));
} finally { Date.now=clock; }
const ms=(date,time)=>Date.parse(date+'T'+time+'+08:00');
const sim=await createWebHistoricalRepairFixture({seed:false,pairedWindows:true});
const {db,proof,dispatchDevice}=sim;
const a=fixture({privacy_consent_v1:{accepted:true,policyVersion:'2026-06-22'}},
  {windows:true,identity:'fixture-shared',version:'1.7.83.3'});
const A={device_id:proof.deviceId,profile_id:proof.profileId,device_token:'synthetic-repair-fixture-device-token'};
const events=[];
a.hook(async req=>{
  const u=new URL(req.url);
  const r=await dispatchDevice({path:u.pathname+u.search,method:req.method,headers:req.headers,
    body:req.body??undefined,credential:req.headers.Authorization?.slice(7)??null});
  if(r.status>=400 || req.body?.revision) events.push([req.body?.date,req.body?.revision,r.status,r.data.code]);
  return json(r.data,r.status);
});
const settle=async(date,time,len,domain,mode,managedTargetId)=>{
  const startMs=ms(date,time);
  assert.equal(await a.ledger.settleUsageDuration({profileId:proof.profileId,deviceId:proof.deviceId,
    timezone:'Asia/Shanghai', startMs,endMs:startMs+len,domain,mode,managedTargetId,channel:'active',
    targetClassificationAtTime:mode,quotaBucketAtTime:mode,sourceState:'ACTIVE',
    settlementReason:date===tuesday?'recovery_estimated_close':'periodic_checkpoint'}),1);
};
const read=async date=>(await dispatchDevice({path:'/device/accounts/v2/status?date='+date})).data;
const audit=async date=>db.prepare('SELECT revision,status,expected_raw_count n,actual_raw_count actual,expected_raw_hash=actual_raw_hash rawOK,expected_stats_hash=actual_stats_hash statsOK,total_seconds_delta delta FROM device_account_reconciliations_v2 WHERE date=? ORDER BY revision DESC LIMIT 1').bind(date).first();
try{
  assert.equal((await a.bind(A)).success,true);
  await db.prepare("INSERT INTO devices(id,profile_id,device_token,status,monitoring_enabled,created_at) VALUES('other',?,'second-token','bound',1,?)").bind(proof.profileId,ms(monday,'00:00:00')).run();
  const empty=await buildHistoricalFixturePackage([],tuesday,1,ms(tuesday,'02:23:13'));
  assert.equal((await sim.uploadPackage(empty)).data.publishStatus,'published');
  await settle(monday,'04:28:49',599,'shared.invalid','study');
  await settle(monday,'06:36:13',3602,'shared.invalid','study');
  await settle(monday,'06:36:16.602',341,'zero.invalid','study');
  await settle(monday,'16:13:58',90000,'managed.invalid','study','study-id');
  for(let i=0;i<11;i++){
    const time=String(10+i%5)+':'+String(10+10*Math.floor(i/5))+':00';
    await settle(monday,time,i===10?91000:100000,'mixed.invalid','composite');
  }
  await settle(tuesday,'05:39:55',319,'late.invalid','composite');
  const raw=await a.cloud.uploadUsageSegmentsV1({enabled:true});
  assert.equal(raw.failed,0,JSON.stringify(raw.errors));
  const snapshot=await a.ledger.buildUsageDateSyncSnapshot(monday);
  const legacy=await a.ledger.rebuildFrozenUsageDatePayloads(snapshot,{legacyZeroCounts:true});
  const old={...snapshot,...legacy};
  const daily=a.values.daily_usage_stats_v1[monday];
  const domain=daily.domains['shared.invalid'];
  const target=Object.values(daily.targets).find(t=>t.fallbackDomain==='shared.invalid');
  for(const item of [domain,target]){
    const row=Object.values(item.rows)[0];
    assert.equal(row.segmentsCount,1);
    row.segmentsCount++;
  }
  // D1 接受稀疏修订，模拟已有的本机序号，不伪造前十四份云端账。
  a.values.device_account_v2_state={schemaVersion:1,byDate:{[monday]:{revision:14}}};
  const published=await a.cloud.uploadDeviceAccountV2Shadow(old,{enabled:true});
  assert.equal(published.published,true,JSON.stringify(published));
  const prior=await read(monday);
  assert.equal(prior.publishedRevision,15);
  assert.equal(prior.rowCount,20);
  console.log('旧版',await audit(monday));
  assert.equal((await audit(monday)).status,'mismatch');
  // 原机周一 V1 已确认。只靠对账 mismatch 发现旧日，不依赖仍有待传队列。
  await a.ledger.markDailyStatsUploaded([monday]);
  await a.ledger.markTargetStatsUploaded([monday]);
  await a.ledger.markHourlyStatsUploaded(snapshot.hourKeys);
  await a.ledger.markHourlyTargetStatsUploaded(snapshot.hourKeys);
  a.values.usage_stats_history_synced_through_date_v1=monday;
  const saved=(await a.ledger.buildUsageDateSyncSnapshot(monday)).segmentPayloads.map(x=>x.contentHash);
  const pkg=await a.cloud.buildUsageDateUploadPackage(monday);
  assert.equal(pkg.deviceAccountSnapshot?.zeroCountsRepaired,true);
  for(let round=0;round<2;round++){
    const sync=await a.cloud.syncUsageStatsByDateWatermarkV1({enabled:true});
    console.log('同步',round,sync.errors,events);
    assert.equal(sync.errors.length,0);
    assert.equal(sync.history.dates.includes(monday),round===0);
    assert.equal(sync.history.dates.includes(tuesday),round===0);
    assert.ok(sync.history.waterlineAfter>=tuesday);
    for(const [date,n,seconds] of [[monday,15,1184],[tuesday,1,0]]){
      const h=await read(date);
      const check=await audit(date);
      console.log(date,check);
      const revision=date===monday?16:2;
      assert.equal(h.publishedRevision,revision);
      assert.equal(h.rawFactCount,n);
      if(date===monday){
        assert.equal(h.rawFactHash,prior.rawFactHash);
        assert.notEqual(h.statsHash,prior.statsHash);
      }else assert.equal(h.rowCount,0);
      assert.deepEqual(check,{revision,status:'matched',n,actual:n,rawOK:1,statsOK:1,delta:0});
      const projected=(await dispatchDevice({path:'/__fixture/plan-web',method:'POST',body:{manifestId:h.publishedManifestId}})).data;
      assert.equal(projected?.length,n);
      const sum=bucket=>projected.reduce((s,r)=>s+(r.quotaBucket===bucket?r.seconds:0),0);
      assert.deepEqual(['study','composite','rest'].map(sum),date===monday?[93,1091,0]:[0,0,0]);
      const integrity=(await dispatchDevice({path:'/device/stats-integrity/v1?date='+date})).data;
      assert.equal(integrity.complete,true);
      for(const name of ['usageSegments','dailyStats','targetStats','hourlyStats','hourlyTargetStats']){
        assert.equal(integrity[name].seconds,seconds);
        if(date===tuesday)assert.equal(integrity[name].count,name==='usageSegments'?1:0);
      }
    }
    for(const credential of [A.device_token,'second-token']){
      const week=(await dispatchDevice({path:'/device/accounts/v2/snapshot?weekStart='+monday,credential})).data;
      assert.equal(week.profileTotal.totalSeconds,1184);
    }
    a.advance(300001);
  }
  assert.equal(events.filter(e=>e[2]===409).length,1);
  assert.equal(events.filter(e=>e[0]===tuesday && e[1]===2).length,1);
  assert.equal((await db.prepare("SELECT COUNT(*) n FROM usage_segments_v1 WHERE device_id='other'").first()).n,0);
  assert.deepEqual((await a.ledger.buildUsageDateSyncSnapshot(monday)).segmentPayloads.map(x=>x.contentHash),saved);
  console.log('双端周合计 1184 秒，另机原段 0，无重复升版');
}finally{await sim.close();}
