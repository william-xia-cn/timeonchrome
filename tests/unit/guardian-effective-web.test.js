'use strict';
// 仅内存合成数据，沿用真实路由、审核事务、日版本、快照及配额读取器。
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),ts=require('typescript');
const {DatabaseSync}=require('node:sqlite');
const root=path.resolve(__dirname,'../..'),dist=process.env.ARCH_CONTRACTS||path.join(root,'app-runtime-management/contracts/dist');
const raw=new DatabaseSync(':memory:');
raw.exec(`CREATE TABLE accounts(id PRIMARY KEY);INSERT INTO accounts VALUES('parent');
CREATE TABLE profiles(id PRIMARY KEY,account_id,config,version,updated_at);
INSERT INTO profiles VALUES('p','parent','{}',1,1);
CREATE TABLE devices(id PRIMARY KEY,profile_id,status,monitoring_enabled,last_seen);
INSERT INTO devices VALUES('a','p','bound',1,2000000000000);
CREATE TABLE device_account_capabilities_v2(profile_id,device_id,capability_version);
INSERT INTO device_account_capabilities_v2 VALUES('p','a',2);
CREATE TABLE device_account_heads_v2(profile_id,device_id,date,manifest_id,PRIMARY KEY(profile_id,device_id,date));
CREATE TABLE device_account_manifests_v2(id PRIMARY KEY,profile_id,device_id,date,revision,generated_at,row_count,chunk_count,raw_fact_count,raw_fact_hash,stats_hash,complete,loss_count,status,committed_at,manifest_hash);
CREATE TABLE device_account_chunks_v2(manifest_id,chunk_index,row_count,chunk_hash,payload_json);
CREATE TABLE profile_account_week_heads_v2(profile_id,week_start,generation_id,generation);
CREATE TABLE profile_account_week_generations_v2(id PRIMARY KEY,profile_id,week_start,week_end,generation,as_of,day_version_vector_json,device_version_vector_json,profile_total_json,total_hash,complete,incomplete_devices_json,created_at);
CREATE TABLE site_classification_requests_v1(id PRIMARY KEY,profile_id,client_request_id,status,decision,decided_at,decision_target_type,decision_normalized_value,requested_normalized_value,updated_at);
CREATE TABLE usage_segments_v1(id PRIMARY KEY,profile_id,device_id,date,timezone,day_start_ms,day_end_ms,start_ms,end_ms,duration_seconds,domain,channel,mode,source_state,settlement_reason,parent_segment_id,part_index,part_count,tab_id,window_id,description_json,managed_target_id,managed_target_type,managed_target_namespace,managed_target_value,managed_target_label_at_time,target_source_at_time,target_rule_id,target_match_level,target_classification_at_time,quota_bucket_at_time,created_at,uploaded_at,updated_at);`);
for(const file of ['026_profile_account_snapshots_v2','029_usage_accounting_corrections_v1','031_profile_config_history_v1','034_effective_web_usage'])
  raw.exec(fs.readFileSync(path.join(root,'workers/migrations/'+file+'.sql'),'utf8'));
raw.exec("ALTER TABLE devices ADD COLUMN device_token TEXT;ALTER TABLE device_account_capabilities_v2 ADD COLUMN extension_version TEXT;UPDATE device_account_capabilities_v2 SET extension_version='1.7.68'");
let race=false;
const DB={prepare(sql){
  if(sql.includes('FROM hourly_target_stats_v1')||sql.includes('FROM target_stats_v1'))sql='SELECT 1 WHERE 0';
  const stmt=raw.prepare(sql);let a=[];
  return {bind(...v){a=sql==='SELECT 1 WHERE 0'?[]:sql.includes('?1')?[Object.fromEntries(v.map((value,i)=>['?'+(i+1),value]))]:v;return this;},
    async first(k){const row=stmt.get(...a);return k?row?.[k]??null:row??null;},
    async all(){const n=raw.totalChanges||raw.prepare('SELECT total_changes() n').get().n;
      const results=stmt.all(...a);
      if(race&&sql.includes('FROM effective_web_decisions_v1')){race=false;raw.exec('UPDATE effective_web_clock_v1 SET revision=revision+1');}
      return {success:true,results,meta:{changes:raw.prepare('SELECT total_changes() n').get().n-n}};},
    async run(){return this.all();}};
},async batch(items){raw.exec('BEGIN');try{const out=[];for(const s of items)out.push(await s.all());raw.exec('COMMIT');return out;}
 catch(e){raw.exec('ROLLBACK');throw e;}}};
