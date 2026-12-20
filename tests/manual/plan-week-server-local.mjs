import assert from 'node:assert/strict';
import { createJointFixture } from './usage-plan-execution-fixture.mjs';
import { newProfileTimeDefaults } from '../../workers/src/services/newProfileTimeDefaults.mjs';

const joint=await createJointFixture();
const {fixture}=joint, {db,date,next}=fixture;
const week='2026-12-14';
const endpoint='/device/usage-plan-week/v1?contract=usage-plan-execution-v1';
const parent=async operations=>{
  const before=await fixture.parentCall();
  const body={expectedRevision:before.revision,operations};
  const preview=await fixture.parentCall({method:'POST',body});
  assert.equal(preview.canSave,true,JSON.stringify(preview.blockers));
  return fixture.parentCall({method:'PUT',body:{...body,proof:preview.proof}});
};
const request=async (options={},status=200,code)=>{
  const result=await fixture.request({path:endpoint,...options});
  assert.equal(result.status,status,JSON.stringify(result.data));
  if(code) assert.equal(result.data.code,code);
  assert.equal(result.cacheControl,'no-store');
  return result.data;
};
const plans=()=>Promise.all(['usage_plan_templates_v1','usage_plan_weeks_v1'].map(table=>
  db.prepare('SELECT * FROM '+table+' ORDER BY 1,2').all().then(result=>result.results)));
const rowAt=(day,time)=>day.routines.find(row=>row.start<=time&&time<row.end);
const change=async (weekStart,operations)=>{
  const current=await request({path:endpoint+'&weekStart='+weekStart});
  const body={expected:current.cursor,weekStart,operations};
  const preview=await request({method:'POST',body});
  return {current,preview,body:{...body,proof:preview.proof}};
};
const move=(date,start,end,target)=>({kind:'move',date,start,end,target});
const adjust=(date,standard,link=false,pinned=[])=>({kind:'budget',date,standard,link,pinned});

