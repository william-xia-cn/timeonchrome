
import assert from 'node:assert/strict';
import {createHash, webcrypto} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {
  canonicalSharedWebSync, signSharedWebReusableProofV2, verifySharedWebReusableProofV2,
} from '../../extension/core/shared-contracts/1.58.0/shared-web-sync.js';

const root=fileURLToPath(new URL('../../',import.meta.url));
const origin='https://guardian-proof-fixture.invalid';
const endpoint='/device/shared-web-source-binding/v2';
const now=Date.parse('2026-12-19T04:13:59+08:00');
const accountId='proof-fixture-account',childId='proof-fixture-child',deviceId='proof-fixture-browser';
const deviceToken='synthetic-guardian-proof-device-token';
const machineId='proof-fixture-machine',localUserId='proof-fixture-native-local-user';
const sha=value=>createHash('sha256').update(value).digest('hex');

// fetch 可作为本地控件 fetch 的替身。只有指定隔离 origin 能进入 Worker。
export async function createSharedWebSourceBindingFixture(options={}) {
  const require=createRequire(import.meta.url);
  const runtimeDeps=options.workerDependencies??process.env.SHARED_WEB_PROOF_WORKER_DEPS??
    resolve(root,'app-runtime-management/backend/node_modules');
  const rootDeps=options.dependencies??process.env.SHARED_WEB_PROOF_DEPS??resolve(root,'node_modules');
  const {build}=require(resolve(runtimeDeps,'esbuild'));
  const {Miniflare,convertV4MiniflareOptions}=require(resolve(runtimeDeps,'miniflare'));
  const bundle=async contents=>(await build({stdin:{contents,resolveDir:root,loader:'ts'},bundle:true,
    format:'esm',target:'es2022',platform:'browser',keepNames:true,external:['cloudflare:*','node:*'],
    conditions:['workerd','worker','browser'],write:false,nodePaths:[rootDeps,runtimeDeps]})).outputFiles[0].text;
  const [guardianScript,runtimeScript]=await Promise.all([
    bundle(`
      import worker from './workers/src/index.ts';
      const diagnostics=[]; const info=console.info.bind(console);
      console.info=(event,...rest)=>{
        if(event?.event==='shared_web_source_binding_v2') diagnostics.push(structuredClone(event));
        else info(event,...rest);
      };
      Date.now=()=>FIXTURE_NOW;
      export default {async fetch(request,env,ctx){
        if(new URL(request.url).pathname==='/__fixture/events')return Response.json(diagnostics.splice(0));
        const pending=[];
        const response=await worker.fetch(request,env,{waitUntil(task){pending.push(task);ctx.waitUntil(task);}});
        await Promise.all(pending);
        return response;
      }};
    `.replace('FIXTURE_NOW',String(now))),
    bundle(`
      import {verifySharedWebSourceScope} from './app-runtime-management/backend/src/sharedWebSourceBinding.ts';
      let mode='normal', checks=0;
      export default {async fetch(request,env){
        const path=new URL(request.url).pathname;
        if(path==='/__fixture/mode'){
          mode=await request.text(); checks=0; return new Response(null,{status:204});
        }
        if(path!=='/verifySharedWebSourceScope')return new Response(null,{status:405});
        if(mode==='limit')return Response.json({code:'SOURCE_SCOPE_LIMIT'},{status:503});
        if(mode==='invalid-response')return Response.json({owned:'fixture-untrusted-text'});
        const input=await request.json();
        const owned=await verifySharedWebSourceScope(env.RUNTIME_DB,input);
        if(++checks===1&&mode==='revoke-after-check')
          await env.RUNTIME_DB.prepare('UPDATE runtime_machines_v2 SET revoked_at_ms=1').run();
        if(checks===2&&mode==='change-policy-after-recheck')
          await env.GUARDIAN_DB.prepare('UPDATE profiles SET version=version+1').run();
        return Response.json({owned});
      }};
    `),
  ]);
  const key=await webcrypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
  const privateJwk=await webcrypto.subtle.exportKey('jwk',key.privateKey);
  const publicJwk={kty:privateJwk.kty,crv:privateJwk.crv,x:privateJwk.x,y:privateJwk.y};
  const keyId=sha(canonicalSharedWebSync(publicJwk));
  const identity={apiBase:origin,accountId,childId,deviceId,deviceToken};
  const machineScope={
    schemaVersion:2,audience:'timeonchrome:shared-web-machine-scope:v2',
    applicationSourceKey:sha('application\n'+machineId+'\n'+localUserId+'\n1'),
    childScopeHash:sha('shared-web-child\n'+accountId+'\n'+childId),assignmentVersion:1,
    issuedAtMs:now-1000,expiresAtMs:now+299000,
  };
  const makeProof=(patch={})=>signSharedWebReusableProofV2({...machineScope,...patch},keyId,key.privateKey);
  const guardianWorker=(name,enabled)=>({name,modules:true,script:guardianScript,compatibilityDate:'2026-08-31',
    d1Databases:{DB:'guardian-proof-db'},serviceBindings:{RUNTIME_COMPUTER_USAGE:'proof-runtime'},
    bindings:{SHARED_WEB_CONTRIBUTIONS_ENABLED:enabled?'true':'false',SHARED_ACCESS_EXECUTION_ENABLED:'false',
      USAGE_PLAN_EXECUTION_ENABLED:'false',USAGE_PLAN_MACHINE_EXECUTION_ENABLED:'false',
      SHARED_WEB_SOURCE_BINDING_PRIVATE_JWK:JSON.stringify(privateJwk)}});
  const mf=new Miniflare({...convertV4MiniflareOptions({workers:[
    guardianWorker('proof-guardian',true),guardianWorker('proof-guardian-closed',false),
    {name:'proof-runtime',modules:true,script:runtimeScript,compatibilityDate:'2026-08-31',
      d1Databases:{RUNTIME_DB:'runtime-proof-db',GUARDIAN_DB:'guardian-proof-db'}},
  ]}),cf:false});
  try {
    const db=await mf.getD1Database('DB','proof-guardian');
    const runtimeDb=await mf.getD1Database('RUNTIME_DB','proof-runtime');
    const worker=await mf.getWorker('proof-guardian');
    const closedWorker=await mf.getWorker('proof-guardian-closed');
    const runtime=await mf.getWorker('proof-runtime');
    await db.batch([
      db.prepare('CREATE TABLE profiles(id TEXT PRIMARY KEY,account_id TEXT,config TEXT,version INTEGER,updated_at INTEGER)'),
      db.prepare('CREATE TABLE devices(id TEXT PRIMARY KEY,profile_id TEXT,device_token TEXT UNIQUE,status TEXT,last_seen INTEGER)'),
      db.prepare('INSERT INTO profiles VALUES(?,?,?,1,?)').bind(childId,accountId,'{}',now-1000),
      db.prepare("INSERT INTO devices VALUES(?,?,?,'bound',NULL)").bind(deviceId,childId,deviceToken),
    ]);
    await runtimeDb.batch([
      runtimeDb.prepare('CREATE TABLE runtime_machines_v2(id TEXT PRIMARY KEY,account_id TEXT,revoked_at_ms INTEGER)'),
      runtimeDb.prepare('CREATE TABLE runtime_user_assignments_v2(machine_id TEXT,local_user_id TEXT,assignment_version INTEGER,child_id TEXT,protected INTEGER)'),
      runtimeDb.prepare('INSERT INTO runtime_machines_v2 VALUES(?,?,NULL)').bind(machineId,accountId),
      runtimeDb.prepare('INSERT INTO runtime_user_assignments_v2 VALUES(?,?,1,?,1)').bind(machineId,localUserId,childId),
    ]);
    const auditSchema=await readFile(resolve(root,'workers/migrations/017_device_access_audit_v1.sql'),'utf8');
    await db.batch(auditSchema.replace(/^--.*$/gm,'').split(';').map(sql=>sql.trim()).filter(Boolean).map(sql=>db.prepare(sql)));
    const machineProof=await makeProof();
    return {
      identity,endpoint,now,db,runtimeDb,machineProof,makeProof,
      async fetch(input,init,{closed=false}={}){
        const request=input instanceof Request?input:new Request(new URL(input,origin),init);
        if(new URL(request.url).origin!==origin)throw Error('Only the local Guardian fixture origin is allowed.');
        return (closed?closedWorker:worker).fetch(request.url,{
          method:request.method,headers:request.headers,
          ...(request.body?{body:await request.arrayBuffer()}:{}),
        });
      },
      readDiagnostics:async({closed=false}={})=>(await (closed?closedWorker:worker).fetch(origin+'/__fixture/events')).json(),
      async setRuntimeMode(mode) {
        assert(['normal','revoke-after-check','change-policy-after-recheck','limit','invalid-response'].includes(mode));
        const response=await runtime.fetch('http://127.0.0.1/__fixture/mode',{method:'POST',body:mode});
        assert.equal(response.status,204);
      },
      verifyWebProof:proof=>verifySharedWebReusableProofV2(proof,keyId,key.publicKey,{
        applicationSourceKey:machineScope.applicationSourceKey,childScopeHash:machineScope.childScopeHash,
        assignmentVersion:machineScope.assignmentVersion,
      },'timeonchrome:shared-web-source:v2',now),
      close:()=>mf.dispose(),
    };
  } catch(error) {await mf.dispose();throw error;}
}

