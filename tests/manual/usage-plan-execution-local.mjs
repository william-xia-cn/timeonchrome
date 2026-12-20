import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createJointFixture, exportJointFixtures } from './usage-plan-execution-fixture.mjs';

const contract='usage-plan-execution-v1';
const topKeys=['balance','bindingId','childId','days','digest','fallback','policyVersion','revision','schemaVersion','usageRevision','weekStart'];
const balanceKeys=['compositeRemainingSeconds','confirmed','date','dayRemainingSeconds','usedRestSeconds','weekRemainingSeconds','weekUsedRestSeconds'];
const dayKeys=['composite','compositeSeconds','rest','restSeconds','weekRestSeconds'];
function canonical(value) {
  if (Array.isArray(value)) return '['+value.map(canonical).join(',')+']';
  if (value && typeof value==='object') return '{'+Object.keys(value).sort()
    .map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
  return JSON.stringify(value);
}
function assertWire(plan) {
  assert.deepEqual(Object.keys(plan).sort(),topKeys);
  assert.deepEqual(Object.keys(plan.balance).sort(),balanceKeys);
  assert.equal(plan.schemaVersion,1);
  assert.equal(plan.childId,'child');
  assert.equal(plan.bindingId,'binding-1');
  assert.equal(plan.policyVersion,1);
  assert.equal(plan.days.length,14);
  assert.equal(plan.fallback.length,7);
  for(const source of [plan.days,plan.fallback])
    for(const day of source) assert.deepEqual(Object.keys(day).sort(),dayKeys);
  const {digest,...signed}=plan;
  assert.equal(digest,createHash('sha256').update(canonical(signed),'utf8').digest('hex'));
}

