import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createMachinePlanFixture } from './usage-plan-machine-fixture.mjs';
import { canonicalHash } from '../../workers/src/services/usagePlanEvidence.mjs';

const fixture=await createMachinePlanFixture();
const {read,rd,gd,planPath,credential,browserToken,otherMachineToken,machineId,childId,localUserId,assignmentVersion,now}=fixture;
const expect=async (options,status,code)=>{
  const result=await read(options);
  assert.equal(result.status,status,JSON.stringify(result.data));
  if(code) assert.equal(result.data.error?.code??result.data.code,code);
  return result;
};
const execute=async (db,sql,...args)=>db.prepare(sql).bind(...args).run();
const runtime=(sql,...args)=>execute(rd,sql,...args);
const guardian=(sql,...args)=>execute(gd,sql,...args);
const race=async (change,restore)=>{
  const reads=fixture.evidenceReads();
  fixture.duringEvidence(change);
  try {await expect({},409,'USAGE_PLAN_SCOPE_CHANGED');}
  finally {await restore();}
  assert.equal(fixture.evidenceReads(),reads+1);
};

try {
  const before=(await expect({},200)).data;
  const {cache}=await expect({},200);
  assert.equal(cache,'no-store');
  const derived=createHash('sha256').update(['application',machineId,localUserId,assignmentVersion].join('\n')).digest('hex');
  assert.deepEqual([before.childId,before.bindingId,before.policyVersion,before.weekStart],[childId,'machine-'+derived,1,'2026-12-14']);
  assert.deepEqual(before.balance,{date:'2026-12-17',confirmed:true,compositeRemainingSeconds:1800,
    dayRemainingSeconds:600,weekRemainingSeconds:29400,usedRestSeconds:6600,weekUsedRestSeconds:6600});
  const browser={worker:'guardian-fixture',path:'/device/usage-plan-execution/v1?contract=usage-plan-execution-v1',credential:browserToken};
  const scopedBrowser=(await expect(browser,200)).data;
  assert.deepEqual({...before,bindingId:scopedBrowser.bindingId,digest:scopedBrowser.digest},scopedBrowser);
  assert.equal(scopedBrowser.bindingId,'browser-fixture');
  assert.notEqual(before.digest,scopedBrowser.digest);

  const media='application/vnd.timeonchrome.budget-proof-v1+json';
  const headers={Accept:media+', application/json'};
  const current=(await expect({headers},200)).data;
  assert.deepEqual(current.plan,before);
  assert.equal(current.proof.planDigest,before.digest);
  let body=before, type='application/json';
  const upstream=await createMachinePlanFixture({machineType:()=>type,machineResponse:()=>body});
  try {
    const status=async (expected,options={headers})=>{
      const result=await upstream.read(options);
      assert.equal(result.status,expected,JSON.stringify(result.data));
      if(expected===200) assert.deepEqual(result.data,body);
    };
    await status(200); // 旧 Guardian 仍给出 v1。
    body=current;
    await status(503);
    type=media;
    await status(200);
    await status(503,{});
    body={...current,other:1};
    await status(503);
    body={...current,proof:{...current.proof,digest:'a'.repeat(64)}};
    await status(503);
    const {digest,...original}=current.proof;
    for(const change of [{date:'2026-12-16'},{planDigest:scopedBrowser.digest},{extra:0},{dayRestFloorSeconds:-1},
      {weekRestFloorSeconds:6599},{dayRestFloorSeconds:6601,weekRestFloorSeconds:6601},
      {compositeFloorSeconds:1801},{weekRestFloorSeconds:0.5},{weekRestFloorSeconds:null}]){
      const signed={...original,...change};
      body={plan:before,proof:{...signed,digest:await canonicalHash(signed)}};
      await status(503);
    }
    assert.deepEqual(await upstream.snapshot(),upstream.baseline);
    console.log('PASS machine proof: legacy Guardian, negotiated type, scope, date, digest and amount checks');
  } finally {await upstream.close();}

  await expect({credential:null},401,'UNAUTHORIZED');
  await expect({credential:'unrecognized-machine'},401,'UNAUTHORIZED');
  await expect({credential:browserToken},401,'UNAUTHORIZED');
  await expect({credential:otherMachineToken},403,'SHARED_ACCESS_ASSIGNMENT_UNAVAILABLE');
  await expect({worker:'runtime-closed'},404,'USAGE_PLAN_EXECUTION_DISABLED');
  await expect({worker:'runtime-guardian-closed'},404,'USAGE_PLAN_EXECUTION_DISABLED');
  await expect({method:'POST',body:{config:{}}},405,'METHOD_NOT_ALLOWED');
  for(const path of [planPath+'&accountId=attacker',planPath+'&childId=test',planPath+'&machineId=test',
    planPath+'&contract=usage-plan-execution-v1',planPath.replace('assignmentVersion='+assignmentVersion,'assignmentVersion=0'+assignmentVersion),
    planPath.replace('assignmentVersion='+assignmentVersion,'assignmentVersion=9007199254740992'),
    planPath.replace('localUserId='+localUserId,'localUserId=short'),
    planPath.replace('contract=usage-plan-execution-v1','contract=legacy')]){
    await expect({path},400,'USAGE_PLAN_INVALID_QUERY');
  }
  await expect({path:planPath.replace('assignmentVersion='+assignmentVersion,'assignmentVersion='+(assignmentVersion+1))},
    403,'SHARED_ACCESS_ASSIGNMENT_UNAVAILABLE');

  try {
    await runtime('UPDATE runtime_machines_v2 SET last_seen_at_ms=? WHERE id=?',now-600001,machineId);
    await expect({},403,'USAGE_PLAN_MACHINE_OFFLINE');
  } finally {await runtime('UPDATE runtime_machines_v2 SET last_seen_at_ms=? WHERE id=?',now-120000,machineId);}
  const newer=()=>runtime("INSERT INTO runtime_user_assignments_v2 VALUES(?,?,?,NULL,0,'unprotected',?,?)",
    machineId,localUserId,assignmentVersion+1,now,now);
  const removeNewer=()=>runtime('DELETE FROM runtime_user_assignments_v2 WHERE machine_id=? AND local_user_id=? AND assignment_version=?',
    machineId,localUserId,assignmentVersion+1);
  try {
    await newer();
    await expect({},403,'SHARED_ACCESS_ASSIGNMENT_UNAVAILABLE');
  } finally {await removeNewer();}

  fixture.setMode('day-missing');
  const missingDay=(await expect({},200)).data.balance;
  assert.deepEqual(missingDay,{date:'2026-12-17',confirmed:false,compositeRemainingSeconds:null,
    dayRemainingSeconds:null,weekRemainingSeconds:null,usedRestSeconds:null,weekUsedRestSeconds:null});
  fixture.setMode('week-missing');
  assert.deepEqual((await expect({},200)).data.balance,{...before.balance,weekRemainingSeconds:null,weekUsedRestSeconds:null});
  fixture.setMode('unavailable');
  await expect({},503,'USAGE_PLAN_UNAVAILABLE');
  fixture.setMode('complete');
  assert.deepEqual((await expect({},200)).data,before);

  await race(()=>runtime('UPDATE runtime_machines_v2 SET revoked_at_ms=? WHERE id=?',now,machineId),
    ()=>runtime('UPDATE runtime_machines_v2 SET revoked_at_ms=NULL WHERE id=?',machineId));
  await race(()=>runtime('UPDATE runtime_machines_v2 SET token_hash=? WHERE id=?','rotated-test-hash',machineId),
    ()=>runtime('UPDATE runtime_machines_v2 SET token_hash=? WHERE id=?',createHash('sha256').update(credential).digest('hex'),machineId));
  await race(()=>runtime('UPDATE runtime_machines_v2 SET account_id=? WHERE id=?','new-owner',machineId),
    ()=>runtime('UPDATE runtime_machines_v2 SET account_id=? WHERE id=?',fixture.accountId,machineId));
  await race(newer,removeNewer);
  await race(()=>runtime("UPDATE runtime_machines_v2 SET policy_state='offline' WHERE id=?",machineId),
    ()=>runtime("UPDATE runtime_machines_v2 SET policy_state='applied' WHERE id=?",machineId));
  await race(()=>runtime("UPDATE runtime_machine_users_v2 SET policy_state='offline' WHERE machine_id=? AND local_user_id=?",machineId,localUserId),
    ()=>runtime("UPDATE runtime_machine_users_v2 SET policy_state='applied' WHERE machine_id=? AND local_user_id=?",machineId,localUserId));
  await race(()=>runtime('UPDATE runtime_machine_users_v2 SET session_active=1 WHERE machine_id=? AND local_user_id=?',machineId,localUserId),
    ()=>runtime('UPDATE runtime_machine_users_v2 SET session_active=0 WHERE machine_id=? AND local_user_id=?',machineId,localUserId));
  await race(()=>guardian('UPDATE profiles SET account_id=? WHERE id=?','foreign-owner',childId),
    ()=>guardian('UPDATE profiles SET account_id=? WHERE id=?',fixture.accountId,childId));
  await race(()=>guardian('UPDATE profiles SET version=2 WHERE id=?',childId),
    ()=>guardian('UPDATE profiles SET version=1 WHERE id=?',childId));
  await race(()=>guardian('UPDATE usage_plan_weeks_v1 SET revision=2 WHERE profile_id=? AND week_start=?',childId,before.weekStart),
    ()=>guardian('UPDATE usage_plan_weeks_v1 SET revision=1 WHERE profile_id=? AND week_start=?',childId,before.weekStart));

  assert.deepEqual((await expect({},200)).data,before);
  assert.deepEqual((await expect(browser,200)).data,scopedBrowser);
  assert.deepEqual(await fixture.snapshot(),fixture.baseline);
  console.log('PASS Runtime and Guardian routes: identity, both flags, query, 10 in-flight revocation/scope cases, day/week gaps, browser parity, no writes');
} finally {await fixture.close();}

