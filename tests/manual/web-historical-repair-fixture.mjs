import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAuditDeviceAccountFromSegments } from '../../extension/core/account-reconciliation-v2.js';
import { hashDeviceAccountValue,splitDeviceAccountRows } from '../../extension/core/device-account-v2.js';

const root=fileURLToPath(new URL('../../',import.meta.url));
const date='2026-12-15', week='2026-12-14', priorCutoff=1797348118562;
const cutoffMs=Date.parse('2026-12-16T00:45:00+08:00'), now=Date.parse('2026-12-19T01:46:13+08:00');
const day=86400000;
const accountId='repair-fixture-account',profileId='repair-fixture-profile',deviceId='repair-fixture-device';
const token='synthetic-repair-fixture-device-token';

function fact(id,date,startMs,durationSeconds,mode,channel='active') {
  const dayStartMs=Date.parse(date+'T00:00:00+08:00'),endMs=startMs+durationSeconds*1000;
  return {id,date,timezone:'Asia/Shanghai',dayStartMs,dayEndMs:dayStartMs+day-1,startMs,endMs,durationSeconds,
    domain:mode+'.example.invalid',channel,mode,
    targetClassificationAtTime:mode==='rest'?'restricted':mode,quotaBucketAtTime:mode,
    createdAt:endMs,uploadedAt:endMs};
}

function fixedFacts() {
  const prefix=[];
  let start=Date.parse(date+'T13:00:00+08:00');
  for(const [mode,count,total] of [['study',192,6553],['composite',29,903],['rest',222,12511]]){
    for(let i=0;i<count;i++){
      const seconds=Math.floor(total/count)+Number(i<total%count);
      prefix.push(fact(mode+'-'+i,date,start,seconds,mode));
      start+=seconds*1000;
    }
  }
  const late=[];
  start=Date.parse(date+'T23:21:30+08:00');
  for(const [index,seconds] of [180,...Array(12).fill(99),...Array(4).fill(100),8].entries()){
    const row=fact('late-'+index,date,start,seconds,'rest');
    row.uploadedAt=Date.parse(index===17?'2026-12-16T00:35:03+08:00':'2026-12-15T23:52:49+08:00');
    late.push(row);
    start=row.endMs+6000;
  }
  for(let index=0;index<3;index++)
    late.push(fact('late-media-'+index,date,late[1].startMs+index*10000,8,'rest',index===2?'pip':'backgroundMedia'));
  return {prefix,late};
}

export async function buildHistoricalFixturePackage(facts,date,revision,generatedAt,withMetadataDrift=false) {
  const audit=await buildAuditDeviceAccountFromSegments(date,facts);
  const rows=structuredClone(audit.rows);
  if(withMetadataDrift)rows[0].segmentsCount++;
  const chunks=await splitDeviceAccountRows(rows);
  const base={schemaVersion:2,date,revision,generatedAt,rowCount:rows.length,chunkCount:chunks.length,
    rawFactCount:audit.rawFactCount,rawFactHash:audit.rawFactHash,statsHash:await hashDeviceAccountValue(rows),complete:true,lossCount:0};
  return {manifest:{...base,manifestHash:await hashDeviceAccountValue(base)},chunks};
}

async function migrate(db,name) {
  const sql=await readFile(resolve(root,'workers/migrations/'+name+'.sql'),'utf8');
  const statements=sql.replace(/^\s*--.*$/gm,'').match(/\s*(?:CREATE TRIGGER\b[\s\S]*?\bEND;|[^;]+;)/gi)??[];
  await db.batch(statements.filter(text=>text.trim().length>1).map(text=>db.prepare(text.trim())));
}