const joint=await createJointFixture();
try {
  const {request,db,cursor,date,executionPath,setUsage,setClock,parentCall}=joint.fixture;
  const post=(basis,intent)=>request({method:'POST',body:{expected:basis,intent}});
  const query=(basis)=>executionPath+'&'+new URLSearchParams(basis).toString();
  const tables=['profiles','devices','usage_segments_v1','effective_web_client_v1','device_access_audit_v1'];
  const unchanged=async()=>Promise.all(tables.map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY 1').all()
    .then(rows=>rows.results)));
  const baseline=await unchanged();
  assert.equal((await request({overrides:{USAGE_PLAN_EXECUTION_ENABLED:'false'}})).status,404);
  assert.equal((await request({authorization:null})).status,401);
  assert.equal((await request({authorization:'Bearer non-owner-fixture'})).status,401);
  assert.equal((await request({path:'/device/usage-plan-execution/v1?contract=legacy'})).status,400);
  assert.equal((await request({method:'PUT',body:{config:{}}})).status,405);
  const before=await joint.read();
  assertWire(before);
  assert.equal(before.weekStart,'2026-12-14');
  assert.deepEqual(before.days[3],{composite:[[480,720]],rest:[[840,1200]],
    compositeSeconds:3600,restSeconds:7200,weekRestSeconds:36000});
  assert.deepEqual(before.fallback[3],before.days[3]);
  assert.equal(before.balance.compositeRemainingSeconds,1800);
  assert.equal((await request({path:query(cursor(before))})).cacheControl,'no-store');
  for(const [patch,code] of [
    [{childId:'foreign'},'PLAN_SCOPE_CHANGED'],[{bindingId:'different'},'PLAN_SCOPE_CHANGED'],
    [{revision:before.revision+1},'PLAN_VERSION_ROLLBACK'],[{usageRevision:before.usageRevision+1},'PLAN_VERSION_ROLLBACK'],
    [{digest:'c'.repeat(64)},'PLAN_DIGEST_CONFLICT'],
  ]) assert.equal((await request({path:query({...cursor(before),...patch})})).data.code,code);
  assert.equal((await post(cursor(before),{kind:'budget',date,category:'rest',standardSeconds:10801,link:false})).data.code,
    'BUDGET_NOT_AUTHORIZED');
  assert.equal((await post(cursor(before),{kind:'budget',date:'2026-12-16',category:'rest',standardSeconds:9000,link:false})).data.code,
    'PAST_DATE');
  assert.equal((await post(cursor(before),{kind:'budget',date,category:'rest',standardSeconds:6599,link:false})).data.code,
    'PLAN_WEEK_ADJUSTMENT_REQUIRED');
  assert.equal((await post(cursor(before),{kind:'budget',date,category:'rest',standardSeconds:9000,link:false,usage:0})).data.code,
    'PLAN_INTENT_INVALID');
  assert.equal((await post(cursor(before),{kind:'actual-week',weekRest:12})).data.code,'PLAN_INTENT_INVALID');
  assert.equal((await post(cursor(before),{kind:'insert-routine',date,routine:{id:'child-slot',name:'child',icon:'clock',
    color:'#444444',open:['composite'],start:600,end:630}})).data.code,'PLAN_WEEK_ADJUSTMENT_REQUIRED');

  const intent={kind:'budget',date,category:'rest',standardSeconds:9000,link:false};
  assert.equal((await post(cursor(before),intent)).data.blockers[0].code,'BUDGET_ALREADY_CONSUMED');
  setUsage({used:180});
  const editable=await joint.read();
  const outcomes=await Promise.all([post(cursor(editable),intent),post(cursor(editable),intent)]);
  assert.deepEqual(outcomes.map(row=>row.status).sort(),[200,409]);
  const after=outcomes.find(row=>row.status===200).data;
  assertWire(after);
  assert.equal(after.balance.dayRemainingSeconds,8820);
  assert.equal(after.days[3].restSeconds,9000);
  assert.equal(after.fallback[3].restSeconds,7200);
  assert.deepEqual(after,await joint.read());
  assert.equal((await post(cursor(editable),intent)).data.code,'PLAN_PREVIEW_CHANGED');
  assert.deepEqual((await post(cursor(after),intent)).data,after);
  assert.equal((await post({...cursor(after),revision:before.revision},intent)).data.code,'PLAN_PREVIEW_CHANGED');
  const later=await joint.consume();
  assertWire(later);
  assert.equal(later.revision,after.revision);
  assert(later.usageRevision>after.usageRevision);
  assert.equal(later.balance.dayRemainingSeconds,600);
  assert.equal(later.balance.usedRestSeconds,8400);
  assert.equal((await request({path:query(cursor(after))})).data.digest,later.digest);

  const positiveOverrunLimit=300;
  const weekBudget=later.days[3].weekRestSeconds;
  for (const [sequence,weekUsed] of [[3,weekBudget],[4,weekBudget+positiveOverrunLimit-1],[5,weekBudget+positiveOverrunLimit]]) {
    setUsage({sequence,priorWeekRestSeconds:weekUsed-later.balance.usedRestSeconds});
    const read=await joint.read();
    assertWire(read);
    assert.equal(read.balance.weekRemainingSeconds,0);
    assert.equal(read.balance.weekUsedRestSeconds,weekUsed);
    assert.equal(read.balance.usedRestSeconds,later.balance.usedRestSeconds);
    assert.equal(read.balance.weekUsedRestSeconds>=weekBudget+positiveOverrunLimit,sequence===5);
    assert.equal(read.usageRevision,later.usageRevision+sequence-2);
    assert.equal(read.revision,later.revision);
  }

  setUsage({sequence:6,incompleteWeek:true,compositeUsed:3600});
  const missingWeek=await joint.read();
  assertWire(missingWeek);
  assert.equal(missingWeek.balance.confirmed,true);
  assert.equal(missingWeek.balance.compositeRemainingSeconds,0);
  assert.equal(missingWeek.balance.weekRemainingSeconds,null);
  assert.equal(missingWeek.balance.weekUsedRestSeconds,null);
  assert.equal(missingWeek.balance.usedRestSeconds,8400);
  assert.equal(missingWeek.days[3].weekRestSeconds,36000);
  assert.equal(missingWeek.balance.dayRemainingSeconds,600);
  assert.deepEqual(await unchanged(),baseline);
  setUsage({sequence:7,incomplete:true});
  const missingDay=await joint.read();
  assertWire(missingDay);
  assert.deepEqual(missingDay.balance,{date,confirmed:false,compositeRemainingSeconds:null,
    dayRemainingSeconds:null,weekRemainingSeconds:null,usedRestSeconds:null,weekUsedRestSeconds:null});
  assert.equal((await post(cursor(missingDay),{...intent,standardSeconds:8700})).data.code,'PLAN_INTENT_BLOCKED');
  assert.equal((await request({overrides:{USAGE_PLAN_EVIDENCE:undefined}})).data.code,'PLAN_EVIDENCE_UNAVAILABLE');

  setUsage({sequence:8,incomplete:false,incompleteWeek:false,priorWeekRestSeconds:0});
  const preSchedule=await parentCall();
  const template=structuredClone(preSchedule.routineTemplate);
  for(const row of template.days[4].routines) row.open=row.open.filter(type=>type!=='rest');
  const scheduled={expectedRevision:preSchedule.revision,operations:[
    {type:'routine-template',start:'2026-12-18',template},
  ]};
  const schedPreview=await parentCall({method:'POST',body:scheduled});
  await parentCall({method:'PUT',body:{...scheduled,proof:schedPreview.proof}});
  const beforeMidnight=await joint.read();
  assert.deepEqual(beforeMidnight.days[4].rest,[[1439,1440]]);
  assert.deepEqual(beforeMidnight.fallback[4].rest,[[840,1200]]);
  const storedRevision=await db.prepare('SELECT revision FROM usage_plan_templates_v1').first('revision');
  setClock('2026-12-18T00:01:00+08:00');
  const midnight=await joint.read();
  assertWire(midnight);
  assert.equal(midnight.balance.date,'2026-12-18');
  assert.equal(midnight.balance.usedRestSeconds,0);
  assert.equal(midnight.balance.weekUsedRestSeconds,0);
  assert.equal(midnight.balance.dayRemainingSeconds,7200);
  assert(midnight.usageRevision>missingDay.usageRevision);
  assert.deepEqual(midnight.fallback[4].rest,[[1439,1440]]);
  assert(midnight.revision>beforeMidnight.revision);
  assert.equal(await db.prepare('SELECT revision FROM usage_plan_templates_v1').first('revision'),storedRevision);
  assert.equal((await request({path:query(cursor(beforeMidnight))})).data.digest,midnight.digest);
  setClock('2026-12-21T00:01:00+08:00');
  assert.equal((await request()).data.code,'PLAN_NOT_READY');
  const parent=await parentCall();
  const ensure={expectedRevision:parent.revision,operations:[{type:'ensure'}]};
  const prepared=await parentCall({method:'POST',body:ensure});
  await parentCall({method:'PUT',body:{...ensure,proof:prepared.proof}});
  const crossed=await joint.read();
  assertWire(crossed);
  assert.equal(crossed.weekStart,'2026-12-21');
  assert.equal(crossed.days[3].restSeconds,7200);
  assert(crossed.revision>midnight.revision && crossed.usageRevision>midnight.usageRevision);

  const wk=(await parentCall()).revision;
  const weekly={expectedRevision:wk,operations:[{type:'actual-week',weekStart:crossed.weekStart,weekRest:null}]};
  const preview=await parentCall({method:'POST',body:weekly});
  await parentCall({method:'PUT',body:{...weekly,proof:preview.proof}});
  const unlimited=await joint.read();
  assert.equal(unlimited.balance.confirmed,true);
  assert.equal(unlimited.balance.weekRemainingSeconds,null);
  assert.equal(unlimited.balance.weekUsedRestSeconds,0);
  assert.equal(unlimited.days[0].weekRestSeconds,null);
  await db.prepare("UPDATE devices SET status='unbound' WHERE id='binding-1'").run();
  assert.equal((await request()).status,403);
  assert.equal((await post(cursor(unlimited),intent)).status,403);
  await db.prepare("UPDATE devices SET status='bound',device_token='rotated-fixture-token' WHERE id='binding-1'").run();
  assert.equal((await request()).status,401);
  assert.equal((await request({authorization:'Bearer rotated-fixture-token'})).data.bindingId,'binding-1');
  await db.prepare("UPDATE devices SET device_token=? WHERE id='binding-1'").bind(joint.fixture.token).run();
  assert.deepEqual(await unchanged(),baseline);
} finally {
  await joint.close();
}
const fixtures=await exportJointFixtures();
for(const candidate of Object.values(fixtures)) assertWire(candidate);
console.log(contract+' PASS · 真实 Guardian/D1 写入及并发、回环协商、日周缺证、到达周正数超额上限的秒级边界、跨日/周、鉴权/解绑、独立摘要和未写旧路径');
