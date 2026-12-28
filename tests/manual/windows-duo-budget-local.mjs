import assert from 'node:assert/strict';
import {testPublishedEvidence} from './usage-plan-published-evidence-local.mjs';
import {createUsagePlanExecution,decideUsagePlanAccess,usagePlanFacts,validateUsagePlanBudgetProof} from '../../extension/core/usage-plan-execution.js';

// 只回放两台 Windows 的脱敏日汇总及预算。小时分布、观察时点、设备身份、网页补报和边界负载为夹具。
// 历史没有逐窗属性。只有额外给定已验证的辅助窗证据，才模拟不产生对应的消费。
const now=Date.parse('2026-12-29T16:00:00+08:00');
const accept='application/vnd.timeonchrome.budget-proof-v1+json';
const mini={helper:430+590, ordinary:116+20+11+5+2,other:228};
const x1={helper:2671+953,ordinary:118+82};
assert.equal(mini.helper+mini.ordinary+mini.other,1402);
assert.equal(x1.helper+x1.ordinary,3824);
await testPublishedEvidence({
  fixtureOptions:{weekStart:'2026-12-28',now,parentPreview:true,assignmentVersion:1,
    dayRestMinutes:120,weekRestMinutes:71,compositeMinutes:{monday:120,tuesday:120}},
  async verifySources({fixture,browserParams,snapshot,appPublish,webPublish,webRaw,exec,dates}){
    const {gd,rd,childId,otherMachineToken}=fixture;
    const [mon,tue]=dates;
    const prior=Date.parse(mon+'T00:00:00+08:00')-1;
    const a='browser-fixture',b='browser-secondary',otherToken='secondary-browser-fixture-000000000';
    const scopes=[a,b].map(bindingId=>({childId,bindingId,policyVersion:1}));
    const sessions=scopes.map(scope=>createUsagePlanExecution({readScope:async()=>scope}));
    const second={machine:'other-fixture',user:'isolated-secondary-user-00000000000000000',assignment:2};
    await exec(gd,'UPDATE devices SET last_seen=?',now);
    await exec(gd,"INSERT INTO devices VALUES(?,?,?,'bound',1,?,?,NULL)",b,childId,otherToken,now,prior);
    await exec(rd,'UPDATE runtime_machines_v2 SET created_at_ms=? WHERE id=?',prior-1,second.machine);
    await exec(rd,`INSERT INTO runtime_machine_users_v2
      (machine_id,local_user_id,display_name,first_seen_at_ms,last_seen_at_ms,session_active,policy_state)
      VALUES(?,?,'fixture',?,?,0,'applied')`,second.machine,second.user,prior,now-120000);
    await exec(rd,"INSERT INTO runtime_user_assignments_v2 VALUES(?,?,?,?,1,'override',?,?)",
      second.machine,second.user,second.assignment,childId,prior,prior);
    const machineB={credential:otherMachineToken,path:fixture.planPath.split('?')[0]+'?'+new URLSearchParams({
      contract:'usage-plan-execution-v1',localUserId:second.user,assignmentVersion:'2'})};
    // 周一已知应用复合 4226 秒，构造完整周一以隔离周二缺报。
    await appPublish(mon,1,{unclassified:4226});
    await appPublish(mon,1,second);
    await webPublish(mon,1,[],a);
    await webPublish(mon,1,[],b);
    await webPublish(tue,1,[],a);
    async function check(composite,used,complete){
      const before=await snapshot();
      const plans=[];
      for(const [i,client] of [browserParams,{...browserParams,credential:otherToken},{},machineB].entries()){
        const {status,data}=await fixture.read({...client,headers:{Accept:accept}});
        assert.equal(status,200,JSON.stringify(data.code));
        const {plan}=data;
        const proof=await validateUsagePlanBudgetProof(data.proof,plan);
        assert.ok(proof);
        assert.deepEqual([proof.compositeFloorSeconds,proof.dayRestFloorSeconds,proof.weekRestFloorSeconds],
          [composite,used,used]);
        assert.deepEqual([plan.balance.confirmed,plan.balance.dayRemainingSeconds,plan.balance.weekRemainingSeconds],
          [complete,complete?Math.max(0,7200-used):null,complete?Math.max(0,4260-used):null]);
        if(i<2){
          assert.ok(['adopted','unchanged'].includes(await sessions[i].adoptAuthenticated(plan,scopes[i])));
          const selection={...sessions[i].select(now,scopes[i]),proof};
          assert.deepEqual(selection.balance,complete?plan.balance:null);
          const reasons=[...(used>=7200?['dailyRest']:[]),...(used>=4260?['weeklyRest']:[])];
          // 夹具 16 点只开放休息，复合窗口为 08–12，独立的时段限制仍须保留。
          assert.deepEqual(usagePlanFacts(selection,'composite'),{windowOpen:false,reasons});
          assert.deepEqual(decideUsagePlanAccess(selection,{nature:'composite',allowQuotaConfirmation:true}),
            {action:'block',reasons:['timeWindow']});
          for(const allowQuotaConfirmation of [false,true]){
            const action=reasons.length?(allowQuotaConfirmation?'confirm':'block'):'allow';
            assert.deepEqual(decideUsagePlanAccess(selection,{nature:'rest',allowQuotaConfirmation}),{action,reasons});
          }
          assert.equal(decideUsagePlanAccess(selection,{nature:'study'}).action,'allow');
        }
        plans.push(plan);
      }
      assert.equal(new Set(plans.map(x=>x.bindingId)).size,4);
      assert.equal(new Set(plans.map(x=>x.revision)).size,1);
      assert.equal(new Set(plans.map(x=>x.usageRevision)).size,1);
      assert.deepEqual(await snapshot(),before);
      console.log('PASS 两机及两浏览器', {composite,used,complete});
    }
    await appPublish(tue,19,{unclassified:mini.ordinary+mini.helper,other:mini.other});
    await appPublish(tue,44,{...second,unclassified:x1.ordinary+x1.helper});
    await check(4998,0,false);
    await appPublish(tue,20,{unclassified:mini.ordinary,other:mini.other});
    await appPublish(tue,45,{...second,unclassified:x1.ordinary});
    await check(354,0,false);
    // 缺一路网页时，借用触发周到限的最后一秒，及日到限。
    for(const [revision,used] of [[46,4259],[47,4260],[48,7200]]){
      await appPublish(tue,revision,{...second,unclassified:7200+used-mini.ordinary});
      await check(7200+used,used,false);
    }
    await appPublish(tue,49,{...second,unclassified:x1.ordinary});
    await webPublish(tue,1,[],b);
    await check(354,0,true);
    await webPublish(tue,2,[await webRaw(9,1,tue,b)],b);
    await check(354,9,true);
    await check(354,9,true);
  }
});
