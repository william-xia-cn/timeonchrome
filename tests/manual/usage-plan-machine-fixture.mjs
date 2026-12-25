import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { initialTemplates, generatedWeek } from '../../workers/src/services/usagePlanCalendar.mjs';
import { canonicalHash } from '../../workers/src/services/usagePlanEvidence.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));

const probeCode = `
function probeD1(env,key) {
  const db=env[key];
  const observe=(kind,queries,action)=>env.D1_TEST_HOOK.fetch('https://fixture.internal/d1',{
    method:'POST',body:JSON.stringify({key,kind,queries}),
  }).then(()=>{
    const result=action();
    return Promise.resolve(result).finally(()=>env.D1_TEST_HOOK.fetch('https://fixture.internal/d1-done'));
  });
  const statements=new WeakMap();
  const wrap=(stmt,sql)=>{
    const wrapped={
      bind:(...params)=>wrap(stmt.bind(...params),sql),
      first:(...args)=>observe('first',[sql],()=>stmt.first(...args)),
      all:(...args)=>observe('all',[sql],()=>stmt.all(...args)),
      run:(...args)=>observe('run',[sql],()=>stmt.run(...args)),
    };
    statements.set(wrapped,[stmt,sql]);
    return wrapped;
  };
  return {...env,[key]:{prepare:sql=>wrap(db.prepare(sql),sql),batch:items=>{
    const pairs=items.map(item=>statements.get(item));
    return observe('batch',pairs.map(([,sql])=>sql),()=>db.batch(pairs.map(([stmt])=>stmt)));
  }}};
}
`;
const fixtureNow=Date.parse('2026-12-17T15:00:00+08:00');
const childId='child', accountId='fixture-parent', deviceId='browser-fixture';
const token='isolated-machine-plan-token-123456789';
const browserToken='isolated-browser-plan-token-123456789';
const sha=text=>createHash('sha256').update(text,'utf8').digest('hex');
const base='/v2/machines/usage-plan-execution/v1';
const contract='usage-plan-execution-v1';
const parentSecret='isolated-candidate-guardian-signing-key';
const formalOrigin='https://guardian-api.william-xia-cn.workers.dev';
const alternateChildId='other-plan-child';

