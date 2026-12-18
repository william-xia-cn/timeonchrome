import assert from 'node:assert/strict';
import {createHash,webcrypto} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';

const root=fileURLToPath(new URL('../../',import.meta.url));
const endpoint='/device/source-statistics',origin='https://guardian-statistics-fixture.invalid';
const accountId='fixture-statistics-account',childId='fixture-statistics-child',deviceId='fixture-statistics-browser';
const deviceToken='fixture-statistics-secret-not-a-real-token';
const sha=value=>createHash('sha256').update(value).digest('hex');
const dayMs=86400000;
const dayAt=value=>new Date(value+8*3600000).toISOString().slice(0,10);
const asResult=results=>({results,success:true,meta:{}});

function databaseAdapter(db,before=async()=>{}){
  function statement(sql,args=[]){
    const run=async(method)=>{
      await before(sql);
      const prepared=db.prepare(sql);
      return /\?\d+\b/.test(sql)
        ?prepared[method](Object.fromEntries(args.map((value,index)=>['?'+(index+1),value])))
        :prepared[method](...args);
    };
    return {bind:(...values)=>statement(sql,values),
      first:async(column)=>{const row=await run('get');return column?row?.[column]??null:row??null;},
      all:async()=>asResult(await run('all')),
      run:async()=>({success:true,meta:await run('run')})};
  }
  return {prepare:statement,batch:async statements=>Promise.all(statements.map(s=>s.all()))};
}

