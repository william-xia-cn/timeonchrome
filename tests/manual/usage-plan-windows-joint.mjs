// SPEC-001。仅本机的隔离联合验证。独立 Chrome 档案、两个随机身份、同一 Guardian 测试 D1。
// 以回环和子进程标准输入代替正式 Native Messaging，不注册系统宿主。
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { mkdir, readFile, writeFile, appendFile, mkdtemp, cp } from 'node:fs/promises';
import { createJointFixture } from './usage-plan-execution-fixture.mjs';

const { chromium } = createRequire(import.meta.url)(resolve(process.env.USAGE_PLAN_DEPS || 'node_modules', 'playwright'));
const out = resolve('output/usage-plan-joint');
const candidate = resolve(process.env.PLAN_UNPACKED || 'output/usage-plan-extension/package-extension');
assert.ok(process.env.PLAN_WINDOWS_PROBE,'PLAN_WINDOWS_PROBE must point to the isolated Probe DLL');
const probe = resolve(process.env.PLAN_WINDOWS_PROBE);
const manifest = JSON.parse(await readFile(resolve(candidate, 'manifest.json'), 'utf8'));
assert.equal(manifest.version, '1.7.70');
assert.ok(!manifest.key, 'isolated development ID required');
assert.equal(manifest.background.service_worker,'isolated-worker.mjs');
assert.ok(!manifest.permissions.includes('nativeMessaging'));
assert.deepEqual(manifest.host_permissions,['http://127.0.0.1/*']);
const scratch=await mkdtemp(resolve(tmpdir(),'usage-plan-joint-'));
const extension=resolve(scratch,'candidate');
await cp(candidate,extension,{recursive:true});
// 在临时副本引入只读对照入口，全部数据都在新建的隔离 Chrome 档案中。
await writeFile(resolve(extension,'joint-audit.mjs'),`import {buildUsageSegmentsUploadPayload} from './core/usage-segments.js';
import {buildAuditDeviceAccountFromSegments} from './core/account-reconciliation-v2.js';
globalThis.auditSample=async function(init=false) {
  const date='2026-12-17',base=Date.parse(date+'T00:00:00+08:00');
  if(init) {
    const fact=(id,start,seconds,category,bucket)=>({
      id,date,timezone:'Asia/Shanghai',dayStartMs:base,dayEndMs:base+86400000-1,
      startMs:base+start*60000,endMs:base+start*60000+seconds*1000,durationSeconds:seconds,
      domain:id+'.invalid',channel:'active',mode:bucket,targetClassificationAtTime:category,quotaBucketAtTime:bucket,
    });
    const raw=[fact('composite',360,3600,'composite','composite'),fact('borrow',430,1200,'pending_composite','rest'),
      fact('rest',450,1800,'restricted','rest')];
    await chrome.storage.local.set({usage_segments_v1:Object.fromEntries(raw.map(s=>[s.id,s]))});
  }
  const store=await chrome.storage.local.get(['usage_segments_v1','usage_segments_index_v1','device_account_v2_state']);
  const data=store.usage_segments_v1;
  return {store,upload:await buildUsageSegmentsUploadPayload(Object.keys(data)),
    account:await buildAuditDeviceAccountFromSegments(date,Object.values(data))};
};`);
await appendFile(resolve(extension,manifest.background.service_worker),"\nimport './joint-audit.mjs';\n");
const secret = () => randomBytes(32).toString('hex');
const browserKey = secret(), nativeKey = secret();
const samples = [], requests = [];
const expectedScope = { childId: 'child', bindingId: 'binding-1', policyVersion: 1 };
const at = Date.parse('2026-12-17T09:00:00+08:00');
const guardian = await createJointFixture();
let chrome, child, lines, fault, issued, trigger, offline=false;
const server = createServer(async (req,res) => {
  const finish = (status,data) => {
    res.writeHead(status, {'Content-Type':'application/json','Cache-Control':'no-store'});
    res.end(JSON.stringify(data));
  };
  try {
    const auth = req.headers.authorization;
    const native = auth === 'Bearer '+nativeKey;
    if (!native && auth !== 'Bearer '+browserKey) return finish(401,{});
    if (!native && req.method==='POST' && req.url==='/refresh') {
      if (!trigger || req.headers['transfer-encoding'] || Number(req.headers['content-length']||0)!==0) return finish(400,{});
      const notify=trigger;
      trigger=null;
      await notify();
      return finish(202,{});
    }
    if(offline) return finish(503,{});
    if (req.url !== '/plan' || !(req.method === 'GET' || (!native && req.method === 'POST'))) return finish(403,{});
    const adjust = req.method === 'POST';
    let body;
    if (adjust) {
      let raw='';
      for await (const part of req) { raw+=part; if(raw.length>4096) return finish(413,{}); }
      body=JSON.parse(raw);
    }
    const {status,data:result}=await guardian.fixture.request({method:req.method,body});
    if (status!==200) return finish(status,result);
    requests.push({consumer:native?'windows':'chrome',method:req.method,digest:result.digest});
    if (!native) issued=result;
    finish(200,result);
  } catch (e) {
    fault=e;
    finish(500,{});
  }
});
try {
  await mkdir(out,{recursive:true});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const url='http://127.0.0.1:'+server.address().port+'/plan';
  assert.equal((await fetch(url)).status,401);
  assert.equal((await fetch(url,{method:'POST',headers:{Authorization:'Bearer '+nativeKey}})).status,403);

  const launch=async()=>{
    chrome = await chromium.launchPersistentContext(resolve(scratch,'profile'),{
      channel:'chrome', headless:true, ignoreDefaultArgs:['--disable-extensions'],
      args:['--enable-unsafe-extension-debugging','--proxy-server=http://127.0.0.1:9',
        '--disable-background-networking','--disable-sync','--no-first-run'],
    });
    const cdp=await chrome.browser().newBrowserCDPSession();
    const existing=(await cdp.send('Extensions.getExtensions')).extensions.find(e=>e.name===manifest.name&&e.version===manifest.version);
    const {id}=existing?.enabled ? existing : await cdp.send('Extensions.loadUnpacked',{path:extension});
    assert.notEqual(id,'jdcancbiocacabbjdkngadmjpjmkdnih');
    const loaded=(await cdp.send('Extensions.getExtensions')).extensions.find(e=>e.id===id);
    assert.equal(loaded?.enabled,true);
    assert.equal(loaded.version,'1.7.70');
    const own=w=>w.url().startsWith('chrome-extension://'+id+'/');
    const worker=chrome.serviceWorkers().find(own) || await chrome.waitForEvent('serviceworker',{predicate:own,timeout:12000});
    await worker.evaluate(async scope=>{
      for (let i=0;i<100 && !globalThis.__usagePlanJoint;i++) await new Promise(r=>setTimeout(r,50));
      globalThis.__usagePlanJoint.setScope(scope);
    }, expectedScope);

    return {worker,loaded};
  };
  const {worker,loaded}=await launch();
  const baseline=await worker.evaluate(()=>globalThis.auditSample(true));
  assert.equal(baseline.account.rawFactCount,3);
  assert.equal(baseline.account.totalSeconds,6600);
  assert.equal(baseline.upload.segments.length,3);
  const original=await guardian.fixture.db.prepare('SELECT * FROM profiles').all();
  function startProbe() {
    child=spawn('dotnet',[probe,url],{windowsHide:true,stdio:['pipe','pipe','inherit'],
      env:{...process.env,TOC_USAGE_PLAN_TEST_TOKEN:nativeKey,TOC_USAGE_PLAN_TEST_CACHE:resolve(scratch,'plan-cache.json')}});
    lines=createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]();
  }
  startProbe();
  const send=async command=>{
    const count=requests.length;
    child.stdin.write((typeof command==='string'?command:JSON.stringify(command))+'\n');
    let timer;
    try {
      const line=await Promise.race([lines.next(),new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(new Error('Windows probe timeout')),15000);
      })]);
      if(fault) throw fault;
      assert.ok(!line.done,'Windows probe stopped');
      const response=JSON.parse(line.value);
      assert.deepEqual(requests.slice(count),command==='refresh'&&!offline?[{consumer:'windows',method:'GET',digest:issued.digest}]:[]);
      return response;
    } finally {clearTimeout(timer);}
  };

  for (const [i,phase] of ['before','after','later'].entries()) {
    if (phase==='later') await guardian.consume();
    const method=phase==='after'?'POST':'GET';
    const started=performance.now();
    let signalled;
    if(i===1) trigger=async()=>{signalled=await send('refresh');};
    const web=await worker.evaluate(async ({url,key,method,at})=>{
      const start=performance.now();
      const plan=globalThis.__usagePlanJoint;
      const body=method==='POST'?JSON.stringify({expected:globalThis.previousCursor,
        intent:{kind:'budget',date:'2026-12-17',category:'rest',standardSeconds:9000,link:false}}):undefined;
      const response=await fetch(url,{method,body,headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
        redirect:'error',cache:'no-store'});
      if (!response.ok) throw Error('plan '+response.status);
      const payload=await response.json();
      const status=await plan.adopt(payload);
      const webMs=performance.now()-start;
      if(status==='adopted' && method==='POST') {
        const notice=await fetch(new URL('/refresh',url),{method:'POST',headers:{Authorization:'Bearer '+key}});
        if(notice.status!==202) throw Error('refresh notification');
      }
      const replay=await plan.adopt(payload);
      const {childId,bindingId,policyVersion,revision,usageRevision,digest}=payload;
      globalThis.previousCursor={childId,bindingId,policyVersion,revision,usageRevision,digest};
      const inspect=(nature,extra={})=>plan.inspect(at,{nature,...extra},{key:'fixture.invalid',confirmed:true,seconds:300});
      return {status,replay,webMs,digest:payload.digest,composite:inspect('composite'),rest:inspect('rest').decision,
        forced:inspect('rest',{allowWindowConfirmation:true}).decision,
        blocked:inspect('composite',{blockedReasons:['objectLimit']}).decision,
        open:plan.inspect(at+5*3600000,{nature:'rest'}).decision};
    },{url,key:browserKey,method,at});
    if (fault) throw fault;
    const webMs=Math.round(web.webMs);
    assert.equal(web.status,'adopted');
    assert.equal(web.replay,'unchanged');
    assert.equal(web.digest,issued.digest);
    assert.equal(web.composite.adoptionCount,i+1);
    assert.deepEqual(web.composite.selection.balance,issued.balance);
    assert.deepEqual(web.composite.selection.plan,issued.days[3]);
    assert.equal(web.composite.decision.action,'allow');
    assert.equal(web.rest.action,'block');
    assert.equal(web.forced.action,'confirm');
    assert.equal(web.blocked.action,'block');
    assert.equal(web.open.action,'allow');
    assert.deepEqual(web.composite.lowestBalance,{kind:'object',objectKey:'fixture.invalid',seconds:300});
    assert.equal(issued.balance.dayRemainingSeconds,[600,2400,600][i]);
    assert.equal(issued.balance.usedRestSeconds,[6600,6600,8400][i]);
    assert.equal(issued.days[3].restSeconds,[7200,9000,9000][i]);
    // 刷新信号中没有计划、身份或令牌。Windows 自行认证取得已保存版本。
    const first=i===1?signalled:await send('refresh');
    assert.ok(first);
    const roundMs=Math.round(performance.now()-started);
    const repeat=await send('refresh');
    const browserNotice=await worker.evaluate(async at=>{
      const api=globalThis.__usagePlanJoint;
      api.setNativeOwner(true);
      return api.present(at);
    },at+5*3600000);
    assert.deepEqual(browserNotice,{delivered:false,notifications:0});
    const routes=await worker.evaluate(async at=>{
      const api=globalThis.__usagePlanJoint;
      const checks=[];
      for(const shared of [false,true]) {
        const config={enabled:true,mode:'study',
          customRestrictedEntertainmentList:['fixture-rest.test'],restrictedEntertainmentList:['fixture-rest.test'],
          customCompositeList:['fixture-composite.test'],compositeList:['fixture-composite.test'],
          customBlockedSites:['fixture-blocked.test'],unsafeList:['fixture-blocked.test'],
          autonomyConfig:{restrictedEntryConfirmationRequired:false,timeWindowAdvisoryEnabled:shared}};
        const verified=shared?await api.prepareShared(config):await api.prepare({config,shared});
        const composite=await api.observe('https://fixture-composite.test/',at);
        const closed=await api.recheckPending('rest','https://fixture-rest.test/',at);
        const open=await api.recheckPending('rest','https://fixture-rest.test/',at+5*3600000);
        const blocked=await api.observe('https://fixture-blocked.test/',at+5*3600000);
        checks.push({shared,verified,composite,closed,open,blocked});
      }
      return checks;
    },at);
    for(const r of routes) {
      if (r.shared) {
        assert.ok(r.verified?.ok && r.verified?.verifiedProjection,JSON.stringify(r.verified));
        assert.equal(r.verified.projectedRestSeconds,300);
        assert.equal(r.composite.planExecution?.sharedVerified,true);
      }
      assert.equal(r.composite.planExecution?.sharedRuntime,r.shared,JSON.stringify(r));
      assert.equal(r.composite.planExecution.action,'allow');
      assert.notEqual(r.composite.modeChange?.toMode,'rest');
      assert.equal(r.closed.decision.planExecution?.action,r.shared?'confirm':'block',JSON.stringify(r));
      assert.deepEqual(r.closed.decision.planExecution.reasons,['timeWindow']);
      assert.equal(r.open.decision.planExecution.action,'allow');
      assert.deepEqual(r.open.withdrawn,r.shared?['timeWindow']:[]);
      assert.equal(r.blocked.reason,'unsafe');
    }
    assert.deepEqual(await worker.evaluate(()=>globalThis.auditSample()),baseline);
    assert.equal(first.status,'adopted');
    assert.equal(repeat.status,'unchanged');
    assert.equal(first.digest,issued.digest);
    assert.deepEqual(first.balance,issued.balance);
    assert.deepEqual(first.plan,issued.days[3]);
    assert.equal(first.access.action,web.composite.decision.action);
    const observe=(nature,hour,options={})=>send({command:'observe',nature,
      at:'2026-12-17T'+hour+':00:00+08:00',...options});
    assert.equal((await observe('rest','09')).access.action,web.rest.action);
    assert.equal((await observe('rest','09',{allowWindowConfirmation:true})).access.action,web.forced.action);
    const playing=await observe('rest','14');
    assert.equal(playing.access.action,web.open.action);
    assert.ok(playing.withdrawn);
    assert.equal(playing.consumptionReminder?.seconds,[5400,undefined,7200][i]);
    assert.equal(playing.balanceReminder?.seconds,[600,undefined,600][i]);
    const ack=async reminder=>{
      const receipt={command:'ack',id:reminder.id};
      assert.equal((await send(receipt)).status,'accepted');
      assert.equal((await send(receipt)).status,'rejected');
    };
    if (playing.consumptionReminder) await ack(playing.consumptionReminder);
    if (playing.balanceReminder) await ack(playing.balanceReminder);
    const switched=await worker.evaluate(async ({at,acknowledged})=>{
      const api=globalThis.__usagePlanJoint;
      if(acknowledged && !await api.acknowledgeNativeBalance(at)) throw Error('owner receipt rejected');
      api.setNativeOwner(false);
      const web=await api.present(at);
      api.setNativeOwner(true);
      return web;
    },{at:at+5*3600000,acknowledged:!!playing.balanceReminder});
    assert.deepEqual(switched,{delivered:false,notifications:0});
    const object=await observe('rest','14',{target:'fixture.invalid',objectRemainingSeconds:300});
    assert.deepEqual(object.lowestBalance,web.composite.lowestBalance);
    if (!i) await ack(object.balanceReminder);
    else assert.equal(object.balanceReminder,null);
    assert.equal((await observe('rest','14',{objectRemainingSeconds:0})).access.action,web.blocked.action);
    await observe('composite','09');
    const revisited=await observe('rest','14');
    assert.equal(revisited.consumptionReminder,null);
    assert.equal(revisited.balanceReminder,null);
    await observe('composite','09');
    samples.push({phase,method,webMs,roundMs,browserDuringNative:browserNotice.delivered,browserAfterAck:switched.delivered,
      routes:routes.map(r=>[r.shared,r.composite.planExecution.action,r.closed.decision.planExecution.action,r.open.decision.planExecution.action,r.blocked.reason]),
      digest:issued.digest,revision:issued.revision,usageRevision:issued.usageRevision,
      balance:issued.balance,chrome:web.status,chromeReplay:web.replay,windows:first.status,windowsReplay:repeat.status,
      consumption:playing.consumptionReminder?.seconds??null,balanceNotice:playing.balanceReminder?.seconds??null,
      objectNotice:object.balanceReminder?.objectKey??null,revisitRepeated:false});
  }
  assert.ok(samples[1].revision>samples[0].revision);
  assert.equal(samples[1].revision,samples[2].revision);
  assert.ok(samples[2].usageRevision>samples[1].usageRevision);
  // 从真实 Guardian D1 写入例程授权；孩子只提交意图，旧窗口计划只在收到有效答复后撤销。
  const {parentCall,setUsage}=guardian.fixture;
  async function changeParent(op) {
    const current=await parentCall();
    const body={expectedRevision:current.revision,operations:[op(current)]};
    const preview=await parentCall({method:'POST',body});
    return parentCall({method:'PUT',body:{...body,proof:preview.proof}});
  }
  const runtimeChecks=[];
  async function syncCase(label, intent, time, nature, expected, forced=true) {
    let signalled;
    if (intent) trigger=async()=>{signalled=await send('refresh');};
    const result=await worker.evaluate(async ({url,key,intent,at,nature,forced})=>{
      const api=globalThis.__usagePlanJoint;
      const method=intent?'POST':'GET';
      const response=await fetch(url,{method,headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
        body:intent?JSON.stringify({expected:globalThis.previousCursor,intent}):undefined});
      const payload=await response.json();
      if(!response.ok) throw Error(JSON.stringify(payload));
      const status=await api.adopt(payload);
      if(intent && status==='adopted'){
        const refreshed=await fetch(new URL('/refresh',url),{method:'POST',headers:{Authorization:'Bearer '+key}});
        if(refreshed.status!==202) throw Error('routine refresh notification');
      }
      const {childId,bindingId,policyVersion,revision,usageRevision,digest}=payload;
      globalThis.previousCursor={childId,bindingId,policyVersion,revision,usageRevision,digest};
      const config={enabled:true,mode:'study',customRestrictedEntertainmentList:['fixture-rest.test'],
        customCompositeList:['fixture-composite.test'],autonomyConfig:{restrictedEntryConfirmationRequired:false,
          quotaOverrunConfirmationRequired:forced,timeWindowAdvisoryEnabled:forced},
        forcedUsePolicyV1:{schemaVersion:1,enabled:forced,reminderIntervalMinutes:30,advisoryWindowDailyMaxMinutes:null,
          quotaOverrunMinutes:{dailyStudy:null,dailyComposite:null,dailyRest:15,dailyOnline:null,weeklyRest:10,domain:null}}};
      const target='https://fixture-'+nature+'.test/';
      await api.prepare({config,shared:false});
      const regular=await api.observe(target,at);
      const shared=await api.prepareShared(config);
      const check=await api.recheckPending(nature,target,at);
      return {status,regular,shared,check,digest};
    },{url,key:browserKey,intent,at:Date.parse(time),nature,forced});
    assert.ok(result.shared.ok && result.shared.verifiedProjection,JSON.stringify(result.shared));
    assert.equal(result.check.decision.planExecution?.sharedVerified,true,JSON.stringify(result.check));
    assert.equal(result.regular.planExecution?.action,expected,label+' '+JSON.stringify(result));
    assert.equal(result.check.decision.planExecution.action,expected,label);
    const native=intent?signalled:await send('refresh');
    assert.equal(native.digest,result.digest);
    const evaluated=await send({command:'observe',at:time,nature,allowWindowConfirmation:forced,allowQuotaConfirmation:forced,
      dailyRestOverrunMinutes:15,weeklyRestOverrunMinutes:10});
    assert.deepEqual(evaluated.balance,issued.balance.confirmed?issued.balance:null);
    assert.equal(evaluated.access.action,expected,label+' '+JSON.stringify(evaluated.access));
    assert.equal(evaluated.effect,'none');
    runtimeChecks.push({label,status:result.status,action:expected,reasons:result.regular.planExecution.reasons,
      withdrawn:result.check.withdrawn,weekState:evaluated.access.weeklyBalanceState});
  }
  const date='2026-12-17', morning=date+'T10:05:00+08:00', afternoon=date+'T15:00:00+08:00';
  await changeParent(({routineTemplate:template})=>{
    const day=template.days[3];
    day.allow=[{start:600,end:660,open:['rest']}];
    day.maxAdded=30;
    for(const row of day.routines) if(row.start<660 && row.end>600) row.adjustable=true;
    return {type:'routine-template',start:date,template};
  });
  await syncCase('before-insert',null,morning,'rest','confirm');
  const routine={id:'pause',name:'休息',color:'#427d75',icon:'R',start:600,end:630,open:['rest']};
  await syncCase('insert',{kind:'insert-routine',date,routine},morning,'rest','allow');
  assert.deepEqual(runtimeChecks.at(-1).withdrawn,['timeWindow']);
  assert.deepEqual(issued.days[3].composite,[[480,600],[630,720]]);
  await syncCase('restore',{kind:'cancel-routine',date,id:routine.id},morning,'rest','confirm');
  assert.deepEqual(issued.days[3].composite,[[480,720]]);
  setUsage({sequence:3,compositeUsed:5400,used:6600});
  await syncCase('borrow',null,morning,'composite','allow',false);
  assert.equal(issued.balance.usedRestSeconds,8400);
  assert.equal(issued.balance.compositeRemainingSeconds,0);
  await syncCase('no-entertainment',null,morning,'rest','block',false);
  setUsage({sequence:4,compositeUsed:5400,used:7200,incompleteWeek:true});
  await syncCase('missing-week-preserves-day',null,morning,'composite','block',false);
  assert.equal(runtimeChecks.at(-1).weekState,'unknown');
  setUsage({sequence:5,incompleteWeek:false,compositeUsed:1800,used:9000});
  await syncCase('buffer-available',null,morning,'composite','allow',false);
  await syncCase('two-reasons',null,morning,'rest','confirm');
  assert.deepEqual(runtimeChecks.at(-1).reasons,['timeWindow','dailyRest']);
  await syncCase('day-limit',null,afternoon,'rest','confirm');
  assert.deepEqual(runtimeChecks.at(-1).withdrawn,['timeWindow']);
  setUsage({sequence:6,used:9900});
  await syncCase('day-final',null,afternoon,'rest','block');
  setUsage({sequence:7,used:8400,priorWeekRestSeconds:27600});
  await syncCase('week-limit',null,afternoon,'rest','confirm');
  setUsage({sequence:8,used:8400,priorWeekRestSeconds:28200});
  await syncCase('week-final',null,afternoon,'rest','block');
  assert.equal(issued.balance.weekUsedRestSeconds,36600);
  assert.deepEqual(await worker.evaluate(()=>globalThis.auditSample()),baseline);

  // 断开回环，关闭浏览器和探针进程，使用各自的隔离缓存重新选择实际周和默认模板。
  offline=true;
  child.stdin.end('quit\n');
  await once(child,'exit');
  await chrome.close();
  const resumed=(await launch()).worker;
  assert.equal(await resumed.evaluate(()=>globalThis.__usagePlanJoint.restore()),'adopted');
  startProbe();
  const cached=await send('refresh');
  assert.equal(cached.status,'unavailable');
  assert.equal(cached.digest,issued.digest);
  const dates=[];
  for(const [time,index] of [['2026-12-17T23:59:59+08:00',3],['2026-12-18T00:00:00+08:00',4],
    ['2026-12-21T00:00:00+08:00',7],['2026-12-28T00:00:00+08:00',14],['2026-12-31T09:00:00+08:00',17]]) {
    const current=await resumed.evaluate(ms=>globalThis.__usagePlanJoint.inspect(ms,{nature:'rest'}).selection,Date.parse(time));
    const windows=await send({command:'observe',at:time,nature:'rest'});
    assert.equal(current.date,time.slice(0,10));
    assert.equal(windows.date,current.date);
    assert.equal(current.fallback,index>=14);
    assert.equal(windows.fallback,current.fallback);
    assert.deepEqual(current.plan,index>=14?issued.fallback[index%7]:issued.days[index]);
    assert.deepEqual(windows.plan,current.plan);
    assert.deepEqual(current.balance,index===3?issued.balance:null);
    assert.deepEqual(windows.balance,current.balance);
    dates.push({date:current.date,fallback:current.fallback,hasBalance:!!current.balance});
  }
  offline=false;
  const redelivery=await resumed.evaluate(async ({url,key})=>{
    const response=await fetch(url,{headers:{Authorization:'Bearer '+key}});
    return globalThis.__usagePlanJoint.adopt(await response.json());
  },{url,key:browserKey});
  assert.equal(redelivery,'unchanged');
  assert.equal((await send('refresh')).status,'unchanged');
  const other={...expectedScope,bindingId:'binding-2'};
  assert.equal(await resumed.evaluate(({other,at})=>{
    const api=globalThis.__usagePlanJoint;
    api.setScope(other);
    return api.inspect(at,{nature:'rest'}).selection;
  },{other,at}),null);
  assert.equal((await send({command:'bind',...other})).digest,null);
  assert.deepEqual(await resumed.evaluate(()=>globalThis.auditSample()),baseline);
  assert.deepEqual((await guardian.fixture.db.prepare('SELECT * FROM profiles').all()).results, original.results);
  const audit={count:baseline.account.rawFactCount,seconds:baseline.account.totalSeconds,
    raw:baseline.account.rawFactHash,stats:baseline.account.statsHash,
    payload:createHash('sha256').update(JSON.stringify(baseline.upload)).digest('hex')};
  const hashes={};
  for(const file of ['manifest.json','usage-plan-execution.mjs','worker-fixture.mjs','product/mode-service.js',
    'plan-mode-adapter.mjs','shared-plan-fixture.mjs','core/usage-segments.js','infra/cloud-sync.js']) {
    hashes[file]=createHash('sha256').update(await readFile(resolve(extension,file))).digest('hex');
  }
  const evidence={audit,dates,runtimeChecks,redelivery,hashes,browser:chrome.browser().version(),extension:loaded.version,
    probeSha256:createHash('sha256').update(await readFile(probe)).digest('hex'),
    transport:'isolated loopback / stdio refresh',samples,requests};
  await writeFile(resolve(out,'joint-evidence.json'),JSON.stringify(evidence,null,2)+'\n');
  console.log(JSON.stringify({...evidence,hashes:undefined,samples:samples.map(s=>[s.phase,s.balance.dayRemainingSeconds,s.chrome,s.windows]),requests:requests.length}));
} finally {
  child?.stdin.end();
  if (child && child.exitCode===null) {
    const kill=setTimeout(()=>child.kill(),3000);
    try {await once(child,'exit');} finally {clearTimeout(kill);}
  }
  await chrome?.close();
  server.close();
  server.closeAllConnections();
  await guardian.close();
}
