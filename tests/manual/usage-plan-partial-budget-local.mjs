import assert from 'node:assert/strict';
import { testPublishedEvidence } from './usage-plan-published-evidence-local.mjs';
import { createUsagePlanExecution, digestPlan, usagePlanFacts, validateUsagePlanBudgetProof }
  from '../../extension/core/usage-plan-execution.js';
import { confirmForcedUseAdmission, prepareForcedUseAdmission } from '../../extension/core/forced-use-admission.js';

// 12/22 已核实的网页分桶秒数、周表额度及两个更正量。身份、分段分布、缺证与到齐顺序均为隔离构造。
const accept='application/vnd.timeonchrome.budget-proof-v1+json';
const now=Date.parse('2026-12-22T23:59:55+08:00');
const config={forcedUsePolicyV1:{schemaVersion:1,enabled:true,reminderIntervalMinutes:30,
  quotaOverrunMinutes:{dailyStudy:null,dailyComposite:null,dailyRest:120,dailyOnline:null,weeklyRest:1,domain:null},
  advisoryWindowDailyMaxMinutes:null}};
await testPublishedEvidence({formalDeviceEndpoint:true,
  fixtureOptions:{weekStart:'2026-12-21',now,dayRestMinutes:30,weekRestMinutes:900},
  coverage:async({fixture,browserParams,plan,snapshot,webRaw,webPublish,appPublish,exec,dates,inactiveUser})=>{
    const {gd,rd,childId,machineId,accountId}=fixture;
    const [monday,tuesday]=dates, device='browser-fixture';
    const scope={childId,bindingId:device,policyVersion:1};
    const browser=createUsagePlanExecution({readScope:async()=>scope});
    const entry={config,usage:{ok:false},dateKey:tuesday,identityKey:'local',ruleKey:'fixture',forcedUsageSeconds:0,
      domain:'example.test',observedAt:now,quotaBucket:'composite',classification:'pending_composite'};
    const fetchProof=async(expected,complete=false)=>{
      const before=await snapshot();
      const legacy=await fixture.read(browserParams);
      assert.equal(legacy.status,200,JSON.stringify(legacy.data));
      const result=await fixture.dispatch({...browserParams,headers:{Accept:accept}});
      const data=await result.json();
      assert.equal(result.status,200,JSON.stringify(data));
      assert.equal(result.headers.get('content-type'),accept);
      assert.deepEqual(data.plan,legacy.data);
      const machine=await plan();
      assert.deepEqual(machine.balance,legacy.data.balance);
      assert(!('proof' in machine));
      assert.equal(data.plan.balance.confirmed,complete);
      const proof=await validateUsagePlanBudgetProof(data.proof,data.plan);
      assert.ok(proof);
      assert.deepEqual([proof.dayRestFloorSeconds,proof.compositeFloorSeconds],expected);
      assert.equal(proof.weekRestFloorSeconds,100+expected[0]);
      const negotiated=await fixture.dispatch({headers:{Accept:accept+', application/json'}});
      const payload=await negotiated.json();
      assert.equal(negotiated.status,200,JSON.stringify(payload));
      assert.equal(negotiated.headers.get('content-type'),accept);
      assert.match(negotiated.headers.get('vary'),/Accept/i);
      assert.deepEqual(payload.plan,machine);
      assert.notEqual(machine.digest,data.plan.digest);
      const native=await validateUsagePlanBudgetProof(payload.proof,machine);
      assert.ok(native);
      assert.deepEqual([native.dayRestFloorSeconds,native.compositeFloorSeconds,native.weekRestFloorSeconds],
        [...expected,proof.weekRestFloorSeconds]);
      assert.equal(await validateUsagePlanBudgetProof(payload.proof,data.plan),null);
      if(expected[0]===1833){
        for(const Accept of [accept+';q=0, application/json','*/*',accept+';q=invalid']){
          assert.deepEqual((await fixture.read({headers:{Accept}})).data,machine);
        }
      }
      assert.ok(['adopted','unchanged'].includes(await browser.adoptAuthenticated(data.plan,scope)));
      const selection={...browser.select(now,scope),proof};
      assert.equal(selection.plan.restSeconds,1800);
      assert.equal(selection.plan.weekRestSeconds,54000);
      assert.equal(selection.plan.compositeSeconds,3600);
      assert.deepEqual(await snapshot(),before);
      return selection;
    };
    const seen=async value=>exec(rd,'UPDATE runtime_machine_users_v2 SET last_seen_at_ms=? WHERE machine_id=? AND local_user_id=?',
      value,machineId,inactiveUser);
    await seen(now-120000);
    await appPublish(tuesday,2);
    const rows=[];
    const add=async(n,category,domain,at)=>{
      const mode=category==='restricted'?'rest':'composite';
      const row=await webRaw(n,rows.length+1,tuesday,device,{domain,mode,targetClassificationAtTime:category,
        quotaBucketAtTime:mode,startMs:Date.parse(tuesday+'T'+at+':00+08:00')});
      rows.push(row);
      return row;
    };
    await add(1531,'restricted','rest.example','12:00');
    await add(1112,'composite','other.example','14:00');
    const first=await add(641,'pending_composite','a.example','15:00');
    await webPublish(tuesday,2,rows);
    const under=await fetchProof([1531,1753]);
    assert.equal(prepareForcedUseAdmission({...entry,executionPlan:under}).action,'allow');
    // 对照 21:51:04–21:54:04 的 180 秒，使用两侧实数。夹具分段时间与发布次序不代表现场同步时间。
    const beforeCrossing=await add(1969,'pending_composite','b.example','19:00');
    await webPublish(tuesday,3,rows);
    const beforeLimit=await fetchProof([1653,3722]);
    assert.equal(prepareForcedUseAdmission({...entry,executionPlan:beforeLimit}).action,'allow');
    const crossing=await add(180,'pending_composite','b.example','20:00');
    await webPublish(tuesday,4,rows);
    const atLimit=await fetchProof([1833,3902]);
    const prompt=prepareForcedUseAdmission({...entry,executionPlan:atLimit});
    assert.equal(prompt.action,'confirm');
    assert.deepEqual(prompt.reasons,['dailyRest']);
    const ack=confirmForcedUseAdmission(prompt,prompt,null);
    assert.ok(ack.ok);
    const allowed={...entry,executionPlan:atLimit,reminderState:ack.state};
    assert.equal(prepareForcedUseAdmission(allowed).action,'allow');
    assert.equal(prepareForcedUseAdmission({...allowed,forcedUsageSeconds:1800}).kind,'repeat');
    const remaining=await add(4053,'pending_composite','b.example','20:10');
    await webPublish(tuesday,5,rows);
    const web=await fetchProof([5886,7955]);
    assert.deepEqual(usagePlanFacts({...web,proof:null},'composite').reasons,[]);
    assert.deepEqual(usagePlanFacts(web,'composite').reasons,['dailyRest']);
    const firstPrompt=prepareForcedUseAdmission({...entry,executionPlan:web});
    assert.equal(firstPrompt.action,'confirm');
    assert.deepEqual(firstPrompt.reasons,['dailyRest']);
    await appPublish(tuesday,3,{unclassified:6,study:1296,special:24988});
    const partial=await fetchProof([5892,7961]);
    assert.equal(prepareForcedUseAdmission({...entry,executionPlan:partial}).action,'confirm');
    await seen(Date.parse(monday+'T00:00:00+08:00')-1);
    const recovered=await fetchProof([5892,7961],true);
    assert.equal(prepareForcedUseAdmission({...allowed,executionPlan:recovered}).action,'allow');
    assert.equal(recovered.balance.usedRestSeconds,5892);
    assert.equal(recovered.balance.dayRemainingSeconds,0);
    // 以同一组已发布原段追加隔离更正，读取前后核对原段无变化。
    const raw=()=>gd.prepare('SELECT * FROM usage_segments_v1 ORDER BY id').all();
    const original=(await raw()).results;
    for(const fact of [first,beforeCrossing,crossing,remaining]){
      await exec(gd,`INSERT INTO usage_accounting_correction_batches_v1
        (id,profile_id,device_id,date,domain,segment_count,duration_seconds,reason_code,approved_by_account_id,created_at)
        VALUES(?,?,?,?,?,1,?,'fixture-approved',?,?)`,fact.id,childId,device,tuesday,fact.domain,fact.durationSeconds,accountId,now);
      await exec(gd,`INSERT INTO usage_segment_corrections_v1
        (id,batch_id,segment_id,profile_id,device_id,date,domain,start_ms,end_ms,duration_seconds,channel,original_mode,
        original_target_classification,original_quota_bucket,effective_mode,effective_target_classification,
        effective_quota_bucket,reason_code,approved_by_account_id,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,'active','composite','pending_composite','composite',
          'rest','restricted','rest','fixture-approved',?,?)`,
        fact.id,fact.id,fact.id,childId,device,tuesday,fact.domain,fact.startMs,fact.endMs,fact.durationSeconds,accountId,now);
    }
    const corrected=await fetchProof([8374,1118],true);
    assert.deepEqual(usagePlanFacts(corrected,'rest').reasons,['dailyRest']);
    assert.deepEqual(usagePlanFacts(corrected,'composite').reasons,[]);
    assert.equal(prepareForcedUseAdmission({...entry,executionPlan:corrected}).action,'allow');
    assert.equal(prepareForcedUseAdmission({...entry,executionPlan:corrected,classification:'restricted',
      quotaBucket:'rest'}).action,'confirm');
    // 以下只有阈值取自本次周表。假设更高的周用量，独立验证周强行使用的 1 分钟上限。
    for(const [weekRestFloorSeconds,action] of [[53999,'allow'],[54000,'confirm'],[54059,'confirm'],[54060,'block']]){
      const proof={...beforeLimit.proof,weekRestFloorSeconds};
      proof.digest=await digestPlan(proof);
      const simulated={...beforeLimit,proof};
      const weekly=prepareForcedUseAdmission({...entry,classification:'restricted',quotaBucket:'rest',executionPlan:simulated});
      assert.equal(weekly.action,action);
      assert.deepEqual(weekly.reasons,action==='allow'?[]:['weeklyRest']);
    }
    assert.deepEqual((await raw()).results,original);
    console.log('PASS isolated D1 → Runtime/Guardian → Extension: 1653 allowed, 1833 prompt/ACK/repeat, 5886 prompt, 5892 recovery, 8374 corrected, v1 intact');
  }});
