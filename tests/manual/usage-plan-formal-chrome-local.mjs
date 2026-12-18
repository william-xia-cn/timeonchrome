import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createHttpServer } from 'node:http';
import { connect } from 'node:net';
import { createRequire } from 'node:module';
import { appendFile, cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { testPublishedEvidence } from './usage-plan-published-evidence-local.mjs';
import { createCandidateIdentity, reportCandidateActivity, startNativeCandidate } from './usage-plan-windows-candidate-fixture.mjs';
const windowsCandidate=process.argv.includes('--windows-candidate')?await createCandidateIdentity():null;
if(windowsCandidate) process.env.USAGE_PLAN_FIXTURE_LOCAL_USER_ID=windowsCandidate.localUserId;

const host = 'guardian-api.william-xia-cn.workers.dev';
const execution = '/device/usage-plan-execution/v1';
assert.ok(process.env.PLAN_UNPACKED,'PLAN_UNPACKED must point to the isolated 1.7.70 candidate');
const candidate = resolve(process.env.PLAN_UNPACKED);
const openssl = process.env.USAGE_PLAN_OPENSSL || 'C:/Program Files/Git/usr/bin/openssl.exe';
const { chromium } = createRequire(import.meta.url)(resolve(process.env.USAGE_PLAN_DEPS || 'node_modules', 'playwright'));
const listen = server => new Promise((ok, fail) =>
  server.once('error', fail).listen(0, '127.0.0.1', () => ok(server.address().port)));

async function verifyBrowser({ fixture, browserParams, snapshot, appPublish, today, first }) {
  const scratch = await mkdtemp(join(tmpdir(), 'usage-plan-formal-chrome-'));
  const unpacked = join(scratch, 'unpacked');
  await cp(candidate, unpacked, { recursive: true });
  const manifest = JSON.parse(await readFile(join(unpacked,'manifest.json'), 'utf8'));
  assert.equal(manifest.version, '1.7.70');
  assert.equal(manifest.background.service_worker, 'background.js');
  assert.equal(manifest.key, undefined, '只允许隔离 ID 的同版副本');
  await appendFile(join(unpacked,manifest.background.service_worker),
    "\nimport * as usagePlanJointProbe from './product/usage-plan-runtime.js';" +
    "\nglobalThis.usagePlanJointProbe = usagePlanJointProbe;\n" +
    "globalThis.usagePlanJointSync = syncNowWithRuntimeEffects;\n" +
"import { ensureApplicationIdentityBinding as ensurePlanFixtureIdentity } from './infra/shared-web-reusable-binding.js';\n" +
"import { requestLocalGuardianHeartbeat as startPlanFixtureHost } from './infra/native-host-client.js';\n" +
"globalThis.usagePlanFixtureBind = async () => { await startPlanFixtureHost({type:'probe',force:true,negotiation:true}); return (await ensurePlanFixtureIdentity()).ok; };\n");

  let native;
  const keyPath = join(scratch,'key.pem');
  const certPath = join(scratch,'cert.pem');
  execFileSync(openssl, ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN='+host,
    '-addext','subjectAltName=DNS:'+host,'-keyout',keyPath,'-out',certPath], { stdio:'ignore' });
  const cert = await readFile(certPath);
  const key = await readFile(keyPath);
  const pubKey = new X509Certificate(cert).publicKey.export({ type:'spki', format:'der' });
  const pin = createHash('sha256').update(pubKey).digest('base64');

  let fault;
  let guardianWorker = browserParams.worker;
  const requests = [];
  const liveSockets = new Set();
  const localWorker = createHttpsServer({ key, cert }, async (req,res) => {
    try {
      const path=req.url?.split('?')[0];
      const credential = req.headers.authorization?.replace(/^Bearer /,'') || null;
      if(native&&req.method==='POST'&&path==='/device/shared-web-source-binding/v2'&&req.headers.host===host){
        if(credential!==fixture.browserToken) return res.writeHead(401).end();
        const chunks=[];
        let length=0;
        for await(const chunk of req) {
          length+=chunk.length;
          if(length>4096) return res.writeHead(413).end();
          chunks.push(chunk);
        }
        const {scopeProof}=JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if(!native.proofMatches(scopeProof)) return res.writeHead(403).end();
        return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(native.proof));
      }
      if (req.method !== 'GET' || path !== execution || req.headers.host !== host) {
        res.writeHead(404).end();
        return;
      }
      const upstream = await fixture.dispatch({ ...browserParams, worker:guardianWorker, path:req.url, credential });
      const payload = Buffer.from(await upstream.arrayBuffer());
      requests.push({ status:upstream.status, cursor:new URLSearchParams(req.url.split('?')[1]).get('digest') });
      res.writeHead(upstream.status, Object.fromEntries(upstream.headers)).end(payload);
    } catch (error) {
      fault = error;
      res.writeHead(503).end();
    }
  });

  // Chrome 保留正式 HTTPS URL 与 TLS 主机，只允许本地代理将这个连接送到隔离 Worker。
  const proxy = createHttpServer((req,res) => res.writeHead(403).end());
  proxy.on('clientError', (_error, socket) => socket.destroy());
  localWorker.on('clientError', (_error, socket) => socket.destroy());
  let context;
  try {
    const port = await listen(localWorker);
    proxy.on('connect', (req, socket, head) => {
      socket.on('error', () => socket.destroy());
      if (req.url !== host+':443') { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
      liveSockets.add(socket);
      socket.once('close', () => liveSockets.delete(socket));
      const target = connect(port, '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) target.write(head);
        socket.pipe(target).pipe(socket);
      });
      target.on('error', () => socket.destroy());
      socket.on('error', () => target.destroy());
      socket.on('close', () => target.destroy());
    });
    const proxyPort = await listen(proxy);
    if(windowsCandidate) native=await startNativeCandidate(scratch,unpacked,manifest,windowsCandidate,fixture);
    context = await chromium.launchPersistentContext(join(scratch,'chrome'), {
      channel:'chrome',headless:!native,env:{...process.env,...(native?{TOC_PLAN_TEST_PIPE:native.pipe}:{})},ignoreDefaultArgs:['--disable-extensions'],
      args:['--enable-unsafe-extension-debugging',
        '--disable-sync','--disable-background-networking','--disable-quic','--no-first-run',
        '--proxy-server=http://127.0.0.1:'+proxyPort,'--proxy-bypass-list=<-loopback>',
        '--ignore-certificate-errors-spki-list='+pin],
    });
    const cdp = await context.browser().newBrowserCDPSession();
    const { id } = await cdp.send('Extensions.loadUnpacked',{path:unpacked});
    if(native) assert.equal(id,native.extensionId);
    else assert.notEqual(id, 'jdcancbiocacabbjdkngadmjpjmkdnih');
    const loaded = (await cdp.send('Extensions.getExtensions')).extensions.find(extension => extension.id === id);
    assert.equal(loaded?.enabled,true);
    assert.equal(loaded.version,manifest.version);
    const own = worker => worker.url().startsWith('chrome-extension://'+id+'/');
    const worker = context.serviceWorkers().find(own) || await context.waitForEvent('serviceworker',{predicate:own,timeout:12000});
    const initialState = await snapshot();
    await worker.evaluate(({ identity, token, profileId }) => chrome.storage.local.set({
      ...(profileId?{local_guardian_profile_uuid_v1:profileId}:{}),
      privacy_consent_v1:{accepted:true,policyVersion:'2026-06-22'},
      cloud_device_token:token,cloud_device_id:'browser-fixture',cloud_profile_id:identity,
      cloud_profile_config_version:1,cloud_monitoring_enabled:1,
    }),{identity:fixture.childId,token:fixture.browserToken,profileId:native?.profileId});
    const negotiate = now => worker.evaluate(async at => {
      const probe = globalThis.usagePlanJointProbe;
      const status = await probe.refreshUsagePlanExecution();
      const selection = await probe.selectUsagePlanExecution(at);
      return { status, selection };
    },now);
    const accepted = await worker.evaluate(async at => {
      await globalThis.usagePlanJointSync({},'isolated_plan_audit');
      return { selection:await globalThis.usagePlanJointProbe.selectUsagePlanExecution(at) };
    },fixture.now);
    const report = [];
    function check(balance, native, expected) {
      assert.deepEqual(balance,native.balance);
      assert.deepEqual([balance.usedRestSeconds,balance.weekUsedRestSeconds,balance.dayRemainingSeconds,
        balance.weekRemainingSeconds],expected);
      report.push({appPlusWebSeconds:expected[0],dayRemainingSeconds:expected[2],weekRemainingSeconds:expected[3],
        revision:native.revision,usageRevision:native.usageRevision});
    }
    assert(accepted.selection,JSON.stringify({accepted,requests}));
    check(accepted.selection.balance,first,[190,190,7010,35810]);
    const replay = await negotiate(fixture.now);
    assert.equal(replay.status,'unchanged');
    assert.equal(requests.at(-1).cursor,(await fixture.read(browserParams)).data.digest);
    assert.deepEqual(await snapshot(),initialState);

    if(native) {
      const primed=await native.request('machine-refresh');
      assert.equal(primed.status,'adopted');
      assert.equal(primed.digest,first.digest);
      const page=context.pages()[0]||await context.newPage();
      await page.setContent('<title>TimeWhere 受控验收</title><h1>TimeWhere 受控验收</h1>');
      await page.bringToFront();
      const binding=await worker.evaluate(()=>globalThis.usagePlanFixtureBind());
      assert.equal(binding,true,'隔离同孩子证明由真实控件接收、并由候选 Service 验签');
      await appPublish(today,2,{rest:6570,ordinary:6570,special:90});
      const original=await fixture.manage();
      const body={expectedRevision:original.data.revision,
        operations:[{type:'actual-budget',date:today,category:'rest',patch:{min:0,max:180,standard:121}}]};
      const preview=await fixture.manage('POST',body);
      assert.equal(preview.status,200,JSON.stringify(preview.data));
      assert.equal(preview.data.canSave,true,JSON.stringify(preview.data.blockers));
      const saved=await fixture.manage('PUT',{...body,proof:preview.data.proof});
      assert.equal(saved.status,200,JSON.stringify(saved.data));
      const expected=await fixture.read();
      assert.equal(expected.status,200,JSON.stringify(expected.data));
      const before=await snapshot();
      const recent=native.reads.length;
      const chrome=await negotiate(fixture.now);
      assert.equal(chrome.status,'adopted');
      check(chrome.selection.balance,expected.data,[6660,6660,600,29340]);
      // 这里不调用 runner 的 machine-refresh。只允许 Chrome 正式客户端触发下一次机器 GET。
      const deadline=Date.now()+16000;
      while(!native.reads.slice(recent).some(read=>read.digest===expected.data.digest)&&Date.now()<deadline)
        await new Promise(done=>setTimeout(done,150));
      assert(native.reads.slice(recent).some(read=>read.digest===expected.data.digest),'Chrome did not reach Windows machine GET');
      if(process.argv.includes('--rollback-only')) {
        guardianWorker='guardian-target-revoked';
        native.selectMachineWorker('runtime-guardian-target-revoked');
        const browserDisabled=await negotiate(fixture.now);
        assert.equal(browserDisabled.status,'inactive');
        assert.equal(browserDisabled.selection,null);
        assert.equal(await worker.evaluate(async()=>(await chrome.storage.local.get('usage_plan_execution_cache_v1')).usage_plan_execution_cache_v1),undefined);
        const machineDisabled=await native.request('machine-refresh');
        assert.equal(machineDisabled.status,'not_negotiated');
        assert.equal(machineDisabled.digest ?? null,null);
        const afterDisabled=await native.request('wait');
        assert.equal(afterDisabled.digest ?? null,null);
        assert.equal(afterDisabled.offers,0);
        assert.equal(afterDisabled.receipts.length,0);
        assert.deepEqual(await snapshot(),before);
        console.log(JSON.stringify({status:'PASS',browserCacheCleared:true,nativeAdoptionRevoked:true,planTablesPreserved:true,policyAndLedgerUnchanged:true,notifications:0,report},null,2));
        return;
      }
      assert.equal((await reportCandidateActivity(worker,native,true,1)).ok,true);
      let firstReminder=await native.request('tick-web');
      if(!firstReminder.offers) firstReminder=await native.request('wait');
      assert.equal(firstReminder.digest,expected.data.digest);
      assert.equal(firstReminder.offers,1);
      assert.match(firstReminder.windows[0],/10/);
      assert.equal(firstReminder.receipts.length,1);
      assert.equal(firstReminder.receipts[0].visible,true);
      assert.equal(firstReminder.states[0].visible,true);
      assert.equal((await native.request('replay')).replayed,true);
      const usedReads=native.reads.length;
      assert.equal((await negotiate(fixture.now)).status,'unchanged');
      await native.request('activate');
      assert.equal((await reportCandidateActivity(worker,native,false,2)).ok,true);
      let app=await native.request('tick-app');
      if(app.foreground!==native.ready.appHwnd) {
        await native.request('activate');
        app=await native.request('tick-app');
      }
      assert.equal(app.foreground,native.ready.appHwnd,'隔离应用必须实际取得前台');
      assert.equal(app.nativeTargetCurrent,true);
      await native.request('yield-to-chrome');
      await page.bringToFront();
      await page.locator('h1').click();
      assert.equal(await page.evaluate(()=>document.hasFocus()),true);
      assert.equal((await reportCandidateActivity(worker,native,true,3)).ok,true);
      const web=await native.request('tick-web');
      assert.equal(web.foreground,firstReminder.foreground);
      assert.notEqual(web.foreground,0);
      assert.notEqual(web.foreground,app.foreground);
      for(const sample of [app,web]){
        assert.equal(sample.offers,1);
        assert.equal(sample.receipts.length,1);
        assert.deepEqual(sample.states,firstReminder.states);
      }
      assert.equal(native.reads.length,usedReads,'同版采用不重新通知');
      assert.deepEqual(await snapshot(),before);
      console.log(JSON.stringify({status:'PASS',version:loaded.version,windowsCandidate:true,session:native.ready.session,
        initializedViaParent:true,chromeMachineReads:native.reads.slice(recent).length,
        daysAndWeeks:report,visibleCount:firstReminder.windows.length,receiptCount:firstReminder.receipts.length,
        receiptReplayed:true,foregroundDedup:true,policyAndLedgerUnchanged:true},null,2));
      return;
    }

    await appPublish(today,2,{rest:130,blocked:50,ordinary:180});
    const updatedMachine = await fixture.read();
    assert.equal(updatedMachine.status,200,JSON.stringify(updatedMachine.data));
    const updated = await negotiate(fixture.now);
    assert.equal(updated.status,'adopted');
    check(updated.selection.balance,updatedMachine.data,[270,270,6930,35730]);

    // 在同一隔离档案中保存实际周调整。配置和历史账继续由原有只读哨兵检查。
    const beforeSave = await snapshot();
    const webPlan = (await fixture.read(browserParams)).data;
    const expected = Object.fromEntries(['childId','bindingId','policyVersion','revision','usageRevision','digest']
      .map(key => [key,webPlan[key]]));
    const written = await fixture.read({...browserParams,method:'POST',body:{expected,
      intent:{kind:'budget',date:today,category:'rest',standardSeconds:9000,link:false}}});
    assert.equal(written.status,200,JSON.stringify(written.data));
    assert(written.data.revision>webPlan.revision);
    const afterSave = await snapshot();
    assert.deepEqual(afterSave[0].guardian.slice(0,-2),beforeSave[0].guardian.slice(0,-2));
    assert.deepEqual(afterSave[0].runtime,beforeSave[0].runtime);
    assert.deepEqual(afterSave.slice(1),beforeSave.slice(1));
    const chromeSaved = await negotiate(fixture.now);
    const machineSaved = await fixture.read();
    assert.equal(chromeSaved.status,'adopted');
    assert.equal(machineSaved.status,200,JSON.stringify(machineSaved.data));
    assert.equal(machineSaved.data.revision,written.data.revision);
    assert.equal(machineSaved.data.usageRevision,written.data.usageRevision);
    assert.equal(chromeSaved.selection.plan.restSeconds,9000);
    check(chromeSaved.selection.balance,machineSaved.data,[270,270,8730,35730]);
    assert.deepEqual(chromeSaved.selection.balance,written.data.balance);

    await appPublish(today,3,{rest:60,blocked:50,study:20,ordinary:100,special:90});
    const pendingMachine = await fixture.read();
    assert.equal(pendingMachine.status,200,JSON.stringify(pendingMachine.data));
    assert.equal(pendingMachine.data.balance.confirmed,false);
    const stateBeforePending = await snapshot();
    const pending = await negotiate(fixture.now);
    assert.equal(pending.status,'adopted');
    assert.equal(pending.selection.balance,null);
    assert.deepEqual(await snapshot(),stateBeforePending);

    await worker.evaluate(() => chrome.storage.local.set({cloud_profile_id:'wrong-child'}));
    assert.equal((await negotiate(fixture.now)).selection,null);
    await worker.evaluate(childId => chrome.storage.local.set({cloud_profile_id:childId}),fixture.childId);
    assert((await negotiate(fixture.now)).selection);
    guardianWorker = 'guardian-execution-disabled';
    const disabled = await negotiate(fixture.now);
    assert.equal(disabled.status,'inactive');
    assert.equal(disabled.selection,null);
    assert.equal(requests.at(-1).status,404);
    assert.equal(await worker.evaluate(async () => (await chrome.storage.local.get('usage_plan_execution_cache_v1')).usage_plan_execution_cache_v1),undefined);
    assert.deepEqual(await snapshot(),stateBeforePending);
    assert(requests.some(request => request.status === 200));
    if (fault) throw fault;
    console.log(JSON.stringify({status:'PASS',version:loaded.version,worker:manifest.background.service_worker,
      formalOrigin:'https://'+host,isolated:true,replay:replay.status,pending:pending.status,
      lifecycleSync:true,commonSavedPlan:true,disabledFallback:true,foreignChildRejected:true,reads:requests.length,report},null,2));
  } finally {
    try {
      try { await context?.close(); } finally { await native?.cleanup(); }
    } finally {
      for (const socket of liveSockets) socket.destroy();
      for (const server of [proxy,localWorker]) {
        if (server.listening) await new Promise(done => server.close(done));
      }
      if (dirname(resolve(scratch)) === resolve(tmpdir()) && basename(scratch).startsWith('usage-plan-formal-chrome-')) {
        await rm(scratch,{recursive:true,force:true,maxRetries:3,retryDelay:100});
      }
    }
  }
}

await testPublishedEvidence({ verifyBrowser, formalDeviceEndpoint:true,initializeViaParent:!!windowsCandidate });