async function run(){
  const fixture=await createSharedWebSourceBindingFixture();
  const proof=fixture.machineProof;
  const requestId='ac43bc53-e310-45c5-b3f9-e69866cf3406';
  const original=async()=>Promise.all([
    fixture.db.prepare('SELECT * FROM profiles ORDER BY id').all(),
    fixture.db.prepare('SELECT * FROM devices ORDER BY id').all(),
  ]).then(tables=>tables.map(t=>t.results));
  const before=await original();
  const send=async({id=requestId,body={scopeProof:proof},token=deviceToken,method='POST',closed=false,path=fixture.endpoint}={})=>{
    const response=await fixture.fetch(path,{method,headers:{
      ...(token===null?{}:{Authorization:'Bearer '+token}),
      ...(id===null?{}:{'X-TimeOnChrome-Request-Id':id}),
      'Content-Type':'application/json',
    },...(method==='POST'?{body:JSON.stringify(body)}:{})},{closed});
    return {status:response.status,noStore:response.headers.get('Cache-Control'),data:await response.json()};
  };
  const events=()=>fixture.readDiagnostics();
  const phase=(stage,httpStatus,code,extra={})=>({
    event:'shared_web_source_binding_v2',requestId,stage,httpStatus,code,...extra,
  });
  const yes={httpStatus:200,owned:true}, no={httpStatus:200,owned:false};
  const check=async(expected,opts={})=>assert.deepEqual(await fixture.readDiagnostics(opts),[expected]);
  try {
    const ok=await send();
    assert.equal(ok.status,200);
    assert.equal(ok.noStore,'no-store');
    assert.deepEqual(Object.keys(ok.data).sort(),['claims','keyId','schemaVersion','signature']);
    assert.equal((await fixture.verifyWebProof(ok.data)).expiresAtMs,proof.claims.expiresAtMs);
    await check(phase('complete',200,'OK',{runtimeCheck:yes,runtimeRecheck:yes}));
    for(const id of [null,requestId.toUpperCase(),requestId.replace('-45c5-','-15c5-'),requestId+', '+requestId,
      'fixture-caller-provided-text']){
      const r=await send({id});
      assert.equal(r.status,200);assert.deepEqual(r.data.claims,ok.data.claims);
      assert.deepEqual(await events(),[]);
    }
    assert.equal((await send({token:null})).status,401);
    assert.deepEqual(await events(),[]);
    assert.equal((await send({method:'GET'})).status,405);
    assert.deepEqual(await events(),[]);
    const entry=await readFile(resolve(root,'workers/src/index.ts'),'utf8');
    assert.match(entry,/'Access-Control-Allow-Headers':[^\n]*X-TimeOnChrome-Request-Id/i);

    assert.deepEqual((await send({body:{privatePayload:'do-not-log-fixture-content'}})).data,{code:'INVALID_WEB_SOURCE_SCOPE'});
    await check(phase('scope_proof',400,'INVALID_WEB_SOURCE_SCOPE'));
    const expired=await fixture.makeProof({issuedAtMs:now-300000,expiresAtMs:now});
    assert.equal((await send({body:{scopeProof:expired}})).status,409);
    await check(phase('scope_proof',409,'WEB_SOURCE_PROOF_EXPIRED'));
    const crossChild=await fixture.makeProof({childScopeHash:'1'.repeat(64)});
    assert.equal((await send({body:{scopeProof:crossChild}})).status,409);
    await check(phase('scope_proof',409,'WEB_SOURCE_SCOPE_MISMATCH'));
    const badSignature={...proof,signature:(proof.signature.startsWith('A')?'B':'A')+proof.signature.slice(1)};
    assert.equal((await send({body:{scopeProof:badSignature}})).status,403);
    await check(phase('scope_proof',403,'WEB_SOURCE_PROOF_SIGNATURE_INVALID'));

    await fixture.runtimeDb.prepare('UPDATE runtime_user_assignments_v2 SET protected=0').run();
    assert.equal((await send()).status,409);
    await check(phase('runtime_check',409,'SHARED_ACCESS_ASSIGNMENT_UNAVAILABLE',{runtimeCheck:no}));
    await fixture.runtimeDb.prepare('UPDATE runtime_user_assignments_v2 SET protected=1').run();
    await fixture.setRuntimeMode('revoke-after-check');
    assert.equal((await send()).status,409);
    await check(phase('runtime_recheck',409,'SHARED_ACCESS_ASSIGNMENT_UNAVAILABLE',{runtimeCheck:yes,runtimeRecheck:no}));
    await fixture.runtimeDb.prepare('UPDATE runtime_machines_v2 SET revoked_at_ms=NULL').run();

    await fixture.setRuntimeMode('limit');
    assert.deepEqual((await send()).data,{code:'SOURCE_SCOPE_LIMIT'});
    await check(phase('runtime_check',503,'SOURCE_SCOPE_LIMIT',{runtimeCheck:{httpStatus:503,owned:null}}));
    await fixture.setRuntimeMode('invalid-response');
    assert.equal((await send()).status,409);
    await check(phase('runtime_check',409,'SHARED_ACCESS_ASSIGNMENT_UNAVAILABLE',{runtimeCheck:{httpStatus:200,owned:null}}));
    await fixture.setRuntimeMode('change-policy-after-recheck');
    assert.equal((await send()).status,409);
    await check(phase('policy_recheck',409,'SHARED_ACCESS_POLICY_CHANGED',{runtimeCheck:yes,runtimeRecheck:yes}));
    await fixture.db.prepare('UPDATE profiles SET version=1').run();

    assert.equal((await send({closed:true})).status,503);
    await check(phase('request',503,'SHARED_WEB_SYNC_UNAVAILABLE'),{closed:true});
    assert.deepEqual(await original(),before);
    const audits=await fixture.db.prepare('SELECT status,request_id FROM device_access_audit_v1').all();
    assert(audits.results.some(row=>row.status===200));
    assert(audits.results.some(row=>row.status===409));
    assert(audits.results.every(row=>row.request_id===null));
    console.log('PASS real Guardian/Runtime D1 proof binding diagnostics: UUID, old caller, auth, closed gate, proof age/signature, deny/recheck, bounded fields and no source writes');
  } finally {await fixture.close();}
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await run();