/** 真实 Guardian HTTP 路由、私有 Runtime capability 和 SQLite D1 适配，全部在本机。 */
export async function createApplicationAllStatisticsFixture(options={}){
  const require=createRequire(import.meta.url);
  const deps=options.workerDependencies??process.env.STATISTICS_FIXTURE_DEPS??resolve(root,'app-runtime-management/backend/node_modules');
  const {build}=require(resolve(deps,'esbuild'));
  const bundle=await build({stdin:{resolveDir:root,loader:'ts',contents:`
      export {deviceRouter} from './workers/src/routes/device.ts';
      export {recordDeviceAccessAudit} from './workers/src/routes/deviceAccessAudit.ts';
      export {ComputerUsageService} from './workers/src/services/computerUsage.ts';
      export {RuntimeComputerUsageService} from './app-runtime-management/backend/src/computerUsageService.ts';
      export {readApplicationQuotaBuckets,readApplicationQuotaBucketsSources} from './app-runtime-management/backend/src/sourceStatistics.ts';
      export {createUsageAccountV2} from './app-runtime-management/contracts/usage-account.ts';
      export {canonicalSharedWebSync,signSharedWebReusableProofV2} from './app-runtime-management/contracts/shared-web-sync.ts';
    `},bundle:true,write:false,format:'esm',platform:'node',target:'es2022',
    nodePaths:[deps,resolve(root,'node_modules')],
    define:{'console.info':'fixtureInfo','console.error':'fixtureError'},
    banner:{js:`
      let events=[],failLog=false;
      function fixtureInfo(value){if(failLog)throw Error('fixture logger unavailable');events.push(value);}
      function fixtureError(value){if(typeof value==='string')events.push(JSON.parse(value));}
      export function readEvents(){return events.splice(0);}
      export function setDiagnosticsFault(value){failLog=value;}
    `},
    plugins:[{name:'local-worker-entrypoint',setup(plugin){
      plugin.onResolve({filter:/^cloudflare:workers$/},()=>({path:'worker-entrypoint',namespace:'fixture'}));
      plugin.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export class WorkerEntrypoint {constructor(ctx,env){this.ctx=ctx;this.env=env;}}'}));
    }}],
  });
  const lib=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
  const guardianDb=new DatabaseSync(':memory:'),runtimeDb=new DatabaseSync(':memory:');
  guardianDb.exec(`
    CREATE TABLE profiles(id TEXT PRIMARY KEY,account_id TEXT,config TEXT,version INTEGER,updated_at INTEGER);
    CREATE TABLE devices(id TEXT PRIMARY KEY,profile_id TEXT,device_token TEXT,status TEXT);
    CREATE TABLE effective_web_week_v1(profile_id TEXT,week TEXT,activated_at INTEGER);
  `);
  guardianDb.exec(await readFile(resolve(root,'workers/migrations/017_device_access_audit_v1.sql'),'utf8'));
  guardianDb.prepare('INSERT INTO profiles VALUES(?,?,?,1,?)').run(childId,accountId,'{}',Date.now()-1000);
  guardianDb.prepare("INSERT INTO devices VALUES(?,?,?,'bound')").run(deviceId,childId,deviceToken);
  runtimeDb.exec(`
    CREATE TABLE runtime_machines_v2(id TEXT PRIMARY KEY,account_id TEXT,platform TEXT,revoked_at_ms INTEGER);
    CREATE TABLE runtime_user_assignments_v2(machine_id TEXT,local_user_id TEXT,assignment_version INTEGER,child_id TEXT,protected INTEGER);
    CREATE TABLE runtime_application_account_publications_v1(account_id TEXT,child_id TEXT,date TEXT,manifest_id TEXT,revision INTEGER,
      machine_id TEXT,local_user_id TEXT,assignment_version INTEGER);
    CREATE TABLE runtime_application_account_manifests_v1(id TEXT,account_id TEXT,child_id TEXT,date TEXT,revision INTEGER,
      machine_id TEXT,local_user_id TEXT,assignment_version INTEGER,manifest_json TEXT,manifest_hash TEXT);
    CREATE TABLE runtime_application_account_chunks_v1(manifest_id TEXT,chunk_index INTEGER,rows_json TEXT);
    CREATE TABLE effective_app_decisions_v1(account TEXT,child TEXT,machine TEXT,native_id TEXT,classification TEXT,at_ms INTEGER,version INTEGER);
    CREATE TABLE effective_app_clock_v1(account TEXT,child TEXT,revision INTEGER);
    CREATE TABLE effective_app_safety_pending_v1(account TEXT,child TEXT,week TEXT,version INTEGER,at_ms INTEGER);
    CREATE TABLE effective_app_week_v1(account TEXT,child TEXT,week TEXT);
    CREATE TABLE effective_app_week_history_v1(account TEXT,child TEXT,week TEXT);
  `);
  runtimeDb.prepare('INSERT INTO effective_app_clock_v1 VALUES(?,?,1)').run(accountId,childId);
  const machines=[['machine-a','local-user-a','study',37],['machine-b','local-user-b','restrictedEntertainment',63],
    ...Array.from({length:options.extraMachines??0},(_,i)=>['machine-extra-'+i,'local-extra-'+i,'study',1])];
  const now=Date.now();
  const dates=Array.from({length:options.days??6},(_,i)=>dayAt(now-(i+1)*dayMs)).reverse();
  for(const [machine,user,classification,seconds] of machines){
    runtimeDb.prepare("INSERT INTO runtime_machines_v2 VALUES(?,?,'macos',NULL)").run(machine,accountId);
    runtimeDb.prepare('INSERT INTO runtime_user_assignments_v2 VALUES(?,?,1,?,1)').run(machine,user,childId);
    for(const date of dates){
      const end=Date.parse(date+'T00:00:00+08:00')+dayMs;
      const row=(kind,hour,category,duration)=>({kind,hour,category,duration,subjectKey:null,displayName:null});
      const rows=[row('total',null,null,seconds),row('category',null,classification,seconds),row('category',0,classification,seconds),
        ...Array.from({length:24},(_,h)=>row('total',h,null,h===0?seconds:0))];
      const {manifest,chunks}=await lib.createUsageAccountV2({schemaVersion:2,sourceKind:'application',timezone:'Asia/Shanghai',
        date,revision:1,childId,generatedAtMs:end,settledThroughMs:end,algorithmVersion:'application-fixed-identity-seconds-v1',
        policyVersions:[1],associationVersion:null,correctionVersion:0,rawFactCount:1,rawFactHash:'a'.repeat(64),
        complete:true,reasonCodes:[],durationUnit:'seconds',applicationUsage:{nonSpecialTotal:seconds,
          nonSpecialCategories:{[classification]:seconds},specialTotal:0,complete:true,reasonCodes:[]}},rows);
      const id=machine+'-'+date;
      runtimeDb.prepare('INSERT INTO runtime_application_account_publications_v1 VALUES(?,?,?,?,?,?,?,1)')
        .run(accountId,childId,date,id,1,machine,user);
      runtimeDb.prepare('INSERT INTO runtime_application_account_manifests_v1 VALUES(?,?,?,?,?,?,?,1,?,?)')
        .run(id,accountId,childId,date,1,machine,user,JSON.stringify(manifest),manifest.manifestHash);
      for(const chunk of chunks)runtimeDb.prepare('INSERT INTO runtime_application_account_chunks_v1 VALUES(?,?,?)')
        .run(id,chunk.chunkIndex,JSON.stringify(chunk.rows));
    }
  }
  const key=await webcrypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
  const privateJwk=await webcrypto.subtle.exportKey('jwk',key.privateKey);
  const publicJwk={kty:privateJwk.kty,crv:privateJwk.crv,x:privateJwk.x,y:privateJwk.y};
  const keyId=sha(lib.canonicalSharedWebSync(publicJwk));
  const evidence={schemaVersion:2,audience:'timeonchrome:shared-web-source:v2',
    applicationSourceKey:sha('application\nmachine-a\nlocal-user-a\n1'),
    childScopeHash:sha('shared-web-child\n'+accountId+'\n'+childId),assignmentVersion:1,
    webSourceKey:'web:'+sha(accountId+'\n'+deviceId),bindingEpochHash:sha('shared-web-binding\n'+deviceId+'\n'+deviceToken),
    issuedAtMs:now-1000,expiresAtMs:now+299000};
  const sourceProof=await lib.signSharedWebReusableProofV2(evidence,keyId,key.privateKey);
  const identity={apiBase:origin,childId,deviceId,deviceToken};
  const query={schemaVersion:2,source:'application',scope:'all',fromDate:dates[0],toDate:dates.at(-1)};
  let mode='normal',selectorReads=0,lookupHeaders=[],queries=[],proofCalls=0,lateFailures=0;
  const env={DB:databaseAdapter(guardianDb),SHARED_WEB_CONTRIBUTIONS_ENABLED:'true',
    SHARED_ACCESS_EXECUTION_ENABLED:'false',SHARED_WEB_SOURCE_BINDING_PRIVATE_JWK:JSON.stringify(privateJwk)};
  const guardian=new lib.ComputerUsageService({},env);
  env.RUNTIME_COMPUTER_USAGE={async fetch(request){
    const op=new URL(request.url).pathname;
    if(op==='/verifySharedWebSourceScope'){
      proofCalls++;
      if(mode==='proof-timeout'){
        await delay(700);
        lateFailures++;
        throw Error('fixture proof transport private failure');
      }
    }
    if(op==='/getApplicationSourceStatistics'){
      lookupHeaders.push(request.headers.get('X-TimeOnChrome-Request-Id'));
      if(mode==='untrusted-runtime-code')return Response.json({code:'APPLICATION_FIXTURE_PRIVATE_TEXT'},{status:503});
    }
    const rd=databaseAdapter(runtimeDb,async sql=>{
      if(op!=='/getApplicationSourceStatistics')return;
      queries.push(sql);
      if(mode==='database-error'&&sql.includes('sqlite_master'))throw Error('D1_ERROR: fixture private invalid table payload');
      if(sql.includes('SELECT a.machine_id,a.local_user_id,a.assignment_version')){
        selectorReads++;
        if(mode==='slow-recheck'&&selectorReads===2){
          await delay(1200);lateFailures++;throw Error('D1_ERROR: fixture private late failure');
        }
        if(mode==='revoked'&&selectorReads===2)runtimeDb.exec("UPDATE runtime_machines_v2 SET revoked_at_ms=1 WHERE id='machine-a'");
        if(mode==='revision'&&selectorReads===2)runtimeDb.exec('UPDATE effective_app_clock_v1 SET revision=2');
      }
    });
    return new lib.RuntimeComputerUsageService({},{
      RUNTIME_DB:rd,GUARDIAN_COMPUTER_USAGE:{fetch:r=>guardian.fetch(r)},
    }).fetch(request);
  }};
  return {
    identity,query,sourceProof,endpoint,
    reset(next='normal'){
      mode=next;selectorReads=0;lookupHeaders=[];queries=[];proofCalls=0;lateFailures=0;
      runtimeDb.exec('UPDATE runtime_machines_v2 SET revoked_at_ms=NULL; UPDATE effective_app_clock_v1 SET revision=1;');
      lib.readEvents();
    },
    async fetch(input,init){
      const request=input instanceof Request?input:new Request(new URL(input,origin),init);
      const url=new URL(request.url);
      assert.equal(url.origin,origin);assert.equal(url.pathname,endpoint);
      const auditRequest=request.clone(),start=Date.now();
      const response=await lib.deviceRouter.handle(request,env);
      await lib.recordDeviceAccessAudit(auditRequest,env,response.clone(),start);
      return response;
    },
    async comparison(){
      const adapter=databaseAdapter(runtimeDb,async sql=>{queries.push(sql);});
      const snapshot=await lib.readApplicationQuotaBuckets(adapter,accountId,childId,query);
      const sources=await lib.readApplicationQuotaBucketsSources(adapter,accountId,childId,query,
        {machineId:'machine-a',localUserId:'local-user-a',assignmentVersion:1});
      return {snapshot,sources};
    },
    setDiagnosticsFault:lib.setDiagnosticsFault,
    report:()=>({selectorReads,lookupHeaders:[...lookupHeaders],proofCalls,lateFailures,
      publicationReads:queries.filter(sql=>sql.includes('SELECT p.date,p.manifest_id')).length,
      chunkReads:queries.filter(sql=>sql.includes('SELECT chunk_index,rows_json')).length,
      decisionReads:queries.filter(sql=>sql.includes('FROM effective_app_decisions_v1')).length,
      events:lib.readEvents(),
      audit:guardianDb.prepare('SELECT request_id,status FROM device_access_audit_v1 ORDER BY rowid').all().map(row=>({...row})),
    }),
    close(){guardianDb.close();runtimeDb.close();},
  };
}

