import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const root=process.cwd();
const dependencies=process.env.USAGE_PLAN_DEPS || resolve('node_modules');
const workerDependencies=process.env.USAGE_PLAN_WORKER_DEPS || resolve('app-runtime-management/backend/node_modules');
const require=createRequire(import.meta.url);
const {build}=require(resolve(workerDependencies,'esbuild'));
const {Miniflare,convertV4MiniflareOptions}=require(resolve(workerDependencies,'miniflare'));
const {chromium}=require(resolve(dependencies,'playwright'));

const secret='isolated-usage-plan-fixture-only';
const tokenFor=account=>{
 const data=[{alg:'HS256',typ:'JWT'},{account_id:account}].map(o=>Buffer.from(JSON.stringify(o)).toString('base64url')).join('.');
 return data+'.'+createHmac('sha256',secret).update(data).digest('base64url');
};
const config={
 timeWindows:{studyWindows:[{start:'08:00',end:'12:00'}],restWindows:null,compositeWindows:null},
 timeQuota:{weekly:{restMinutes:600},daily:{friday:{restMinutes:90,compositeMinutes:60}}},
 domainQuotas:{'fixture.invalid':15},restConfig:{weeklyFirstReminderMinutes:540},
};
const clock='2026-12-17T09:00:00+08:00';
let fixtureClock=clock;
const out=resolve('output/playwright/usage-plan');
await mkdir(out,{recursive:true});
const temp=await mkdtemp(resolve(tmpdir(),'guardian-usage-plan-'));
const bundle=resolve(temp,'worker.mjs');
await build({
 stdin:{contents:"export {default} from './workers/src/index.ts'; export {maintainUsagePlanPreview} from './workers/src/routes/usagePlan.ts'; export {adaptPublishedWebPlanFacts,adaptPublishedApplicationPlanFacts} from './workers/src/services/usagePlanEvidenceAdapters.ts'; export {buildAuditDeviceAccountFromSegments} from './extension/core/account-reconciliation-v2.js'; export {recordBudgetRequest} from './workers/src/services/usagePlanLifecycle.mjs';",resolveDir:root,loader:'ts'},
 bundle:true,format:'esm',target:'es2022',outfile:bundle,
 nodePaths:[dependencies,workerDependencies],
 plugins:[{name:'guardian-rpc-test-stub',setup(build){
   build.onResolve({filter:/^cloudflare:workers$/},()=>({path:'cloudflare:workers',namespace:'guardian-test'}));
   build.onLoad({filter:/.*/,namespace:'guardian-test'},()=>({contents:'export class WorkerEntrypoint {}'}));
 }}],
});
const {default:guardian,maintainUsagePlanPreview,adaptPublishedWebPlanFacts,adaptPublishedApplicationPlanFacts,buildAuditDeviceAccountFromSegments,recordBudgetRequest}=await import(pathToFileURL(bundle).href);
const mf=new Miniflare(convertV4MiniflareOptions({workers:[{
 name:'guardian-fixture',modules:true,script:'export default {fetch(){return new Response("fixture")}}',
 compatibilityDate:'2026-05-29',d1Databases:{DB:'guardian-usage-plan'},
}]}));
let server,browser;
const results=[];
try {
 const db=await mf.getD1Database('DB','guardian-fixture');
 const env={DB:db,JWT_SECRET:secret,USAGE_PLAN_PREVIEW_ENABLED:'true',USAGE_PLAN_TARGET_PROFILE_ID:'child'};
 const dispatch=(url,init,enabled=true)=>{
   const original=Date.now;
   Date.now=()=>Date.parse(fixtureClock);
   try {
     return guardian.fetch(new Request(url,init),enabled?env:{...env,USAGE_PLAN_PREVIEW_ENABLED:'false'},{});
   } finally {
     Date.now=original;
   }
 };
 const schema=[
  'CREATE TABLE accounts (id TEXT PRIMARY KEY)',
  'CREATE TABLE profiles (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, config TEXT NOT NULL, version INTEGER NOT NULL)',
  'CREATE TABLE usage_segments_v1 (id TEXT PRIMARY KEY, duration_seconds INTEGER NOT NULL)',
  'CREATE TABLE profile_config_history_v1 (version INTEGER PRIMARY KEY)',
  'CREATE TABLE effective_web_client_v1 (revision INTEGER PRIMARY KEY)',
 ];
 const migration=await readFile('workers/migrations/036_usage_plan_preview_v1.sql','utf8');
 await db.batch([...schema,...migration.split(';').map(s=>s.trim()).filter(Boolean)]
  .map(sql=>db.prepare(sql)));
 await db.batch([
  db.prepare("INSERT INTO accounts VALUES ('parent'),('other')"),
  db.prepare('INSERT INTO profiles VALUES (?,?,?,?)').bind('child','parent',JSON.stringify(config),5),
  db.prepare("INSERT INTO usage_segments_v1 VALUES ('sentinel',1776)"),
  db.prepare('INSERT INTO profile_config_history_v1 VALUES (5)'),
  db.prepare('INSERT INTO effective_web_client_v1 VALUES (83)'),
 ]);
 const path='/profiles/child/usage-plan/v1';
 const auth={Authorization:'Bearer '+tokenFor('parent'),'Content-Type':'application/json'};
 const call=async (method='GET',body,headers=auth)=>{
   const r=await dispatch('http://guardian-fixture.invalid'+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
   return {status:r.status,data:await r.json()};
 };
 const snapshot=async()=>await db.batch([
   db.prepare('SELECT * FROM profiles'),db.prepare('SELECT * FROM usage_segments_v1'),
   db.prepare('SELECT * FROM profile_config_history_v1'),db.prepare('SELECT * FROM effective_web_client_v1'),
 ]).then(res=>res.map(row=>row.results));
 const before=await snapshot();
 assert.equal((await call('GET',undefined,{})).status,401);
 assert.equal((await call('GET',undefined,{Authorization:'Bearer '+tokenFor('other')})).status,404);
 assert.equal((await dispatch('http://fixture.invalid'+path,{headers:auth},false)).status,404);
 const initial=await call();
 assert.equal(initial.status,200,JSON.stringify(initial.data));
 assert.equal(initial.data.revision,0);
 assert.equal(initial.data.legacy[0].difference.study.opened,1200);
 assert.equal(await db.prepare('SELECT count(*) AS n FROM usage_plan_weeks_v1').first('n'),0);
 const ensure={expectedRevision:0,operations:[{type:'ensure'}]};
 const preview=await call('POST',ensure);
 assert.equal(preview.status,200);
 assert.equal(preview.data.canSave,true);
 assert.equal(await db.prepare('SELECT count(*) AS n FROM usage_plan_weeks_v1').first('n'),0);
 const save={...ensure,proof:preview.data.proof};
 const attempts=await Promise.all([call('PUT',save),call('PUT',save)]);
 assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409]);
 assert.equal(await db.prepare('SELECT count(*) AS n FROM usage_plan_weeks_v1').first('n'),2);
 const cur=await call();
 const noop={expectedRevision:cur.data.revision,operations:[{type:'ensure'}]};
 const again=await call('POST',noop);
 assert.equal((await call('PUT',{...noop,proof:again.data.proof})).data.noChange,true);

 const payload={expectedRevision:1,operations:[
   {type:'actual-budget',date:'2026-12-18',category:'rest',patch:{standard:110,max:140}},
   {type:'actual-budget',date:'2026-12-17',category:'rest',patch:{standard:1,min:0,max:140}},
 ]};
 const blocked=await call('POST',{...payload,usage:{days:{'2026-12-17':{rest:0}}}});
 assert.equal(blocked.data.canSave,false);
 assert.equal(blocked.data.blockers[0].code,'OCCUPANCY_UNKNOWN');
 assert.equal((await call('PUT',{...payload,proof:blocked.data.proof})).status,422);
 assert.equal((await call()).data.week.days[4].budgets.rest.standard,90);
 const changed={expectedRevision:1,operations:[
   {type:'actual-budget',date:'2026-12-18',category:'rest',patch:{standard:110,max:140}},
   {type:'actual-week',weekStart:'2026-12-21',weekRest:620},
 ]};
 const proposed=await call('POST',changed);
 assert.equal((await call('PUT',{...changed,proof:'wrong'})).status,409);
 await db.prepare(`CREATE TRIGGER fail_plan_week BEFORE UPDATE ON usage_plan_weeks_v1
  WHEN NEW.week_start='2026-12-21' BEGIN SELECT RAISE(ABORT,'fixture write error'); END`).run();
 assert.equal((await call('PUT',{...changed,proof:proposed.data.proof})).status,503);
 assert.equal((await call()).data.revision,1);
 assert.equal((await call()).data.week.days[4].budgets.rest.standard,90);
 await db.prepare('DROP TRIGGER fail_plan_week').run();
 assert.equal((await call('PUT',{...changed,proof:proposed.data.proof})).status,200);
 const saved=await call();
 assert.equal(saved.data.revision,2);
 assert.equal(saved.data.week.days[4].budgets.rest.standard,110);
 assert.equal(saved.data.weeks[1].weekRest,620);
 assert.deepEqual(await snapshot(),before);
 results.push('Guardian 主路由 + 本地 D1：关闸、跨档案、匿名、预览零写入、并发只提交一次、数据库写失败整批回滚、重复确保、数据隔离');

 const contentTypes={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png'};
 const pages=resolve(root,'pages').replaceAll('\\','/')+'/';
 let forgeUnauthorized=false;
 server=createServer(async (req,res)=>{
  try {
   const url=new URL(req.url,'http://127.0.0.1');
   if (url.pathname===path) {
    if (forgeUnauthorized) {res.writeHead(401,{'Content-Type':'application/json'});res.end('{"code":"UNAUTHORIZED"}');return;}
    const chunks=[];
    for await (const chunk of req) chunks.push(chunk);
    const response=await dispatch('http://guardian-fixture.invalid'+url.pathname+url.search,
     {method:req.method,headers:req.headers,body:/^(GET|HEAD)$/.test(req.method)?undefined:Buffer.concat(chunks)});
    res.writeHead(response.status,Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));return;
   }
   const file=resolve(pages,'.'+(url.pathname==='/'?'/index.html':url.pathname)).replaceAll('\\','/');
   if (!file.startsWith(pages)) {res.writeHead(404);res.end();return;}
   const body=await readFile(file);
   res.writeHead(200,{'Content-Type':contentTypes[extname(file)]||'application/octet-stream'});
   res.end(body);
  } catch {res.writeHead(404);res.end();}
 });
 await new Promise((done,fail)=>server.listen(0,'127.0.0.1',done).once('error',fail));
 const origin='http://127.0.0.1:'+server.address().port;
 browser=await chromium.launch({headless:true});
 const context=await browser.newContext({viewport:{width:1440,height:1080}});
 const page=await context.newPage();
 let offOrigin=0;
 await context.route('**/*',route=>{
  if (route.request().url().startsWith(origin+'/')) return route.continue();
  offOrigin++;
  return route.abort();
 });
 await page.goto(origin+'/?usagePlanPreview=1');
 await page.evaluate(token=>{
  accountToken=token;
  saveLocal('session',{token});
  currentProfileId='child';
  remoteConfig={};
  showScreen('main');
  document.getElementById('page-rules').classList.add('active');
  renderRulesManagementPage();
 },tokenFor('parent'));
 const entry=page.locator('#usage-plan-preview-entry');
 await entry.click();
 const dialog=page.locator('#usage-plan-preview');
 await dialog.getByText('实际周计划',{exact:true}).waitFor();
 await dialog.getByRole('button',{name:'预览旧规则差异'}).click();
 await dialog.getByText('整日关闭兼容开放',{exact:true}).waitFor();
 await dialog.getByText('整日关闭兼容开放',{exact:true}).scrollIntoViewIfNeeded();
 await page.screenshot({path:resolve(out,'01-week-legacy-desktop.png')});
 await dialog.getByRole('button',{name:'例程模板',exact:true}).click();
 await dialog.getByRole('button',{name:'预览例程模板'}).click();
 await dialog.getByText('保存预览',{exact:true}).waitFor();
 await page.screenshot({path:resolve(out,'02-routine-desktop.png')});
 await dialog.getByRole('button',{name:'预算模板',exact:true}).click();
 await dialog.locator('#usage-plan-start').fill('2026-12-21');
 await dialog.getByLabel('本周休息预算').fill('650');
 await dialog.getByRole('button',{name:'预览预算模板'}).click();
 await dialog.getByText('650 分',{exact:true}).waitFor();
 await dialog.getByRole('button',{name:'整体保存预览'}).click();
 await dialog.getByText('隔离周计划已保存',{exact:false}).waitFor();
 assert.equal((await call()).data.weeks[1].weekRest,650);
 assert.equal(await dialog.locator('#usage-plan-start').inputValue(),'2026-12-21');
 assert.equal(await dialog.getByLabel('本周休息预算').inputValue(),'650');
 await page.setViewportSize({width:390,height:844});
 await page.screenshot({path:resolve(out,'03-budget-narrow.png')});
 assert.equal(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
 await dialog.getByRole('button',{name:'关闭',exact:true}).click();

 await entry.click();
 await dialog.getByText('实际周计划',{exact:true}).waitFor();
 const weekPicker=dialog.getByLabel('实际周');
 await weekPicker.selectOption('2026-12-21');
 await dialog.getByRole('heading',{name:'实际预算',exact:true}).waitFor();
 assert.equal(await dialog.getByLabel('本周休息预算').inputValue(),'650');
 await weekPicker.selectOption('2026-12-14');
 const choose=dialog.getByLabel('选择日期');
 const rest=dialog.locator('.plan-subcard').filter({has:page.getByRole('heading',{name:'休息',exact:true})}).last();
 await choose.selectOption('4');
 await rest.getByLabel('标准预算').fill('125');
 await choose.selectOption('5');
 await rest.getByLabel('上限').fill('150');
 await rest.getByLabel('标准预算').fill('130');
 await dialog.getByRole('button',{name:'预览实际预算'}).click();
 const change=dialog.locator('#usage-plan-result');
 await change.getByText(/110 分.*140 分/).waitFor();
 await change.getByText(/130 分.*150 分/).waitFor();
 await change.getByText(/130 分.*150 分/).scrollIntoViewIfNeeded();
 await page.screenshot({path:resolve(out,'04-actual-multi-day-preview.png')});
 await dialog.getByRole('button',{name:'整体保存预览'}).click();
 await dialog.getByText('隔离周计划已保存',{exact:false}).waitFor();
 const persisted=await call();
 assert.deepEqual(persisted.data.week.days.slice(4,6).map(day=>day.budgets.rest.standard),[125,130]);
 await dialog.getByLabel('选择日期').selectOption('4');
 await dialog.getByRole('button',{name:'编辑',exact:true}).click();
 const edit=dialog.locator('.plan-subcard').filter({has:page.getByRole('heading',{name:'编辑尚未发生的部分',exact:true})});
 await edit.getByRole('checkbox',{name:'复合',exact:true}).uncheck();
 await edit.getByRole('checkbox',{name:'休息',exact:true}).uncheck();
 await edit.getByRole('checkbox',{name:'允许自主调整',exact:true}).check();
 await edit.getByRole('button',{name:'预览单次例程'}).click();
 const compatibility=dialog.getByText('复合 23:59–24:00、休息 23:59–24:00',{exact:true});
 await compatibility.scrollIntoViewIfNeeded();
 assert(await dialog.locator('#usage-plan-result').getByText(/均关闭 · 可调整/).isVisible());
 await page.screenshot({path:resolve(out,'05-routine-compatibility-narrow.png')});
 await dialog.getByRole('button',{name:'关闭',exact:true}).click();
 const outboundBefore=offOrigin;
 forgeUnauthorized=true;
 await page.evaluate(()=>window.refreshUsagePlanPreviewEntry());
 await entry.waitFor({state:'hidden'});
 assert.equal(offOrigin,outboundBefore);
 assert.equal(await page.evaluate(()=>loadLocal('session')?.token),tokenFor('parent'));
 await page.reload();
 await entry.waitFor({state:'hidden'});
 const wholeWeek=(await call()).data;
 const allEdits=wholeWeek.weeks[1].days.flatMap((day,i)=>['rest','composite'].map(category=>({
  type:'actual-budget',date:day.date,category,patch:{min:0,max:450,standard:180+i},
 })));
 allEdits.push({type:'actual-week',weekStart:'2026-12-21',weekRest:710});
 assert.equal(allEdits.length,15);
 const allBody={expectedRevision:wholeWeek.revision,operations:allEdits};
 const allPreview=await call('POST',allBody);
 assert.equal(allPreview.data.canSave,true);
 assert.equal((await call('PUT',{...allBody,proof:allPreview.data.proof})).status,200);
 const allSaved=(await call()).data.weeks[1];
 for(const [i,day] of allSaved.days.entries()) {
   assert.equal(day.budgets.composite.standard,180+i);
   assert.equal(day.budgets.rest.standard,180+i);
 }
 assert.equal(allSaved.weekRest,710);
 const rolloverClock=Date.parse('2026-12-21T00:02:00+08:00');
 assert.equal(await maintainUsagePlanPreview({...env,USAGE_PLAN_PREVIEW_ENABLED:'false'},rolloverClock),0);
 assert.equal(await maintainUsagePlanPreview(env,rolloverClock),1);
 assert.equal(await maintainUsagePlanPreview(env,rolloverClock),0);
 const rolling=await db.prepare("SELECT week_start,json_extract(data_json,'$.weekRest') AS rest FROM usage_plan_weeks_v1 ORDER BY week_start").all();
 assert.deepEqual(rolling.results.map(row=>[row.week_start,row.rest]),[['2026-12-14',600],['2026-12-21',710],['2026-12-28',650]]);
 results.push('隔离滚动准备：周一切换生成下周，重跑保留已调周和历史周');
 assert.deepEqual(await snapshot(),before);
 results.push('15 项整周整体保存：周一、周日与其余日期两类预算及周预算均读回');
 results.push('家长主站真实路由预览、模板与多日预算整体保存回读、窄屏、401 隐藏入口与凭据保留。外部网络拦截，401 未发起外部请求');
 // 第三阶段只向内部夹具读取，Guardian 主路由仍使用正式鉴权和 D1 条件写入。
 const endDay='2026-12-21', today='2026-12-22', upcoming='2026-12-28';
 fixtureClock=today+'T00:12:00+08:00';
 const base=Date.parse(endDay+'T00:00:00+08:00');
 const fact=(id,duration,minute,classification,bucket)=>({
   id,date:endDay,timezone:'Asia/Shanghai',dayStartMs:base,dayEndMs:base+86400000-1,
   startMs:base+minute*60000,endMs:base+minute*60000+duration*1000,durationSeconds:duration,domain:id+'.invalid',
   channel:'active',mode:bucket,targetClassificationAtTime:classification,quotaBucketAtTime:bucket,
 });
 const raw=[fact('comp',3600,480,'composite','composite'),fact('oldborrow',1200,550,'pending_composite','rest'),
   fact('entertainment',1800,570,'restricted','rest')];
 const audit=await buildAuditDeviceAccountFromSegments(endDay,raw);
 const webAccount={...audit,manifestId:'web-r80',profileId:'child',deviceId:'web-device',revision:80,
   generatedAt:base+11*3600000,committedAt:base+11*3600000+1000,complete:true,lossCount:0};
 const runtime={complete:true,reasonCodes:[],references:[{manifestId:'app-r1',revision:1,hash:'f'.repeat(64),
   settledThroughMs:base+12*3600000}],
   applicationUsage:{complete:true,nonSpecialTotal:3300,nonSpecialCategories:{composite:2400,restrictedEntertainment:600,other:300},
     specialTotal:780,reasonCodes:[]}};
 let effectiveRevision='effective:40', evidenceAvailable=true, corrected=false;
 const evidenceFor=async request=>{
   const query=new URL(request.url).searchParams;
   assert.equal(request.method,'GET');
   assert.equal(query.get('accountId'),'parent');
   assert.equal(query.get('profileId'),'child');
   assert.equal(query.get('weekStart'),endDay);
   assert.equal(query.get('through'),today);
   if(!evidenceAvailable) return new Response(null,{status:503});
   const scope={accountId:'parent',profileId:'child',date:endDay,effectiveRevision,now:Date.parse(fixtureClock)};
   const correction=corrected?[{segmentId:'oldborrow',profileId:'child',deviceId:'web-device',date:endDay,
     channel:'active',domain:raw[1].domain,startMs:raw[1].startMs,endMs:raw[1].endMs,durationSeconds:1200,
     originalMode:'rest',originalQuotaBucket:'rest',originalTargetClassification:'pending_composite',
     effectiveTargetClassification:'study',effectiveQuotaBucket:'study'}]:[];
   const web=await adaptPublishedWebPlanFacts(scope,{account:webAccount,head:webAccount,raw,corrections:correction,
     effectiveRevision,coverageVerified:true});
   const runtimeScope={accountId:'parent',profileId:'child',date:endDay,scope:'all',authorityVerified:true,effectiveRevision};
   const app=await adaptPublishedApplicationPlanFacts(scope,{...runtimeScope,snapshot:runtime});
   assert(web && app);
   for(const categories of [{study:1},{historicalUnknown:3300}]) {
     const incomplete={...runtime,applicationUsage:{...runtime.applicationUsage,nonSpecialCategories:categories}};
     assert.equal(await adaptPublishedApplicationPlanFacts(scope,{...runtimeScope,snapshot:incomplete}),null);
   }
   const noProofEmpty={complete:true,references:[],applicationUsage:{complete:true,nonSpecialTotal:0,nonSpecialCategories:{},specialTotal:0}};
   assert.equal(await adaptPublishedApplicationPlanFacts(scope,{...runtimeScope,snapshot:noProofEmpty}),null);
   assert.equal(await adaptPublishedWebPlanFacts(scope,{account:webAccount,head:{...webAccount,revision:81},raw,corrections:[],
     effectiveRevision,coverageVerified:true}),null);
   return Response.json({...scope,weekStart:endDay,through:today,days:[
     {date:endDay,coverageComplete:true,expected:[web,app],manifests:[web,app,web]},
     {date:today,coverageComplete:true,emptyKinds:['web','application'],expected:[],manifests:[]},
   ]});
 };
 const phase2=(await call()).data;
 const ending={expectedRevision:phase2.revision,operations:[{type:'day-end',date:endDay}]};
 assert.equal((await call('POST',ending)).status,404);
 const ready=structuredClone(phase2.week);
 ready.days[0].budgets.composite.standard=60;
 ready.days.slice(1).forEach((d,i)=>{
   d.budgets.rest={min:0,standard:i<2?90:30,max:i<2?105:30,adjustable:i<2};
 });
 for(const [id,minutes] of [['askFull',20],['askPart',30],['askNo',15]])
   recordBudgetRequest(ready,{id,minutes},{week:endDay});
 await db.prepare('UPDATE usage_plan_weeks_v1 SET data_json=? WHERE profile_id=? AND week_start=?')
   .bind(JSON.stringify(ready),'child',endDay).run();
 env.USAGE_PLAN_BUDGET_PREVIEW_ENABLED='true';
 env.USAGE_PLAN_EVIDENCE={fetch:evidenceFor};
 const readable=(await call()).data;
 assert.equal(readable.occupancy.days[endDay].restSeconds,6000);
 assert.equal(readable.occupancy.days[endDay].legacyBorrowSeconds,1200);
 assert.equal(readable.occupancyByWeek[upcoming].status,'future');
 assert.equal(readable.occupancyByWeek[upcoming].weekUsedSeconds,null);
 evidenceAvailable=false;
 const deferred=await call('POST',{...ending,usage:{days:{[endDay]:0}}});
 assert.equal(deferred.data.blockers[0].code,'DAY_END_EVIDENCE_PENDING');
 assert.equal((await call('PUT',{...ending,proof:deferred.data.proof})).status,422);
 evidenceAvailable=true;
 const previewEnd=await call('POST',ending);
 assert.equal(previewEnd.data.notifications[0].distributedSeconds,1800);
 effectiveRevision='effective:41';
 assert.equal((await call('PUT',{...ending,proof:previewEnd.data.proof})).status,409);
 const latestEnd=await call('POST',ending);
 const endCommits=await Promise.all([call('PUT',{...ending,proof:latestEnd.data.proof}),call('PUT',{...ending,proof:latestEnd.data.proof})]);
 assert.deepEqual(endCommits.map(r=>r.status).sort(),[200,409]);
 let adopted=(await call()).data;
 assert.equal(adopted.week.dayEnds[endDay].distributedSeconds,1800);
 assert.deepEqual(adopted.week.days.slice(1,3).map(d=>d.budgets.rest.standard),[105,105]);
 corrected=true;
 effectiveRevision='effective:42';
 const afterLate=(await call()).data;
 assert.equal(afterLate.occupancy.days[endDay].restSeconds,4800);
 assert.deepEqual(afterLate.week,adopted.week);
 const repeat={...ending,expectedRevision:afterLate.revision};
 const repeatResult=await call('POST',repeat);
 assert.equal(repeatResult.data.notifications[0].replayed,true);
 assert.equal((await call('PUT',{...repeat,proof:repeatResult.data.proof})).data.noChange,true);
 const noSubmit={expectedRevision:afterLate.revision,operations:[{type:'record-next-week-request',id:'forged',minutes:50}]};
 assert.equal((await call('POST',noSubmit)).status,422);
 const decision={expectedRevision:afterLate.revision,operations:[
   {type:'decide-next-week-request',id:'askFull',decision:'approve'},
   {type:'decide-next-week-request',id:'askPart',decision:'partial',minutes:10},
   {type:'decide-next-week-request',id:'askNo',decision:'reject'},
 ]};
 const decisionPreview=await call('POST',decision);
 assert.equal(decisionPreview.data.canSave,true);
 const signedDecision={...decision,proof:decisionPreview.data.proof};
 const approvalResults=await Promise.all([call('PUT',signedDecision),call('PUT',signedDecision)]);
 assert.deepEqual(approvalResults.map(r=>r.status).sort(),[200,409]);
 adopted=(await call()).data;
 assert.equal(adopted.weeks[1].weekRest,680);
 assert.equal(adopted.templates.budgets.at(-1).value.weekRest,650);
 const sameDecision={...decision,expectedRevision:adopted.revision};
 const samePreview=await call('POST',sameDecision);
 assert.equal((await call('PUT',{...sameDecision,proof:samePreview.data.proof})).data.noChange,true);
 const badDecision={expectedRevision:adopted.revision,operations:[{type:'decide-next-week-request',id:'askNo',decision:'approve'}]};
 assert.equal((await call('POST',badDecision)).data.code,'NEXT_WEEK_DECISION_CONFLICT');
 assert.deepEqual(await snapshot(),before);

 forgeUnauthorized=false;
 await page.setViewportSize({width:1440,height:1050});
 await page.evaluate(token=>{
  accountToken=token;saveLocal('session',{token});currentProfileId='child';remoteConfig={};
  showScreen('main');document.getElementById('page-rules').classList.add('active');renderRulesManagementPage();
 },tokenFor('parent'));
 await entry.click();
 await dialog.getByRole('heading',{name:'云端预算占用'}).waitFor();
 await dialog.getByLabel('实际周').selectOption(upcoming);
 await dialog.getByText('本周尚未开始，周用量和余额待确认。').waitFor();
 await dialog.getByLabel('实际周').selectOption(endDay);
 const occupancyPanel=dialog.locator('.plan-subcard').filter({has:page.getByRole('heading',{name:'云端预算占用'})}).first();
 await occupancyPanel.getByText('80 分',{exact:true}).first().waitFor();
 await occupancyPanel.scrollIntoViewIfNeeded();
 await page.screenshot({path:resolve(out,'06-budget-occupancy-desktop.png')});
 await dialog.getByRole('button',{name:'关闭',exact:true}).click();
 fixtureClock=upcoming+'T00:12:00+08:00';
 env.USAGE_PLAN_EVIDENCE=undefined;
 const newWeek=(await call()).data;
 assert.equal(newWeek.week.weekRest,680);
 assert.equal((await call('POST',{...ending,expectedRevision:newWeek.revision})).data.code,'DAY_END_OUTSIDE_CURRENT_WEEK');
 assert.equal((await call('POST',{...decision,expectedRevision:newWeek.revision})).data.code,'NEXT_WEEK_REQUEST_NOT_CURRENT');

 results.push('第三阶段：真实网页审计及应用并集函数、缺证拒写、证据换版 409、日终与审批并发各一次、迟到只更新占用、跨周保护');
 results.push('第三阶段页面：未来周尚未开始，切回本周读取 80 分钟确认占用；桌面截图');
 await writeFile(resolve(out,'evidence.json'),JSON.stringify({clock,results,revision:(await call()).data.revision},null,2));
 console.log(results.join('\n'));
 console.log(out);
} finally {
 await browser?.close();
 if (server) await new Promise(done=>server.close(done));
 await mf.dispose();
}
