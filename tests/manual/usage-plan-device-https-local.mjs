import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { testPublishedEvidence } from './usage-plan-published-evidence-local.mjs';

const origin='https://guardian-api.william-xia-cn.workers.dev';
const path='/device/usage-plan-execution/v1?contract=usage-plan-execution-v1';
const cursor=({childId,bindingId,policyVersion,revision,usageRevision,digest})=>
  ({childId,bindingId,policyVersion,revision,usageRevision,digest});
const digestOf=({digest:_digest,...payload})=>createHash('sha256').update(JSON.stringify(payload,(_,value)=>
  value&&typeof value==='object'&&!Array.isArray(value)
    ?Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]])):value)).digest('hex');

export async function checkFormalDeviceExecution(fixture,{appPublish,today}={}) {
  const {gd,rd,browserToken}=fixture;
  const request=options=>fixture.read({worker:'guardian-fixture',origin,path,credential:browserToken,...options});
  const expect=async (options,status,code)=>{
    const result=await request(options);
    assert.equal(result.status,status,JSON.stringify(result.data));
    if(code) assert.equal(result.data.code,code);
    return result;
  };
  const take=async (db,names)=>Promise.all(names.map(name=>db.prepare('SELECT * FROM '+name+' ORDER BY 1').all()
    .then(result=>result.results)));
  const snapshot=async()=>[
    await take(gd,['profiles','devices','usage_segments_v1','profile_config_history_v1','device_access_audit_v1',
      'device_account_heads_v2','device_account_manifests_v2','effective_web_client_v1']),
    await take(rd,['runtime_machines_v2','runtime_user_assignments_v2','runtime_usage_segments_v2',
      'runtime_application_account_publications_v1','effective_app_client_v1','machine_plan_ack_sentinel']),
  ];
  const planSnapshot=async()=>take(gd,['usage_plan_templates_v1','usage_plan_weeks_v1']);
  const untouched=await snapshot();
  const initialPlans=await planSnapshot();
  const injectedBefore=fixture.evidenceReads();
  const response=await expect({},200);
  const before=response.data;
  assert.equal(response.cache,'no-store');
  assert.equal(before.digest,digestOf(before));
  assert.equal(before.childId,fixture.childId);
  assert.equal(before.bindingId,'browser-fixture');
  assert.equal(before.balance.confirmed,true);
  const cursorPath=path+'&'+new URLSearchParams(cursor(before));
  assert.deepEqual((await expect({path:cursorPath},200)).data,before);
  const expectedScope={...cursor(before),childId:'other-child'};
  await expect({path:path+'&'+new URLSearchParams(expectedScope)},409,'PLAN_SCOPE_CHANGED');

  for(const worker of ['guardian-execution-disabled','guardian-origin-mismatch','guardian-transport-missing'])
    await expect({worker},404,'PLAN_EXECUTION_DISABLED');
  for(const wrong of ['http://guardian-api.william-xia-cn.workers.dev',
    origin+':8443',origin+'.invalid','http://127.0.0.1','https://isolated.example']){
    await expect({origin:wrong,headers:{'X-Forwarded-Host':new URL(origin).host,
      'X-Forwarded-Proto':'https'}},404,'PLAN_EXECUTION_DISABLED');
  }
  await expect({credential:null},401,'UNAUTHORIZED');
  await expect({credential:fixture.credential},401,'UNAUTHORIZED');
  await expect({worker:'guardian-closed'},503,'PLAN_EVIDENCE_UNAVAILABLE');
  assert.equal(fixture.evidenceReads(),injectedBefore);

  const body={expected:cursor(before),intent:{kind:'budget',date:before.balance.date,
    category:'rest',standardSeconds:9000,link:false}};
  await expect({method:'POST',origin:'https://isolated.example',body},404,'PLAN_EXECUTION_DISABLED');
  await expect({method:'POST',body:{...body,config:{timeQuota:{}}}},422,'PLAN_INTENT_INVALID');
  await expect({method:'POST',body:{...body,expected:{...cursor(before),digest:'c'.repeat(64)}}},
    409,'PLAN_DIGEST_CONFLICT');
  const highUse=await expect({method:'POST',body},422,'PLAN_INTENT_BLOCKED');
  assert(highUse.data.blockers.some(row=>row.code==='BUDGET_ALREADY_CONSUMED'));
  assert.deepEqual(await planSnapshot(),initialPlans);
  assert.deepEqual(await snapshot(),untouched);
  const nextDate=new Date(Date.parse(today+'T00:00Z')+86400000).toISOString().slice(0,10);
  const updated={...body,intent:{...body.intent,date:nextDate}};
  const beforeSave=await snapshot();
  const weekPath='/device/usage-plan-week/v1?contract=usage-plan-execution-v1';
  const week=(await expect({path:weekPath},200)).data;
  const usage=week.usage[today];
  assert.equal(usage.restSeconds,190);
  assert.deepEqual(usage.web,[{hour:1,restSeconds:90,compositeSeconds:0}]);
  assert.equal(usage.application,null,'重叠的黑名单日并集不可按小时虚构');
  assert.equal(usage.computerStudySeconds,0);
  assert.deepEqual(week.usage[week.weekStart].application,[]);
  const weekBody={expected:week.cursor,weekStart:week.weekStart,operations:[
    {kind:'budget',date:nextDate,standard:150,link:false,pinned:[]},
  ]};
  const preview=(await expect({path:weekPath,method:'POST',body:weekBody},200)).data;
  assert.equal(preview.canSave,true);
  assert.equal(week.executionRevision,before.revision);
  const afterLegacy=(await expect({method:'POST',body:updated},200)).data;
  assert.deepEqual((await expect({},200)).data,afterLegacy);
  assert.equal(afterLegacy.digest,digestOf(afterLegacy));
  assert(afterLegacy.revision>before.revision);
  assert(afterLegacy.usageRevision>before.usageRevision);
  assert.equal(afterLegacy.days[4].restSeconds,before.days[4].restSeconds+1800);
  assert.deepEqual(afterLegacy.balance,before.balance);
  await expect({method:'POST',body:updated},409,'PLAN_PREVIEW_CHANGED');
  await expect({path:weekPath,method:'PUT',body:{...weekBody,proof:preview.proof}},409,'PLAN_PREVIEW_CHANGED');
  const latestWeek=(await expect({path:weekPath},200)).data;
  const latestBody={...weekBody,expected:latestWeek.cursor,operations:[
    {kind:'budget',date:nextDate,standard:160,link:false,pinned:[]},
  ]};
  const latestPreview=(await expect({path:weekPath,method:'POST',body:latestBody},200)).data;
  const newWeek=(await expect({path:weekPath,method:'PUT',body:{...latestBody,proof:latestPreview.proof}},200)).data;
  const after=(await expect({},200)).data;
  assert.equal(newWeek.executionRevision,after.revision);
  assert.equal(after.days[4].restSeconds,9600);
  assert.equal((await fixture.read()).data.days[4].restSeconds,9600);
  assert.deepEqual(await snapshot(),beforeSave);
  const saved=await planSnapshot();
  assert.notDeepEqual(saved,initialPlans);

  const newerToken='isolated-rotated-device-plan-token';
  const setToken=value=>gd.prepare('UPDATE devices SET device_token=? WHERE id=?').bind(value,before.bindingId).run();
  const nextIntent={...updated,expected:cursor(after),intent:{...updated.intent,standardSeconds:10200}};
  fixture.duringPublishedVerify(2,()=>setToken(newerToken));
  try {
    await expect({method:'POST',body:nextIntent},409,'PLAN_SCOPE_CHANGED');
    await expect({},401,'UNAUTHORIZED');
    assert.deepEqual(await planSnapshot(),saved);
  } finally {await setToken(browserToken);}
  assert.deepEqual(await snapshot(),beforeSave);
  assert.deepEqual((await expect({},200)).data,after);
  if(appPublish) {
    await appPublish(today,2,{rest:60,blocked:50,study:20,ordinary:100,special:90});
    const beforeUnknown=await snapshot();
    const pending=(await expect({},200)).data;
    assert.equal(pending.balance.confirmed,false);
    assert.equal(pending.balance.usedRestSeconds,null);
    assert.equal(pending.balance.dayRemainingSeconds,null);
    assert.equal(pending.balance.weekRemainingSeconds,null);
    assert(pending.usageRevision>after.usageRevision);
    await expect({method:'POST',body:{expected:cursor(pending),intent:{...body.intent,standardSeconds:6000}}},
      422,'PLAN_INTENT_BLOCKED');
    assert.deepEqual(await planSnapshot(),saved);
    assert.deepEqual(await snapshot(),beforeUnknown);
    const unknown=(await expect({path:weekPath},200)).data;
    assert.equal(unknown.usage[today],undefined);
    await appPublish(today,3,{rest:60,unclassified:45,study:20,ordinary:125,special:90});
    const published=(await expect({path:weekPath},200)).data.usage[today];
    assert.deepEqual(published.application,[{hour:0,restSeconds:60,compositeSeconds:45}]);
    assert.equal(published.restSeconds,150);
    assert.equal(published.computerStudySeconds,20);
  }
  console.log(JSON.stringify({status:'passed',formalOrigin:origin,beforeDigest:before.digest,afterDigest:after.digest,
    balanceBefore:before.balance.dayRemainingSeconds,balanceAfter:after.balance.dayRemainingSeconds}));
  return {before,after};
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  await testPublishedEvidence({formalDeviceEndpoint:true,fixtureOptions:{adjustableNextDay:true},
    verifyBrowser:({fixture,appPublish,today})=>checkFormalDeviceExecution(fixture,{appPublish,today})});
}