async function run(){
  const f=await createApplicationAllStatisticsFixture();
  const id='ac43bc53-e310-45c5-b3f9-e69866cf3406';
  const call=(options={})=>f.fetch(f.endpoint,{method:'POST',
    headers:{Authorization:'Bearer '+(options.token??f.identity.deviceToken),'content-type':'application/json',
      ...(options.id===null?{}:{'X-TimeOnChrome-Request-Id':options.id??id})},
    body:JSON.stringify({...f.query,...(options.details===false?{}:{includeSources:true,...(options.proof===false?{}:{sourceProof:f.sourceProof})})})});
  const strip=s=>({...s,readAtMs:0});
  const compare=async(expected,details=true)=>{
    const r=await call({details});
    assert.equal(r.status,200,JSON.stringify(await r.clone().json()));
    const result=await r.json();
    assert.deepEqual(strip(result.snapshot??result),strip(expected));
    return result;
  };
  try{
    const previous=await f.comparison(),legacy=f.report();
    f.reset();
    const normal=await compare(previous.snapshot);
    const fast=f.report();
    assert.deepEqual(strip(normal.applicationSources.local),strip(previous.sources.local));
    assert.deepEqual(strip(normal.applicationSources.other),strip(previous.sources.other));
    assert.equal(fast.publicationReads,6);assert.equal(fast.chunkReads,12);assert.equal(fast.decisionReads,12);
    assert(fast.publicationReads<legacy.publicationReads&&fast.chunkReads<legacy.chunkReads&&fast.decisionReads<legacy.decisionReads);
    assert.deepEqual(fast.lookupHeaders,[id]);assert.equal(fast.audit.at(-1).request_id,id);
    assert(fast.events.some(e=>e.event==='source_statistics_guardian'&&e.stage==='proof'&&e.code==='OK'));
    assert(fast.events.some(e=>e.event==='source_statistics_runtime'&&e.stage==='details'&&e.code==='OK'));
    for(const event of fast.events){assert.equal(event.requestId,id);assert(!JSON.stringify(event).includes(f.identity.deviceToken));}
    for(const id of [null,'AC43BC53-E310-45C5-B3F9-E69866CF3406','application-fixture-malicious']){
      f.reset();
      const r=await call({id,details:false});assert.equal(r.status,200);
      const state=f.report();
      assert.deepEqual(state.lookupHeaders,[null]);assert.equal(state.audit.at(-1).request_id,null);
      assert.deepEqual(state.events,[]);
    }

    f.reset();
    f.setDiagnosticsFault(true);
    try{
      const despiteLogger=await compare(previous.snapshot);
      assert(despiteLogger.applicationSources);
    }finally{f.setDiagnosticsFault(false);}

    f.reset('proof-timeout'); const proofStart=performance.now();
    const lateProof=await compare(previous.snapshot);
    assert.equal(lateProof.applicationSources,null);assert(performance.now()-proofStart<1000);
    assert(f.report().events.some(e=>e.stage==='proof'&&e.code==='OPTIONAL_TIMEOUT'));
    await delay(240);
    const proofEnd=f.report();assert.equal(proofEnd.proofCalls,1);assert.equal(proofEnd.lateFailures,1);

    f.reset('slow-recheck');const detailStart=performance.now();
    const lateDetail=await compare(previous.snapshot);
    assert.equal(lateDetail.applicationSources,null);assert(performance.now()-detailStart<1500);
    assert(f.report().events.some(e=>e.stage==='details'&&e.code==='OPTIONAL_TIMEOUT'));
    await delay(240);
    assert.equal(f.report().lateFailures,1);

    for(const mode of ['revoked','revision']){
      f.reset(mode); const separated=await compare(previous.snapshot);
      assert.equal(separated.applicationSources,null);
      assert(f.report().events.some(e=>e.stage==='details'&&e.code===(mode==='revoked'?'OPTIONAL_SCOPE_CHANGED':'OPTIONAL_REVISION_CHANGED')));
    }
    f.reset('untrusted-runtime-code');
    const untrusted=await call();
    assert.equal(untrusted.status,503);
    assert.deepEqual(await untrusted.json(),{code:'APPLICATION_FIXTURE_PRIVATE_TEXT'});
    assert(f.report().events.every(e=>!JSON.stringify(e).includes('APPLICATION_FIXTURE_PRIVATE_TEXT')));

    f.reset('database-error');
    const failure=await call({details:false});assert.equal(failure.status,503);
    assert.deepEqual(await failure.json(),{code:'APPLICATION_SOURCE_UNAVAILABLE'});
    const classified=f.report().events;
    assert(classified.some(e=>e.stage==='aggregate'&&e.cause==='database_failure'&&e.code==='APPLICATION_SOURCE_UNAVAILABLE'));
    assert(classified.every(e=>!JSON.stringify(e).includes('fixture private')));
    const unauthorized=await call({token:'wrong'});
    assert.equal(unauthorized.status,401);
    console.log(JSON.stringify({pass:true,days:6,
      publicationReads:[legacy.publicationReads,fast.publicationReads],chunkReads:[legacy.chunkReads,fast.chunkReads],
      decisionReads:[legacy.decisionReads,fast.decisionReads],cases:'real routes, source detail, bounded time, later failure, revocation, revision, audit, stable 503'}));
  }finally{f.close();}

  const saturated=await createApplicationAllStatisticsFixture({extraMachines:24});
  try{
    const response=await saturated.fetch(saturated.endpoint,{method:'POST',headers:{
      Authorization:'Bearer '+saturated.identity.deviceToken,'content-type':'application/json','X-TimeOnChrome-Request-Id':id,
    },body:JSON.stringify({...saturated.query,includeSources:true,sourceProof:saturated.sourceProof})});
    assert.equal(response.status,200);
    const {snapshot,applicationSources}=await response.json();
    assert.equal(applicationSources,null);
    assert(snapshot.days.every(day=>day.complete&&day.bucketsSeconds.study===61&&day.bucketsSeconds.rest===63));
    const state=saturated.report();
    assert(state.events.some(event=>event.code==='OPTIONAL_MATERIAL_LIMIT'));
    assert.equal(state.publicationReads,6);
    assert.equal(state.chunkReads,156);
    console.log('PASS isolated aggregate under source material limit');
  }finally{saturated.close();}
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await run();
