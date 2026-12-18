import assert from 'node:assert/strict';
import { testPublishedEvidence } from './usage-plan-published-evidence-local.mjs';

const cursor=({childId,bindingId,policyVersion,revision,usageRevision,digest})=>
  ({childId,bindingId,policyVersion,revision,usageRevision,digest});
const expect=async (promise,status,code)=>{
  const value=await promise;
  assert.equal(value.status,status,JSON.stringify(value.data));
  if(code) assert.equal(value.data.code??value.data.error?.code,code);
  return value.data;
};

await testPublishedEvidence({formalDeviceEndpoint:true,initializeViaParent:true,
  verifyBrowser:async ({fixture,browserParams,snapshot,today})=>{
    const {gd,rd,childId,alternateChildId,localUserId,assignmentVersion,now}=fixture;
    const otherBrowserToken='isolated-other-browser-plan-token';
    await gd.batch([
      gd.prepare('INSERT INTO profiles SELECT ?,account_id,config,version FROM profiles WHERE id=?')
        .bind(alternateChildId,childId),
      gd.prepare(`INSERT INTO devices (id,profile_id,device_token,status,monitoring_enabled,last_seen,created_at)
        VALUES(?,?,?,'bound',1,?,?)`).bind('other-browser-fixture',alternateChildId,otherBrowserToken,now,now),
      gd.prepare(`INSERT INTO usage_plan_templates_v1 SELECT ?,revision,data_json,mutation_id,updated_at
        FROM usage_plan_templates_v1 WHERE profile_id=?`).bind(alternateChildId,childId),
      gd.prepare(`INSERT INTO usage_plan_weeks_v1 SELECT ?,week_start,revision,data_json,updated_at
        FROM usage_plan_weeks_v1 WHERE profile_id=?`).bind(alternateChildId,childId),
    ]);
    await rd.batch([
      rd.prepare(`INSERT INTO runtime_machine_users_v2 (machine_id,local_user_id,display_name,first_seen_at_ms,last_seen_at_ms,session_active,policy_state)
        VALUES('other-fixture',?,'fixture',?,?,0,'applied')`).bind(localUserId,now-120000,now-120000),
      rd.prepare(`INSERT INTO runtime_user_assignments_v2 VALUES('other-fixture',?,?,?,1,'override',?,?)`)
        .bind(localUserId,assignmentVersion,alternateChildId,now-120000,now-120000),
    ]);

    const read=options=>fixture.read({...browserParams,...options});
    const readOther=options=>read({credential:otherBrowserToken,...options});
    const machineOther=options=>fixture.read({credential:fixture.otherMachineToken,...options});
    const disabledBrowser='PLAN_EXECUTION_DISABLED',disabledMachine='USAGE_PLAN_EXECUTION_DISABLED',disabledParent='PLAN_PREVIEW_DISABLED';
    const withoutPlans=([state,...ledger])=>[{...state,guardian:state.guardian.slice(0,-2)},...ledger];
    const before=await snapshot();

    // 家长通过执行关闭的 Guardian 读到此前按常规入口持久化的本周与下周。
    const managed=await expect(fixture.manage(),200);
    assert.equal(managed.persisted,true);
    assert.equal(managed.weeks.length,2);
    await expect(read({worker:'guardian-execution-disabled'}),404,disabledBrowser);
    await expect(fixture.read({worker:'runtime-guardian-execution-disabled'}),404,disabledMachine);

    // 第二个档案使用有效绑定和当前分配。换成本地隔离 Worker 的选定档案后可以读取。
    const other=await expect(readOther({worker:'guardian-target-other'}),200);
    assert.equal(other.childId,alternateChildId);
    assert.equal((await expect(machineOther({worker:'runtime-guardian-target-other'}),200)).childId,alternateChildId);
    const otherManaged=await expect(fixture.manage('GET',undefined,{profileId:alternateChildId,worker:'guardian-target-other'}),200);
    assert.equal(otherManaged.persisted,true);
    const ensure={expectedRevision:otherManaged.revision,operations:[{type:'ensure'}]};
    const otherPreview=await expect(fixture.manage('POST',ensure,{profileId:alternateChildId,worker:'guardian-target-other'}),200);
    assert.equal(otherPreview.canSave,true);

    // 以该档案的真实游标和预览 proof 验证选错档案时无法读、预览或写入。
    const otherIntent={expected:cursor(other),intent:{kind:'budget',date:today,category:'rest',standardSeconds:9000,link:false}};
    await expect(readOther(),404,disabledBrowser);
    await expect(readOther({method:'POST',body:otherIntent}),404,disabledBrowser);
    await expect(readOther({path:browserParams.path+'&childId='+childId}),404,disabledBrowser);
    await expect(machineOther(),404,disabledMachine);
    await expect(machineOther({path:fixture.planPath+'&childId='+childId}),400,'USAGE_PLAN_INVALID_QUERY');
    for(const [method,body] of [['GET',undefined],['POST',ensure],['PUT',{...ensure,proof:otherPreview.proof}]]){
      await expect(fixture.manage(method,body,{profileId:alternateChildId}),404,disabledParent);
    }
    assert.deepEqual(await snapshot(),before);

    const template=structuredClone(managed.budgetTemplate);
    template.days[3].rest={min:90,standard:120,max:180,adjustable:true};
    const grant={expectedRevision:managed.revision,operations:[{type:'budget-template',start:managed.weekStart,template}]};
    const preview=await expect(fixture.manage('POST',grant),200);
    assert.equal(preview.canSave,true);
    await expect(fixture.manage('PUT',{...grant,proof:preview.proof}),200);
    const initialPlan=await expect(read(),200);
    const intent={expected:cursor(initialPlan),intent:{kind:'budget',date:today,category:'rest',standardSeconds:9000,link:false}};
    const saved=await expect(read({method:'POST',body:intent}),200);
    assert(saved.revision>initialPlan.revision);
    assert.equal(saved.balance.dayRemainingSeconds,initialPlan.balance.dayRemainingSeconds+1800);
    assert.deepEqual(await expect(read(),200),saved);
    const native=await expect(fixture.read(),200);
    assert.equal(native.revision,saved.revision);
    assert.deepEqual(native.balance,saved.balance);
    const after=await snapshot();
    assert.deepEqual(withoutPlans(after),withoutPlans(before));
    assert.deepEqual(after[0].guardian.slice(-2).map(rows=>rows.filter(row=>row.profile_id===alternateChildId)),
      before[0].guardian.slice(-2).map(rows=>rows.filter(row=>row.profile_id===alternateChildId)));

    const stale={expected:cursor(saved),intent:{...intent.intent,standardSeconds:9600}};
    for(const [guardian,runtime] of [
      ['guardian-target-revoked','runtime-guardian-target-revoked'],
      ['guardian-target-empty','runtime-guardian-target-empty'],
      ['guardian-target-other','runtime-guardian-target-other'],
    ]){
      await expect(read({worker:guardian}),404,disabledBrowser);
      await expect(read({worker:guardian,method:'POST',body:stale}),404,disabledBrowser);
      await expect(fixture.read({worker:runtime}),404,disabledMachine);
      await expect(fixture.manage('GET',undefined,{worker:guardian}),404,disabledParent);
      await expect(fixture.manage('PUT',{...grant,proof:preview.proof},{worker:guardian}),404,disabledParent);
    }
    assert.deepEqual(await snapshot(),after);
    assert.deepEqual(await expect(read(),200),saved);

    const rollover=Date.parse('2026-12-21T00:02:00+08:00');
    assert.equal(await fixture.prepareWeeks(rollover,'runtime-guardian-target-revoked'),0);
    assert.deepEqual(await snapshot(),after);
    assert.equal(await fixture.prepareWeeks(rollover),1);
    assert.equal(await fixture.prepareWeeks(rollover),0);
    const prepared=await gd.prepare('SELECT profile_id FROM usage_plan_weeks_v1 WHERE week_start=?')
      .bind('2026-12-28').all();
    assert.deepEqual(prepared.results,[{profile_id:childId}]);
    assert.deepEqual(withoutPlans(await snapshot()),withoutPlans(after));
    const manageSplit=(profileId,method='GET',body,worker='guardian-split')=>fixture.manage(method,body,{profileId,worker});
    await gd.batch([
      ...['uninitialized','excluded'].map(id=>gd.prepare(
        'INSERT INTO profiles SELECT ?,account_id,config,version FROM profiles WHERE id=?').bind(id,childId)),
      gd.prepare(`INSERT INTO usage_plan_templates_v1 SELECT 'excluded',revision,data_json,mutation_id,updated_at
        FROM usage_plan_templates_v1 WHERE profile_id=?`).bind(childId),
      gd.prepare('DELETE FROM usage_plan_weeks_v1 WHERE profile_id=?').bind(alternateChildId),
      gd.prepare('DELETE FROM usage_plan_templates_v1 WHERE profile_id=?').bind(alternateChildId),
    ]);
    const splitBefore=await snapshot();
    assert.equal((await expect(manageSplit(childId),200)).persisted,true);
    const blank=await expect(manageSplit(alternateChildId),200);
    assert.equal(blank.persisted,false);
    const init={expectedRevision:blank.revision,operations:[{type:'ensure'}]};
    const candidate=await expect(manageSplit(alternateChildId,'POST',init),200);
    assert.equal(candidate.canSave,true);
    assert.deepEqual(await snapshot(),splitBefore);
    await expect(manageSplit(alternateChildId,'PUT',{...init,proof:candidate.proof}),200);
    assert.equal((await expect(manageSplit(alternateChildId),200)).persisted,true);
    await expect(manageSplit('excluded'),404,disabledParent);
    await expect(manageSplit(childId,'GET',undefined,'guardian-split-invalid'),404,disabledParent);
    await expect(manageSplit(childId,'GET',undefined,'guardian-split-empty'),404,disabledParent);
    await expect(read({worker:'guardian-split'}),200);
    await expect(readOther({worker:'guardian-split'}),404,disabledBrowser);
    await expect(fixture.read({worker:'runtime-guardian-split'}),200);
    await expect(machineOther({worker:'runtime-guardian-split'}),404,disabledMachine);
    const splitRollover=Date.parse('2026-12-28T00:02:00+08:00');
    assert.equal(await fixture.prepareWeeks(splitRollover,'runtime-guardian-split'),3);
    assert.equal(await fixture.prepareWeeks(splitRollover,'runtime-guardian-split'),0);
    const splitWeeks=await gd.prepare('SELECT profile_id FROM usage_plan_weeks_v1 WHERE week_start=? ORDER BY profile_id')
      .bind('2027-01-04').all();
    assert.deepEqual(splitWeeks.results,[{profile_id:childId},{profile_id:alternateChildId}]);
    assert.deepEqual(withoutPlans(await snapshot()),withoutPlans(splitBefore));
    console.log('PASS split profile gates: two preview and rollover profiles, one browser and machine execution profile');
    console.log('PASS single target profile and rollover: two valid Guardian and machine bindings; parent init and save with execution off; denied GET/POST/PUT and machine read; missing/empty/changed target; plans, raw ledgers and ACK retained');
  }});
