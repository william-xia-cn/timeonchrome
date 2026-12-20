import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile, mkdir, writeFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { canonicalHash } from '../../workers/src/services/usagePlanEvidence.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const parent='parent', child='child', device='binding-1', token='isolated-usage-plan-device-token';
const secret='isolated-usage-plan-fixture-account';
const contract='usage-plan-execution-v1';
const start='2026-12-14', date='2026-12-17', next='2026-12-21';
const sampleClock='2026-12-17T09:00:00+08:00';
const executionPath='/device/usage-plan-execution/v1?contract='+contract;
const accountToken=()=>{
  const value=[{alg:'HS256',typ:'JWT'},{account_id:parent}].map(row=>Buffer.from(JSON.stringify(row)).toString('base64url')).join('.');
  return value+'.'+createHmac('sha256',secret).update(value).digest('base64url');
};
const cursor=({childId,bindingId,policyVersion,revision,usageRevision,digest})=>
  ({childId,bindingId,policyVersion,revision,usageRevision,digest});

export async function createJointFixture(options={}) {
  const require=createRequire(import.meta.url);
  const dependencies=options.dependencies || process.env.USAGE_PLAN_DEPS || resolve(root,'node_modules');
  const workerDependencies=options.workerDependencies || process.env.USAGE_PLAN_WORKER_DEPS ||
    resolve(root,'app-runtime-management/backend/node_modules');
  const {build}=require(resolve(workerDependencies,'esbuild'));
  const {Miniflare,convertV4MiniflareOptions}=require(resolve(workerDependencies,'miniflare'));
  const temp=await mkdtemp(resolve(tmpdir(),'usage-plan-execution-'));
  const worker=resolve(temp,'guardian.mjs');
  await build({
    entryPoints:[resolve(root,'workers/src/index.ts')],bundle:true,format:'esm',target:'es2022',outfile:worker,
    nodePaths:[dependencies,workerDependencies],
    plugins:[{name:'guardian-test-rpc',setup(build) {
      build.onResolve({filter:/^cloudflare:workers$/},()=>({path:'cloudflare:workers',namespace:'guardian-test'}));
      build.onLoad({filter:/.*/,namespace:'guardian-test'},()=>({contents:'export class WorkerEntrypoint {}'}));
    }}],
  });
  const {default:guardian}=await import(pathToFileURL(worker).href);
  const mf=new Miniflare(convertV4MiniflareOptions({workers:[{
    name:'usage-plan-execution-local',modules:true,script:'export default {fetch(){return new Response("fixture")}}',
    compatibilityDate:'2026-05-29',d1Databases:{DB:'usage-plan-execution'},
  }]}));
  let now=Date.parse(sampleClock), sequence=1, used=6600, compositeUsed=1800, priorWeekRestSeconds=0, incomplete=false, incompleteWeek=false;
  try {
    const db=await mf.getD1Database('DB','usage-plan-execution-local');
    const env={DB:db,JWT_SECRET:secret,USAGE_PLAN_PREVIEW_ENABLED:'true',USAGE_PLAN_EXECUTION_ENABLED:'true',USAGE_PLAN_EXECUTION_TRANSPORT:'loopback',USAGE_PLAN_TARGET_PROFILE_ID:child,
      USAGE_PLAN_EVIDENCE:{async fetch(request){
        const q=new URL(request.url).searchParams;
        assert.equal(q.get('profileId'),child);
        assert.equal(q.get('accountId'),parent);
        const today=q.get('through'), week=q.get('weekStart'), effectiveRevision='fixture:'+sequence;
        const dates=Array.from({length:7},(_,i)=>new Date(Date.parse(week+'T00:00Z')+i*86400000).toISOString().slice(0,10))
          .filter(day=>day<=today);
        const dayZero=day=>({date:day,coverageComplete:true,emptyKinds:['web','application'],expected:[],manifests:[]});
        const days=dates.map(dayZero);
        if(incompleteWeek && days.length>1) days[0].coverageComplete=false;
        const usageDay=async (day,composite,rest,complete)=>{
          const endMs=Date.parse(day+'T08:00:00+08:00');
          const rows=[['composite',composite],['rest',rest]].map(([kind,seconds])=>({
            id:'union:'+kind,category:kind,originalCategory:kind,quotaBucket:kind,seconds,endMs,duplicateWeb:false,
          }));
          const digest=await canonicalHash({effectiveRevision,rows});
          const manifest={kind:'application',source:'application-all',manifestId:'fixture:'+day+':'+sequence,revision:sequence,
            accountId:parent,profileId:child,date:day,rawHash:digest,evidenceCutoffMs:endMs,factCount:1,projectionHash:digest,
            effectiveRevision,nonSpecialUnion:true,published:true,originalVerified:true,complete:true,rows};
          return {date:day,coverageComplete:complete,emptyKinds:['web'],expected:[manifest],manifests:[manifest]};
        };
        if(today===date) {
          if(priorWeekRestSeconds && dates.length>1)
            days[0]=await usageDay(dates[0],0,priorWeekRestSeconds,!incompleteWeek);
          days[days.length-1]=await usageDay(date,compositeUsed,used,!incomplete);
        }
        return Response.json({accountId:parent,profileId:child,weekStart:week,through:today,effectiveRevision,executionSequence:sequence,days});
      }}};
    const migration=await readFile(resolve(root,'workers/migrations/036_usage_plan_preview_v1.sql'),'utf8');
    await db.batch([
      'CREATE TABLE profiles(id TEXT PRIMARY KEY, account_id TEXT NOT NULL, config TEXT NOT NULL, version INTEGER NOT NULL)',
      'CREATE TABLE devices(id TEXT PRIMARY KEY,profile_id TEXT NOT NULL,device_token TEXT NOT NULL UNIQUE,status TEXT NOT NULL,monitoring_enabled INTEGER NOT NULL,last_seen INTEGER NOT NULL)',
      'CREATE TABLE usage_segments_v1(id TEXT PRIMARY KEY,duration_seconds INTEGER NOT NULL)',
      'CREATE TABLE effective_web_client_v1(revision INTEGER PRIMARY KEY)',
      'CREATE TABLE device_access_audit_v1(id TEXT PRIMARY KEY)',
      ...migration.split(';').map(part=>part.trim()).filter(Boolean),
    ].map(sql=>db.prepare(sql)));
    const names=['monday','tuesday','wednesday','thursday','friday','saturday','sunday'];
    const config={
      timeQuota:{accountingVersion:2,weekly:{restMinutes:600},daily:Object.fromEntries(names.map(key=>[key,{restMinutes:120,compositeMinutes:60}]))},
      timeWindows:{daily:Object.fromEntries(names.map(key=>[key,{studyWindows:null,
        compositeWindows:[{start:'08:00',end:'12:00'}],restWindows:[{start:'14:00',end:'20:00'}]}]))},
      domainQuotas:{'fixture.invalid':5},
    };
    await db.batch([
      db.prepare('INSERT INTO profiles VALUES(?,?,?,1)').bind(child,parent,JSON.stringify(config)),
      db.prepare('INSERT INTO devices VALUES(?,?,?,\'bound\',1,17)').bind(device,child,token),
      db.prepare("INSERT INTO usage_segments_v1 VALUES ('unchanged',1776)"),
      db.prepare('INSERT INTO effective_web_client_v1 VALUES (83)'),
    ]);
    const request=async ({path=executionPath,method='GET',body,authorization='Bearer '+token,overrides={}}={})=>{
      const headers={'Content-Type':'application/json'};
      if(authorization) headers.Authorization=authorization;
      const original=Date.now;
      Date.now=()=>now;
      let pending;
      try {
        pending=guardian.fetch(new Request('http://127.0.0.1'+path,{
          method,headers,...(body===undefined?{}:{body:JSON.stringify(body)}),
        }),{...env,...overrides},{waitUntil(){}});
      } finally { Date.now=original; }
      const response=await pending;
      return {status:response.status,data:await response.json(),cacheControl:response.headers.get('Cache-Control')};
    };
    const success=async opts=>{
      const result=await request(opts);
      assert.equal(result.status,200,JSON.stringify(result.data));
      return result.data;
    };
    const parentPath='/profiles/child/usage-plan/v1';
    const parentCall=opts=>success({path:parentPath,authorization:'Bearer '+accountToken(),...opts});
    const initial=await parentCall();
    const budget=structuredClone(initial.budgetTemplate);
    budget.days[3].rest={min:90,standard:120,max:180,adjustable:true};
    const initialization={expectedRevision:initial.revision,operations:[{type:'budget-template',start,template:budget}]};
    const preview=await parentCall({method:'POST',body:initialization});
    const initialized=await parentCall({method:'PUT',body:{...initialization,proof:preview.proof}});
    assert.equal(initialized.persisted,true);
    assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM usage_plan_weeks_v1').first('n'),2);
    const read=async()=>success();
    const adjust=async ()=>{
      const before=await parentCall();
      const body={expectedRevision:before.revision,operations:[
        {type:'actual-budget',date,category:'rest',patch:{standard:150}},
      ]};
      const preview=await parentCall({method:'POST',body});
      await parentCall({method:'PUT',body:{...body,proof:preview.proof}});
      return read();
    };
    const consume=async ()=>{
      used=8400;
      sequence=2;
      return await read();
    };
    return {
      read,adjust,consume,close:()=>mf.dispose(),
      fixture:{request,parentCall,db,executionPath,date,next,token,cursor,config,
        setClock:value=>{now=Date.parse(value);},
        setUsage:(options)=>{({used=used,compositeUsed=compositeUsed,priorWeekRestSeconds=priorWeekRestSeconds,sequence=sequence,incomplete=incomplete,incompleteWeek=incompleteWeek}=options);}},
    };
  } catch(error) {
    await mf.dispose();
    throw error;
  }
}

