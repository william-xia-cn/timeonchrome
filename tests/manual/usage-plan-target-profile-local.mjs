import assert from 'node:assert/strict';
import { testPublishedEvidence } from './usage-plan-published-evidence-local.mjs';
import { newProfileTimeDefaults } from '../../workers/src/services/newProfileTimeDefaults.mjs';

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
    template.days[4].rest={min:90,standard:120,max:180,adjustable:true};
    const grant={expectedRevision:managed.revision,operations:[{type:'budget-template',start:managed.weekStart,template}]};
    const preview=await expect(fixture.manage('POST',grant),200);
    assert.equal(preview.canSave,true);
    await expect(fixture.manage('PUT',{...grant,proof:preview.proof}),200);
    const initialPlan=await expect(read(),200);
    const blocked={expected:cursor(initialPlan),intent:{kind:'budget',date:today,category:'rest',standardSeconds:9000,link:false}};
    const blockedResult=await expect(read({method:'POST',body:blocked}),422,'PLAN_INTENT_BLOCKED');
    assert.deepEqual(blockedResult.blockers,[{code:'BUDGET_ALREADY_CONSUMED',date:today}]);
    const tomorrow=new Date(Date.parse(today)+86400000).toISOString().slice(0,10);
    const intent={...blocked,intent:{...blocked.intent,date:tomorrow}};
    const saved=await expect(read({method:'POST',body:intent}),200);
    assert(saved.revision>initialPlan.revision);
    assert.deepEqual(saved.balance,initialPlan.balance);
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
    assert.deepEqual(withoutPlans(await snapshot()),withoutPlans(splitBefore));
    const excludedBrowserToken='isolated-excluded-browser-plan-token';
    const excludedMachineToken=fixture.otherMachineToken;
    const excludedUser='excluded-local-user-000000000000000000';
    await gd.prepare(`INSERT INTO devices (id,profile_id,device_token,status,monitoring_enabled,last_seen,created_at)
      VALUES('excluded-browser','excluded',?,'bound',1,?,?)`).bind(excludedBrowserToken,now,now).run();
    await rd.batch([
      rd.prepare(`INSERT INTO runtime_machine_users_v2 (machine_id,local_user_id,display_name,first_seen_at_ms,last_seen_at_ms,session_active,policy_state)
        VALUES('other-fixture',?,'fixture',?,?,0,'applied')`).bind(excludedUser,now-120000,now-120000),
      rd.prepare(`INSERT INTO runtime_user_assignments_v2 VALUES('other-fixture',?,?,?,1,'override',?,?)`)
        .bind(excludedUser,assignmentVersion,'excluded',now-120000,now-120000),
    ]);
    const guardianList=name=>'guardian-execution-list-'+name;
    const runtimeList=name=>'runtime-guardian-execution-list-'+name;
    const both=guardianList('both'), remaining=guardianList('remaining');
    const nextWeek='2026-12-21';
    const {templates:{routines:[{value:routine}]}}=newProfileTimeDefaults(nextWeek);
    for(const profileId of [childId,alternateChildId]){
      const parent=await expect(manageSplit(profileId),200);
      const budget=structuredClone(parent.budgetTemplate);
      budget.days[0].rest={min:90,standard:120,max:180,adjustable:true};
      const intent={expectedRevision:parent.revision,
        operations:[{type:'routine-template',start:nextWeek,template:routine},
          {type:'budget-template',start:nextWeek,template:budget}]};
      const draft=await expect(manageSplit(profileId,'POST',intent),200);
      assert.equal(draft.canSave,true);
      await expect(manageSplit(profileId,'PUT',{...intent,proof:draft.proof}),200);
    }
    const beforeLists=await snapshot();
    const weekPath='/device/usage-plan-week/v1?contract=usage-plan-execution-v1&weekStart='+nextWeek;
    const readWeek=(options={})=>read({worker:both,path:weekPath,...options});
    const [firstPlan,secondPlan,firstMachine,secondMachine,firstWeek,secondWeek]=await Promise.all([
      expect(read({worker:both}),200),
      expect(readOther({worker:both}),200),
      expect(fixture.read({worker:runtimeList('both')}),200),
      expect(machineOther({worker:runtimeList('both')}),200),
      expect(readWeek(),200),
      expect(readWeek({credential:otherBrowserToken}),200),
    ]);
    assert.deepEqual([firstPlan.childId,firstMachine.childId,firstWeek.cursor.childId],Array(3).fill(childId));
    assert.deepEqual([secondPlan.childId,secondMachine.childId,secondWeek.cursor.childId],Array(3).fill(alternateChildId));
    assert.notEqual(firstWeek.cursor.bindingId,secondWeek.cursor.bindingId);
    assert.deepEqual(firstMachine.balance,firstPlan.balance);
    assert.deepEqual(secondMachine.balance,secondPlan.balance);

    const budgetOperation=standard=>({kind:'budget',date:nextWeek,standard,link:false,pinned:[]});
    const weekIntent=(current,operations)=>({expected:current.cursor,weekStart:nextWeek,operations});
    const moveFreeTime=target=>({kind:'move',date:nextWeek,start:745,end:775,target});
    const firstIntent=weekIntent(firstWeek,[moveFreeTime(810),budgetOperation(150)]);
    const secondIntent=weekIntent(secondWeek,[moveFreeTime(855),budgetOperation(160)]);
    const routineAt=(plan,minute)=>plan.days[0].routines.find(row=>row.start<=minute&&minute<row.end);
    const assertMoved=(plan,target,otherTarget)=>{
      assert.equal(routineAt(plan,745).open.includes('rest'),false);
      const moved=routineAt(plan,target);
      assert.deepEqual([moved.start,moved.end,moved.name,moved.source],[target,target+30,'自由时间','child']);
      assert.equal(routineAt(plan,otherTarget).open.includes('rest'),false);
    };
    const [firstDraft,secondDraft]=await Promise.all([
      expect(readWeek({method:'POST',body:firstIntent}),200),
      expect(readWeek({credential:otherBrowserToken,method:'POST',body:secondIntent}),200),
    ]);
    assert.equal(firstDraft.canSave,true,JSON.stringify(firstDraft.blockers));
    assert.equal(secondDraft.canSave,true,JSON.stringify(secondDraft.blockers));
    assertMoved(firstDraft,810,855);
    assertMoved(secondDraft,855,810);
    const firstCommit={...firstIntent,proof:firstDraft.proof};
    const secondCommit={...secondIntent,proof:secondDraft.proof};
    await expect(readWeek({credential:otherBrowserToken,method:'POST',body:firstIntent}),409,'PLAN_PREVIEW_CHANGED');
    await expect(readWeek({credential:otherBrowserToken,method:'PUT',body:firstCommit}),409,'PLAN_PREVIEW_CHANGED');
    await expect(readWeek({method:'PUT',body:{...firstIntent,proof:secondDraft.proof}}),409,'PLAN_PREVIEW_CHANGED');
    assert.deepEqual(await snapshot(),beforeLists);
    const savedFirstWeek=await expect(readWeek({method:'PUT',body:firstCommit}),200);
    assert.equal(savedFirstWeek.days[0].budgets.rest.standard,150);
    assertMoved(savedFirstWeek,810,855);
    assert.deepEqual(await expect(readWeek({credential:otherBrowserToken}),200),secondWeek);
    const savedSecondWeek=await expect(readWeek({credential:otherBrowserToken,method:'PUT',body:secondCommit}),200);
    assert.equal(savedSecondWeek.days[0].budgets.rest.standard,160);
    assertMoved(savedSecondWeek,855,810);
    const firstReadback=await expect(readWeek(),200);
    assert.deepEqual(firstReadback.cursor,savedFirstWeek.cursor);
    assert.deepEqual(firstReadback.days,savedFirstWeek.days);
    const afterSaves=await snapshot();
    assert.deepEqual(withoutPlans(afterSaves),withoutPlans(beforeLists));
    const firstFollowUp=weekIntent(firstReadback,[budgetOperation(155)]);
    const firstFollowUpDraft=await expect(readWeek({method:'POST',body:firstFollowUp}),200);
    assert.equal(firstFollowUpDraft.canSave,true,JSON.stringify(firstFollowUpDraft.blockers));
    const firstFollowUpCommit={...firstFollowUp,proof:firstFollowUpDraft.proof};

    const denyWeek=async (worker,credential,body)=>{
      await expect(readWeek({worker,credential}),404,disabledBrowser);
      await expect(readWeek({worker,credential,method:'POST',body}),404,disabledBrowser);
      await expect(readWeek({worker,credential,method:'PUT',body}),404,disabledBrowser);
    };
    await expect(read({worker:both,credential:excludedBrowserToken}),404,disabledBrowser);
    await expect(read({worker:both,credential:excludedBrowserToken,method:'POST',body:otherIntent}),404,disabledBrowser);
    const excludedPath=new URL(fixture.planPath,'http://localhost');
    excludedPath.searchParams.set('localUserId',excludedUser);
    await expect(fixture.read({worker:runtimeList('both'),credential:excludedMachineToken,path:excludedPath.pathname+excludedPath.search}),
      404,disabledMachine);
    await denyWeek(both,excludedBrowserToken,firstCommit);
    for(const name of ['remaining','empty','invalid','empty-item']){
      const worker=guardianList(name);
      await expect(read({worker}),404,disabledBrowser);
      await expect(read({worker,method:'POST',body:stale}),404,disabledBrowser);
      await expect(fixture.read({worker:runtimeList(name)}),404,disabledMachine);
      await denyWeek(worker,fixture.browserToken,firstFollowUpCommit);
      if(name!=='remaining'){
        await expect(readOther({worker}),404,disabledBrowser);
        await expect(machineOther({worker:runtimeList(name)}),404,disabledMachine);
        await denyWeek(worker,otherBrowserToken,secondCommit);
      }
    }
    assert.equal((await expect(readOther({worker:remaining}),200)).childId,alternateChildId);
    assert.equal((await expect(machineOther({worker:runtimeList('remaining')}),200)).childId,alternateChildId);
    const secondReadback=await expect(readWeek({worker:remaining,credential:otherBrowserToken}),200);
    assert.deepEqual(secondReadback.cursor,savedSecondWeek.cursor);
    assert.deepEqual(secondReadback.days,savedSecondWeek.days);
    assert.equal((await expect(manageSplit(childId,'GET',undefined,remaining),200)).persisted,true);
    assert.equal((await expect(manageSplit(alternateChildId,'GET',undefined,remaining),200)).persisted,true);
    assert.deepEqual(await snapshot(),afterSaves);
    const retainedWeek=(options={})=>readWeek({worker:remaining,credential:otherBrowserToken,...options});
    const secondFollowUp=weekIntent(secondReadback,[budgetOperation(165)]);
    const secondFollowUpDraft=await expect(retainedWeek({method:'POST',body:secondFollowUp}),200);
    assert.equal(secondFollowUpDraft.canSave,true,JSON.stringify(secondFollowUpDraft.blockers));
    assert.deepEqual(await snapshot(),afterSaves);
    const retainedSave=await expect(retainedWeek({method:'PUT',body:{...secondFollowUp,proof:secondFollowUpDraft.proof}}),200);
    assert.equal(retainedSave.cursor.revision,secondReadback.cursor.revision+1);
    assert.equal(retainedSave.days[0].budgets.rest.standard,165);
    assertMoved(retainedSave,855,810);
    const retainedReadback=await expect(retainedWeek(),200);
    assert.deepEqual(retainedReadback.cursor,retainedSave.cursor);
    assert.deepEqual(retainedReadback.days,retainedSave.days);
    assert.deepEqual(await expect(readWeek(),200),firstReadback);
    const afterRevocation=await snapshot();
    assert.deepEqual(withoutPlans(afterRevocation),withoutPlans(afterSaves));
    const splitRollover=Date.parse('2026-12-28T00:02:00+08:00');
    assert.equal(await fixture.prepareWeeks(splitRollover,runtimeList('remaining')),3);
    assert.equal(await fixture.prepareWeeks(splitRollover,runtimeList('remaining')),0);
    const splitWeeks=await gd.prepare('SELECT profile_id FROM usage_plan_weeks_v1 WHERE week_start=? ORDER BY profile_id')
      .bind('2027-01-04').all();
    assert.deepEqual(splitWeeks.results,[{profile_id:childId},{profile_id:alternateChildId}]);
    assert.deepEqual(withoutPlans(await snapshot()),withoutPlans(afterRevocation));

    // 全量范围先开放读取资格，定时维护再为未初始化的存量档案按自己的配置准备两周。
    const all=guardianList('all');
    await gd.prepare(`UPDATE profiles SET config=json_set(config,'$.timeQuota.daily.thursday.restMinutes',137)
      WHERE id='uninitialized'`).run();
    const beforeAll=await snapshot();
    assert.equal((await expect(manageSplit('uninitialized','GET',undefined,all),200)).persisted,false);
    assert.deepEqual(await snapshot(),beforeAll);
    assert((await fixture.prepareWeeks(now,runtimeList('all')))>0);
    const initialized=await expect(manageSplit('uninitialized','GET',undefined,all),200);
    assert.equal(initialized.persisted,true);
    assert.equal(initialized.weeks.length,2);
    assert.equal(initialized.budgetTemplate.days[3].rest.standard,137);
    assert.equal(await fixture.prepareWeeks(now,runtimeList('all')),0);
    assert.deepEqual(await expect(readWeek(),200),firstReadback);
    const readExcludedMachine=worker=>fixture.read({worker,credential:excludedMachineToken,
      path:excludedPath.pathname+excludedPath.search});
    // 首次并发读和重读都应成功，复用同一用量序号。
    const sequence=()=>gd.prepare("SELECT * FROM usage_plan_evidence_sequence_v1 WHERE profile_id='excluded'").first();
    assert.equal(await sequence(),null);
    const readExcludedBrowser=()=>read({worker:all,credential:excludedBrowserToken});
    const firstPair=await Promise.all([readExcludedBrowser(),readExcludedMachine(runtimeList('all'))]);
    const firstSequence=await sequence();
    assert(firstSequence);
    assert.deepEqual(firstPair.map(result=>result.status),[200,200],JSON.stringify(firstPair));
    for(const {data} of firstPair) assert.equal(data.usageRevision-data.revision,firstSequence.sequence);
    const [allBrowser,allWeek,allMachine]=await Promise.all([
      expect(readExcludedBrowser(),200),
      expect(readWeek({worker:all,credential:excludedBrowserToken}),200),
      expect(readExcludedMachine(runtimeList('all')),200),
    ]);
    assert.deepEqual([allBrowser.childId,allWeek.cursor.childId,allMachine.childId],Array(3).fill('excluded'));
    assert.deepEqual(allMachine.balance,allBrowser.balance);
    assert.equal(allMachine.usageRevision,allBrowser.usageRevision);
    assert.deepEqual(await sequence(),firstSequence);
    console.log('First concurrent reads and rereads: both 200, one stable evidence sequence');
    assert.deepEqual(withoutPlans(await snapshot()),withoutPlans(beforeAll));

    // 单独错绑标记与完全没有名单都不能授权存量档案。
    const writeMarker=profileId=>gd.prepare(`UPDATE usage_plan_templates_v1
      SET data_json=json_set(data_json,'$.autoEnabledFor',?) WHERE profile_id=?`).bind(profileId,childId).run();
    const noList='guardian-target-revoked', noMachineList='runtime-guardian-target-revoked';
    await writeMarker(alternateChildId);
    const wrongMarker=await snapshot();
    await expect(manageSplit(childId,'GET',undefined,noList),404,disabledParent);
    await expect(read({worker:noList}),404,disabledBrowser);
    await expect(readWeek({worker:noList}),404,disabledBrowser);
    await expect(fixture.read({worker:noMachineList}),404,disabledMachine);
    assert.deepEqual(await snapshot(),wrongMarker);

    await writeMarker(childId);
    const marked=await snapshot();
    for(const [guardian,runtime] of [[noList,noMachineList],[guardianList('empty'),runtimeList('empty')]]){
      assert.equal((await expect(manageSplit(childId,'GET',undefined,guardian),200)).persisted,true);
      const [browser,week,machine]=await Promise.all([
        expect(read({worker:guardian}),200),expect(readWeek({worker:guardian}),200),expect(fixture.read({worker:runtime}),200),
      ]);
      assert.deepEqual([browser.childId,week.cursor.childId,machine.childId],Array(3).fill(childId));
      assert.deepEqual(machine.balance,browser.balance);
      await expect(manageSplit(alternateChildId,'GET',undefined,guardian),404,disabledParent);
      await expect(readOther({worker:guardian}),404,disabledBrowser);
      await expect(readWeek({worker:guardian,credential:otherBrowserToken}),404,disabledBrowser);
      await expect(machineOther({worker:runtime}),404,disabledMachine);
    }
    await expect(manageSplit(childId,'GET',undefined,'guardian-default-preview-disabled'),404,disabledParent);
    await expect(read({worker:'guardian-default-preview-disabled'}),200);
    await expect(read({worker:'guardian-execution-disabled'}),404,disabledBrowser);
    await denyWeek('guardian-execution-disabled',fixture.browserToken,firstFollowUpCommit);
    await expect(fixture.read({worker:'runtime-guardian-closed'}),404,disabledMachine);
    await expect(fixture.read({worker:'runtime-closed'}),404,disabledMachine);
    assert.deepEqual(await snapshot(),marked);
    const automaticRollover=Date.parse('2027-01-04T00:02:00+08:00');
    assert.equal(await fixture.prepareWeeks(automaticRollover,noMachineList),1);
    assert.equal(await fixture.prepareWeeks(automaticRollover,noMachineList),0);
    const automaticWeeks=await gd.prepare('SELECT profile_id FROM usage_plan_weeks_v1 WHERE week_start=?')
      .bind('2027-01-11').all();
    assert.deepEqual(automaticWeeks.results,[{profile_id:childId}]);
    assert.deepEqual(withoutPlans(await snapshot()),withoutPlans(marked));
    console.log('PASS automatic plan eligibility: bound marker, empty or missing lists, system switches, wildcard legacy setup and rollover; ledger unchanged');
    console.log('PASS execution allowlist: two bound profiles; each moved a routine and changed a budget; revoked preview denied; retained profile still saves; independent preview and rollover; ledger unchanged');
    console.log('PASS split profile gates: two preview and rollover profiles, one browser and machine execution profile');
    console.log('PASS single target profile and rollover: two valid Guardian and machine bindings; parent init and save with execution off; denied GET/POST/PUT and machine read; missing/empty/changed target; plans, raw ledgers and ACK retained');
  }});
