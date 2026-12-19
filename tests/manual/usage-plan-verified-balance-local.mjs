import assert from 'node:assert/strict';
import { testPublishedEvidence } from './usage-plan-published-evidence-local.mjs';

// 只使用合成档案。复现七日原桶分布，周五缺网页头且有应用用量。
await testPublishedEvidence({formalDeviceEndpoint:true,fixtureOptions:{
  now:Date.parse('2026-12-20T06:00:00+08:00'),parentPreview:true,weekRestMinutes:71,dayRestMinutes:30,
  compositeMinutes:{monday:120,sunday:30}},
  coverage:async({fixture,dates,plan,webRaw,webPublish,appPublish,exec,browserParams,snapshot})=>{
    const {gd,childId}=fixture;
    const [mon,tue,wed,thu,fri,,sun]=dates;
    const amounts=[[241,143,24],[16,0,90],[713,0,0],[92,0,0],[],[],[0,0,10]];
    for(const [i,date] of dates.entries()){
      const rows=[];
      for(const [j,seconds] of amounts[i].entries()){
        const mode=['composite','rest','study'][j];
        if(seconds)rows.push(await webRaw(seconds,j+1,date,'browser-fixture',{
          mode,targetClassificationAtTime:null,quotaBucketAtTime:mode,startMs:Date.parse(date+'T0'+j+':00:00+08:00')}));
      }
      if(rows.length)await webPublish(date,2,rows);
      await appPublish(date,2,{unclassified:date===fri?23958:0});
    }
    await exec(gd,'DELETE FROM device_account_heads_v2 WHERE profile_id=? AND date=?',childId,fri);
    const evidence=await fixture.readEvidence();
    assert.equal(amounts.flat().reduce((total,seconds)=>total+seconds,0),1329);
    assert.equal(evidence.webToleranceSeconds??0,0);
    assert.deepEqual(dates.map(d=>evidence.days[d].status),dates.map(d=>d===fri?'unconfirmed':'confirmed'));
    assert.deepEqual([mon,tue,wed,thu].map(d=>evidence.days[d].explicitCompositeSeconds),[241,16,713,92]);
    assert.equal(evidence.days[mon].actualRestSeconds,143);
    // 已确认休息 143，另有合成第二来源 30 秒。缺日应用不得用于下界。
    await appPublish(mon,3,{unclassified:7200+4260-143-30-1});
    const below=await plan();
    assert.equal(below.balance.weekRemainingSeconds,null);
    await appPublish(mon,4,{unclassified:7200+4260-143-30});
    const exact=await plan();
    assert.equal(exact.balance.weekRemainingSeconds,0);
    assert.equal(exact.balance.weekUsedRestSeconds,null);
    await appPublish(mon,5,{unclassified:28949});
    const preview=(await fixture.manage()).data;
    assert.equal(preview.occupancy.days[mon].borrowedSeconds,21749);
    assert.equal(preview.occupancy.weekUsedSeconds,null);
    for(const [revision,unclassified,dayRemainingSeconds] of [[23,3235,365],[24,3558,42]]){
      await appPublish(sun,revision,{unclassified});
      const before=await snapshot(), current=await plan();
      const web=await fixture.read(browserParams);
      assert.equal(web.status,200);
      assert.deepEqual(current.balance,{date:sun,confirmed:true,compositeRemainingSeconds:0,
        dayRemainingSeconds,usedRestSeconds:1800-dayRemainingSeconds,weekRemainingSeconds:0,weekUsedRestSeconds:null});
      assert.deepEqual(web.data.balance,current.balance);
      assert.equal(web.data.usageRevision,current.usageRevision);
      assert.equal(web.data.revision,current.revision);
      assert.deepEqual(await plan(),current);
      assert.deepEqual(await snapshot(),before);
      console.log(JSON.stringify({revision,usageRevision:current.usageRevision,balance:current.balance}));
    }
    const old=await plan();
    await exec(gd,'UPDATE usage_plan_evidence_sequence_v1 SET fingerprint=? WHERE profile_id=?','0'.repeat(64),childId);
    const migrated=await plan();
    assert.equal(migrated.usageRevision,old.usageRevision+1);
    assert.deepEqual(await plan(),migrated);
    for(const worker of ['runtime-closed','runtime-guardian-closed','runtime-guardian-target-revoked']){
      const response=await fixture.read({worker});
      assert.equal(response.status,404);
      assert.equal(response.data.error.code,'USAGE_PLAN_EXECUTION_DISABLED');
      assert.equal(response.data.balance,undefined);
    }
    const revoked=await fixture.read({...browserParams,worker:'guardian-target-revoked'});
    assert.equal(revoked.status,404);
    assert.equal(revoked.data.code,'PLAN_EXECUTION_DISABLED');
    assert.equal(revoked.data.balance,undefined);
    // 仍有明确 mode，但已发布摘要与原段扣费桶不再一致时不能按 mode 猜测。
    await exec(gd,"UPDATE usage_segments_v1 SET quota_bucket_at_time='rest' WHERE date=?",sun);
    assert.equal((await plan()).balance.confirmed,false);
    await exec(gd,"UPDATE usage_segments_v1 SET quota_bucket_at_time='study' WHERE date=?",sun);
    assert.deepEqual((await plan()).balance,migrated.balance);
    await exec(gd,'DELETE FROM device_account_heads_v2 WHERE profile_id=? AND date=?',childId,sun);
    const missing=(await plan()).balance;
    assert.equal(missing.confirmed,false);
    assert.equal(missing.weekRemainingSeconds,null);
    assert.equal(missing.dayRemainingSeconds,null);
    console.log('PASS verified 1329 seconds, incomplete day excluded, 4259/4260, two revisions, withdrawal, unknown today');
  }});