export async function exportJointFixtures(output=resolve(root,'output/usage-plan-joint')) {
  const joint=await createJointFixture();
  try {
    const before=await joint.read();
    const after=await joint.adjust();
    const later=await joint.consume();
    assert.equal(before.balance.dayRemainingSeconds,600);
    assert.equal(after.balance.dayRemainingSeconds,2400);
    assert.equal(later.balance.dayRemainingSeconds,600);
    assert.deepEqual([before,after,later].map(plan=>plan.balance.weekUsedRestSeconds),[6600,6600,8400]);
    assert.equal(after.revision,later.revision);
    assert(after.revision>before.revision && after.usageRevision>before.usageRevision && later.usageRevision>after.usageRevision);
    const stored=await joint.fixture.db.prepare('SELECT data_json FROM usage_plan_weeks_v1 WHERE profile_id=? AND week_start=?')
      .bind(child,start).first();
    assert.equal(JSON.parse(stored.data_json).days[3].budgets.rest.standard,150);
    assert.deepEqual(later,await joint.read());
    await mkdir(output,{recursive:true});
    for (const [name,value] of Object.entries({before,after,later}))
      await writeFile(resolve(output,name+'.json'),JSON.stringify(value,null,2)+'\n');
    return {before,after,later};
  } finally { await joint.close(); }
}

if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const {before,after,later}=await exportJointFixtures();
  console.log(JSON.stringify({before:before.balance,after:after.balance,later:later.balance}));
}
