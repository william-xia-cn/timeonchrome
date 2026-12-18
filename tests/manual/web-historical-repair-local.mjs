import assert from 'node:assert/strict';
import { createWebHistoricalRepairFixture,buildHistoricalFixturePackage } from './web-historical-repair-fixture.mjs';

const f=await createWebHistoricalRepairFixture();
const {db,date,week,now,r80,proof,late}=f;
const {profileId,deviceId}=proof;
const all=async(name)=>db.prepare('SELECT * FROM '+name+' ORDER BY 1,2').all().then(r=>r.results);
const count=async(name)=>db.prepare('SELECT count(*) AS n FROM '+name).first('n');
const head=async()=>db.prepare(`SELECT revision FROM device_account_heads_v2 WHERE profile_id=? AND device_id=? AND date=?`)
  .bind(profileId,deviceId,date).first('revision');
const generation=async()=>db.prepare('SELECT generation FROM profile_account_week_heads_v2 WHERE profile_id=? AND week_start=?')
  .bind(profileId,week).first('generation');
const history=async()=>[
  await all('profiles'),await all('usage_segments_v1'),await all('usage_segment_corrections_v1'),
  await db.prepare('SELECT * FROM device_account_manifests_v2 WHERE date=? AND revision=80').bind(date).first(),
  await db.prepare(`SELECT c.* FROM device_account_chunks_v2 c JOIN device_account_manifests_v2 m ON m.id=c.manifest_id
    WHERE m.date=? AND m.revision=80 ORDER BY c.chunk_index`).bind(date).all().then(r=>r.results),
];
const weekState=async()=>{
  const r=await f.readWeek();
  assert.equal(r.status,200,JSON.stringify(r.data));
  const entries=r.data.deviceAccounts;
  assert(Array.isArray(entries));
  const rest=row=>row.quotaProjection.byQuotaBucket.find(bucket=>bucket.quotaBucket==='rest')?.durationSeconds??0;
  return {refs:entries.filter(row=>row.deviceId===deviceId&&row.date===date)
    .map(row=>[row.revision,row.quotaProjection.activeSeconds,rest(row)]),
    other:entries.filter(row=>row.date!==date).map(row=>[row.date,row.revision,rest(row)]),
    total:entries.reduce((n,row)=>n+rest(row),0)};
};
const deny=async(overrides={},code)=>{
  const r=await f.applyRepair(overrides);
  assert.equal(r.status,409,JSON.stringify(r.data));
  if(code)assert.match(r.data.code,code);
  assert.equal(await head(),80);
  assert.equal(await count('device_account_history_repairs_v2'),0);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM device_account_manifests_v2 WHERE date=? AND revision>80').bind(date).first('n'),0);
};

