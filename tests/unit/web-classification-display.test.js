'use strict';
// 全部 SQL 落在内存 SQLite。只替代外部鉴权和无关服务，不绕开清单、发布、快照或更正。
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),ts=require('typescript');
const {DatabaseSync}=require('node:sqlite');
const root=path.resolve(__dirname,'../..'),dist=path.join(root,'app-runtime-management/contracts/dist');
const src=path.resolve(root,'workers/src');
function createFixture(){
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE accounts(id PRIMARY KEY);INSERT INTO accounts VALUES('parent');
    CREATE TABLE profiles(id PRIMARY KEY,account_id,config,version,updated_at);
    INSERT INTO profiles VALUES('p','parent','{}',1,1);
    CREATE TABLE devices(id PRIMARY KEY,profile_id,device_name,status,monitoring_enabled,last_seen,device_token,created_at,last_recovered_at,unbound_at);
    INSERT INTO devices VALUES('a','p','fixture','bound',1,2000000000000,'synthetic',1,NULL,NULL);
    CREATE TABLE site_classification_requests_v1(id PRIMARY KEY,profile_id,client_request_id,status,decision,decided_at,decision_target_type,decision_normalized_value,requested_normalized_value,updated_at);
    CREATE TABLE usage_segments_v1(id PRIMARY KEY,profile_id,device_id,date,timezone,day_start_ms,day_end_ms,start_ms,end_ms,duration_seconds,domain,channel,mode,source_state,settlement_reason,parent_segment_id,part_index,part_count,tab_id,window_id,description_json,managed_target_id,managed_target_type,managed_target_namespace,managed_target_value,managed_target_label_at_time,target_source_at_time,target_rule_id,target_match_level,target_classification_at_time,quota_bucket_at_time,created_at,uploaded_at INTEGER,updated_at);`);
  for(const file of ['023_device_accounts_v2','024_profile_accounts_v2','025_account_reconciliation_v2','026_profile_account_snapshots_v2',
    '027_device_account_capabilities_v2','029_usage_accounting_corrections_v1','031_profile_config_history_v1','034_effective_web_usage'])
    db.exec(fs.readFileSync(path.join(root,'workers/migrations/'+file+'.sql'),'utf8'));
  const DB={prepare(sql){
    const stmt=db.prepare(sql);let args=[];
    return {bind(...v){args=sql.includes('?1')?[Object.fromEntries(v.map((val,i)=>['?'+(i+1),val]))]:v;return this;},
      async first(key){const row=stmt.get(...args);return key?row?.[key]??null:row??null;},
      async all(){const count=()=>db.prepare('SELECT total_changes() n').get().n;
        const before=count(),results=stmt.all(...args);return {success:true,results,meta:{changes:count()-before}};},
      async run(){return this.all();}};
  },async batch(items){
    db.exec('BEGIN');try{const out=[];for(const s of items)out.push(await s.all());db.exec('COMMIT');return out;}
    catch(e){db.exec('ROLLBACK');throw e;}
  }};
  const env={DB},cache=new Map();
  function load(name){
    if(name==='db/middleware')return {json:(v,status=200)=>Response.json(v,{status}),verifyAccountToken:async()=>'parent'};
    if(name==='routes/deviceIdentity')return {verifyDeviceTokenFromRequest:async()=>({profileId:'p',deviceId:'a'})};
    if(['routes/profiles','routes/stats','services/sharedWebSourceBinding','services/appRuntimeIdentityBridge','services/nativeAppIdentityBridge'].includes(name))return {};
    if(cache.has(name))return cache.get(name).exports;
    const filename=path.resolve(src,name+'.ts'),m={exports:{}};cache.set(name,m);
    const code=ts.transpileModule(fs.readFileSync(filename,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
    new Function('require','module','exports',code)(dep=>{
      if(dep==='cloudflare:workers')return {WorkerEntrypoint:class{}};
      if(dep==='@timeonchrome/app-runtime-contracts/web-usage-buckets')return {__esModule:true,default:require(path.resolve(dist,'../web-usage-buckets.cjs'))};
      if(dep.startsWith('@timeonchrome/'))return require(path.resolve(dist,dep.split('/').at(-1)+'.js'));
      if(dep.startsWith('node:'))return require(dep);
      const full=path.resolve(path.dirname(filename),dep);
      if(dep.endsWith('composite-page-evidence/v1.js')||dep.endsWith('downtime-config.js')){
        const values={};
        new Function('exports',ts.transpileModule(fs.readFileSync(full,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText)(values);
        return values;
      }
      if(dep.endsWith('.js')||dep.endsWith('.mjs')||dep.endsWith('.json'))return require(full);
      return load(path.relative(src,full).replaceAll('\\','/'));
    },m,m.exports);
    return m.exports;
  }
  const columns=db.prepare('PRAGMA table_info(usage_segments_v1)').all().map(c=>c.name);
  const insert=db.prepare('INSERT OR IGNORE INTO usage_segments_v1 VALUES ('+columns.map(()=>'?').join(',')+')');
  function addSegments(segments){
    for(const s of segments)insert.run(...columns.map(col=>({
      profile_id:'p',device_id:'a',description_json:s.description?JSON.stringify(s.description):null,
      created_at:s.createdAt??s.endMs,uploaded_at:s.uploadedAt??s.endMs
    })[col]??s[col.replace(/_(.)/g,(_,c)=>c.toUpperCase())]??null));
  }
  const call=async(method,suffix,body)=>{
    const res=await load('routes/deviceAccountsV2').deviceAccountsV2Router.handle(
      new Request('https://fixture/device/accounts/v2/manifests'+suffix,{method,body:JSON.stringify(body),
        headers:{Authorization:'Bearer synthetic','X-TimeOnChrome-Version':'1.7.69','Content-Type':'application/json'}}),env);
    const value=await res.json();assert.equal(res.status,200,JSON.stringify(value));return value;
  };
  async function publish({manifest,chunks}){
    const {manifestId,status}=await call('POST','',manifest);
    if(status!=='committed')for(const c of chunks)await call('PUT','/'+manifestId+'/chunks/'+c.chunkIndex,
      {rowCount:c.rows.length,chunkHash:c.chunkHash,rows:c.rows});
    const result=await call('POST','/'+manifestId+'/commit',{});
    assert.equal(result.publishStatus,'published',JSON.stringify(result));return result;
  }
  const display=async(from,to=from,combined=false)=>{
    const request=new Request('https://fixture/profiles/p/computer-usage/v1?detail=summary&durationUnit=seconds&view=display&from='+from+'&to='+to+(combined?'':'&source=web'));
    const res=await load('routes/computerUsage').handleComputerUsage(request,env,'p');
    const result=await res.json();assert.equal(res.status,200,JSON.stringify(result));return result;
  };
  const quota=(fromDate,toDate=fromDate)=>load('services/sourceStatistics').readWebQuotaBuckets(env,'p',{schemaVersion:2,source:'web',scope:'all',fromDate,toDate});
  return {db,env,load,addSegments,publish,display,quota};
}
module.exports={createFixture};

const {buildAuditDeviceAccountFromSegments}=require('../../extension/core/account-reconciliation-v2.js');
const {canonicalDeviceAccountJson,splitDeviceAccountRows,hashDeviceAccountValue}=require('../../extension/core/device-account-v2.js');
const date='2026-12-15',at=h=>Date.parse(date+'T'+h+'+08:00'),generatedAt=at('23:21:58');
function seg(id,h,durationSeconds,targetClassificationAtTime,quotaBucketAtTime,mode='composite',domain='msn.yidianzixun.com'){
  const startMs=at(h),endMs=startMs+durationSeconds*1000;
  return {id,date,startMs,endMs,durationSeconds,domain,channel:'active',mode,managedTargetId:'domain:'+domain,
    managedTargetType:'domain',managedTargetValue:domain,targetClassificationAtTime,quotaBucketAtTime,createdAt:endMs};
}
async function packet(segments,revision=80,stamp=generatedAt,edit=()=>{}){
  const {rawFactCount,rawFactHash,rows}=await buildAuditDeviceAccountFromSegments(date,segments);
  edit(rows);rows.sort((a,b)=>canonicalDeviceAccountJson(a).localeCompare(canonicalDeviceAccountJson(b)));
  const chunks=await splitDeviceAccountRows(rows);
  const base={schemaVersion:2,date,revision,generatedAt:stamp,rowCount:rows.length,chunkCount:chunks.length,
    rawFactCount,rawFactHash,statsHash:await hashDeviceAccountValue(rows),complete:true,lossCount:0};
  return {manifest:{...base,manifestHash:await hashDeviceAccountValue(base)},chunks};
}
function usage(rows){
  const result={};
  for(const row of rows){
    const key=(row.target_classification_at_time||'unknown')+'/'+row.quota_bucket;
    result[key]=(result[key]||0)+row.duration_seconds;
  }
  return result;
}
// 直接执行主站消费响应的原函数，不用测试替身解释分类。
function consume(rows){
  const html=fs.readFileSync(path.join(root,'pages/index.html'),'utf8');
  const section=(a,b)=>html.slice(html.indexOf('function '+a+'('),html.indexOf('function '+b+'('));
  const functions=html.slice(html.indexOf('function normalizedWebDisplay('),html.indexOf('async function fetchCloudMediaRows('))+
    section('emptyCloudCategories','isCloudWebUsageRow')+
    section('normalizeCloudTargetRows','normalizeCloudMediaRows')+section('aggregateCloudRows','aggregateCloudMediaRows')+
    section('unknownUsageIdentifier','usagePresentationView')+section('usageExplanationSummary','usageBucketDetailsHtml');
  return new Function('WebUsageBuckets','usageCategoryLabel','rows',functions+`
    const list=normalizedWebDisplay({daily:rows,hourly:[]}).daily,target=buildCloudTargetRows(list,list,list)[0];
    return {seconds:target.rangeSeconds,breakdown:target.displayUsageBreakdown.range,...usageExplanationSummary(target,false)};
  `)(require('../../app-runtime-management/contracts/web-usage-buckets.cjs'),key=>key,rows);
}
async function latePublishedMembers(){
  const originalNow=Date.now,committedAt=Date.parse('2026-12-16T00:00:22+08:00'),receivedAt=committedAt+96_000;
  let now=committedAt;
  Date.now=()=>now;
  try{
    const f=createFixture(),stamp=at('23:59:59');
    const early=seg('early','18:01:00',10,'study','study','study');
    const members=[seg('last-a','23:59:03',15,'restricted','rest'),seg('last-b','23:59:18',30,'composite','rest'),
      seg('last-zero','23:59:49',0,'study','study','study')].map(s=>({...s,uploadedAt:receivedAt}));
    const lastRevision=await packet([early,...members],215,stamp);
    assert.equal(lastRevision.manifest.rawFactCount,4);
    f.addSegments([early]);
    const published=await f.publish(lastRevision);
    assert.equal(published.committedAt,committedAt);
    assert.equal(published.publishedRevision,215);
    const accountHead=()=>f.db.prepare('SELECT * FROM device_account_heads_v2').get();
    const head=accountHead();
    const week=(await f.quota('2026-12-14','2026-12-20')).days;
    assert.deepEqual(week.find(day=>day.date===date).bucketsSeconds,{study:10,composite:0,rest:45});
    const missing={'unknown/study':10,'unknown/rest':45};
    assert.deepEqual(usage((await f.display(date)).daily),missing);

    now=receivedAt;
    f.addSegments([members[0]]);
    assert.deepEqual(usage((await f.display(date)).daily),missing);
    const extra={...seg('after-cutoff','23:59:50',4,'restricted','rest'),createdAt:stamp+1,uploadedAt:receivedAt};
    f.addSegments([...members.slice(1),extra]);
    const changed=()=>f.db.prepare('SELECT total_changes() AS n').get().n;
    const writes=changed();
    const restored=await f.display(date);
    const expected={'study/study':10,'restricted/rest':15,'composite/rest':30};
    assert.deepEqual(usage(restored.daily),expected,'同一已发布修订在跨日原段到齐后恢复分类');
    assert.deepEqual(usage(restored.hourly),expected);
    assert.deepEqual(usage(restored.hourly.filter(row=>row.hour===23)),{'restricted/rest':15,'composite/rest':30});
    assert.equal(restored.daily.reduce((n,row)=>n+row.segments_count,0),3);
    assert.deepEqual(await f.display(date),restored);
    assert.equal(changed(),writes);
    assert.deepEqual(accountHead(),head);
    assert.deepEqual((await f.quota('2026-12-14','2026-12-20')).days,week);

    const updateUpload=f.db.prepare("UPDATE usage_segments_v1 SET uploaded_at=? WHERE id='last-zero'");
    for(const bad of [null,0,receivedAt+1,receivedAt-0.5,'invalid']){
      updateUpload.run(bad);
      assert.deepEqual(usage((await f.display(date)).daily),missing);
    }
    updateUpload.run(receivedAt);
    f.db.prepare("UPDATE usage_segments_v1 SET id='different-zero' WHERE id='last-zero'").run();
    assert.deepEqual(usage((await f.display(date)).daily),missing);
  }finally{Date.now=originalNow;}
}
async function main(){
  const f=createFixture();
  const raw=[seg('a','16:15:34',285,'study','study'),seg('b','16:21:00',272,'study','study','study'),
    seg('c','20:09:27',1473,'restricted','rest')];
  const late=seg('later','23:21:30',1776,'restricted','rest','study','www.bilibili.com');
  const initial=await packet(raw,80,generatedAt,rows=>{
    for(const r of rows)if(r.kind==='daily_target')r.targetClassificationAtTime='study';
  });
  f.addSegments([...raw,late]);await f.publish(initial);
  const before=await f.quota(date);
  assert.deepEqual(before.days[0].bucketsSeconds,{study:557,composite:0,rest:1473});
  const display=await f.display(date);
  const expected={'study/study':557,'restricted/rest':1473};
  assert.deepEqual(usage(display.daily),expected);
  assert.deepEqual(usage(display.hourly),expected);
  assert.deepEqual(usage((await f.display(date,date,true)).webDisplay.daily),expected);
  await f.publish(initial);
  assert.deepEqual(await f.display(date),display);
  assert.deepEqual((await f.quota(date)).days,before.days);
  assert.equal(consume(display.daily).text,'学习/受限娱乐');
  assert.deepEqual(consume(display.daily).breakdown,{study:{study:557},restricted:{rest:1473}});
  assert.equal(consume(display.daily).seconds,2030);
  assert.equal((await f.display('2026-12-14',date)).hourly.length,0);
  assert.deepEqual(usage((await f.display('2026-12-14',date)).daily),expected);
  const rec=f.db.prepare('SELECT status,total_seconds_delta FROM device_account_reconciliations_v2').get();
  assert.equal(rec.status,'mismatch');assert.equal(rec.total_seconds_delta,0);
  const dayRows=()=>f.db.prepare('SELECT manifest_hash,stats_hash,raw_fact_hash FROM device_account_manifests_v2').all();
  const original=dayRows();
  // 哈希错误、同设备缺段、未来入库时间及额外事实都不能借小时标签猜分类。
  for(const sql of ["UPDATE usage_segments_v1 SET target_classification_at_time='blocked' WHERE id='c'",
    "UPDATE usage_segments_v1 SET device_id='b' WHERE id='c'",
    `UPDATE usage_segments_v1 SET uploaded_at=${Date.now()+86_400_000} WHERE id='a'`,
    "UPDATE usage_segments_v1 SET created_at=1 WHERE id='later'",
    "UPDATE device_account_heads_v2 SET revision=70"]){
    f.db.exec('SAVEPOINT check_bad;'+sql);
    const partial=await f.display(date);
    assert.deepEqual(usage(partial.daily),{'unknown/study':557,'unknown/rest':1473});
    assert.equal(consume(partial.daily).text,'分类信息缺失');
    f.db.exec('ROLLBACK TO check_bad;RELEASE check_bad');
  }
  assert.deepEqual(dayRows(),original);
  const newer=await packet([...raw,late],81,at('23:55:00'));
  await f.publish(newer);await f.publish(newer);
  const after=await f.quota(date);
  assert.equal(after.days[0].bucketsSeconds.rest-before.days[0].bucketsSeconds.rest,1776);
  assert.deepEqual(usage((await f.display(date)).daily),{'study/study':557,'restricted/rest':3249});
  // 同小时、同模式、同桶，小时标签也只有第一种。跨小时沿用原算法切片。
  const g=createFixture(),mix=[seg('x','18:01:00',12,'composite','rest'),seg('y','18:59:50',30,'restricted','rest')];
  g.addSegments(mix);await g.publish(await packet(mix));
  const mixed=await g.display(date);
  assert.deepEqual(usage(mixed.daily),{'composite/rest':12,'restricted/rest':30});
  assert.deepEqual(usage(mixed.hourly.filter(r=>r.hour===18)),{'composite/rest':12,'restricted/rest':10});
  assert.deepEqual(usage(mixed.hourly.filter(r=>r.hour===19)),{'restricted/rest':20});
  assert.equal(consume(mixed.daily).borrowedSeconds,12);
  assert.equal((await g.quota(date)).days[0].bucketsSeconds.rest,42);
  const legacy=await g.load('services/computerUsage').readIndependentUsage(g.env,'parent','p',date,date,'web');
  assert.deepEqual(legacy.quotaRows,[{quotaBucket:'rest',duration:42}]);
  // 即使总秒数相等，不同小时交换秒数也不能通过。
  const broken=await packet(mix,81,generatedAt,rows=>{
    for(const row of rows)if(row.kind==='hourly_target')row.durationSeconds+=row.periodKey.endsWith('18')?1:-1;
  });
  await g.publish(broken);
  assert.deepEqual(usage((await g.display(date)).daily),{'unknown/rest':42});
  assert.equal((await g.quota(date)).days[0].bucketsSeconds.rest,42);
  // 真实有效改类优先于原分类。展示不能把已核实的更正覆写回学习。
  const h=createFixture(),item=seg('correct','17:59:30',60,'study','study','study');
  h.addSegments([item]);await h.publish(await packet([item]));
  h.db.prepare("INSERT INTO effective_web_decisions_v1(profile_id,profile_version,host,decision,at_ms) VALUES('p',2,?,'restricted',?)")
    .run(item.domain,at('21:00:00'));
  const corrected=await h.display(date);
  assert.deepEqual(usage(corrected.daily),{'restricted/rest':60});
  assert.deepEqual(usage(corrected.hourly),{'restricted/rest':60});
  assert.equal((await h.quota(date)).days[0].bucketsSeconds.rest,60);
  const prepare=h.env.DB.prepare;
  h.env.DB.prepare=sql=>{
    if(sql.includes('FROM device_account_heads_v2 h JOIN usage_segments_v1 s'))throw Error('isolated display read unavailable');
    return prepare(sql);
  };
  const unavailable=await h.display(date);
  assert.deepEqual(usage(unavailable.daily),{'restricted/rest':60});
  assert.deepEqual(usage(unavailable.hourly),{'restricted/rest':60});
  assert.equal((await h.quota(date)).days[0].bucketsSeconds.rest,60);
  await latePublishedMembers();
  console.log('PASS P0-2 manifest → commit → published → display/console/quota, cross-midnight late members, unchanged revision/quotas, correction and missing evidence');
}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1;});