let device='a',rebindAfter=0;
const env={DB},cache=new Map();
function load(name){
  if(name==='db/middleware')return {json:(v,status=200)=>Response.json(v,{status}),verifyAccountToken:async()=>'parent'};
  if(name==='routes/deviceIdentity')return {verifyDeviceTokenFromRequest:async r=>{
    if(rebindAfter&&!--rebindAfter)device='other';
    return r.headers.has('Authorization')?{profileId:'p',deviceId:device}:null;
  }};
  if(cache.has(name))return cache.get(name);
  const filename=path.resolve(root,'workers/src',name+'.ts');
  const code=ts.transpileModule(fs.readFileSync(filename,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const m={exports:{}};
  new Function('require','module','exports',code)(dep=>{
    if(dep==='cloudflare:workers')return {WorkerEntrypoint:class{constructor(ctx,env){this.ctx=ctx;this.env=env;}}};
    if(dep==='@timeonchrome/app-runtime-contracts/web-usage-buckets')return {default:require(path.resolve(dist,'../web-usage-buckets.cjs'))};
    if(dep==='node:crypto')return require(dep);
    if(dep.startsWith('@timeonchrome/'))return require(path.resolve(dist,dep.split('/').at(-1)+'.js'));
    const full=path.resolve(path.dirname(filename),dep);
    if(dep.endsWith('downtime-config.js')||dep.endsWith('composite-page-evidence/v1.js')){const m={exports:{}};new Function('exports',ts.transpileModule(fs.readFileSync(full,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText)(m.exports);return m.exports;}
    if(dep.endsWith('.js')||dep.endsWith('.json')||dep.endsWith('.mjs'))return require(full);
    const key=path.relative(path.resolve(root,'workers/src'),full).replaceAll('\\','/');
    if(['services/siteClassificationEmail','routes/systemAccessConfig','services/appRuntimeIdentityBridge','services/nativeAppIdentityBridge','services/sharedWebSourceBinding'].includes(key))return {};
    return load(key);
  },m,m.exports);
  cache.set(name,m.exports);return m.exports;
}
const week='2026-12-14',day2='2026-12-15',day3='2026-12-16';
const time=(date,h='10:59:30')=>Date.parse(date+'T'+h+'+08:00');
Date.now=()=>time(day3,'22:00:00');
const api=load('services/effectiveWebUsage'),account=load('services/profileAccountsV2');
const {buildAuditDeviceAccountFromSegments}=require('../../extension/core/account-reconciliation-v2.js');
const {buildProfileDayAccount,buildProfileWeekAccount}=require('../../extension/core/profile-account-v2.js');
const {readRawSegments}=load('services/accountReconciliationV2');
const {readWebQuotaBuckets}=load('services/sourceStatistics');
const project=(from=week,to=day3,id='a')=>api.projectWeb(env,'p',from,to,id);
function segment(id,date,domain='first.test',classification='study',bucket='study',rule=null,channel='active',at=time(date),zone='+08:00'){
  raw.prepare(`INSERT INTO usage_segments_v1(id,profile_id,device_id,date,timezone,start_ms,end_ms,duration_seconds,domain,channel,mode,managed_target_id,managed_target_type,managed_target_value,target_rule_id,target_classification_at_time,quota_bucket_at_time,created_at)
     VALUES (?,'p','a',?,?,?, ?,60,?,?,?,?,'domain',?,?,?,?,?)`).run(id,date,zone,at,at+60000,domain,channel,bucket,'host:'+domain,domain,rule,classification,bucket,at+60000);
}
const manifests=new Map();
let gen=0;
async function publish(date){
  const n=++gen,id='m'+n,end=time(date,'23:30:00');
  const data=await readRawSegments(env,'p','a',date,end);
  const audit=await buildAuditDeviceAccountFromSegments(date,data);
  raw.prepare("INSERT INTO device_account_manifests_v2 VALUES (?,'p','a',?,?,?,?,1,?,?,?,1,0,'committed',?,NULL)")
    .run(id,date,n,end,audit.rows.length,data.length,audit.rawFactHash,audit.statsHash,end);
  raw.prepare('INSERT INTO device_account_chunks_v2 VALUES (?,0,?,?,?)').run(id,audit.rows.length,audit.statsHash,JSON.stringify(audit.rows));
  raw.prepare("INSERT OR REPLACE INTO device_account_heads_v2 VALUES ('p','a',?,?)").run(date,id);
  manifests.set(date,await account.readManifestAccountV2(env,id));
  const days=await Promise.all([...manifests.values()].map(m=>buildProfileDayAccount({profileId:'p',date:m.date,generation:m.revision,manifests:[m]})));
  const w=await buildProfileWeekAccount({profileId:'p',weekStart:week,generation:n,dayAccounts:days});
  raw.prepare("INSERT INTO profile_account_week_generations_v2 VALUES (?,'p',?,?,?,?,?,?,?,?,1,'[]',?)").run(id,week,w.weekEnd,n,w.asOf,JSON.stringify(w.dayVersionVector),JSON.stringify(w.deviceVersionVector),JSON.stringify(w.profileTotal),w.totalHash,end);
  raw.exec('DELETE FROM profile_account_week_heads_v2');
  raw.prepare("INSERT INTO profile_account_week_heads_v2 VALUES ('p',?,?,?)").run(week,id,n);
}
const lists={customStudyList:[],customCompositeList:[],customRestrictedEntertainmentList:[],customBlockedSites:[]};
const save=(data,version,resets)=>load('routes/profiles').profilesRouter.handle(new Request('https://fixture/profiles/p/config',{method:'PUT',
 body:JSON.stringify({data:{...lists,...data},sourceAction:'site_access_save',expectedVersion:version,explicitSiteResets:resets})}),env);
const query={schemaVersion:2,source:'web',scope:'all',fromDate:week,toDate:day3};
const read=(route,url,auth=true)=>load('routes/'+route)[route+'Router'].handle(new Request('https://fixture/device/'+url,{headers:auth?{authorization:'Bearer fixture'}:{}}),env);
const versions={childId:'p',week,web:'1.7.68',macos:'0.1.92.0',windows:'2.6.75.0'};
const capability='effective-usage-1.60.1';
const auth={authorization:'Bearer fixture','X-Effective-Consumer':capability,'X-TimeOnChrome-Version':versions.web};
const offer=()=>load('routes/device').deviceRouter.handle(new Request('https://fixture/device/effective-usage/v1?weekStart='+week,{headers:auth}),env);
const accept=(body,headers=auth)=>load('routes/device').deviceRouter.handle(new Request('https://fixture/device/effective-usage-ack/v1',{headers,method:'POST',body:JSON.stringify(body)}),env);
async function receipt(){
  const res=await offer(), payload=await res.json();
  return {capability,version:versions.web,weekStart:week,revision:payload.revision,challenge:res.headers.get('X-Effective-Offer')};
}
async function ready(){
  const res=await accept(await receipt()),ack=await res.json();
  assert.equal(ack.state,'active',JSON.stringify(ack));
}
async function check(){
  segment('past','2026-12-13');segment('one',week);segment('two',day2);
  segment('media',week,'first.test','study','study',null,'backgroundMedia');
  segment('other',day3,'unrelated.test');
  await publish(week);await publish(day2);await publish(day3);
  const facts=()=>JSON.stringify(raw.prepare('SELECT * FROM usage_segments_v1 ORDER BY id').all());
  const base=facts();
  const saved=await save({customBlockedSites:['first.test']},1);
  assert.equal(saved.status,200,await saved.text());
  assert.equal((await save({customStudyList:['first.test']},1)).status,409);
  const current=await project();
  assert.equal(current.days.length,2);
  assert.deepEqual(current.days[0].buckets,{study:0,composite:0,rest:60,other:0});
  assert.deepEqual(current.days[0].changes.map(r=>[r.hour,r.seconds]),[[10,30],[11,30]]);
  assert.deepEqual(api.webResponse('p','a',week,current).days,(await project()).days);
  const get='effective-usage/v1?weekStart='+week;
  assert.equal((await read('device',get,false)).status,401);
  assert.equal((await read('device',get+'&childId=fake')).status,400);
  assert.equal((await read('device',get+'&weekStart='+week)).status,400);
  assert.deepEqual((await (await read('device',get)).json()).days,current.days);
  device='other';assert.equal((await (await read('device',get)).json()).days.length,0);device='a';
  const history=await (await read('stats','hourly-target-stats/v1?date='+week)).json();
  assert.equal(history.effectiveRevision,current.revision);
  assert.deepEqual(history.stats.map(r=>[r.hour,r.duration_seconds,r.quota_bucket]).sort(),[[10,30,'rest'],[11,30,'rest']]);
  await ready();
  const reported=await (await read('device','quota-state?date='+day2)).json();
  assert.deepEqual([reported.restSeconds,reported.weekRestSeconds],[60,120]);
  const live=await readWebQuotaBuckets(env,'p',query);
  assert.deepEqual(live.days.map(d=>d.bucketsSeconds.rest),[60,60,0]);
  assert.ok(live.days.every(d=>d.complete));
  assert.equal(facts(),base);
  // 当前设备排除后不得再使用本机读数。
  const others=await readWebQuotaBuckets(env,'p',{...query,scope:'other'},'a');
  assert.ok(others.days.every(d=>!d.bucketsSeconds.rest));
  // 新原段迟到、日发布未切换时，同一周另一日也不得先应用。无关日继续可判。
  segment('late',day2,'first.test','composite','rest',null,'active',time(day2,'14:00:00'));
  const partial=await project(week,week);
  assert.deepEqual(partial.days[0].reasonCodes,['WEB_EFFECTIVE_GROUP_INCOMPLETE']);
  assert.equal(partial.corrections.length,0);
  assert.equal((await read('stats','hourly-target-stats/v1?date='+week)).status,409);
  await assert.rejects(readWebQuotaBuckets(env,'p',query),/SOURCE_STATISTICS_UNAVAILABLE/);
  const waiting=partial;
  assert.equal(waiting.days[0].complete,false);
  await publish(day2);
  const restored=await project();
  assert.ok(restored.revision>partial.revision&&partial.revision>current.revision);
  assert.equal(restored.days[1].buckets.rest,120);
  assert.equal(restored.days[1].changes.length,2);
  assert.equal((await save({customStudyList:['first.test']},2)).status,200);
  assert.equal((await project()).days[1].buckets.study,120);
  assert.equal((await save({},3,['first.test'])).status,200);
  assert.deepEqual((await project()).days[1].buckets,{study:0,composite:60,rest:60,other:0});
  assert.deepEqual(api.webDecisionChanges({customStudyList:['first.test']},lists,lists,undefined),[]);
  segment('r1',day3,'pending.test','pending_composite','composite','server');
  segment('r2',day3,'pending.test','pending_composite','composite','client');
  segment('r3',day3,'pending.test','pending_composite','composite','unrelated');
  segment('r4',day3,'pending.test','study','study','client');
  await publish(day3);
  raw.exec("INSERT INTO site_classification_requests_v1(id,profile_id,client_request_id,status,requested_normalized_value) VALUES('server','p','client','pending','pending.test')");
  const verdict=await load('routes/siteClassificationRequests').decideSiteClassificationRequest(env,{profileId:'p',requestId:'server',decision:'blocked'});
  assert.equal(verdict.ok,true,JSON.stringify(verdict));
  const review=await project(day3,day3);
  assert.deepEqual([...new Set(review.days[0].changes.map(c=>c.segmentId))],['r1','r2','r3','r4']);
  const a=manifests.get(week),original=await readRawSegments(env,'p','a',week,a.generatedAt);
  const rule={id:1,host:'first.test',at_ms:time(week)+30000,decision:'blocked'};
  const derive=(seg=original,r=rule,prior=[])=>api.deriveWebDay(a,seg,[r],prior).day;
  assert.deepEqual(derive().buckets,{study:0,composite:0,rest:60,other:0});
  assert.equal(derive().complete,true);
  // A host already blocked before rollout is still included in the current enabled week.
  const cfg=raw.prepare('SELECT config FROM profiles WHERE id=?').get('p').config;
  raw.prepare('UPDATE profiles SET config=?,version=version+1 WHERE id=?').run(JSON.stringify({...JSON.parse(cfg),customBlockedSites:['first.test']}),'p');
  const oldRows=raw.prepare('SELECT * FROM effective_web_decisions_v1 WHERE profile_id=? AND host=? ORDER BY id').all('p','first.test');
  raw.prepare('DELETE FROM effective_web_decisions_v1 WHERE profile_id=? AND host=?').run('p','first.test');
  const inherited=await project(week,week);
  assert.equal(inherited.days[0].buckets.rest,60);
  for(const row of oldRows)raw.prepare('INSERT INTO effective_web_decisions_v1 VALUES(?,?,?,?,?,?,?,?)').run(row.id,row.profile_id,row.profile_version,row.host,row.request_id,row.client_id,row.decision,row.at_ms);
  raw.prepare('UPDATE profiles SET config=?,version=version+1 WHERE id=?').run(cfg,'p');
  assert.deepEqual(derive(original.map(s=>({...s,timezone:'+09:00'})),{...rule,decision:'restricted'}).reasonCodes,['WEB_INTERVAL_UNPROVEN']);
  assert.deepEqual(derive(original,{...rule,decision:'other'}).buckets.other,60);
  assert.deepEqual(derive(original,{...rule,decision:'restricted'},[{...current.corrections[0],reasonCode:'manual',effectiveQuotaBucket:'study'}]).reasonCodes,['WEB_MANUAL_CONFLICT']);
  const usage={targetType:'host',classification:'other',normalizedValue:'first.test'};
  const ruleOnly={targetType:'host',decision:'study',normalizedValue:'first.test'};
  assert.deepEqual(api.webDecisionChanges({siteClassificationRulesV1:[ruleOnly]},lists,lists,['first.test']),
    [{host:'first.test',decision:'unclassified'}]);
  assert.deepEqual(api.webDecisionChanges({siteUsageClassificationRulesV1:[usage]},lists,{...lists,siteUsageClassificationRulesV1:[]},['first.test']),
    [{host:'first.test',decision:'unclassified'}]);
  const restoredList={...lists,customRestrictedEntertainmentList:['first.test'],siteUsageClassificationRulesV1:[]};
  assert.deepEqual(api.webDecisionChanges({...restoredList,siteUsageClassificationRulesV1:[usage]},restoredList,restoredList,['first.test']),
    [{host:'first.test',decision:'restricted'}]);
  race=true;await assert.rejects(project(),/WEB_EFFECTIVE_SOURCE_CHANGED/);
  segment('waiting','2026-12-17');
  assert.equal((await read('device',get)).status,409);
  assert.equal((await project(week,week)).days[0].complete,false);
  await assert.rejects(readWebQuotaBuckets(env,'p',{...query,toDate:'2026-12-17'}),/SOURCE_STATISTICS_UNAVAILABLE/);
  assert.ok((await project(week,'2026-12-17')).missing.length);
  console.log('PASS Guardian 内存 SQLite 保存/审核、真实发布读取、版本下行、小时、恢复、借用、迟到换版、跨日冲突、完整性和来源排除');
}
async function checkV3(){
  segment('cross',week);
  segment('media',week,'first.test','study','study',null,'backgroundMedia');
  for(let i=0;i<100;i++)segment('unchanged'+i,week,'second.test','study','study',null,'active',time(week,'14:00:00')+i*60000);
  raw.exec('UPDATE usage_segments_v1 SET uploaded_at=created_at,updated_at=created_at');
  await publish(week);
  const before=raw.prepare('SELECT * FROM usage_segments_v1 ORDER BY id').all();
  assert.equal((await save({customBlockedSites:['first.test']},1)).status,200);
  const effective=await project(week,week);
  const prefix='usage-interval-evidence/v3?date='+week;
  const link=prefix+'&effectiveRevision='+effective.revision;
  const legacy=await (await read('device',prefix)).json();
  assert.equal(legacy.items[0].quotaBucket,'study');
  const response=await read('device',link);
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'no-store');
  const first=await response.json();
  assert.equal(first.revision,'effective:'+effective.revision+':'+effective.days[0].baseRevision+':'+effective.days[0].rawFactHash);
  assert.deepEqual([first.total,first.items.length,first.nextOffset],[101,100,100]);
  assert.deepEqual(first.items[0],{startMs:time(week),endMs:time(week)+60000,durationSeconds:60,timezone:'+08:00',quotaBucket:'rest'});
  const second=await (await read('device',link+'&anchorAtMs='+first.anchorAtMs+'&offset=100')).json();
  assert.equal(second.revision,first.revision);
  assert.deepEqual([second.items.length,second.nextOffset],[1,null]);
  assert.ok([...first.items.slice(1),...second.items].every(s=>s.quotaBucket==='study'));
  assert.equal(second.items[0].startMs,time(week,'14:00:00')+99*60000);
  assert.deepEqual(raw.prepare('SELECT * FROM usage_segments_v1 ORDER BY id').all(),before);
  for(const bad of [link+'&effectiveRevision=0',prefix+'&effectiveRevision=',prefix+'&effectiveRevision=1e1',
    link+'&offset=10001',link+'&deviceId=other',link.replace(week,day3),link.replace(week,'2026-12-13')])
    assert.equal((await read('device',bad)).status,400);
  assert.equal((await read('device',link,false)).status,401);
  assert.equal((await read('device',link+'&anchorAtMs='+time(week))).status,409);
  assert.equal((await read('device',prefix+'&effectiveRevision=0')).status,409);
  assert.equal((await read('device',link.replace(week,day2))).status,409);
  rebindAfter=2;assert.equal((await read('device',link)).status,409);device='a';
  race=true;assert.equal((await read('device',link)).status,409);
  segment('late',week,'first.test','study','study',null,'active',time(week,'17:00:00'));
  const pending=await project(week,week);
  assert.equal((await read('device',prefix+'&effectiveRevision='+pending.revision)).status,409);
  assert.equal((await read('device',link+'&anchorAtMs='+first.anchorAtMs+'&offset=100')).status,409);
  console.log('PASS Guardian V3 同版历史：跨小时 60 秒、未变 100 段、原始路径隔离、分页、鉴权、缺头、重绑、错版及迟到拒收');
}
async function checkRestrictedRetry(){
  raw.exec(`ALTER TABLE site_classification_requests_v1 ADD COLUMN requested_target_type TEXT;
    INSERT INTO site_classification_requests_v1(id,profile_id,client_request_id,status,requested_normalized_value,requested_target_type)
      VALUES('req','p','client','pending','candidate.test','host');
    CREATE TRIGGER fail_first_batch BEFORE INSERT ON usage_segment_corrections_v1
      BEGIN SELECT RAISE(ABORT,'fixture interruption'); END;`);
  segment('positive',week,'candidate.test','pending_composite','composite','client');
  raw.exec("UPDATE usage_segments_v1 SET duration_seconds=120,end_ms=start_ms+120000,created_at=start_ms+120000 WHERE id='positive'");
  segment('zero',week,'candidate.test','pending_composite','composite','client','active',time(week,'11:05:00'));
  raw.exec("UPDATE usage_segments_v1 SET duration_seconds=0,end_ms=start_ms+400 WHERE id='zero'");
  await publish(week);
  const {siteClassificationRequestsRouter}=load('routes/siteClassificationRequests');
  const post=async(targetValue='candidate.test',decision='reject',profile='p')=>{
    const response=await siteClassificationRequestsRouter.handle(new Request(
      'https://fixture/profiles/'+profile+'/site-classification-requests/req/decision',
      {method:'POST',body:JSON.stringify({decision,targetValue,targetType:'host'})}),env);
    return {status:response.status,body:await response.json()};
  };
  const saved=()=>raw.prepare('SELECT version,config FROM profiles').get();
  const first=await post();
  assert.equal(first.status,200);
  assert.equal(first.body.request.status,'rejected');
  assert.equal(first.body.accountingReattributions[0].complete,false);
  const snapshot=saved();
  assert.equal(snapshot.version,2);
  assert.deepEqual(JSON.parse(snapshot.config).customRestrictedEntertainmentList,['candidate.test']);
  raw.exec('DROP TRIGGER fail_first_batch');
  assert.equal((await post('another.test')).status,409);
  assert.equal((await post('candidate.test','study')).status,409);
  assert.equal((await post('candidate.test','reject','wrong')).status,404);
  assert.equal(raw.prepare('SELECT COUNT(*) n FROM usage_segment_corrections_v1').get().n,0);
  for(const n of [1,0]){
    const retry=await post();
    assert.equal(retry.status,200);
    const [summary]=retry.body.accountingReattributions;
    assert.deepEqual([summary.complete,summary.segmentCount,summary.durationSeconds],[true,n,n*120]);
    assert.deepEqual(saved(),snapshot);
  }
  const result=await project(week,week);
  assert.equal(result.corrections.length,1);
  assert.equal(result.days[0].buckets.rest,120);
  // 两分钟复合原已借用一分钟。归为受限娱乐后，只再减少一分钟日、周余额。
  const {normalizeUsageEvidence,budgetOverview}=require('../../workers/src/services/usagePlanEvidence.mjs');
  const {adaptPublishedWebPlanFacts}=load('services/usagePlanEvidenceAdapters');
  const scope={accountId:'parent',profileId:'p',weekStart:week,through:week,now:Date.now(),effectiveRevision:'fixture'};
  const plan={weekStart:week,weekRest:10,days:[{date:week,budgets:{composite:{standard:1},rest:{standard:5}}}]};
  const account=manifests.get(week);
  const facts=await readRawSegments(env,'p','a',week,account.generatedAt);
  async function balances(corrections){
    const manifest=await adaptPublishedWebPlanFacts({...scope,date:week},{
      account,head:account,raw:facts,corrections,effectiveRevision:scope.effectiveRevision,coverageVerified:true
    });
    assert.ok(manifest);
    const days=[{date:week,coverageComplete:true,manifests:[manifest],expected:[manifest],emptyKinds:['application']}];
    const evidence=await normalizeUsageEvidence({...scope,days},scope,scope.now,true);
    const overview=budgetOverview(plan,evidence,week);
    assert.equal(overview.status,'confirmed');
    const day=overview.days[week];
    return [day.borrowedSeconds,day.dailyRemainingSeconds,overview.weekRemainingSeconds];
  }
  assert.deepEqual(await balances([]),[60,240,540]);
  assert.deepEqual(await balances(result.corrections),[0,180,480]);
  raw.exec("UPDATE profiles SET config='{}',version=version+1");
  assert.equal((await post()).status,409);
  assert.equal(saved().config,'{}');
  console.log('PASS Guardian 归类成功后更正中断、同对象重试、错档错站与旧规则拒绝');
}
async function checkZeroCorrections(){
  const corrections=load('services/usageAccountingCorrections');
  const apply=()=>corrections.applyRestrictedReattributionForRequest(env,'p','request-zero');
  raw.prepare(`INSERT INTO site_classification_requests_v1(id,profile_id,client_request_id,decision,decided_at)
    VALUES('request-zero','p','client-zero','reject',?)`).run(time(week));
  const zeroStart=time(week,'09:00:00');
  for(let i=0;i<100;i++){
    segment('zero'+i,week,'candidate.test','pending_composite','composite','client-zero','active',zeroStart+i*1000);
  }
  segment('zero-group',week,'ahead.test','pending_composite','composite','client-zero','active',zeroStart);
  raw.exec("UPDATE usage_segments_v1 SET duration_seconds=0,end_ms=start_ms+300 WHERE id LIKE 'zero%'");
  segment('charged',week,'candidate.test','pending_composite','composite','client-zero');
  segment('borrowed',week,'candidate.test','pending_composite','rest','client-zero','active',time(week,'12:30:00'));
  await publish(week);
  const facts=JSON.stringify(raw.prepare('SELECT * FROM usage_segments_v1 ORDER BY id').all());
  const first=await apply(),again=await apply();
  assert.deepEqual([first.complete,first.segmentCount,first.durationSeconds,first.batchCount],[true,2,120,1]);
  assert.deepEqual([again.complete,again.segmentCount,again.durationSeconds,again.batchCount],[true,0,0,0]);
  const before=await project(week,week);
  assert.deepEqual(before.days[0].buckets,{study:0,composite:0,rest:120,other:0});
  assert.equal(before.corrections.length,2);
  const effectiveResult=({days,corrections})=>({days,corrections});
  raw.exec(`INSERT INTO usage_segment_corrections_v1
    SELECT 'historical-zero',c.batch_id,s.id,s.profile_id,s.device_id,s.date,s.domain,s.start_ms,s.end_ms,s.duration_seconds,
      s.channel,s.mode,s.target_classification_at_time,s.quota_bucket_at_time,'rest','restricted','rest',
      c.reason_code,c.approved_by_account_id,c.created_at
    FROM usage_segments_v1 s, usage_segment_corrections_v1 c WHERE s.id='zero0' AND c.segment_id='charged'`);
  assert.deepEqual(effectiveResult(await project(week,week)),effectiveResult(before));
  for(const [column,bad,original] of [
    ['segment_id','missing','zero0'],
    ['end_ms',zeroStart+301,zeroStart+300],
    ['duration_seconds',1,0],
    ['original_quota_bucket','rest','composite'],
    ['effective_mode','study','rest'],
    ['effective_target_classification','other','restricted'],
    ['effective_quota_bucket','study','rest'],
    ['reason_code','manual',corrections.AUTO_RESTRICTED_REASON],
  ]){
    const update=raw.prepare(`UPDATE usage_segment_corrections_v1 SET ${column}=? WHERE id='historical-zero'`);
    update.run(bad);
    const conflicted=await project(week,week);
    assert.deepEqual(conflicted.days[0].reasonCodes,['WEB_SOURCE_CONFLICT'],column);
    assert.equal(conflicted.corrections.length,0);
    update.run(original);
  }
  raw.exec("UPDATE usage_segments_v1 SET end_ms=end_ms+1 WHERE id='zero0'");
  const mismatched=await project(week,week);
  assert.deepEqual(mismatched.days[0].reasonCodes,['WEB_BASE_INCOMPLETE']);
  raw.exec("UPDATE usage_segments_v1 SET end_ms=end_ms-1 WHERE id='zero0'");
  assert.equal(JSON.stringify(raw.prepare('SELECT * FROM usage_segments_v1 ORDER BY id').all()),facts);
  assert.deepEqual(effectiveResult(await project(week,week)),effectiveResult(before));
  console.log('PASS Guardian 自动更正跳过零秒，核销匹配的旧零秒，拒绝冲突和底账摘要失配，重试不多扣借用');
}
async function replaceCorrectionRows(original,update){
  const {canonicalDeviceAccountJson,hashDeviceAccountValue}=require('../../extension/core/device-account-v2.js');
  const rows=original.rows.map(update).sort((a,b)=>canonicalDeviceAccountJson(a).localeCompare(canonicalDeviceAccountJson(b)));
  const statsHash=await hashDeviceAccountValue(rows);
  const manifestHash=await hashDeviceAccountValue({schemaVersion:2,date:original.date,revision:original.revision,
    generatedAt:original.generatedAt,rowCount:rows.length,chunkCount:1,rawFactCount:original.rawFactCount,
    rawFactHash:original.rawFactHash,statsHash,complete:true,lossCount:0});
  raw.prepare('UPDATE device_account_chunks_v2 SET payload_json=?,chunk_hash=? WHERE manifest_id=?')
    .run(JSON.stringify(rows),statsHash,original.manifestId);
  raw.prepare('UPDATE device_account_manifests_v2 SET stats_hash=?,manifest_hash=? WHERE id=?')
    .run(statsHash,manifestHash,original.manifestId);
  return {manifestHash,statsHash};
}
const correctionProjection=({days,corrections})=>({days,corrections});
async function readPlanPublication(original){
  const {readPublishedWebPlanMembers}=load('services/usagePlanEvidenceAdapters');
  const scope={accountId:'parent',profileId:'p',date:original.date,effectiveRevision:'fixture',now:Date.now()};
  const manifest=await account.readManifestAccountV2(env,original.manifestId,true);
  const raw=await readRawSegments(env,'p','a',original.date,original.generatedAt);
  return {account:manifest,raw,proof:await readPublishedWebPlanMembers(scope,manifest,raw)};
}
const planCorrectionProject=original=>api.projectWeb(env,'p',week,week,'a',false,()=>readPlanPublication(original));
async function checkCorrectionStatsMetadata(){
  const {compareDeviceAccountAudit}=require('../../extension/core/account-reconciliation-v2.js');
  const {applyRestrictedReattributionForRequest}=load('services/usageAccountingCorrections');
  raw.prepare(`INSERT INTO site_classification_requests_v1(id,profile_id,client_request_id,decision,decided_at)
    VALUES('request-metadata','p','client-metadata','reject',?)`).run(time(week));
  segment('metadata',week,'first.test','pending_composite','composite','client-metadata');
  await publish(week);
  const correction=await applyRestrictedReattributionForRequest(env,'p','request-metadata');
  assert.equal(correction.segmentCount,1);
  const original=manifests.get(week);
  const facts=await readRawSegments(env,'p','a',week,original.generatedAt);
  const audit=await buildAuditDeviceAccountFromSegments(week,facts);
  const strict=await project(week,week);
  assert.deepEqual(strict.days[0].changes.map(({hour,seconds})=>[hour,seconds]),[[10,30],[11,30]]);

  const replaceRows=update=>replaceCorrectionRows(original,update);
  const planProject=()=>planCorrectionProject(original);
  const view=correctionProjection;
  const metadata=row=>({...row,segmentsCount:row.segmentsCount+1,firstSeenAt:null,lastSeenAt:null});
  const {manifestHash,statsHash}=await replaceRows(metadata);
  const rebuilt=await account.readManifestAccountV2(env,original.manifestId,true);
  assert.equal(rebuilt.manifestVerified,true);
  const diagnostic=compareDeviceAccountAudit({...rebuilt,totalSeconds:60},audit);
  assert.deepEqual([diagnostic.matched,diagnostic.statsHashMatched,diagnostic.rawFactHashMatched,diagnostic.rowDifferenceCount],
    [false,false,true,0],'独立严格对账仍报统计摘要不同');
  assert.deepEqual(view(await project(week,week)),view(strict));
  assert.deepEqual(view(await planProject()),view(strict));
  const response=await read('stats','hourly-target-stats/v1?date='+week);
  assert.equal(response.status,200);
  const {stats}=await response.json();
  assert.deepEqual(stats.map(r=>[r.hour,r.duration_seconds,r.quota_bucket]).sort(),[[10,30,'rest'],[11,30,'rest']]);

  async function refused(label){
    for(const result of [await project(week,week),await planProject()]){
      assert.deepEqual(result.days[0].reasonCodes,['WEB_BASE_INCOMPLETE'],label);
      assert.equal(result.corrections.length,0,label);
    }
  }
  for(const [label,change] of [
    ['目标分类',row=>row.kind.endsWith('_target')?{...row,targetClassificationAtTime:'restricted'}:row],
    ['目标身份字段',row=>row.kind.endsWith('_target')?{...row,managedTargetValue:'wrong.test'}:row],
    ['实际配额桶',row=>row.kind.endsWith('_target')?{...row,quotaBucket:'other'}:row],
    ['小时逐格秒数',row=>row.kind.startsWith('hourly_')?
      {...row,durationSeconds:row.periodKey.endsWith('T10')?31:29}:row],
    ['小时键',row=>row.kind.startsWith('hourly_')&&row.periodKey.endsWith('T10')?{...row,periodKey:week+'T09'}:row],
  ]){
    await replaceRows(row=>change(metadata(row)));
    await refused(label);
  }
  await replaceRows(metadata);
  raw.prepare('UPDATE device_account_manifests_v2 SET manifest_hash=? WHERE id=?').run('0'.repeat(64),original.manifestId);
  await refused('清单摘要');
  raw.prepare('UPDATE device_account_manifests_v2 SET manifest_hash=NULL WHERE id=?').run(original.manifestId);
  await refused('旧清单缺证');
  raw.prepare('UPDATE device_account_manifests_v2 SET manifest_hash=?,revision=revision+1 WHERE id=?')
    .run(manifestHash,original.manifestId);
  await refused('清单版本');
  raw.prepare('UPDATE device_account_manifests_v2 SET revision=?,stats_hash=? WHERE id=?')
    .run(original.revision,'0'.repeat(64),original.manifestId);
  await assert.rejects(project(week,week),/PROFILE_ACCOUNT_DEVICE_STATS_MISMATCH/);
  await assert.rejects(planProject(),/PROFILE_ACCOUNT_DEVICE_STATS_MISMATCH/);
  raw.prepare('UPDATE device_account_manifests_v2 SET stats_hash=? WHERE id=?').run(statsHash,original.manifestId);
  raw.exec("UPDATE usage_segments_v1 SET settlement_reason='different' WHERE id='metadata'");
  await refused('原段内容');
  raw.exec("UPDATE usage_segments_v1 SET settlement_reason=NULL WHERE id='metadata'");
  segment('unpublished',week,'second.test','study','study',null,'active',time(week,'14:00:00'));
  assert.deepEqual((await project(week,week)).days[0].reasonCodes,['WEB_BASE_INCOMPLETE']);
  const tolerated=await planProject();
  assert.deepEqual(view(tolerated),view(strict),'计划保留同一份完整发布和独立单段 180 秒容差');
  raw.exec("DELETE FROM usage_segments_v1 WHERE id='unpublished'");
  assert.deepEqual(await readRawSegments(env,'p','a',week,original.generatedAt),facts);
  console.log('PASS Guardian 更正统计三字段重建差异、严格对账告警、目标属性、原桶、小时、原段和计划单段容差');
}
async function checkCorrectionRepresentativeDomains(){
  const {applyRestrictedReattributionForRequest}=load('services/usageAccountingCorrections');
  raw.prepare(`INSERT INTO site_classification_requests_v1(id,profile_id,client_request_id,decision,decided_at)
    VALUES('request-representative','p','client-representative','reject',?)`).run(time(week));
  segment('correction',week,'corrected.test','pending_composite','composite','client-representative');
  const target='host:shared.test';
  function sharedFact(id,domain,at=time(week),classification='study'){
    segment(id,week,domain,classification,'study',null,'active',at);
    raw.prepare("UPDATE usage_segments_v1 SET managed_target_id=?,managed_target_value='shared.test' WHERE id=?").run(target,id);
  }
  sharedFact('a-primary','primary.test');
  sharedFact('b-alias','alias.test');
  sharedFact('c-other-hour','other-hour.test',time(week,'12:30:00'));
  sharedFact('d-zero-slice','zero-slice.test',time(week,'10:59:59')+900);
  raw.exec("UPDATE usage_segments_v1 SET duration_seconds=1,end_ms=start_ms+1000 WHERE id='d-zero-slice'");
  sharedFact('e-zero-seconds','zero-seconds.test');
  raw.exec("UPDATE usage_segments_v1 SET duration_seconds=0 WHERE id='e-zero-seconds'");
  sharedFact('f-wrong-classification','wrong-classification.test',time(week),'restricted');
  sharedFact('g-wrong-label','wrong-label.test');
  raw.exec("UPDATE usage_segments_v1 SET managed_target_label_at_time='其他名称' WHERE id='g-wrong-label'");
  sharedFact('h-wrong-bucket','wrong-bucket.test');
  raw.exec("UPDATE usage_segments_v1 SET quota_bucket_at_time='rest' WHERE id='h-wrong-bucket'");
  sharedFact('i-wrong-channel','wrong-channel.test');
  raw.exec("UPDATE usage_segments_v1 SET channel='backgroundMedia' WHERE id='i-wrong-channel'");
  sharedFact('j-wrong-mode','wrong-mode.test');
  raw.exec("UPDATE usage_segments_v1 SET mode='composite' WHERE id='j-wrong-mode'");
  segment('wrong-target',week,'wrong-target.test');
  segment('fallback',week,'fallback.test');
  raw.exec("UPDATE usage_segments_v1 SET managed_target_id=NULL,managed_target_type=NULL,managed_target_value=NULL WHERE id='fallback'");
  segment('subdomain-primary',week,'primary.subdomain.test');
  segment('subdomain-alias',week,'alias.subdomain.test');
  raw.exec(`UPDATE usage_segments_v1 SET managed_target_id='subdomain:subdomain.test',
    managed_target_type='subdomain',managed_target_value='subdomain.test' WHERE id LIKE 'subdomain-%'`);
  await publish(week);
  assert.equal((await applyRestrictedReattributionForRequest(env,'p','request-representative')).durationSeconds,60);
  const original=manifests.get(week);
  const strict=correctionProjection(await project(week,week));
  assert.equal(strict.days[0].complete,true);
  assert.equal(strict.corrections.length,1);
  const studyCell=row=>row.targetKey===target&&row.channel==='active'&&row.mode==='study'&&row.quotaBucket==='study';
  const firstPeriods=new Set([week,week+'T10',week+'T11']);
  const eligible=original.rows.filter(row=>studyCell(row)&&firstPeriods.has(row.periodKey));
  assert.equal(eligible.length,3);
  assert.ok(eligible.every(row=>row.fallbackDomain==='primary.test'));
  await replaceCorrectionRows(original,row=>studyCell(row)&&firstPeriods.has(row.periodKey)?
    {...row,fallbackDomain:'alias.test',segmentsCount:row.segmentsCount+1,lastSeenAt:null}:row);
  assert.deepEqual(correctionProjection(await project(week,week)),strict);
  assert.deepEqual(correctionProjection(await planCorrectionProject(original)),strict);
  // 这个域名跨入 10 时但分得 0 秒，只有 11 时可以作为代表。
  const representativeAt=(period,domain)=>row=>studyCell(row)&&row.periodKey===period?{...row,fallbackDomain:domain}:row;
  await replaceCorrectionRows(original,representativeAt(week+'T11','zero-slice.test'));
  assert.deepEqual(correctionProjection(await planCorrectionProject(original)),strict);
  async function refused(label,update){
    await replaceCorrectionRows(original,update);
    for(const result of [await project(week,week),await planCorrectionProject(original)]){
      assert.deepEqual(result.days[0].reasonCodes,['WEB_BASE_INCOMPLETE'],label);
      assert.equal(result.corrections.length,0,label);
    }
  }
  for(const [period,domain] of [
    [week,'unknown.test'],[week,'zero-seconds.test'],[week,'wrong-target.test'],[week,'wrong-classification.test'],
    [week,'wrong-label.test'],[week,'wrong-bucket.test'],[week,'wrong-channel.test'],[week,'wrong-mode.test'],
    [week+'T10','other-hour.test'],[week+'T10','zero-slice.test'],
  ]) await refused(domain,representativeAt(period,domain));
  await refused('回退目标',row=>row.targetKey==='fallback:domain:fallback.test'?{...row,fallbackDomain:'alias.test'}:row);
  await refused('非域名类型的受管目标',row=>row.targetKey==='subdomain:subdomain.test'?
    {...row,fallbackDomain:'primary.subdomain.test'}:row);
  // 容差核销了额外原段，但这条未发布原段不能证明代表域名。
  sharedFact('unpublished-representative','unpublished.test');
  await refused('未发布的代表域名',representativeAt(week,'unpublished.test'));
  const {proof}=await readPlanPublication(original);
  assert.equal(proof.excluded.id,'unpublished-representative');
  assert.equal(proof.correctionStatsMatched,false);
  console.log('PASS Guardian 同格受管代表域名日/小时差异、错目标/类/桶/模式/通道、零秒时格、回退及未发布成员隔离');
}
(async()=>{
  if(process.argv.includes('--restricted-retry'))return checkRestrictedRetry();
  if(process.argv.includes('--zero-only'))return checkZeroCorrections();
  if(process.argv.includes('--correction-stats-metadata'))return checkCorrectionStatsMetadata();
  if(process.argv.includes('--correction-representative-domains'))return checkCorrectionRepresentativeDomains();
  if(process.argv.includes('--extension-only'))return checkExtension();
  if(process.argv.includes('--gate-only'))return checkGate();
  // 各场景均有独立内存库及真实事务，默认运行时也要覆盖归类更正。
  if(process.argv.length===2){
    for(const flag of ['--restricted-retry','--zero-only','--correction-stats-metadata','--correction-representative-domains']){
      require('node:child_process').execFileSync(process.execPath,[__filename,flag],{stdio:'inherit'});
    }
  }
  env.EFFECTIVE_USAGE_SCOPE=JSON.stringify(versions);
  env.RUNTIME_COMPUTER_USAGE={fetch:async()=>Response.json({ok:true,count:0,week,historyReady:true})};
  await ready();
  if(!process.argv.includes('--interval-only'))await check();else await checkV3();})()
  .catch(e=>{console.error(e);process.exitCode=1;});
async function checkGate(){
  const controls=load('services/effectiveGate'), reviews=load('routes/siteClassificationRequests');
  const count=()=>raw.prepare('SELECT COUNT(*) n FROM effective_web_decisions_v1').get().n;
  const config=()=>raw.prepare('SELECT version,config FROM profiles').get();
  const row=raw.prepare('SELECT * FROM profiles').get();
  assert.equal(count(),0);
  assert.equal(raw.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE name='web_effective_review'").get().n,0);
  raw.exec(`ALTER TABLE site_classification_requests_v1 ADD COLUMN requested_at INTEGER;
    ALTER TABLE site_classification_requests_v1 ADD COLUMN requested_target_type TEXT DEFAULT 'host';
    INSERT INTO site_classification_requests_v1(id,profile_id,status) VALUES('old','p','pending');
    UPDATE site_classification_requests_v1 SET status='approved',decision='blocked',decided_at=123;`);
  assert.deepEqual(raw.prepare('SELECT * FROM profiles').get(),row);
  assert.equal(count(),0);
  assert.equal((await receipt()).challenge,'legacy');
  const pending=(id,domain)=>raw.prepare("INSERT INTO site_classification_requests_v1(id,profile_id,client_request_id,status,requested_normalized_value) VALUES(?,'p',?,'pending',?)").run(id,'client-'+id,domain);
  const decide=(requestId,decision)=>reviews.decideSiteClassificationRequest(env,{profileId:'p',requestId,decision});
  pending('legacy','legacy.test');
  assert((await decide('legacy','blocked')).ok);
  assert.equal(count(),0);
  env.EFFECTIVE_USAGE_SCOPE=JSON.stringify(versions);
  const gate=()=>controls.webGate(env,'p',Date.now());
  const active=async()=>assert.deepEqual(await gate(),{active:true,ready:true,week});
  const inactive=async()=>assert.equal((await gate()).active,false);
  const waiting=async()=>assert.deepEqual(await gate(),{active:true,ready:false,week});
  const wrong=await receipt();
  assert.equal((await accept(wrong,{})).status,401);
  assert.equal((await accept({...wrong,childId:'other'})).status,409);
  assert.equal((await accept({...wrong,revision:wrong.revision+1})).status,409);
  assert.equal((await (await accept(wrong)).json()).state,'pending');
  await inactive();
  raw.exec(`CREATE TABLE runtime_machines_v2(id PRIMARY KEY,account_id,service_version,platform,revoked_at_ms,token_hash);
    CREATE TABLE runtime_user_assignments_v2(machine_id,local_user_id,assignment_version,child_id,protected,effective_at_ms);
    CREATE TABLE runtime_application_account_publications_v1(machine_id,local_user_id,assignment_version,account_id,child_id);
    INSERT INTO runtime_machines_v2 VALUES('m','parent','0.1.88.0','macos',NULL,'t'),('w','parent','2.6.75.0','windows',NULL,'u');
    INSERT INTO runtime_user_assignments_v2 VALUES('m','a',1,'p',1,0),('w','b',1,'p',1,0),('m','c',1,'other',1,0);`);
  raw.exec(fs.readFileSync(path.join(root,'app-runtime-management/backend/migrations/0025_effective_app_usage.sql'),'utf8'));
  raw.exec(fs.readFileSync(path.join(root,'app-runtime-management/backend/migrations/0027_effective_app_safety_pending.sql'),'utf8'));
  raw.exec(fs.readFileSync(path.join(root,'app-runtime-management/backend/migrations/0028_effective_app_week_history.sql'),'utf8'));
  raw.exec(`CREATE TABLE runtime_child_app_policy_versions_v1(account_id,child_id,version,payload_json,payload_hash,effective_at_ms,PRIMARY KEY(account_id,child_id,version))`);
  const zenVersion=()=>raw.prepare('SELECT revision FROM effective_app_clock_v1 WHERE child=?').get('p')?.revision??0;
  const policy=(version,classification)=>{
    const body=JSON.stringify({nativeApplications:[{target:{machineId:'m',nativeId:'fixture-app'},
      classification,specialApplication:false,dailyQuotaMinutes:null}]});
    const checksum=require('node:crypto').createHash('sha256').update(body).digest('hex');
    raw.prepare("INSERT INTO runtime_child_app_policy_versions_v1 VALUES('parent','p',?,?,?,?)")
      .run(version,body,checksum,time(week)+version);
  };
  policy(1,'blocked');
  const rt=load('../../app-runtime-management/backend/src/effectiveGate');
  const gateReads=[];
  env.RUNTIME_COMPUTER_USAGE={fetch:async req=>{
    gateReads.push('runtime');
    return Response.json(await rt.effectiveConsumers(DB,await req.json(),Date.now()));
  }};
  const guardianDB={...DB,prepare(sql){
    gateReads.push(sql.includes('FROM profiles')?'owner':sql.includes('FROM devices')?'devices':'other');
    return DB.prepare(sql);
  }};
  const binding=new (load('services/computerUsage').ComputerUsageService)({},{...env,DB:guardianDB});
  const target={RUNTIME_DB:DB,GUARDIAN_COMPUTER_USAGE:binding};
  const requestActivation=accountId=>binding.fetch(new Request('https://guardian-capability/effectiveGate',{
    method:'POST',body:JSON.stringify({childId:'p',accountId,activate:true})}));
  assert.equal((await requestActivation('other')).status,404);
  assert.deepEqual(gateReads,['owner']);
  gateReads.length=0;
  // 版本变化会通过触发器作废已采用记录，连同该独立预检场景一起回滚。
  raw.exec("SAVEPOINT stale_web; UPDATE device_account_capabilities_v2 SET extension_version='1.7.67'");
  assert.deepEqual(await (await requestActivation('parent')).json(),{active:false,ready:false,preparing:true,week});
  assert.deepEqual(gateReads,['owner']);
  raw.exec('ROLLBACK TO stale_web; RELEASE stale_web');
  const native=async(machineId,user,assignment,version,revision=zenVersion())=>{
    const m={accountId:'parent',machineId,tokenHash:machineId==='m'?'t':'u'};
    const challenge=await rt.appOffer(target,m,'p',user,assignment,revision,new Request('https://fixture/',{
      headers:{'X-Effective-Version':version,'X-Effective-Consumer':capability}}),Date.now());
    const ack=(u=user,a=assignment)=>rt.appAck(target,m,'p',u,a,{capability,challenge,revision,version,weekStart:week},Date.now());
    return {challenge,ack};
  };
  const mac=()=>native('m','a',1,versions.macos), win=()=>native('w','b',1,versions.windows);
  assert.equal((await mac()).challenge,'pending');
  assert.equal((await rt.effectiveConsumers(DB,{accountId:'parent',childId:'p',week,windows:versions.windows,macos:versions.macos},Date.now())).historyReady,false);
  const first=await win();
  assert.equal(await first.ack('c'),null);
  assert.equal((await first.ack()).state,'pending');
  assert.equal(await first.ack(),null);
  await inactive();
  raw.exec("UPDATE runtime_machines_v2 SET service_version='0.1.92.0' WHERE id='m'");
  const m=await mac();
  await inactive();
  gateReads.length=0;
  assert.equal(await m.ack(),null);
  assert.deepEqual(gateReads,['owner','runtime']);
  assert(raw.prepare('SELECT 1 FROM effective_app_week_history_v1 WHERE child=?').get('p'));
  await inactive();
  assert.equal(zenVersion(),1);
  assert.equal((await (await accept((await receipt()))).json()).state,'pending');
  assert.equal((await (await win()).ack()).state,'pending');
  gateReads.length=0;
  assert.equal((await (await mac()).ack()).state,'active');
  assert.deepEqual(gateReads,['owner','runtime','devices','other']);
  await active();
  gateReads.length=0;
  const activation=await requestActivation('parent');
  assert.equal(activation.headers.get('cache-control'),'no-store');
  assert.deepEqual(await activation.json(),{week,active:true,ready:true});
  assert.deepEqual(gateReads,['owner','runtime','devices']);
  const stale=await receipt();
  assert.equal((await accept(stale)).status,200);
  assert.equal((await accept(stale)).status,409);
  const again=await receipt();
  raw.exec("UPDATE devices SET device_token='changed'");
  assert.equal((await accept(again)).status,409);
  await waiting();
  await ready();
  raw.exec("UPDATE runtime_machines_v2 SET service_version='0.1.88.0' WHERE id='m'");
  await waiting();
  await assert.rejects(rt.appQuotaGuard(target,'parent','p',Date.now()),/跨端/);
  raw.exec("UPDATE runtime_machines_v2 SET service_version='0.1.92.0' WHERE id='m'");
  await waiting();
  await (await mac()).ack();
  await active();
  raw.exec("INSERT INTO runtime_user_assignments_v2 VALUES('m','a',2,'p',1,0)");
  assert.equal((await mac()).challenge,'pending');
  await waiting();
  await (await native('m','a',2,versions.macos)).ack();
  await active();
  raw.exec("UPDATE effective_web_client_v1 SET adopted=adopted-300000");
  await waiting();
  await ready();
  const expired=await receipt();
  raw.exec("UPDATE effective_web_client_v1 SET issued=issued-60001");
  assert.equal((await accept(expired)).status,409);
  const before=config();
  pending('rollback','rollback.test');
  raw.exec("CREATE TRIGGER reject_test BEFORE INSERT ON effective_web_decisions_v1 BEGIN SELECT RAISE(ABORT,'fixture_abort'); END");
  await assert.rejects(decide('rollback','blocked'),/fixture_abort/);
  assert.deepEqual(config(),before);assert.equal(count(),0);
  assert.equal(raw.prepare("SELECT status FROM site_classification_requests_v1 WHERE id='rollback'").get().status,'pending');
  raw.exec("DROP TRIGGER reject_test");
  assert((await decide('rollback','blocked')).ok);
  await waiting();
  assert.equal(count(),1);
  await decide('rollback','blocked');assert.equal(count(),1);
  pending('other','other.test');
  assert((await reviews.approveOtherSiteRequest(env,'p','other',{targetType:'host',normalizedValue:'other.test'},Date.now())).ok);
  assert.equal(count(),2);
  const direct=async domain=>reviews.siteClassificationRequestsRouter.handle(new Request('https://fixture/profiles/p/used-unclassified-sites/v1',
    {method:'POST',body:JSON.stringify({domain,classification:'study'})}),env);
  pending('a1','group.test');pending('a2','group.test');
  const grouped=await direct('group.test');
  assert.equal(grouped.status,200,await grouped.text());
  assert.equal(count(),4);
  const single=await direct('single.test');
  assert.equal(single.status,200,await single.text());
  assert.equal(count(),5);
  await ready();
  await active();
  raw.exec("UPDATE device_account_capabilities_v2 SET extension_version='1.7.67'");
  await waiting();assert.equal((await receipt()).challenge,'pending');
  raw.exec("UPDATE device_account_capabilities_v2 SET extension_version='1.7.68'");
  await waiting();await ready();
  const frozen=Date.now();
  Date.now=()=>frozen+604800000;
  assert.equal((await gate()).active,false);
  assert.equal((await accept(stale)).status,409);
  assert.equal(count(),5);
  // 用真实 Guardian 私有绑定和 Runtime 补记器核对原周，跨周读不得切换当前周。
  const guardian=new (load('services/computerUsage').ComputerUsageService)({},env);
  const lookup=body=>guardian.fetch(new Request('https://guardian-capability/effectiveGate',{
    method:'POST',body:JSON.stringify(body)}));
  const scope={accountId:'parent',childId:'p',lookupWeek:week};
  assert.equal((await lookup({...scope,accountId:'other'})).status,404);
  assert.equal((await lookup({...scope,lookupWeek:day2})).status,400);
  assert.equal((await lookup({...scope,activate:true})).status,400);
  const revisionBefore=zenVersion();
  const webBefore=raw.prepare('SELECT revision FROM effective_web_clock_v1 WHERE profile_id=?').get('p').revision;
  raw.exec(fs.readFileSync(path.join(root,'app-runtime-management/backend/migrations/0029_blacklist_rest_revision.sql'),'utf8'));
  raw.exec(fs.readFileSync(path.join(root,'workers/migrations/035_blacklist_rest_revision.sql'),'utf8'));
  assert.equal(zenVersion(),revisionBefore+1);
  assert.equal(raw.prepare('SELECT revision FROM effective_web_clock_v1 WHERE profile_id=?').get('p').revision,webBefore+1);
  assert.equal(raw.prepare('SELECT count(*) AS n FROM effective_app_client_v1').get().n,0);
  assert.equal(raw.prepare('SELECT count(*) AS n FROM effective_web_client_v1').get().n,0);
  const actual=await (await lookup(scope)).json();
  assert.equal(actual.activatedAt,raw.prepare('SELECT activated_at FROM effective_web_week_v1 WHERE week=?').get(week).activated_at);
  raw.exec(`INSERT INTO runtime_child_app_policy_versions_v1(account_id,child_id,version) VALUES('parent','p',11),('parent','p',12),('parent','p',13)`);
  for(const [v,at] of [[11,actual.activatedAt-1],[12,actual.activatedAt],[13,actual.activatedAt+1]])
    raw.prepare("INSERT INTO effective_app_safety_pending_v1 VALUES('parent','p',?,'m','id',?,?,?,0)")
      .run(week,v===13?'study':'blocked',at,v);
  const local={RUNTIME_DB:DB,GUARDIAN_COMPUTER_USAGE:guardian};
  await rt.reconcileSafety(local,'parent','p',Date.now());
  await rt.reconcileSafety(local,'parent','p',Date.now());
  assert.deepEqual(raw.prepare("SELECT version FROM effective_app_decisions_v1 ORDER BY version").all().map(r=>r.version),[1,12,13]);
  assert.equal(raw.prepare("SELECT revision FROM effective_app_clock_v1 WHERE child='p'").get().revision,4);
  assert.equal(raw.prepare("SELECT COUNT(*) n FROM effective_app_safety_pending_v1").get().n,0);
  await inactive();
  assert.equal(count(),5);
  console.log('PASS Guardian 真实绑定与 Runtime 原周补记，错属拒绝、启用边界、跨周隔离和重复恢复');
  console.log('PASS 首次启用等待本周应用决定写入，旧修订回执失效，双端采用新修订后正式启用');
  console.log('PASS 历史分桶修订迁移保留原账并作废旧采用回执');
  console.log('PASS 034 旧审核隔离/原子回滚/重复/其他/多请求/直接主机，双平台混用、挑战防重、版本、绑定、修订、过期、降级恢复及跨周');
}
async function checkExtension(){
  const event={addListener(){}};
  const data={cloud_device_token:'fixture',cloud_device_id:'a',cloud_profile_id:'p',guardian_config:{
    dailyRestQuota:1,weeklyRestQuota:1,enabled:true,timeQuota:{accountingVersion:2}},
    privacy_consent_v1:{accepted:true,policyVersion:'2026-06-22'}};
  data.guardian_hash=require('node:crypto').createHash('sha256').update(JSON.stringify(data.guardian_config)).digest('hex');
  globalThis.chrome={storage:{local:{
    get:async(k,cb)=>{const v=structuredClone(data);if(cb)cb(v);return v;},
    set:async v=>Object.assign(data,structuredClone(v)),getBytesInUse:async()=>0,remove:async k=>{delete data[k]}},
    onChanged:event},alarms:{onAlarm:event},runtime:{getManifest:()=>({version:versions.web}),onStartup:event,onInstalled:event,onMessage:event}};
  const {refreshEffectiveWebUsage,hydrateCloudSyncStateFromStorage,readSharedAccessPolicyCloudScope}=await import('../../extension/infra/cloud-sync.js');
  const {incrementDailyUsageStats,incrementHourlyUsageStats}=await import('../../extension/core/usage-segments.js');
  const {effectiveWebView}=await import('../../extension/core/effective-web-usage.js');
  const {buildLocalQuotaProjectionV2}=await import('../../extension/core/quota-read-model-v2.js');
  await hydrateCloudSyncStateFromStorage();
  const scope=await readSharedAccessPolicyCloudScope();
  assert(scope.ok);
  segment('one',week);await publish(week);
  const [fact]=await readRawSegments(env,'p','a',week,time(week,'23:30:00'));
  data.ledger_binding_scope_v1={profileId:'p',deviceId:'a',apiBase:scope.apiBase};
  data.usage_segments_index_v1={[week]:['one']};data.usage_segments_v1={one:fact};
  const header={revision:1,status:'published',complete:true,rawFactCount:1,rawFactHash:manifests.get(week).rawFactHash};
  data.device_account_v2_state={byDate:{[week]:header}};
  await incrementDailyUsageStats(fact);
  await incrementHourlyUsageStats(fact);
  const before=JSON.stringify([data.usage_segments_v1,data.daily_usage_stats_v1,data.hourly_usage_stats_v1]);
  let connected=true,posts=0,peer=true,stale=false;
  env.EFFECTIVE_USAGE_SCOPE=JSON.stringify(versions);
  env.RUNTIME_COMPUTER_USAGE={fetch:async()=>Response.json({ok:peer,count:1,week,historyReady:true})};
  globalThis.fetch=async(url,init)=>{
    const req=new Request(url,init);
    if(!connected)throw Error('isolated failure');
    if(req.method==='POST')posts++;
    else assert.equal(req.headers.get('X-Effective-Consumer'),capability);
    const response=await load('routes/device').deviceRouter.handle(req,env);
    return stale&&req.method==='POST'?Response.json({...await response.json(),revision:999}):response;
  };
  const run=async(rest,complete,refresh=true)=>{
    if(refresh)await refreshEffectiveWebUsage();
    const v=await effectiveWebView(data,week);
    const projection=buildLocalQuotaProjectionV2(v.daily,{date:week,weekStart:week,weekEnd:'2026-12-20',deviceId:'a',effective:v});
    assert.equal(projection.complete,complete,JSON.stringify({issues:v.issues,posts,rest,cache:data.effective_web_usage_v1?.failed,revision:v.revision}));
    assert.equal(projection.today.complete,complete);
    if(complete){
      assert.equal(projection.weekRestSeconds,rest);
      const remote=await readWebQuotaBuckets(env,'p',query);
      assert.equal(remote.days[0].bucketsSeconds.rest,rest);
      assert.equal(remote.days[0].bucketsSeconds.study,60-rest);
    }
    assert.equal(before,JSON.stringify([data.usage_segments_v1,data.daily_usage_stats_v1,data.hourly_usage_stats_v1]));
  };
  await run(0,true);assert.equal(posts,1);
  assert.equal((await save({customBlockedSites:['first.test']},1)).status,200);
  assert.equal((await read('device','quota-state?date='+week)).status,409);
  header.revision=2;await run(0,false);assert.equal(posts,1);
  header.revision=1;await run(60,true);
  peer=false;await run(60,false);
  peer=true;await run(60,true);
  stale=true;await run(60,false);
  stale=false;await run(60,true);
  connected=false;await run(60,false);
  connected=true;await run(60,true);
  const now=Date.now();Date.now=()=>now+300000;
  await run(60,false,false);
  assert.equal((await save({customStudyList:['first.test']},2)).status,200);
  await run(0,true);
  console.log('PASS 控件实际同步及日周额度→Guardian，学习60→休息60→学习60，拒绝错头、失联、过期、旧回执，原段与日小时底账字节不变');
}