export async function createMachinePlanFixture(options={}) {
  const week=options.weekStart??'2026-12-14';
  const next=new Date(Date.parse(week)+7*86400000).toISOString().slice(0,10);
  const now=options.now??fixtureNow;
  const date=new Date(now+28800000).toISOString().slice(0,10);
  const measurement=typeof options.d1Probe==='function';
  const nativeRoot=options.sourceRoot??root;
  const d1Hook=async request=>{
    if(new URL(request.url).pathname==='/d1-done') await options.d1Probe(null);
    else await options.d1Probe(await request.json());
    return new FixtureResponse(null,{status:204});
  };
  const instrument=(src,key,service)=>measurement?`
    ${probeCode}
    import worker, { ${service} as Service } from ${JSON.stringify(src)};
    export default {...worker, fetch(request,env,ctx) {
      return worker.fetch(request,probeD1(env,${JSON.stringify(key)}),ctx);
    }};
    export class ${service} extends Service {
      async fetch(request) {
        const context=Object.create(this);
        Object.defineProperty(context,'env',{value:probeD1(this.env,${JSON.stringify(key)})});
        return super.fetch.call(context,request);
      }
    }`:'';

  const machineId=options.machineId||process.env.USAGE_PLAN_FIXTURE_MACHINE_ID||'machine-fixture';
  const localUserId=options.localUserId||process.env.USAGE_PLAN_FIXTURE_LOCAL_USER_ID||'isolated-user-000000000000000000000000000';
  const assignmentVersion=Number(options.assignmentVersion||process.env.USAGE_PLAN_FIXTURE_ASSIGNMENT_VERSION||7);
  assert.match(machineId,/^[A-Za-z0-9_-]{1,96}$/);
  assert.match(localUserId,/^[A-Za-z0-9_-]{32,128}$/);
  assert(Number.isSafeInteger(assignmentVersion)&&assignmentVersion>=1&&assignmentVersion<Number.MAX_SAFE_INTEGER);
  const bindingId='machine-'+sha(['application',machineId,localUserId,assignmentVersion].join('\n'));
  const dependencyRoot=process.env.USAGE_PLAN_DEPS||resolve(root,'node_modules');
  const runtimeDeps=process.env.USAGE_PLAN_WORKER_DEPS||resolve(root,'app-runtime-management/backend/node_modules');
  const require=createRequire(import.meta.url);
  const {build}=require(resolve(runtimeDeps,'esbuild'));
  const {Miniflare,Response:FixtureResponse,convertV4MiniflareOptions}=require(resolve(runtimeDeps,'miniflare'));
  async function bundle(source,exports,freezeClock=true,extra='') {
    const result=await build({stdin:{contents:(freezeClock?'Date.now=()=>'+now+';':'')+
      (exports?'export { '+exports+' } from '+JSON.stringify(source)+';':'')+extra,
      resolveDir:nativeRoot,loader:'ts'},bundle:true,format:'esm',target:'es2022',platform:'browser',keepNames:true,
      conditions:['workerd','worker','browser'],write:false,external:['cloudflare:*','node:*'],
      nodePaths:[dependencyRoot,runtimeDeps]});
    return result.outputFiles[0].text;
  }
  const published=options.publishedEvidence===true;
  const formal=options.formalDeviceEndpoint===true;
  const initializeViaParent=options.initializeViaParent===true;
  const parentPreview=initializeViaParent||options.parentPreview===true;
  const [guardian,runtime]=await Promise.all([
    bundle('./workers/src/index.ts',measurement?'':published?'default':'default, ComputerUsageService',true,
      measurement?instrument('./workers/src/index.ts','DB','ComputerUsageService'):published?`
      import { ComputerUsageService as GuardianService } from './workers/src/index.ts';
      import { maintainUsagePlanPreview, readPlanEvidence } from './workers/src/routes/usagePlan.ts';
      export class ComputerUsageService extends GuardianService {
        async fetch(request) {
          const url=new URL(request.url);
          if(url.pathname==='/fixture/evidence') {
            const {accountId,profileId,week,today,now,forExecution}=await request.json();
            return Response.json(await readPlanEvidence(this.env,accountId,profileId,week,today,now,'published',forExecution===true));
          }
          if(url.pathname==='/fixture/preparePlanWeeks')
            return Response.json(await maintainUsagePlanPreview(this.env,Number(url.searchParams.get('now'))));
          const response=await super.fetch(request);
          if(url.pathname==='/verifyChildAccess')
            await this.env.PUBLISHED_TEST_HOOK.fetch('https://fixture.internal/after-owner-check');
          return response;
        }
      }`:''),
    bundle('./app-runtime-management/backend/src/index.ts',measurement?'':'default, RuntimeComputerUsageService',true,
      instrument('./app-runtime-management/backend/src/index.ts','RUNTIME_DB','RuntimeComputerUsageService')),
  ]);

  let mutateDuringEvidence=null, sourceMode='complete', evidenceReads=0;
  let publishedVerifyHook=null, checksBeforeHook=0;
  const publishedHook=async()=>{
    if(publishedVerifyHook&&--checksBeforeHook===0){
      const action=publishedVerifyHook;
      publishedVerifyHook=null;
      await action();
    }
    return new FixtureResponse(null,{status:204});
  };
  const usageEvidence=async request=>{
    evidenceReads++;
    assert.equal(new URL(request.url).searchParams.get('accountId'),accountId);
    assert.equal(new URL(request.url).searchParams.get('profileId'),childId);
    const mutate=mutateDuringEvidence;
    mutateDuringEvidence=null;
    if(mutate) await mutate();
    if(sourceMode==='unavailable') return new FixtureResponse(null,{status:503});
    const effectiveRevision='isolation:3';
    const endMs=Date.parse(date+'T14:50:00+08:00');
    const rows=[['composite',1800],['rest',6600]].map(([category,seconds])=>({
      id:'union:'+category,category,originalCategory:category,quotaBucket:category,endMs,seconds,duplicateWeb:false,
    }));
    const projectionHash=await canonicalHash({effectiveRevision,rows});
    const app={kind:'application',source:'application-all',manifestId:'application-fixture',revision:3,
      rawHash:projectionHash,evidenceCutoffMs:endMs,factCount:1,projectionHash,nonSpecialUnion:true,
      accountId,profileId:childId,date,effectiveRevision,originalVerified:true,published:true,complete:true,rows};
    const empty=day=>({date:day,coverageComplete:true,emptyKinds:['web','application'],expected:[],manifests:[]});
    return FixtureResponse.json({accountId,profileId:childId,weekStart:week,through:date,effectiveRevision,executionSequence:3,
      days:[{...empty(week),coverageComplete:sourceMode!=='week-missing'},empty('2026-12-15'),empty('2026-12-16'),
        {date,coverageComplete:sourceMode!=='day-missing',emptyKinds:['web'],expected:[app],manifests:[app]}]});
  };
  const guardianWorker=(name,enabled,overrides={},target=childId)=>({name,modules:true,script:guardian,compatibilityDate:'2026-08-31',
    d1Databases:{DB:'guardian-machine-fixture'},serviceBindings:published
      ?{RUNTIME_COMPUTER_USAGE:{name:enabled?'runtime-fixture':'runtime-closed',entrypoint:'RuntimeComputerUsageService'},
        PUBLISHED_TEST_HOOK:publishedHook,...(measurement?{D1_TEST_HOOK:d1Hook}:{}),
        ...(formal&&!enabled?{USAGE_PLAN_EVIDENCE:usageEvidence}:{})}
      :{USAGE_PLAN_EVIDENCE:usageEvidence},
    bindings:{USAGE_PLAN_EXECUTION_ENABLED:'true',USAGE_PLAN_MACHINE_EXECUTION_ENABLED:enabled?'true':'false',
      USAGE_PLAN_EXECUTION_TRANSPORT:formal?'https':'loopback',
      ...(target===null?{}:{USAGE_PLAN_TARGET_PROFILE_ID:target}),
      ...(formal?{GUARDIAN_PUBLIC_BASE_URL:formalOrigin}:{}),
      ...(published&&enabled&&options.guardianEvidenceEnabled!==false?{USAGE_PLAN_PUBLISHED_EVIDENCE_ENABLED:'true'}:{}),
      ...(parentPreview?{JWT_SECRET:parentSecret,USAGE_PLAN_PREVIEW_ENABLED:'true',USAGE_PLAN_BUDGET_PREVIEW_ENABLED:'true'}:{}),
      ...overrides}});
  const runtimeWorker=(name,enabled,guardianName)=>({name,modules:true,script:runtime,
    compatibilityDate:'2026-08-31',compatibilityFlags:['nodejs_compat'],
    d1Databases:{RUNTIME_DB:'runtime-machine-fixture'},bindings:{USAGE_PLAN_MACHINE_EXECUTION_ENABLED:enabled?'true':'false',
      ...(published&&enabled&&options.runtimeEvidenceEnabled!==false?{USAGE_PLAN_PUBLISHED_EVIDENCE_ENABLED:'true'}:{})},
    serviceBindings:{GUARDIAN_COMPUTER_USAGE:options.machineResponse?
      async request=>new FixtureResponse(JSON.stringify(await options.machineResponse(request)),{headers:{'content-type':options.machineType()}}):
      {name:guardianName,entrypoint:'ComputerUsageService'},...(measurement?{D1_TEST_HOOK:d1Hook}:{})}});
  const executionLists=initializeViaParent?[
    ['both',` ${childId} , ${alternateChildId} , ${childId} `],
    ['remaining',alternateChildId],
    ['empty',''],
    ['all',' * '],
    ['invalid',childId+',invalid id'],
    ['empty-item',childId+', ,'+alternateChildId],
  ]:[];
  const formalGuardians=formal?[
    guardianWorker('guardian-execution-disabled',true,{USAGE_PLAN_EXECUTION_ENABLED:'false',USAGE_PLAN_MACHINE_EXECUTION_ENABLED:'false'}),
    guardianWorker('guardian-origin-mismatch',true,{GUARDIAN_PUBLIC_BASE_URL:'https://different.example'}),
    guardianWorker('guardian-transport-missing',true,{USAGE_PLAN_EXECUTION_TRANSPORT:''}),
    guardianWorker('guardian-target-revoked',true,{},null),
    ...(initializeViaParent?[
      guardianWorker('guardian-target-empty',true,{},''),
      guardianWorker('guardian-target-other',true,{},alternateChildId),
      guardianWorker('guardian-split',true,{USAGE_PLAN_PREVIEW_PROFILE_IDS:[childId,alternateChildId,'uninitialized'].join(',')}),
      guardianWorker('guardian-split-invalid',true,{USAGE_PLAN_PREVIEW_PROFILE_IDS:childId+',invalid id'}),
      guardianWorker('guardian-split-empty',true,{USAGE_PLAN_PREVIEW_PROFILE_IDS:''}),
      guardianWorker('guardian-default-preview-disabled',true,{USAGE_PLAN_PREVIEW_ENABLED:'false'},null),
      ...executionLists.map(([name,list])=>guardianWorker('guardian-execution-list-'+name,true,{
        USAGE_PLAN_PREVIEW_PROFILE_IDS:name==='all'?list:name==='empty'?'':[childId,alternateChildId,'uninitialized'].join(','),
        USAGE_PLAN_EXECUTION_PROFILE_IDS:list,
      })),
    ]:[]),
  ]:[];
  const formalRuntimes=formal?[
    runtimeWorker('runtime-guardian-target-revoked',true,'guardian-target-revoked'),
    ...(initializeViaParent?[
      runtimeWorker('runtime-guardian-target-empty',true,'guardian-target-empty'),
      runtimeWorker('runtime-guardian-target-other',true,'guardian-target-other'),
      runtimeWorker('runtime-guardian-execution-disabled',true,'guardian-execution-disabled'),
      runtimeWorker('runtime-guardian-split',true,'guardian-split'),
      ...executionLists.map(([name])=>runtimeWorker('runtime-guardian-execution-list-'+name,true,'guardian-execution-list-'+name)),
    ]:[]),
  ]:[];
  const mf=new Miniflare(convertV4MiniflareOptions({cf:false,workers:[
    guardianWorker('guardian-fixture',true),guardianWorker('guardian-closed',false),
    runtimeWorker('runtime-fixture',true,'guardian-fixture'),runtimeWorker('runtime-closed',false,'guardian-fixture'),
    runtimeWorker('runtime-guardian-closed',true,'guardian-closed'),
    ...formalGuardians,...formalRuntimes,
  ]}));
  const close=()=>mf.dispose();
  try {
    const gd=await mf.getD1Database('DB','guardian-fixture');
    const rd=await mf.getD1Database('RUNTIME_DB','runtime-fixture');
    const migration=await readFile(resolve(root,'workers/migrations/036_usage_plan_preview_v1.sql'),'utf8');
    await gd.batch([
      'CREATE TABLE profiles(id TEXT PRIMARY KEY, account_id TEXT NOT NULL, config TEXT NOT NULL, version INTEGER NOT NULL)',
      'CREATE TABLE devices(id TEXT PRIMARY KEY,profile_id TEXT NOT NULL,device_token TEXT NOT NULL UNIQUE,status TEXT NOT NULL,monitoring_enabled INTEGER NOT NULL,last_seen INTEGER NOT NULL)',
      'CREATE TABLE usage_segments_v1(id TEXT PRIMARY KEY,duration_seconds INTEGER NOT NULL)',
      'CREATE TABLE profile_config_history_v1(version INTEGER PRIMARY KEY)',
      'CREATE TABLE effective_web_client_v1(revision INTEGER PRIMARY KEY)',
      'CREATE TABLE device_access_audit_v1(id TEXT PRIMARY KEY)',
      ...migration.split(';').map(part=>part.trim()).filter(Boolean),
    ].map(sql=>gd.prepare(sql)));
    const runtimeSql=await readFile(resolve(root,'app-runtime-management/backend/migrations/0003_runtime_machine_control_plane.sql'),'utf8');
    await rd.batch([...runtimeSql.split(';').map(part=>part.trim()).filter(Boolean),
      'CREATE TABLE machine_plan_ack_sentinel (revision INTEGER PRIMARY KEY)',
    ].map(sql=>rd.prepare(sql)));
    const days=['monday','tuesday','wednesday','thursday','friday','saturday','sunday'];
    const config={timeQuota:{weekly:{restMinutes:options.weekRestMinutes??600},daily:Object.fromEntries(days.map(key=>[key,{
      restMinutes:options.dayRestMinutes??120,compositeMinutes:options.compositeMinutes?.[key]??60}]))},
      timeWindows:{daily:Object.fromEntries(days.map(key=>[key,{studyWindows:null,compositeWindows:[{start:'08:00',end:'12:00'}],
        restWindows:[{start:'14:00',end:'20:00'}]}]))},storedSentinel:'unchanged'};
    const templates=initialTemplates(config,week);
    if(formal)templates.budgets[0].value.days[3].rest={min:90,standard:120,max:180,adjustable:true};
    if(options.adjustableNextDay) templates.budgets[0].value.days[4].rest={min:90,standard:120,max:180,adjustable:true};
    await gd.batch([
      gd.prepare('INSERT INTO profiles VALUES(?,?,?,1)').bind(childId,accountId,JSON.stringify(config)),
      gd.prepare("INSERT INTO devices VALUES(?,?,?,'bound',1,17)").bind(deviceId,childId,browserToken),
      ...(!initializeViaParent?[gd.prepare('INSERT INTO usage_plan_templates_v1 VALUES(?,1,?,?,?)').bind(childId,JSON.stringify(templates),'fixture',now),
        ...[week,next].map(date=>gd.prepare('INSERT INTO usage_plan_weeks_v1 VALUES(?,?,1,?,?)')
          .bind(childId,date,JSON.stringify(generatedWeek(templates,date)),now))]:[]),
      gd.prepare("INSERT INTO usage_segments_v1 VALUES ('sentinel',1776)"),
      gd.prepare('INSERT INTO profile_config_history_v1 VALUES(13)'),
      gd.prepare('INSERT INTO effective_web_client_v1 VALUES(83)'),
    ]);
    const seedMachine=(id,credential)=>rd.prepare("INSERT INTO runtime_machines_v2 (id,account_id,platform,token_hash,policy_state,last_seen_at_ms,created_at_ms,updated_at_ms) VALUES(?,?,'windows',?,'applied',?,?,?)")
      .bind(id,accountId,sha(credential),now-120000,now-1000,now-1000);
    const otherMachineToken='isolated-other-machine-token-123456789';
    await rd.batch([
      seedMachine(machineId,token),seedMachine('other-fixture',otherMachineToken),
      rd.prepare("INSERT INTO runtime_machine_users_v2 (machine_id,local_user_id,display_name,first_seen_at_ms,last_seen_at_ms,session_active,policy_state) VALUES(?,?,'fixture',?,?,0,'applied')")
        .bind(machineId,localUserId,now-120000,now-120000),
      rd.prepare("INSERT INTO runtime_user_assignments_v2 VALUES (?,?,?,?,1,'override',?,?)")
        .bind(machineId,localUserId,assignmentVersion,childId,now-120000,now-120000),
      rd.prepare('INSERT INTO machine_plan_ack_sentinel VALUES(89)'),
    ]);
    const planPath=base+'?'+new URLSearchParams({contract,localUserId,assignmentVersion:String(assignmentVersion)});
    const workerNames=['runtime-fixture','runtime-closed','runtime-guardian-closed','guardian-fixture','guardian-closed',
      ...[...formalGuardians,...formalRuntimes].map(worker=>worker.name)];
    const workers=await Promise.all(workerNames.map(async name=>[name,await mf.getWorker(name)]));
    const byName=Object.fromEntries(workers);
    const dispatch=({worker='runtime-fixture',origin='http://127.0.0.1',path=planPath,method='GET',credential=token,body,headers={}}={})=>
      byName[worker].fetch(origin+path,{method,
        headers:{...(credential?{Authorization:'Bearer '+credential}:{}),...(body?{'content-type':'application/json'}:{}),...headers},
        ...(body?{body:JSON.stringify(body)}:{})});
    const read=async opts=>{
      const response=await dispatch(opts);
      return {status:response.status,data:await response.json(),cache:response.headers.get('cache-control')};
    };
    const manage=async (method='GET',body,{worker=formal?'guardian-execution-disabled':'guardian-fixture',profileId=childId}={})=>{
      assert(parentPreview,'parent route is only enabled for this controlled fixture');
      const claims=[{alg:'HS256',typ:'JWT'},{account_id:accountId}].map(value=>Buffer.from(JSON.stringify(value)).toString('base64url')).join('.');
      const credential=claims+'.'+createHmac('sha256',parentSecret).update(claims).digest('base64url');
      return read({worker,origin:formalOrigin,path:'/profiles/'+profileId+'/usage-plan/v1',method,credential,body});
    };
    const snapshot=async()=>{
      const query=(db,names)=>Promise.all(names.map(name=>db.prepare('SELECT * FROM '+name+' ORDER BY 1')
        .all().then(result=>result.results)));
      return {guardian:await query(gd,['profiles','devices','usage_segments_v1','profile_config_history_v1',
        'effective_web_client_v1','device_access_audit_v1','usage_plan_templates_v1','usage_plan_weeks_v1']),
        runtime:await query(rd,['runtime_machines_v2','runtime_machine_users_v2','runtime_user_assignments_v2','machine_plan_ack_sentinel'])};
    };
    const applicationCapability=published?(await mf.getBindings('guardian-fixture')).RUNTIME_COMPUTER_USAGE:null;
    const closedApplicationCapability=published?(await mf.getBindings('guardian-closed')).RUNTIME_COMPUTER_USAGE:null;
    const makeApplicationAccount=published
      ?(await import('data:text/javascript;base64,'+Buffer.from(await bundle(
        './app-runtime-management/contracts/usage-account.ts','createUsageAccountV2',false)).toString('base64'))).createUsageAccountV2
      :null;
    const prepareWeeks=async (at,worker='runtime-fixture')=>{
      assert(published,'week preparation requires the published fixture');
      const binding=(await mf.getBindings(worker)).GUARDIAN_COMPUTER_USAGE;
      const response=await binding.fetch('https://guardian-capability/fixture/preparePlanWeeks?'+new URLSearchParams({now:String(at)}));
      assert.equal(response.status,200);
      return response.json();
    };
    const readEvidence=async (today=date,at=now,forExecution=false,from=week)=>{
      const binding=(await mf.getBindings('runtime-fixture')).GUARDIAN_COMPUTER_USAGE;
      const response=await binding.fetch('https://guardian-capability/fixture/evidence',{method:'POST',
        body:JSON.stringify({accountId,profileId:childId,week:from,today,now:at,forExecution})});
      assert.equal(response.status,200);
      return response.json();
    };
    const baseline=await snapshot();
    return {dispatch,read,manage,prepareWeeks,readEvidence,planPath,credential:token,browserToken,otherMachineToken,bindingId,childId,alternateChildId,accountId,machineId,
      localUserId,assignmentVersion,now,gd,rd,baseline,snapshot,close,applicationCapability,closedApplicationCapability,makeApplicationAccount,
      duringPublishedVerify:(after,action)=>{checksBeforeHook=after;publishedVerifyHook=action;},
      duringEvidence:action=>{mutateDuringEvidence=action;},setMode:mode=>{sourceMode=mode;},evidenceReads:()=>evidenceReads};
  } catch(error) {
    await close();
    throw error;
  }
}