try {
  fixture.setUsage({used:160,compositeUsed:20,sequence:2});
  const legacy=await fixture.parentCall();
  assert.equal(legacy.templates.library.routine[0].id,'current');
  const {templates}=newProfileTimeDefaults(week);
  const routine=templates.routines[0].value, budget=templates.budgets[0].value;
  const otherRoutine=structuredClone(routine);
  otherRoutine.days[0].routines[1].name='另一套学习';
  const saved=await parent([
    {type:'save-template',kind:'routine',id:'regular',name:'常规例程',template:routine},
    {type:'save-template',kind:'routine',id:'other',name:'其他例程',template:otherRoutine},
    {type:'save-template',kind:'budget',id:'regular',name:'常规预算',template:budget},
  ]);
  assert.deepEqual(saved.templates.library.routine.map(row=>row.id),['current','regular','other']);
  assert.deepEqual(saved.week.days[3].routines,legacy.week.days[3].routines);
  const applied=await parent([
    {type:'routine-template',start:date,templateId:'regular',templateName:'常规例程'},
    {type:'budget-template',start:week,templateId:'regular',templateName:'常规预算'},
  ]);
  assert.equal(applied.templates.routines.at(-1).templateName,'常规例程');
  assert.equal(applied.templates.budgets.at(-1).templateId,'regular');
  await request({authorization:null},401,'UNAUTHORIZED');
  await request({overrides:{USAGE_PLAN_TARGET_PROFILE_ID:'other'}},404,'PLAN_EXECUTION_DISABLED');
  await request({overrides:{USAGE_PLAN_EXECUTION_ENABLED:'false'}},404,'PLAN_EXECUTION_DISABLED');
  await request({path:endpoint+'&weekStart=2026-12-15'},422,'INVALID_WEEK_START');
  await request({path:endpoint+'&weekStart=2026-12-07'},404,'WEEK_NOT_STORED');
  const unchanged=await plans();
  const snapshot=await request();
  assert.deepEqual(await plans(),unchanged);
  assert.equal(snapshot.days[3].usedRestSeconds,160);
  assert.equal(snapshot.days[3].budgetUsedSeconds,160);
  assert.equal(snapshot.days[4].budgetUsedSeconds,null);
  assert.equal(snapshot.days[3].routines[0].end,480);
  assert.equal(snapshot.days[3].maxAdded,60);
  assert.equal(snapshot.balance.date,date);

  const batch=await change(week,[
    move(date,745,775,810),move(date,810,840,855),adjust(date,211,true,['2026-12-18']),
    adjust('2026-12-20',185),
  ]);
  assert.equal(batch.preview.canSave,true,JSON.stringify(batch.preview.blockers));
  assert.equal(rowAt(batch.preview.days[3],745).open.includes('rest'),false);
  assert.deepEqual(rowAt(batch.preview.days[3],810).open,['composite']);
  assert.equal(rowAt(batch.preview.days[3],855).source,'child');
  assert.deepEqual(batch.preview.days.slice(3).map(day=>day.budgets.rest.standard),[211,180,164,185]);
  assert.deepEqual(await plans(),unchanged);
  await request({method:'PUT',body:{...batch.body,proof:'incorrect'}},409,'PLAN_PREVIEW_CHANGED');
  assert.deepEqual(await plans(),unchanged);
  await db.prepare(`CREATE TRIGGER fixture_week_failure BEFORE UPDATE ON usage_plan_weeks_v1
    BEGIN SELECT RAISE(ABORT,'fixture storage failure'); END`).run();
  await request({method:'PUT',body:batch.body},503,'PLAN_WEEK_UNAVAILABLE');
  assert.deepEqual(await plans(),unchanged);
  await db.prepare('DROP TRIGGER fixture_week_failure').run();
  const responses=await Promise.all([fixture.request({path:endpoint,method:'PUT',body:batch.body}),
    fixture.request({path:endpoint,method:'PUT',body:batch.body})]);
  assert.deepEqual(responses.map(result=>result.status).sort(),[200,409]);
  const after=await request();
  assert.equal(after.cursor.revision,snapshot.cursor.revision+1);
  assert.deepEqual(after.days,batch.preview.days);
  await request({method:'PUT',body:batch.body},409,'PLAN_PREVIEW_CHANGED');

  const remoteMove=await change(week,[move(date,855,885,900)]);
  assert.equal(rowAt(remoteMove.preview.days[3],855).name,'学习时间');
  fixture.setUsage({used:181,sequence:3});
  await request({method:'PUT',body:remoteMove.body},409,'PLAN_PREVIEW_CHANGED');
  const consumed=await change(week,[adjust(date,210)]);
  assert(consumed.preview.blockers.some(row=>row.code==='BUDGET_ALREADY_CONSUMED'));
  await request({method:'PUT',body:consumed.body},422,'PLAN_NOT_SAVABLE');
  fixture.setUsage({used:160,compositeUsed:3621,sequence:4});
  const borrowed=await change(week,[adjust(date,212)]);
  assert.equal(borrowed.current.days[3].usedRestSeconds,160);
  assert.equal(borrowed.current.days[3].budgetUsedSeconds,181);
  assert(borrowed.preview.blockers.some(row=>row.code==='BUDGET_ALREADY_CONSUMED'));
  fixture.setUsage({incomplete:true,sequence:5});
  const notKnown=await change(week,[adjust(date,212)]);
  assert(notKnown.preview.blockers.some(row=>row.code==='OCCUPANCY_UNKNOWN'));
  assert.equal(notKnown.preview.days[3].budgets.rest.standard,212);
  await request({method:'PUT',body:notKnown.body},422,'PLAN_NOT_SAVABLE');
  const locked={expected:(await request()).cursor,weekStart:week,operations:[move(date,775,805,1425)]};
  await request({method:'POST',body:locked},422,'INVALID_ROUTINE_MOVE');
  await request({method:'POST',body:{...locked,operations:[move('2026-12-18',775,805,360)]}},422,'ROUTINE_MOVE_NOT_AUTHORIZED');

  const revoke=await parent([{type:'actual-routines',date,allow:[],maxAdded:0}]);
  const revoked=revoke.week.days[3];
  assert(revoked.allow.every(grant=>grant.end<=revoke.minute));
  assert.equal(revoked.maxAdded,0);
  assert.equal(revoked.routines.some(row=>row.source==='child'),false);
  assert.equal(rowAt(revoked,750).open.includes('rest'),false);
  const scope=await request();
  await request({method:'POST',body:{expected:scope.cursor,weekStart:week,operations:[move(date,775,805,900)]}},
    422,'ROUTINE_MOVE_NOT_AUTHORIZED');

  const future=await change(next,[move(next,745,775,810),adjust(next,200,true)]);
  const futureSaved=await request({method:'PUT',body:future.body});
  assert.equal(futureSaved.weekStart,next);
  assert.equal(futureSaved.days[0].budgets.rest.standard,200);
  assert.equal(futureSaved.days[0].usedRestSeconds,null);
  assert.equal(futureSaved.occupancy.status,'future');
  await db.prepare('UPDATE devices SET monitoring_enabled=0 WHERE id=?').bind('binding-1').run();
  await request({method:'PUT',body:future.body},403,'PLAN_SCOPE_UNAVAILABLE');
  await db.prepare('UPDATE devices SET monitoring_enabled=1 WHERE id=?').bind('binding-1').run();
  fixture.setClock('2026-12-21T09:00:00+08:00');
  const prior=await request({path:endpoint+'&weekStart='+week});
  assert.equal(prior.weekStart,week);
  assert.equal(prior.executionRevision,null);
  await request({method:'POST',body:{expected:prior.cursor,weekStart:week,operations:[adjust(date,220)]}},422,'PLAN_WEEK_READ_ONLY');
  assert.equal(await db.prepare('SELECT duration_seconds FROM usage_segments_v1').first('duration_seconds'),1776);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM device_access_audit_v1').first('n'),0);
  console.log('PASS WEEK_PARENT_LIBRARY, WEEK_MOVE, WEEK_BUDGET, WEEK_PROOF, WEEK_SCOPE, WEEK_HISTORY');
} finally {
  await joint.close();
}
