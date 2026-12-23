import assert from 'node:assert/strict';
import { testPublishedEvidence } from './usage-plan-published-evidence-local.mjs';

const study={mode:'study',targetClassificationAtTime:null,quotaBucketAtTime:'study'};
const composite={mode:'composite',targetClassificationAtTime:'composite',quotaBucketAtTime:'composite'};
const midnight=date=>Date.parse(date+'T00:00:00+08:00');

await testPublishedEvidence({formalDeviceEndpoint:true,fixtureOptions:{parentPreview:true,weekRestMinutes:1260,dayRestMinutes:180},
  coverage:async({fixture,plan,snapshot,appPublish,webPublish,webRaw,exec,dates,occasionalUser,browserParams})=>{
    const {gd,childId,now}=fixture;
    const [monday,tuesday,wednesday,thursday,friday,today]=dates;
    const device='browser-fixture', secondDevice='old-web';
    const unknown=[];
    for(let i=0;i<8;i++)unknown.push(await webRaw(2,10+i,monday,device,study));
    const startMs=Date.parse(monday+'T23:07:00+08:00');
    const one=await webRaw(1,1,monday,device,{...composite,startMs});
    const ninety=await webRaw(90,2,monday,device,{...composite,startMs});
    const extra=await webRaw(5,3,monday,device,{...composite,startMs});
    const publishedRest=await webRaw(464,4,monday,device);
    const members=[one,ninety,publishedRest,...unknown];
    const changeMetadata=rows=>rows.map(row=>({...row,firstSeenAt:null,lastSeenAt:null,segmentsCount:row.segmentsCount+1}));
    const mondayId=await webPublish(monday,102,members,device,changeMetadata);
    const fridayFact=await webRaw(3,1,friday,secondDevice,study);
    await webPublish(friday,175,[fridayFact],secondDevice,changeMetadata);
    await appPublish(monday,269,{rest:9934,blocked:13285});
    await appPublish(tuesday,246,{rest:19873});
    const wedBrowser=await webRaw(3820,1,wednesday,device,composite);
    await webPublish(wednesday,2,[wedBrowser]);
    await appPublish(wednesday,278,{rest:18147});
    // 本地脱敏构造中的第二份应用清单 r1 原由夹具产生 30 秒。
    await appPublish(thursday,2,{rest:16001});
    await appPublish(friday,2,{rest:668});
    await appPublish(today,2);

    const expectedRest=[23683,19873,18397,16001,668,0];
    const restByDay=evidence=>dates.map(date=>evidence.days[date]?.actualRestSeconds);
    const preview=async(method='GET',body)=>{
      const response=await fixture.manage(method,body);
      assert.equal(response.status,200,JSON.stringify(response.data));
      return response.data;
    };
    const visible=async()=>{
      const response=await fixture.read(browserParams);
      assert.equal(response.status,200,JSON.stringify(response.data));
      return response.data;
    };
    const first=await plan(), exact=await fixture.readEvidence();
    assert.equal(exact.webToleranceSeconds,5);
    assert.equal(exact.days[monday].actualCompositeSeconds,91,'同起点的 1／90 秒都是发布成员');
    assert.equal(exact.days[monday].legacyBorrowSeconds,0);
    assert.deepEqual(restByDay(exact),[23683,19873,18177,16001,668,0]);
    assert.deepEqual((await visible()).balance,first.balance);
    assert.equal(first.balance.dayRemainingSeconds,10800);
    assert.equal(first.balance.weekUsedRestSeconds,78622);
    assert.equal(first.balance.weekRemainingSeconds,0);
    const settled=await preview();
    assert.equal(settled.occupancy.days[wednesday].borrowedSeconds,220);
    assert.deepEqual(dates.map(date=>settled.occupancy.days[date].restSeconds),expectedRest);
    assert.equal(settled.occupancy.weekUsedSeconds,78622);
    assert.equal(settled.occupancy.weekRemainingSeconds,0);
    const unchanged=await snapshot();
    assert.deepEqual(await plan(),first);
    assert.equal((await fixture.readEvidence()).webToleranceSeconds,5);
    assert.deepEqual(await snapshot(),unchanged);

    const approvedBy=fixture.accountId;
    await exec(gd,`INSERT INTO usage_accounting_correction_batches_v1
      (id,profile_id,device_id,date,domain,segment_count,duration_seconds,reason_code,approved_by_account_id,created_at)
      VALUES('fixture-correction',?,?,?,?,1,3,'fixture-approved',?,?)`,
      childId,secondDevice,friday,fridayFact.domain,approvedBy,now);
    await exec(gd,`INSERT INTO usage_segment_corrections_v1
      (id,batch_id,segment_id,profile_id,device_id,date,domain,start_ms,end_ms,duration_seconds,channel,original_mode,
      original_target_classification,original_quota_bucket,effective_mode,effective_target_classification,
      effective_quota_bucket,reason_code,approved_by_account_id,created_at)
      VALUES('fixture-correction','fixture-correction',?,?,?,?,?,?,?,3,'active','study',NULL,'study',
        'rest','restricted','rest','fixture-approved',?,?)`,
      fridayFact.id,childId,secondDevice,friday,fridayFact.domain,fridayFact.startMs,fridayFact.endMs,approvedBy,now);
    const corrected=await plan();
    assert(corrected.usageRevision>first.usageRevision);
    assert.equal(corrected.balance.weekUsedRestSeconds,78625,'已核对更正优先于历史 study 桶');
    assert.equal((await fixture.readEvidence()).webToleranceSeconds,5);
    await exec(gd,"DELETE FROM usage_segment_corrections_v1 WHERE id='fixture-correction'");
    await exec(gd,"DELETE FROM usage_accounting_correction_batches_v1 WHERE id='fixture-correction'");
    assert.equal((await plan()).balance.weekUsedRestSeconds,78622);

    // 增补证据在不同设备、不同日，且显式复合原桶不会被推成历史休息借用。
    const atBuffer=await webRaw(3600,7,friday,device,composite);
    await webPublish(friday,2,[atBuffer]);
    const edge=await webRaw(713,2,friday,secondDevice,{...composite,targetClassificationAtTime:null});
    const delta=await webRaw(175,4,friday,secondDevice,composite);
    await webPublish(friday,176,[fridayFact,edge],secondDevice);
    const atLimit=await plan(), limitEvidence=await fixture.readEvidence();
    assert.equal(limitEvidence.webToleranceSeconds,180);
    assert.equal(limitEvidence.days[friday].explicitCompositeSeconds,713);
    assert.equal(limitEvidence.days[friday].actualCompositeSeconds,4313);
    assert.equal((await preview()).occupancy.days[friday].borrowedSeconds,0);
    assert.equal(atLimit.balance.weekUsedRestSeconds,78622);
    const next=await webRaw(1,3,friday,secondDevice,study);
    await exec(gd,'DELETE FROM usage_segments_v1 WHERE id=?',delta.id);
    const largerDelta=await webRaw(176,4,friday,secondDevice,composite);
    await webPublish(friday,177,[fridayFact,edge,next],secondDevice);
    const over=await plan(), overflow=await fixture.readEvidence();
    assert.equal(overflow.webToleranceSeconds,181);
    assert.equal(overflow.days[monday].code,'WEB_PLAN_TOLERANCE_EXCEEDED');
    assert.equal(overflow.days[friday].code,'WEB_PLAN_TOLERANCE_EXCEEDED');
    assert.equal(overflow.days[monday].observedRestSeconds,23219);
    assert.equal(overflow.days[today].status,'confirmed');
    assert(over.usageRevision>atLimit.usageRevision);
    assert.equal(over.balance.dayRemainingSeconds,10800);
    assert.equal(over.balance.weekUsedRestSeconds,null);
    assert.equal(over.balance.weekRemainingSeconds,null);
    const exhausted=await preview();
    assert.equal(exhausted.occupancy.status,'unconfirmed');
    assert.equal(exhausted.occupancy.weekUsedSeconds,null);
    assert.equal(exhausted.occupancy.weekRemainingSeconds,0);
    const dayEnd=await preview('POST',{expectedRevision:1,operations:[{type:'day-end',date:monday}]});
    assert.equal(dayEnd.canSave,false);
    assert(dayEnd.blockers.some(problem=>problem.code==='DAY_END_EVIDENCE_PENDING'));
    const reduction=await preview('POST',{expectedRevision:1,operations:[{type:'actual-week',weekStart:monday,weekRest:1200}]});
    assert.equal(reduction.canSave,false);
    // 已确认消费与严格下界足以证明降额会扩大超支，不能仅因部分待核而拒绝。
    const minimum=Object.values(overflow.days).reduce((sum,d)=>sum+(d.actualRestSeconds??d.observedRestSeconds??0),0);
    assert(minimum>1260*60);
    assert(reduction.blockers.some(problem=>problem.code==='BUDGET_EXCESS_WORSENED'&&
      problem.weekStart===monday&&problem.type==='rest'&&problem.before===1260&&problem.after===1200),
      JSON.stringify(reduction.blockers));

    // 同档案读取另一北京周，边界重新从 0 累计。
    const previous='2026-12-07';
    const priorFact=await webRaw(180,1,previous,device,study);
    await webPublish(previous,1,[priorFact]);
    await appPublish(previous,1,{rest:45});
    await appPublish(previous,1,{user:occasionalUser,assignment:2267});
    const prior=await fixture.readEvidence(previous,now,false,previous);
    assert.equal(prior.webToleranceSeconds??0,0);
    assert.equal(prior.days[previous].status,'confirmed');
    assert.equal(prior.days[previous].actualRestSeconds,45);
    assert.equal((await fixture.readEvidence()).webToleranceSeconds,181);

    await exec(gd,'DELETE FROM usage_segments_v1 WHERE id IN (?,?,?)',edge.id,next.id,largerDelta.id);
    await webPublish(friday,178,[fridayFact],secondDevice);
    const late=await plan();
    assert(late.usageRevision>over.usageRevision);
    assert.equal(late.balance.weekUsedRestSeconds,78622);
    assert.equal((await fixture.readEvidence()).webToleranceSeconds,5);

    // 清单自身摘要失配不能用原段容差掩盖。
    const stored=await gd.prepare('SELECT manifest_hash FROM device_account_manifests_v2 WHERE id=?').bind(mondayId).first('manifest_hash');
    await exec(gd,'UPDATE device_account_manifests_v2 SET manifest_hash=? WHERE id=?','0'.repeat(64),mondayId);
    assert.equal((await fixture.readEvidence()).days[monday].status,'unconfirmed');
    await exec(gd,'UPDATE device_account_manifests_v2 SET manifest_hash=? WHERE id=?',stored,mondayId);

    // 多条不能截断成一条，缺失发布成员不能用净差配平。
    const excess=await webRaw(1,5,monday,device,{...composite,startMs});
    assert.equal((await fixture.readEvidence()).days[monday].status,'unconfirmed');
    await exec(gd,'DELETE FROM usage_segments_v1 WHERE id=?',excess.id);
    assert.equal((await fixture.readEvidence()).days[monday].actualCompositeSeconds,91);
    await exec(gd,'DELETE FROM usage_segments_v1 WHERE id=?',one.id);
    assert.equal((await fixture.readEvidence()).days[monday].status,'unconfirmed');
    // 隔离夹具还原同一事实，之后单独观察周五的迟到差额。
    await webRaw(1,1,monday,device,{...composite,startMs});
    assert.equal((await fixture.readEvidence()).days[monday].actualCompositeSeconds,91);

    // 原桶缺失，mode='study' 也不足以确认。
    const noBucket=await webRaw(3,5,friday,secondDevice,{...study,quotaBucketAtTime:null});
    await webPublish(friday,179,[noBucket],secondDevice);
    assert.equal((await fixture.readEvidence()).days[friday].status,'unconfirmed');

    // 发布后的新原段推进 Guardian 时钟，并在跨库复核时拒绝旧快照。
    await exec(gd,'DELETE FROM usage_segments_v1 WHERE id=?',noBucket.id);
    await webPublish(friday,180,[fridayFact],secondDevice);
    fixture.duringPublishedVerify(2,()=>webRaw(1,6,friday,secondDevice,study));
    await plan(503);
    const recovered=await fixture.readEvidence();
    assert.equal(recovered.days[friday].status,'confirmed');
    assert.equal(recovered.webToleranceSeconds,6,'同一条未知分类的清单外迟到事实仅按剔除计一次');
    const last=await plan();
    assert(last.usageRevision>late.usageRevision);

    // 更正针对待排除的那条时不能容忍。正式网页校验不会采用计划的成员修复。
    await webPublish(monday,103,members,device,changeMetadata);
    assert.equal((await fixture.readEvidence()).days[monday].status,'confirmed');
    await exec(gd,'INSERT INTO effective_web_decisions_v1 (profile_id,profile_version,host,decision,at_ms) VALUES(?,?,?,?,?)',
      childId,1,extra.domain,'blocked',now);
    assert.equal((await fixture.readEvidence()).days[monday].status,'unconfirmed');
    console.log('PASS published member identity, 5/180/181 seconds, shared weekly cap and reset, strict scope and race, portal and device/cloud wire');
    console.log(JSON.stringify({complete:{restByDay:expectedRest,used:first.balance.weekUsedRestSeconds,remaining:first.balance.weekRemainingSeconds},
      partial:{used:exhausted.occupancy.weekUsedSeconds,remaining:exhausted.occupancy.weekRemainingSeconds,wire:over.balance.weekRemainingSeconds}}));
  },
});