async function serve() {
  const fixture=await createMachinePlanFixture();
  const first=await fixture.read();
  assert.equal(first.status,200,JSON.stringify(first.data));
  assert.equal(first.data.balance.dayRemainingSeconds,600);
  const server=createServer(async (req,res)=>{
    try {
      if(req.url?.split('?')[0]!==base){res.writeHead(404);res.end();return;}
      const auth=req.headers.authorization;
      const credential=typeof auth==='string'&&auth.startsWith('Bearer ')?auth.slice(7):null;
      const response=await fixture.dispatch({path:req.url,method:req.method,credential,
        headers:req.headers.accept?{Accept:req.headers.accept}:{}});
      res.writeHead(response.status,Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch {res.writeHead(503);res.end();}
  });
  try {
    await new Promise((resolve,reject)=>server.listen(0,'127.0.0.1',resolve).once('error',reject));
    const {childId,bindingId,policyVersion,revision,usageRevision,digest}=first.data;
    console.log(JSON.stringify({type:'ready',url:'http://127.0.0.1:'+server.address().port+fixture.planPath,
      token:fixture.credential,childId,bindingId,policyVersion,revision,usageRevision,digest,now:fixture.now,
      machineId:fixture.machineId,localUserId:fixture.localUserId,assignmentVersion:fixture.assignmentVersion}));
    const input=createInterface({input:process.stdin,terminal:false});
    for await (const command of input) {
      if(command.trim()==='quit') break;
      if(command.trim()==='verify') {
        const unchanged=JSON.stringify(await fixture.snapshot())===JSON.stringify(fixture.baseline);
        console.log(JSON.stringify({type:'verified',unchanged,readCount:fixture.evidenceReads()}));
        if(!unchanged) process.exitCode=1;
      }
    }
    input.close();
  } finally {
    server.closeAllConnections();
    await new Promise(done=>server.close(done));
    await fixture.close();
  }
}

if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  if(process.argv.includes('--serve')) await serve();
  else {
    const fixture=await createMachinePlanFixture();
    try {
      const response=await fixture.read();
      assert.equal(response.status,200,JSON.stringify(response.data));
      assert.equal(response.data.balance.dayRemainingSeconds,600);
      assert.deepEqual(await fixture.snapshot(),fixture.baseline);
      console.log(JSON.stringify({status:'passed',scope:fixture.bindingId,readOnly:true}));
    } finally {await fixture.close();}
  }
}
