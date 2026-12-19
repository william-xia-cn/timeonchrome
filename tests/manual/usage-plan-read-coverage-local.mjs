import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';
import { testPublishedEvidence } from './usage-plan-published-evidence-local.mjs';

const measuring=process.argv.includes('--measure');
const sourceRoot=process.env.PLAN_SOURCE_ROOT;
const publicCode=data=>data.code??data.error?.code??null;
if(measuring) {
  const delay=Number(process.env.PLAN_D1_DELAY_MS??140);
  let enabled=false, outstanding=0, concurrent=0, rounds=0, revoke=null;
  const calls={DB:0,RUNTIME_DB:0};
  const statements={DB:0,RUNTIME_DB:0};
  const probe=async entry=>{
    if(!enabled) return;
    if(!entry){outstanding--;return;}
    assert(entry.queries.every(sql=>/^\s*(SELECT\b|WITH\b|INSERT INTO usage_plan_evidence_sequence_v1\b)/i.test(sql)),
      'only plan evidence sequencing may write');
    if(revoke&&entry.key==='RUNTIME_DB'&&entry.queries.some(sql=>sql.includes('effective_app_clock_v1'))){
      const revokeMachine=revoke;
      revoke=null;
      await revokeMachine();
    }
    calls[entry.key]++;
    statements[entry.key]+=entry.queries.length;
    if(outstanding++===0) rounds++;
    concurrent=Math.max(concurrent,outstanding);
    await setTimeout(delay);
  };
  await testPublishedEvidence({sourceRoot,measurement:{probe,run:async fixture=>{
    if(process.argv.includes('--revoke')) revoke=()=>fixture.rd.prepare(
      'UPDATE runtime_machines_v2 SET revoked_at_ms=? WHERE id=?').bind(fixture.now,fixture.machineId).run();
    const start=performance.now();
    enabled=true;
    const {status,data}=await fixture.read();
    const elapsed=Math.round(performance.now()-start);
    const metrics={delay,status,code:publicCode(data),elapsed,calls:{...calls},statements:{...statements},
      injectedNonOverlappingGroups:rounds,maxConcurrent:concurrent,balance:data.balance??null};
    enabled=false;
    console.log(JSON.stringify(metrics));
    if(process.env.PLAN_EXPECT_STATUS) assert.equal(status,Number(process.env.PLAN_EXPECT_STATUS));
    if(status===503) assert.equal(metrics.code,'USAGE_PLAN_UNAVAILABLE');
    if(status===409) assert.equal(metrics.code,'USAGE_PLAN_SCOPE_CHANGED');
    if(status===200) assert.equal(data.balance.weekUsedRestSeconds,600);
  }}});
} else {
  const baseline=process.argv.includes('--baseline-coverage');
  await testPublishedEvidence({sourceRoot,coverage:async({fixture,plan,snapshot,appPublish,webPublish,webRaw,exec,
    dates,occasionalUser})=>{
    const {gd,rd,now,accountId,childId,machineId}=fixture;
    const yesterday=dates.at(-2),today=dates.at(-1);
    const stats=evidence=>dates.map(date=>{
      const day=evidence.days[date];
      return [date,day?.status??null,day?.actualRestSeconds??null];
    });
    const evidence=await fixture.readEvidence();
    const readSequence=()=>gd.prepare('SELECT sequence FROM usage_plan_evidence_sequence_v1 WHERE profile_id=?')
      .bind(childId).first('sequence');
    assert.equal(await readSequence(),null,'evidence preview does not publish an execution cursor');
    const parallel=async()=>{
      const candidates=await Promise.all([fixture.read(),fixture.read()]);
      const first=candidates.find(result=>result.status===200);
      assert(first,JSON.stringify(candidates));
      for(const result of candidates){
        if(result.status===200)assert.deepEqual(result.data,first.data);
        else {
          assert.equal(result.status,503);
          assert.equal(publicCode(result.data),'USAGE_PLAN_UNAVAILABLE');
        }
      }
      return first.data;
    };
    const first=baseline?await plan():await parallel();
    const before=await snapshot();
    console.log(JSON.stringify({days:stats(evidence),balance:first.balance,usageRevision:first.usageRevision}));
    if(baseline) {
      assert.equal(first.balance.confirmed,false);
      assert(evidence.days[dates[0]].status==='unconfirmed');
      return;
    }
    assert.deepEqual(stats(evidence),dates.map((date,i)=>[date,'confirmed',i===2?130:100]));
    assert.equal(first.balance.usedRestSeconds,100);
    assert.equal(first.balance.dayRemainingSeconds,7100);
    assert.equal(first.balance.weekUsedRestSeconds,630);
    assert.equal(first.balance.weekRemainingSeconds,35370);
    assert.deepEqual(await plan(),first,'same evidence preserves sequence and digest');
    assert.deepEqual(await snapshot(),before,'original use/account/config/ACK/plan state unchanged');
    const clock=async()=>[
      await gd.prepare('SELECT revision FROM effective_web_clock_v1 WHERE profile_id=?').bind(childId).first('revision'),
      await rd.prepare('SELECT revision FROM effective_app_clock_v1 WHERE account=? AND child=?').bind(accountId,childId).first('revision'),
    ];
    const initialClock=await clock();
    const sequenceBeforeWake=await readSequence();
    assert.equal(sequenceBeforeWake,first.usageRevision-first.revision);
    assert.equal((await fixture.readEvidence()).executionSequence+1,sequenceBeforeWake,
      'first publish advances one beyond the legacy floor even with concurrent readers');

    // 最近可见滚到当天，只影响有同日观察而仍缺发布的当天。
    await exec(rd,'UPDATE runtime_machine_users_v2 SET last_seen_at_ms=? WHERE machine_id=? AND local_user_id=?',
      now,machineId,occasionalUser);
    const awake=await parallel();
    assert.equal(await readSequence(),sequenceBeforeWake+1,'concurrent readers allocate one new revision');
    assert.equal(awake.balance.confirmed,false);
    assert.deepEqual(await clock(),initialClock,'last-seen is not an accounting revision');
    assert(awake.usageRevision>first.usageRevision);
    assert.notEqual(awake.digest,first.digest);
    const awakeDays=stats(await fixture.readEvidence());
    assert.deepEqual(awakeDays.slice(0,-1),stats(evidence).slice(0,-1));
    assert.equal(awakeDays.at(-1)[1],'unconfirmed');
    await appPublish(today,1,{rest:20,user:occasionalUser,assignment:2267});
    const afterUpload=await plan();
    assert(afterUpload.usageRevision>awake.usageRevision);
    assert.equal(afterUpload.balance.weekUsedRestSeconds,650);
    assert.equal(afterUpload.balance.usedRestSeconds,120);

    // 已配置为安静的浏览器历史日迟到原段先使该日缺证，不能用未知周覆盖可信单日。
    const clockBeforeLate=await clock();
    const late=await webRaw(40,1,yesterday,'old-web');
    const waiting=await plan();
    assert.deepEqual(await clock(),clockBeforeLate);
    assert(waiting.usageRevision>afterUpload.usageRevision);
    assert.equal(waiting.balance.confirmed,true);
    assert.equal(waiting.balance.usedRestSeconds,120);
    assert.equal(waiting.balance.weekRemainingSeconds,null);
    assert.equal((await fixture.readEvidence()).days[yesterday].code,'SOURCE_COVERAGE_UNKNOWN');
    await webPublish(yesterday,1,[late],'old-web');
    const latePublished=await plan();
    assert(latePublished.usageRevision>waiting.usageRevision);
    assert.equal(latePublished.balance.weekUsedRestSeconds,690);
    await exec(gd,"UPDATE devices SET unbound_at=? WHERE id='old-web'",now);
    assert.deepEqual(await plan(),latePublished,'historical publication stays counted after unbind');

    // 另一日接收了尚未发布的应用清单。缺证可影响周但不影响今日。
    const pendingClock=await clock();
    await appPublish(dates[0],1,{rest:10,user:occasionalUser,assignment:2267,publish:false});
    const pending=await plan();
    assert(pending.usageRevision>latePublished.usageRevision);
    assert.equal(pending.balance.weekUsedRestSeconds,null);
    assert.equal(pending.balance.usedRestSeconds,120);
    assert.deepEqual(await clock(),pendingClock);
    await exec(rd,'DELETE FROM runtime_application_account_manifests_v1 WHERE id=?','app-'+dates[0]+'-1-2267');
    // 撤掉合成待发布内容后仍不得重复使用旧序号。
    const recovered=await plan();
    assert(recovered.usageRevision>pending.usageRevision);
    assert.equal(recovered.balance.weekUsedRestSeconds,690);
    assert.deepEqual(await clock(),pendingClock);
    assert.deepEqual(await plan(),recovered);

    // 北京换日后，到得更迟的旧日读不得覆盖当前执行修订。
    const previousDay=Date.parse(today+'T00:00:00+08:00')-1;
    const oldDay=await fixture.readEvidence(yesterday,previousDay,true);
    assert.equal(oldDay.fingerprint,null);
    assert.equal(await readSequence(),recovered.usageRevision-recovered.revision);
    assert.deepEqual(await plan(),recovered);

    // 同设备同发布截止内多出的事实阻止历史日确认，当前日仍用已证余额。
    const extra=await webRaw(5,2,yesterday,'old-web');
    const secondExtra=await webRaw(1,3,yesterday,'old-web');
    const mismatched=await plan();
    assert(mismatched.usageRevision>recovered.usageRevision);
    assert.equal(mismatched.balance.usedRestSeconds,120);
    assert.equal(mismatched.balance.weekUsedRestSeconds,null);
    await exec(gd,'DELETE FROM usage_segments_v1 WHERE id=?',secondExtra.id);
    assert.equal((await plan()).balance.weekUsedRestSeconds,690);
    await exec(gd,'DELETE FROM usage_segments_v1 WHERE id=?',extra.id);
    assert.equal((await plan()).balance.weekUsedRestSeconds,690);

    // 零时间戳和空的观察记录不是长期静默的证明。
    const beforeMissingClock=await clock();
    await exec(gd,"UPDATE devices SET last_seen=0,unbound_at=NULL WHERE id='old-web'");
    const missingObservation=await plan();
    assert(missingObservation.usageRevision>recovered.usageRevision);
    assert.equal(missingObservation.balance.confirmed,false);
    assert.deepEqual(await clock(),beforeMissingClock);

    // 新的暂存和失败发布不会在空来源下自动补零。
    await exec(gd,'DELETE FROM device_account_heads_v2 WHERE date=?',dates[1]);
    await plan();
    const empty=(await fixture.readEvidence()).days[dates[1]];
    assert.equal(empty.status,'unconfirmed');
    assert.equal(empty.code,'SOURCE_COVERAGE_UNKNOWN');
    console.log('PASS six days, both sides of 2267 visibility, wake, pending, late publish, unbind, monotonic revision, confirmed day and unknown week');
  }});
}