export async function createWebHistoricalRepairFixture(options={}) {
  const require=createRequire(import.meta.url);
  const deps=options.workerDependencies||process.env.WEB_REPAIR_WORKER_DEPS||resolve(root,'app-runtime-management/backend/node_modules');
  const rootDeps=options.dependencies||process.env.WEB_REPAIR_DEPS||resolve(root,'node_modules');
  const {build}=require(resolve(deps,'esbuild'));
  const {Miniflare,convertV4MiniflareOptions}=require(resolve(deps,'miniflare'));
  const trace=phase=>{if(process.env.WEB_REPAIR_FIXTURE_TRACE)console.error(phase);};
  trace('bundle');
  const result=await build({stdin:{resolveDir:root,loader:'ts',contents:`
    import worker from './workers/src/index.ts';
    import {repairHistoricalDeviceAccountV2} from './workers/src/services/historicalDeviceAccountRepair.ts';
    import {readManifestAccountV2} from './workers/src/services/profileAccountsV2.ts';
    import {readRawSegments} from './workers/src/services/accountReconciliationV2.ts';
    import {adaptPublishedWebPlanFacts} from './workers/src/services/usagePlanEvidenceAdapters.ts';
    ${options.pairedWindows ? "import { generateToken } from './workers/src/db/middleware';" : 'Date.now=()=>'+now+';'}
    export default {async fetch(request,env,ctx) {
      ${options.pairedWindows ? `if(new URL(request.url).pathname.startsWith('/profiles/')){
        const iat=Math.floor(Date.now()/1000);
        const signed=await generateToken({account_id:'repair-fixture-account',email:'sim@example.invalid',iat,exp:iat+60},env.JWT_SECRET);
        const parent=new Request(request);
        parent.headers.set('Authorization','Bearer '+signed);
        return worker.fetch(parent,env,ctx);
      }` : ''}
      if(new URL(request.url).pathname==='/__fixture/plan-web'){
        const {manifestId}=await request.json();
        const account=await readManifestAccountV2(env,manifestId,true);
        const {profileId,deviceId,date,generatedAt,rawFactCount,revision,rawFactHash,statsHash}=account;
        const raw=await readRawSegments(env,profileId,deviceId,date,generatedAt,rawFactCount+2);
        const effectiveRevision='isolated';
        const projected=await adaptPublishedWebPlanFacts({accountId:'repair-fixture-account',profileId,date,effectiveRevision,now:Date.now()},
          {account,head:{manifestId,revision,rawFactHash,statsHash},raw,corrections:[],effectiveRevision,coverageVerified:true});
        return Response.json(projected?.rows.map(({seconds,quotaBucket})=>({seconds,quotaBucket}))??null);
      }
      if(new URL(request.url).pathname!=='/__fixture/repair') return worker.fetch(request,env,ctx);
      try{return Response.json(await repairHistoricalDeviceAccountV2(env,await request.json()));}
      catch(error){return Response.json({code:error.message},{status:409});}
    }};
  `},bundle:true,format:'esm',target:'es2022',platform:'browser',keepNames:true,external:['cloudflare:*','node:*'],
    conditions:['workerd','worker','browser'],write:false,nodePaths:[rootDeps,deps]});
  const mf=new Miniflare({...convertV4MiniflareOptions({workers:[{name:'web-historical-repair',modules:true,
    ...(options.pairedWindows ? { bindings:{JWT_SECRET:crypto.randomUUID(),DEVICE_TOKEN_SECRET:crypto.randomUUID()} } : {}),
    compatibilityDate:'2026-08-31',script:result.outputFiles[0].text,d1Databases:{DB:'web-historical-repair'}}]}),cf:false,
    ...(options.pairedWindows ? {resourcePersistencePath:process.env.WINDOWS_RECOVERY_FIXTURE_PERSISTENCE} : {})});
  try {
    trace('runtime');
    const db=await mf.getD1Database('DB','web-historical-repair');
    trace('bindings');
    const worker=await mf.getWorker('web-historical-repair');
    await db.batch([
      db.prepare('CREATE TABLE profiles(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,config TEXT NOT NULL,version INTEGER NOT NULL)'),
      db.prepare(`CREATE TABLE devices(id TEXT PRIMARY KEY,profile_id TEXT NOT NULL,device_token TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'bound',monitoring_enabled INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL,last_seen INTEGER,
        last_recovered_at INTEGER,unbound_at INTEGER)`),
      db.prepare('INSERT INTO profiles VALUES(?,?,?,1)').bind(profileId,accountId,'{}'),
      db.prepare("INSERT INTO devices VALUES(?,?,?,'bound',1,?,NULL,NULL,NULL)").bind(deviceId,profileId,token,priorCutoff-day),
    ]);
    trace('base schema');
    for(const m of ['004_usage_segments_v1','017_device_access_audit_v1','023_device_accounts_v2','024_profile_accounts_v2',
      '025_account_reconciliation_v2','026_profile_account_snapshots_v2','027_device_account_capabilities_v2',
      '029_usage_accounting_corrections_v1','034_effective_web_usage','037_guardian_historical_device_account_repair'])
      {trace(m);await migrate(db,m);}
    if(options.pairedWindows) {
      for(const name of ['005_stats_v1','006_audit_logs','008_media_segments_v1','011_hourly_stats_v1',
          '012_cloud_terminal_stats_consistency','013_managed_target_stats_v1','030_profile_notification_channels_v1']) await migrate(db,name);
      const sql=await readFile(resolve(root,'workers/migrations/018_device_identity_recovery.sql'),'utf8');
      const identity=sql.replace(/^\s*--.*$/gm,'').split(';').filter(x=>x.trim()&&!x.includes('ADD COLUMN last_recovered_at'));
      await db.batch(['ALTER TABLE profiles ADD COLUMN name TEXT','ALTER TABLE devices ADD COLUMN device_name TEXT',...identity].map(x=>db.prepare(x)));
    } else {
      const targetColumns=await readFile(resolve(root,'workers/migrations/013_managed_target_stats_v1.sql'),'utf8');
      await db.batch([...targetColumns.matchAll(/ALTER TABLE usage_segments_v1 ADD COLUMN [^;]+/g)].map(match=>db.prepare(match[0])).concat([
        db.prepare('ALTER TABLE usage_segments_v1 ADD COLUMN description_json TEXT'),
        db.prepare('ALTER TABLE usage_segments_v1 ADD COLUMN tab_id TEXT'),
        db.prepare('ALTER TABLE usage_segments_v1 ADD COLUMN window_id INTEGER'),
      ]));
    }
    async function dispatchDevice({path,method='GET',body,credential=token,headers={}}){
      const response=await worker.fetch('http://127.0.0.1'+path,{method,
        headers:{'X-TimeOnChrome-Version':'1.7.70',...(credential===null?{}:{'Authorization':'Bearer '+credential}),
          ...(body===undefined?{}:{'Content-Type':'application/json'}),...headers},
        ...(body===undefined?{}:{body:JSON.stringify(body)})});
      return {status:response.status,data:await response.json()};
    }
    const base='/device/accounts/v2/manifests';
    async function uploadPackage({manifest,chunks},options={}){
      const call=(path,method,body)=>dispatchDevice({path,method,body,...options});
      const opened=await call(base,'POST',manifest);
      if(opened.status!==200)return {...opened,stage:'manifest'};
      const path=base+'/'+opened.data.manifestId;
      if(opened.data.status!=='committed'){
        for(const {chunkIndex,rowCount,chunkHash,rows} of chunks){
          const saved=await call(path+'/chunks/'+chunkIndex,'PUT',{rowCount,chunkHash,rows});
          if(saved.status!==200)return {...saved,stage:'chunk'};
        }
      }
      return {...await call(path+'/commit','POST',{}),stage:'commit'};
    }
    async function addFacts(facts) {
      await db.prepare(`INSERT INTO usage_segments_v1
        (id,profile_id,device_id,date,timezone,day_start_ms,day_end_ms,start_ms,end_ms,duration_seconds,domain,channel,mode,
         target_classification_at_time,quota_bucket_at_time,created_at,updated_at,uploaded_at)
        SELECT ${Array.from({length:18},(_,i)=>"json_extract(value,'$["+i+"]')").join(',')}
        FROM json_each(?)`).bind(JSON.stringify(facts.map(row=>[row.id,profileId,deviceId,row.date,row.timezone,row.dayStartMs,
          row.dayEndMs,row.startMs,row.endMs,row.durationSeconds,row.domain,row.channel,row.mode,row.targetClassificationAtTime,
          row.quotaBucketAtTime,row.createdAt,row.createdAt,row.uploadedAt]))).run();
    }
    trace('evidence');
    const {prefix,late}=fixedFacts();
    const r80=await buildHistoricalFixturePackage(prefix,date,80,priorCutoff,true);
    const frozen=await buildHistoricalFixturePackage([...prefix,...late],date,81,cutoffMs);
    const proof={accountId,profileId,deviceId,priorManifestHash:r80.manifest.manifestHash,rawFactHash:frozen.manifest.rawFactHash,cutoffMs};
    if(options.seed!==false){
      await addFacts(prefix);
      assert.equal((await uploadPackage(r80)).data.publishStatus,'published');
      const neighbor=fact('neighbor',week,Date.parse(week+'T15:00:00+08:00'),375,'rest');
      await addFacts([neighbor]);
      const priorDay=await buildHistoricalFixturePackage([neighbor],week,7,neighbor.createdAt+1);
      assert.equal((await uploadPackage(priorDay)).data.publishStatus,'published');
      await addFacts(late);
    }
    const applyRepair=(overrides={})=>dispatchDevice({path:'/__fixture/repair',method:'POST',body:{...proof,...overrides}});
    const readWeek=()=>dispatchDevice({path:'/device/accounts/v2/snapshot?weekStart='+week});
    return {db,date,week,now,proof,r80,frozen,prefix,late,dispatchDevice,uploadPackage,addFacts,applyRepair,readWeek,close:()=>mf.dispose()};
  } catch(error) {await mf.dispose();throw error;}
}
