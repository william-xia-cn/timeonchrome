import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { testPublishedEvidence } from '../manual/usage-plan-published-evidence-local.mjs';

let beforePublish;
function pauseNextPublish() {
  assert.equal(beforePublish,undefined);
  const reached=Promise.withResolvers();
  const resume=Promise.withResolvers();
  beforePublish=()=>{
    beforePublish=undefined;
    reached.resolve();
    return resume.promise;
  };
  return {reached:reached.promise,resume:resume.resolve};
}

await testPublishedEvidence({formalDeviceEndpoint:true,measurement:{
  probe(query) {
    if(query?.key==='DB'&&query.queries.some(sql=>sql.startsWith('INSERT INTO usage_plan_evidence_sequence_v1')))
      return beforePublish?.();
  },
  async run(fixture) {
    const {gd,rd,childId,accountId,machineId,now,browserToken}=fixture;
    const execute=(db,sql,...params)=>db.prepare(sql).bind(...params).run();
    const guardian=(sql,...params)=>execute(gd,sql,...params);
    const runtime=(sql,...params)=>execute(rd,sql,...params);
    const machine=()=>fixture.read();
    const browser=()=>fixture.read({worker:'guardian-fixture',credential:browserToken,
      origin:'https://guardian-api.william-xia-cn.workers.dev',path:'/device/usage-plan-execution/v1?contract=usage-plan-execution-v1'});
    const sequence=()=>gd.prepare('SELECT * FROM usage_plan_evidence_sequence_v1 WHERE profile_id=?').bind(childId).first();
    const advanceEvidence=()=>guardian('UPDATE effective_web_clock_v1 SET revision=revision+1 WHERE profile_id=?',childId);
    const readDuringPublish=async (losingRead,whilePaused)=>{
      const gate=pauseNextPublish();
      const pending=losingRead();
      try {
        await Promise.race([gate.reached,pending.then(response=>assert.fail(`请求未进入写入点 (${response.status})`))]);
        await whilePaused(pending);
      } finally {
        gate.resume();
      }
      return pending;
    };
    const expect=(response,code,reason)=>assert.equal(response?.status,code,`${reason} ${JSON.stringify(response?.data)}`);
    const collide=async (loser,winner,afterWinner=()=>{})=>{
      let winningResponse,winningSequence;
      const losingResponse=await readDuringPublish(loser,async()=>{
        winningResponse=await winner();
        expect(winningResponse,200,'抢先请求应成功');
        winningSequence=await sequence();
        assert.equal(winningSequence.sequence,winningResponse.data.usageRevision-winningResponse.data.revision);
        await afterWinner(winningSequence);
      });
      return {winningResponse,losingResponse,winningSequence};
    };

    await guardian(`CREATE TRIGGER reject_sequence_rewrite BEFORE UPDATE ON usage_plan_evidence_sequence_v1
      WHEN OLD.through_date=NEW.through_date AND OLD.fingerprint=NEW.fingerprint AND OLD.sequence=NEW.sequence
      BEGIN SELECT RAISE(ABORT,'fixture duplicate write'); END`);

    assert.equal(await sequence(),null);
    const inserted=await collide(browser,machine);
    assert.deepEqual(await sequence(),inserted.winningSequence);
    await advanceEvidence();
    const updated=await collide(machine,browser);
    assert(updated.winningSequence.sequence>inserted.winningSequence.sequence);
    assert.deepEqual(await sequence(),updated.winningSequence);
    console.log(`同证据首写 ${inserted.winningResponse.status}/${inserted.losingResponse.status}，更新 ${updated.winningResponse.status}/${updated.losingResponse.status}`);
    for(const {winningResponse,losingResponse} of [inserted,updated]) {
      expect(losingResponse,200,'同范围同证据应复用');
      assert.equal(losingResponse.data.usageRevision,winningResponse.data.usageRevision);
      assert.deepEqual(losingResponse.data.balance,winningResponse.data.balance);
      assert.notEqual(losingResponse.data.bindingId,winningResponse.data.bindingId);
    }
    assert.deepEqual((await browser()).data,updated.winningResponse.data);

    await advanceEvidence();
    const distinct=await collide(browser,async()=>{
      await advanceEvidence();
      return machine();
    });
    expect(distinct.losingResponse,503,'不同证据仍拒绝');
    assert.deepEqual(await sequence(),distinct.winningSequence);

    // 修改隔离游标，覆盖比当前要求低的序号、日期变化和档案版本变化。
    for (const {change,restore,label} of [
      {change:()=>guardian('UPDATE usage_plan_evidence_sequence_v1 SET sequence=1'),
        restore:winner=>guardian('UPDATE usage_plan_evidence_sequence_v1 SET sequence=?',winner.sequence),label:'旧序号'},
      {change:()=>guardian("UPDATE usage_plan_evidence_sequence_v1 SET through_date='2026-12-20'"),
        restore:winner=>guardian('UPDATE usage_plan_evidence_sequence_v1 SET through_date=?',winner.through_date),label:'日期变化'},
      {change:()=>guardian('UPDATE profiles SET version=version+1 WHERE id=?',childId),
        restore:()=>guardian('UPDATE profiles SET version=version-1 WHERE id=?',childId),label:'配置版本变化'},
      {change:()=>guardian("UPDATE profiles SET account_id='other-owner' WHERE id=?",childId),
        restore:()=>guardian('UPDATE profiles SET account_id=? WHERE id=?',accountId,childId),label:'档案归属变化'},
    ]) {
      await advanceEvidence();
      let amended;
      const race=await collide(browser,machine,async()=>{
        await change();
        amended=await sequence();
      });
      expect(race.losingResponse,503,label);
      assert.deepEqual(await sequence(),amended,label);
      await restore(race.winningSequence);
    }

    await advanceEvidence();
    const rebind=await collide(browser,machine,()=>guardian("UPDATE devices SET profile_id='other-profile' WHERE profile_id=?",childId));
    expect(rebind.losingResponse,409,'浏览器换绑仍命中执行前复核');
    assert.deepEqual(await sequence(),rebind.winningSequence);
    await guardian("UPDATE devices SET profile_id=? WHERE profile_id='other-profile'",childId);

    await advanceEvidence();
    const revoke=await collide(machine,browser,()=>runtime('UPDATE runtime_machines_v2 SET revoked_at_ms=? WHERE id=?',now,machineId));
    expect(revoke.losingResponse,409,'机器撤销仍命中执行前复核');
    assert.deepEqual(await sequence(),revoke.winningSequence);
    await runtime('UPDATE runtime_machines_v2 SET revoked_at_ms=NULL WHERE id=?',machineId);

    await advanceEvidence();
    let atDeadline;
    const timedOut=await readDuringPublish(machine,async pending=>{
      expect(await browser(),200,'机器等待时浏览器可以发布');
      atDeadline=await sequence();
      expect(await Promise.race([pending,delay(6500,null,{ref:false})]),503,'超时后不得采纳序号');
    });
    assert.equal(timedOut.data.error?.code,'USAGE_PLAN_UNAVAILABLE');
    assert.deepEqual(await sequence(),atDeadline);

    await advanceEvidence();
    await guardian(`CREATE TRIGGER fail_sequence_update BEFORE UPDATE ON usage_plan_evidence_sequence_v1
      BEGIN SELECT RAISE(ABORT,'fixture sequence failure'); END`);
    expect(await browser(),503,'D1 错误不得对外返回计划');
    assert.deepEqual(await sequence(),atDeadline);
    console.log('不同证据、旧序号、日期变化、配置版本、归属、换绑、撤销、超时及 D1 错误均通过');
  },
}});
