import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { buildAuditDeviceAccountFromSegments } from '../../extension/core/account-reconciliation-v2.js';
import { canonicalDeviceAccountJson, hashDeviceAccountValue, splitDeviceAccountRows } from '../../extension/core/device-account-v2.js';
import { createMachinePlanFixture } from './usage-plan-machine-fixture.mjs';

export async function testPublishedEvidence({verifyBrowser,verifySources,formalDeviceEndpoint=false,initializeViaParent=false,measurement,coverage,sourceRoot,fixtureOptions}={}) {
const sixDays=Boolean(measurement||coverage);
const fixture=await createMachinePlanFixture({publishedEvidence:true,formalDeviceEndpoint,initializeViaParent,sourceRoot,
  ...(sixDays?{now:Date.parse('2026-12-19T08:00:00+08:00'),assignmentVersion:93}:{}),
  ...(measurement?{d1Probe:measurement.probe}:{}),...fixtureOptions});
const formalOrigin='https://guardian-api.william-xia-cn.workers.dev';
const browserParams={worker:"guardian-fixture",path:"/device/usage-plan-execution/v1?contract=usage-plan-execution-v1",
  credential:fixture.browserToken,...(formalDeviceEndpoint?{origin:formalOrigin}:{})};
const {gd,rd,now,accountId,childId,machineId,localUserId,assignmentVersion,makeApplicationAccount}=fixture;
const week=fixtureOptions?.weekStart??'2026-12-14',today=new Date(now+8*3600000).toISOString().slice(0,10);
const dates=Array.from({length:7},(_,i)=>new Date(Date.parse(week)+i*86400000).toISOString().slice(0,10)).filter(date=>date<=today);
const browserDevice='browser-fixture', day=86400000;
const start=date=>Date.parse(date+'T00:00:00+08:00');
const exec=(db,sql,...args)=>db.prepare(sql).bind(...args).run();

async function migrations(db,directory,names){
  for(const name of names){
    const source=await readFile(new URL('../../'+directory+'/migrations/'+name+'.sql',import.meta.url),'utf8');
    const sql=source.replace(/^\s*--.*$/gm,'').match(/\s*(?:CREATE TRIGGER\b[\s\S]*?\bEND;|[^;]+;)/gi)??[];
    await db.batch(sql.filter(statement=>statement.trim().length>1).map(statement=>db.prepare(statement.trim())));
  }
}

async function webRaw(seconds,revision=1,date=today,device=browserDevice,overrides={}){
  const startMs=overrides.startMs??start(date)+3600000+(revision-1)*120000;
  const fact={id:'chrome-web-'+device+'-'+date+'-'+revision,date,timezone:'Asia/Shanghai',dayStartMs:start(date),dayEndMs:start(date)+day-1,
    startMs,endMs:startMs+seconds*1000,durationSeconds:seconds,domain:'published.example',channel:'active',mode:'rest',
    targetClassificationAtTime:'restricted',quotaBucketAtTime:'rest',...overrides};
  await exec(gd,`INSERT INTO usage_segments_v1 (id,profile_id,device_id,date,day_start_ms,day_end_ms,start_ms,end_ms,
    duration_seconds,domain,channel,mode,created_at,updated_at,target_classification_at_time,quota_bucket_at_time)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,fact.id,childId,device,date,fact.dayStartMs,fact.dayEndMs,fact.startMs,
    fact.endMs,seconds,fact.domain,fact.channel,fact.mode,fact.endMs,fact.endMs,fact.targetClassificationAtTime,fact.quotaBucketAtTime);
  return fact;
}

async function webPublish(date,revision,raw,device=browserDevice,changeRows){
  const id='web-'+device+'-'+date+'-'+revision, generated=date===today?now-3600000:start(date)+day;
  const {rows,rawFactHash,rawFactCount}=await buildAuditDeviceAccountFromSegments(date,raw);
  const publishedRows=changeRows?changeRows(rows).sort((a,b)=>canonicalDeviceAccountJson(a).localeCompare(canonicalDeviceAccountJson(b))):rows;
  const statsHash=await hashDeviceAccountValue(publishedRows);
  const chunks=await splitDeviceAccountRows(publishedRows);
  const manifestHash=await hashDeviceAccountValue({schemaVersion:2,date,revision,generatedAt:generated,
    rowCount:publishedRows.length,chunkCount:chunks.length,rawFactCount,rawFactHash,statsHash,complete:true,lossCount:0});
  await gd.batch([
    gd.prepare(`INSERT INTO device_account_manifests_v2
      VALUES(?,?,?,?,?,?,?,?,?,?,?,1,0,?,'committed',?,?,?)`)
      .bind(id,childId,device,date,revision,generated,publishedRows.length,chunks.length,rawFactCount,rawFactHash,
        statsHash,manifestHash,generated,generated,generated),
    ...chunks.map(chunk=>gd.prepare('INSERT INTO device_account_chunks_v2 VALUES (?,?,?,?,?,?)')
      .bind(id,chunk.chunkIndex,chunk.rowCount,chunk.chunkHash,JSON.stringify(chunk.rows),generated)),
    gd.prepare(`INSERT INTO device_account_heads_v2 VALUES(?,?,?,?,?,?,?,1,0,?,?,?)
      ON CONFLICT(profile_id,device_id,date) DO UPDATE SET manifest_id=excluded.manifest_id,revision=excluded.revision,
        raw_fact_hash=excluded.raw_fact_hash,stats_hash=excluded.stats_hash`)
      .bind(childId,device,date,id,revision,statsHash,rawFactHash,generated,generated,generated),
  ]);
  return id;
}

async function appPublish(date,revision,{rest=0,blocked=0,study=0,unclassified=0,other=0,ordinary=rest+blocked+study+unclassified+other,special=0,user=localUserId,assignment=assignmentVersion,publish=true,machine=machineId}={}){
  const settled=date===today?now-3600000:start(date)+day;
  const rows=[];
  const row=(category,hour,duration)=>({kind:category?'category':'total',hour,duration,category,subjectKey:null,displayName:null});
  rows.push(row(null,null,ordinary+special));
  const part=(seconds,hour)=>Math.min(3600,Math.max(0,seconds-hour*3600));
  for(let hour=0;hour<24;hour++)rows.push(row(null,hour,part(ordinary+special,hour)));
  for(const [name,value] of Object.entries({restrictedEntertainment:rest,blocked,study,unclassified,other:special+other})){
    if(value){
      rows.push(row(name,null,value));
      for(let hour=0;part(value,hour)>0;hour++)rows.push(row(name,hour,part(value,hour)));
    }
  }
  const data=await makeApplicationAccount({schemaVersion:2,sourceKind:'application',timezone:'Asia/Shanghai',date,revision,
    childId,generatedAtMs:settled,settledThroughMs:settled,algorithmVersion:'application-fixed-identity-seconds-v1',
    policyVersions:[1],associationVersion:null,correctionVersion:0,rawFactCount:ordinary+special?1:0,rawFactHash:'a'.repeat(64),
    complete:true,reasonCodes:[],durationUnit:'seconds',applicationUsage:{nonSpecialTotal:ordinary,
      nonSpecialCategories:{restrictedEntertainment:rest,blocked,study,...(unclassified?{unclassified}:{}),...(other?{other}:{})},specialTotal:special,complete:true,reasonCodes:[]}},rows);
  const id='app-'+date+'-'+revision+(assignment===assignmentVersion?'':'-'+assignment);
  await rd.batch([
    rd.prepare(`INSERT INTO runtime_application_account_manifests_v1
      VALUES(?,?,?,?,?,?,?,?,?,?,'received',?,?)`).bind(id,machine,user,assignment,accountId,childId,date,revision,
        data.manifest.manifestHash,JSON.stringify(data.manifest),now,now),
    ...data.chunks.map(chunk=>rd.prepare('INSERT INTO runtime_application_account_chunks_v1 VALUES(?,?,?,?)')
      .bind(id,chunk.chunkIndex,chunk.chunkHash,JSON.stringify(chunk.rows))),
    ...(publish?[rd.prepare(`INSERT INTO runtime_application_account_publications_v1 VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(machine_id,local_user_id,assignment_version,date) DO UPDATE SET manifest_id=excluded.manifest_id,
        revision=excluded.revision,source_revision=excluded.source_revision`)
      .bind(machine,user,assignment,accountId,childId,date,revision,id,data.manifest.manifestHash,now)]:[]),
  ]);
  return id;
}

const plan=async (status=200)=>{
  const response=await fixture.read();
  assert.equal(response.status,status,JSON.stringify(response.data));
  return response.data;
};
const privateApplication=async (overrides,capability=fixture.applicationCapability)=>{
  const r=await capability.fetch('https://runtime-capability/readUsagePlanApplication',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({accountId,childId,fromDate:week,toDate:today,
      webActivated:false,...overrides})});
  return {status:r.status,data:await r.json()};
};
const tables=async (db,names)=>Promise.all(names.map(name=>db.prepare('SELECT * FROM '+name+' ORDER BY 1').all().then(r=>r.results)));
const snapshot=async()=>[
  await fixture.snapshot(),
  await tables(gd,['device_account_heads_v2','device_account_manifests_v2','usage_segment_corrections_v1','effective_web_week_v1','effective_web_clock_v1']),
  await tables(rd,['runtime_usage_segments_v2','runtime_application_account_publications_v1','runtime_application_account_manifests_v1',
    'effective_app_client_v1','effective_app_safety_pending_v1','effective_app_week_history_v1','effective_app_week_v1','effective_app_clock_v1']),
];

try {
  await exec(gd,'DROP TABLE usage_segments_v1');
  await exec(gd,'DROP TABLE effective_web_client_v1');
  await exec(gd,'ALTER TABLE devices ADD COLUMN created_at INTEGER');
  await exec(gd,'ALTER TABLE devices ADD COLUMN unbound_at INTEGER');
  await exec(gd,'UPDATE devices SET created_at=?',start(week)-1);
  await migrations(gd,'workers',['004_usage_segments_v1','023_device_accounts_v2','024_profile_accounts_v2',
    '026_profile_account_snapshots_v2','027_device_account_capabilities_v2','029_usage_accounting_corrections_v1','034_effective_web_usage','038_usage_plan_evidence_sequence_v1']);
  const managed=await readFile(new URL('../../workers/migrations/013_managed_target_stats_v1.sql',import.meta.url),'utf8');
  await gd.batch([...managed.matchAll(/ALTER TABLE usage_segments_v1 ADD COLUMN [^;]+/g)].map(match=>gd.prepare(match[0])).concat(
    gd.prepare('ALTER TABLE usage_segments_v1 ADD COLUMN description_json TEXT'),
    gd.prepare('ALTER TABLE usage_segments_v1 ADD COLUMN tab_id TEXT'),
    gd.prepare('ALTER TABLE usage_segments_v1 ADD COLUMN window_id INTEGER')));
  await migrations(rd,'app-runtime-management/backend',['0004_runtime_accounting_v2','0005_runtime_app_management',
    '0013_runtime_application_accounts','0025_effective_app_usage','0027_effective_app_safety_pending','0028_effective_app_week_history']);

  await exec(rd,'UPDATE runtime_machines_v2 SET created_at_ms=? WHERE id=?',start(week)-2,machineId);
  await exec(rd,'UPDATE runtime_user_assignments_v2 SET created_at_ms=?,effective_at_ms=? WHERE machine_id=?',
    start(week)-1,start(week)-1,machineId);
  if(verifySources) {
    await verifySources({fixture,browserParams,snapshot,appPublish,webPublish,webRaw,exec,dates});
    return;
  }
  if(sixDays) {
    await exec(gd,'UPDATE devices SET last_seen=? WHERE id=?',now,browserDevice);
    const addUser=async (version,seen)=>{
      const user='isolated-secondary-user-'+version+'-00000000000000000';
      await exec(rd,`INSERT INTO runtime_machine_users_v2 (machine_id,local_user_id,display_name,first_seen_at_ms,last_seen_at_ms,session_active)
        VALUES(?,?,'fixture',?,?,1)`,machineId,user,start(week)-90*day,seen);
      await exec(rd,"INSERT INTO runtime_user_assignments_v2 VALUES(?,?,?,?,1,'override',?,?)",
        machineId,user,version,childId,start(week)-90*day,start(week)-90*day);
      return user;
    };
    await exec(rd,'UPDATE runtime_machines_v2 SET created_at_ms=? WHERE id=?',start(week)-90*day,machineId);
    for(const date of dates){
      await webPublish(date,1,[]);
      await appPublish(date,1,{rest:100});
    }
    if(measurement) {
      await measurement.run(fixture);
      return;
    }
    await exec(gd,"INSERT INTO devices VALUES('old-web',?,'synthetic-old-browser','bound',1,?,?,NULL)",
      childId,Date.parse('2026-09-03T05:00:00+08:00'),start(week)-120*day);
    const inactiveUser=await addUser(2,Date.parse('2026-10-04T14:28:14+08:00'));
    const occasionalUser=await addUser(2267,Date.parse('2026-12-16T11:30:59+08:00'));
    if(dates.includes('2026-12-16'))await appPublish('2026-12-16',1,{rest:30,user:occasionalUser,assignment:2267});
    await coverage({fixture,plan,privateApplication,snapshot,appPublish,webPublish,webRaw,exec,dates,inactiveUser,occasionalUser,browserParams});
    return;
  }
  for(const date of dates.slice(0,3)){
    await webPublish(date,1,[]);
    await appPublish(date,1);
  }
  await exec(rd,'INSERT INTO effective_app_client_v1 VALUES(?,?,?,?,?,?,?,?,?,?)',machineId,localUserId,assignmentVersion,childId,
    week,'fixture',0,null,now,now);
  const fact=await webRaw(90);
  await webPublish(today,1,[fact]);
  if(initializeViaParent){
    assert.equal((await fixture.read()).status,503);
    const before=await fixture.manage();
    assert.equal(before.status,200); assert.equal(before.data.revision,0);
    const body={expectedRevision:0,operations:[{type:'ensure'}]};
    const preview=await fixture.manage('POST',body);
    assert.equal(preview.status,200,JSON.stringify(preview.data)); assert.equal(preview.data.canSave,true);
    const saved=await fixture.manage('PUT',{...body,proof:preview.data.proof});
    assert.equal(saved.status,200,JSON.stringify(saved.data));
    assert.deepEqual(saved.data.weeks.map(week=>week.weekStart),[week,'2026-12-21']);
    assert.equal(await gd.prepare('SELECT COUNT(*) AS count FROM usage_plan_evidence_sequence_v1').first('count'),0,
      'parent GET, POST preview and explicit plan initialization do not publish an execution sequence');
  }
  const absentApp=await plan();
  assert.equal(absentApp.balance.confirmed,false,'缺少应用发布不能推零');

  const firstId=await appPublish(today,1,{rest:60,blocked:50,ordinary:100,special:90});
  const proof=await privateApplication();
  assert.equal(proof.status,200,JSON.stringify(proof.data));
  assert(proof.data.days[3].snapshot,JSON.stringify(proof.data.days));
  const first=await plan();
  assert(first.usageRevision>absentApp.usageRevision);
  assert.equal(first.balance.usedRestSeconds,190,'非特殊休息并集 100 + 网页 Chrome 90');
  assert.equal(first.balance.weekUsedRestSeconds,190,'双来源明确零发布保留周确认');
  assert.deepEqual(await plan(),first);
  const browser=await fixture.read(browserParams);
  assert.equal(browser.status,200);
  assert.deepEqual(browser.data.balance,first.balance);
  if(verifyBrowser) {
    await verifyBrowser({fixture,browserParams,snapshot,appPublish,webPublish,today,fact,first});
    return;
  }

  assert.equal(proof.data.days[3].snapshot.applicationUsage.nonSpecialCategories.restrictedEntertainment,100);
  assert.deepEqual(proof.data.days[3].snapshot.references.map(ref=>ref.manifestId),[firstId]);
  assert.equal((await privateApplication({accountId:'foreign'})).status,404);
  assert.equal((await privateApplication({childId:'other-profile'})).status,404);
  assert.equal((await privateApplication({},fixture.closedApplicationCapability)).status,404);
  assert.equal((await fixture.read({...browserParams,worker:'guardian-closed'})).status,503);
  await exec(rd,'UPDATE runtime_application_account_publications_v1 SET revision=revision WHERE manifest_id=?',firstId);
  assert.deepEqual(await plan(),first);

  await appPublish(today,2,{rest:60,blocked:50,study:20,ordinary:100,special:90});
  assert.equal((await plan()).balance.confirmed,false,'APP 并集不能精确解释');
  await appPublish(today,3,{rest:130,blocked:50,ordinary:180,special:0});
  const newer=await plan();
  assert.equal(newer.balance.usedRestSeconds,270,'无特殊贡献仍只计一份网页和一份应用');
  assert(newer.usageRevision>first.usageRevision);
  assert.equal((await privateApplication({basis:proof.data.basis})).status,409,'并发换发布拒绝旧依据');

  await exec(gd,'DELETE FROM usage_segments_v1 WHERE id=?',fact.id);
  assert.equal((await plan()).balance.confirmed,false,'网页原段缺证');
  const lateFact=await webRaw(120,2);
  await webPublish(today,2,[lateFact]);
  const late=await plan();
  assert.equal(late.balance.usedRestSeconds,300);
  assert(late.usageRevision>newer.usageRevision);

  await exec(gd,'INSERT INTO effective_web_decisions_v1 (profile_id,profile_version,host,decision,at_ms) VALUES(?,?,?,?,?)',
    childId,1,lateFact.domain,'study',now);
  const corrected=await plan();
  assert.equal(corrected.balance.usedRestSeconds,180);
  assert(corrected.usageRevision>late.usageRevision);
  const stable=await snapshot();
  assert.deepEqual(await plan(),corrected);
  assert.deepEqual(await snapshot(),stable);

  await exec(rd,'INSERT INTO effective_app_week_history_v1 VALUES(?,?,?,?,?)',accountId,childId,week,1,'test-preparing');
  const preparing=await snapshot();
  await plan(503);
  assert.deepEqual(await snapshot(),preparing);
  await exec(rd,'DELETE FROM effective_app_week_history_v1 WHERE preparation_id=?','test-preparing');

  fixture.duringPublishedVerify(2,()=>appPublish(today,4,{rest:200,blocked:50,ordinary:250,special:0}));
  await plan(503);
  const afterRace=await plan();
  assert.equal(afterRace.balance.usedRestSeconds,250);
  assert(afterRace.usageRevision>corrected.usageRevision);

  fixture.duringPublishedVerify(2,()=>webPublish(today,3,[lateFact]));
  await plan(503);
  const afterWebRace=await plan();
  assert.equal(afterWebRace.balance.usedRestSeconds,250);
  assert(afterWebRace.usageRevision>afterRace.usageRevision);

  await exec(gd,'INSERT INTO effective_web_decisions_v1 (profile_id,profile_version,host,decision,at_ms) VALUES(?,?,?,?,?)',
    childId,2,lateFact.domain,'blocked',now);
  const blockedWeb=await plan();
  assert.equal(blockedWeb.balance.usedRestSeconds,370,'网页改为 blocked 仍入休息');
  assert(blockedWeb.usageRevision>afterWebRace.usageRevision);

  // 发布证据截止之后的受保护分配和撤销不改写已经覆盖的历史范围。
  await exec(rd,"INSERT INTO runtime_user_assignments_v2 VALUES('other-fixture',?,1,?,1,'override',?,?)",
    localUserId,childId,now-1,now-1);
  await exec(rd,'UPDATE runtime_machines_v2 SET revoked_at_ms=? WHERE id=?',now,'other-fixture');
  const final=await snapshot();
  assert.deepEqual(await plan(),blockedWeb);
  assert.deepEqual(await snapshot(),final);
  const chunks=await rd.prepare("SELECT * FROM runtime_application_account_chunks_v1 WHERE manifest_id=?")
    .bind('app-'+today+'-4').all();
  await exec(rd,'DELETE FROM runtime_application_account_chunks_v1 WHERE manifest_id=?','app-'+today+'-4');
  await plan(503); // 底层读故障不能伪装成同版本的新余额。
  await rd.batch(chunks.results.map(row=>rd.prepare('INSERT INTO runtime_application_account_chunks_v1 VALUES(?,?,?,?)')
    .bind(row.manifest_id,row.chunk_index,row.chunk_hash,row.rows_json)));
  assert.deepEqual(await plan(),blockedWeb);
  await exec(gd,'DELETE FROM devices WHERE profile_id=?',childId);
  assert.deepEqual(await plan(),blockedWeb); // 解绑或删除设备记录后，仍按旧档案的已核验历史发布计入。
  console.log('PASS published evidence: native bindings and D1, exact blocked union, Chrome once, explicit zeros, per-kind gaps, replay, revisions, cross-account, both flags, preparation and both in-flight publication changes, no source/config/ACK edits');
} finally {await fixture.close();}
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) await testPublishedEvidence();