const child=spawn(process.execPath,[fileURLToPath(new URL('usage-plan-machine-fixture.mjs',import.meta.url)),'--serve'],
  {stdio:['pipe','pipe','inherit'],env:{...process.env,USAGE_PLAN_FIXTURE_MACHINE_ID:'custom-machine',
    USAGE_PLAN_FIXTURE_LOCAL_USER_ID:'custom-local-000000000000000000000000000',USAGE_PLAN_FIXTURE_ASSIGNMENT_VERSION:'19'}});
const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
const exit=once(child,'exit');
try {
  const ready=JSON.parse((await lines.next()).value);
  assert.equal(ready.type,'ready');
  assert.equal(ready.machineId,'custom-machine');
  assert.equal(ready.localUserId,'custom-local-000000000000000000000000000');
  assert.equal(ready.assignmentVersion,19);
  assert.equal(ready.now,Date.parse('2026-12-17T15:00:00+08:00'));
  assert.equal(new URL(ready.url).hostname,'127.0.0.1');
  assert.equal((await fetch(ready.url)).status,401);
  const response=await fetch(ready.url,{headers:{Authorization:'Bearer '+ready.token}});
  assert.equal(response.status,200);
  const plan=await response.json();
  assert.equal(plan.digest,ready.digest);
  assert.equal(plan.balance.dayRemainingSeconds,600);
  child.stdin.write('verify\n');
  const result=JSON.parse((await lines.next()).value);
  assert.deepEqual(result,{type:'verified',unchanged:true,readCount:2});
  child.stdin.write('quit\n');
  assert.deepEqual(await exit,[0,null]);
  console.log('PASS loopback HTTP child: configurable scope, ready, authenticated GET with 600s, verify, quit');
} finally {
  if(child.exitCode===null) child.kill();
}