try {
  // 保留同周已有更正。选另一日同休息桶更正，用于确认读视图仍消费既有事实。
  const neighbor=await db.prepare("SELECT * FROM usage_segments_v1 WHERE id='neighbor'").first();
  await db.prepare('INSERT INTO usage_accounting_correction_batches_v1 VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .bind('existing-batch',profileId,deviceId,week,neighbor.domain,1,375,'fixture-existing',null,proof.accountId,now-1).run();
  await db.prepare(`INSERT INTO usage_segment_corrections_v1
    (id,batch_id,segment_id,profile_id,device_id,date,domain,start_ms,end_ms,duration_seconds,channel,
      original_mode,original_target_classification,original_quota_bucket,effective_mode,effective_target_classification,
      effective_quota_bucket,reason_code,approved_by_account_id,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind('existing-correction','existing-batch',neighbor.id,profileId,deviceId,week,neighbor.domain,
      neighbor.start_ms,neighbor.end_ms,375,'active','rest','restricted','rest','rest','blocked','rest',
      'fixture-existing',proof.accountId,now-1).run();
  const before=await weekState(), beforeGen=await generation(), original=await history();
  assert.deepEqual(before,{refs:[[80,19967,12511]],other:[[week,7,375]],total:12886});
  await deny({accountId:'other-account'},/SCOPE_CHANGED/);
  await deny({deviceId:'other-device'},/SCOPE_CHANGED/);
  const created=await db.prepare('SELECT created_at FROM devices WHERE id=?').bind(deviceId).first('created_at');
  await db.prepare('UPDATE devices SET created_at=? WHERE id=?').bind(now,deviceId).run();
  await deny({},/SCOPE_CHANGED/);
  await db.prepare('UPDATE devices SET created_at=? WHERE id=?').bind(created,deviceId).run();
  await deny({priorManifestHash:'0'.repeat(64)},/SCOPE_CHANGED/);
  await deny({rawFactHash:'0'.repeat(64)},/FROZEN_MISMATCH/);
  await db.prepare('DELETE FROM usage_segments_v1 WHERE id=?').bind(late[0].id).run();
  await deny({},/INSUFFICIENT_EVIDENCE/);
  await f.addFacts([late[0]]);
  assert.deepEqual(await history(),original);

  // 原段在最终事务内发生变化时，围栏前置条件使修复清单和所有派生写一起回滚。
  await db.prepare(`CREATE TRIGGER fixture_mutates_raw_during_repair AFTER INSERT ON device_account_chunks_v2
    WHEN EXISTS(SELECT 1 FROM device_account_manifests_v2 m WHERE m.id=NEW.manifest_id AND m.date='2026-12-15' AND m.revision=81)
    BEGIN UPDATE usage_segments_v1 SET updated_at=updated_at+1 WHERE id='late-0'; END`).run();
  await deny();
  await db.prepare('DROP TRIGGER fixture_mutates_raw_during_repair').run();
  await db.prepare(`CREATE TRIGGER fixture_recovers_binding_during_repair AFTER INSERT ON device_account_chunks_v2
    WHEN EXISTS(SELECT 1 FROM device_account_manifests_v2 m WHERE m.id=NEW.manifest_id AND m.date='2026-12-15' AND m.revision=81)
    BEGIN UPDATE devices SET last_recovered_at=1797558373000 WHERE id='repair-fixture-device'; END`).run();
  await deny();
  await db.prepare('DROP TRIGGER fixture_recovers_binding_during_repair').run();
  assert.equal(await db.prepare('SELECT last_recovered_at FROM devices WHERE id=?').bind(deviceId).first('last_recovered_at'),null);
  assert.equal(await generation(),beforeGen);
  assert.deepEqual(await history(),original);

  const results=await Promise.all([f.applyRepair(),f.applyRepair()]);
  assert.deepEqual(results.map(r=>r.status),[200,200],JSON.stringify(results));
  assert.deepEqual(results.map(r=>r.data.idempotent).sort(),[false,true]);
  assert.equal(await head(),81);
  assert.equal(await generation(),beforeGen+1);
  assert.equal(await count('device_account_history_repairs_v2'),1);
  assert.deepEqual(await weekState(),{refs:[[81,21743,14287]],other:[[week,7,375]],total:14662});
  assert.deepEqual(await history(),original);
  const {data:repairedWeek}=await f.readWeek();
  const scopedDay=repairedWeek.deviceAccounts.find(row=>row.date===date&&row.deviceId===deviceId);
  const quota=Object.fromEntries(scopedDay.quotaProjection.byQuotaBucket.map(row=>[row.quotaBucket,row.durationSeconds]));
  assert.equal(quota.study,6553);
  assert.equal(quota.composite,903);

  const otherProof=await f.applyRepair({cutoffMs:proof.cutoffMs+1000});
  assert.equal(otherProof.status,409);
  assert.match(otherProof.data.code,/REPAIR_CONFLICT/);

  // 按现有协议送 r80 原包、同修订异哈希包及更高修订的缺段包。
  const priorAgain=await f.uploadPackage(r80);
  assert.equal(priorAgain.data.publishedRevision,81);
  const collision=await f.uploadPackage(await buildHistoricalFixturePackage(f.prefix,date,81,proof.cutoffMs+1));
  assert.equal(collision.status,409);
  assert.equal(collision.data.code,'DEVICE_ACCOUNT_REVISION_CONFLICT');
  const lateOld=await f.uploadPackage(await buildHistoricalFixturePackage(f.prefix,date,82,proof.cutoffMs+1));
  assert.equal(lateOld.data.publishStatus,'received_not_published',JSON.stringify(lateOld));
  assert.match(lateOld.data.publishError,/DEVICE_ACCOUNT_HISTORICAL_REPAIR_FROZEN/);
  assert.equal(await generation(),beforeGen+1);
  assert.deepEqual(await weekState(),{refs:[[81,21743,14287]],other:[[week,7,375]],total:14662});
  assert.deepEqual(await history(),original);

  // 同一设备次日的正常上传继续走既有路径。
  const day2='2026-12-16',t0=Date.parse(day2+'T00:00:00+08:00'),start=t0+3600000,end=start+51000;
  const second={...f.prefix.at(-1),id:'unrelated-next-day',date:day2,dayStartMs:t0,dayEndMs:t0+86400000-1,
    startMs:start,endMs:end,durationSeconds:51,createdAt:end,uploadedAt:end};
  await f.addFacts([second]);
  const following=await f.uploadPackage(await buildHistoricalFixturePackage([second],day2,1,end+1000));
  assert.equal(following.data.publishStatus,'published',JSON.stringify(following));
  assert.deepEqual(await weekState(),{refs:[[81,21743,14287]],other:[[week,7,375],[day2,1,51]],total:14713});
  console.log('PASS web historical r80 repair: real Guardian/D1, r81 once (+1776), scoped evidence, atomic rollback, original facts and corrections, replay, stale and next-day uploads');
} finally {await f.close();}
