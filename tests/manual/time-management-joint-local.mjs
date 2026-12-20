// 仅本机。浏览器的所有外部连接由拒绝代理接管，唯一允许的主机由隔离 Guardian 回答。
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, X509Certificate, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { createServer as tls } from 'node:https';
import { createServer as http } from 'node:http';
import { connect } from 'node:net';
import { createRequire } from 'node:module';
import { cp,mkdir,mkdtemp,readFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename,dirname,join,resolve } from 'node:path';
import { createJointFixture } from './usage-plan-execution-fixture.mjs';
import { newProfileTimeDefaults } from '../../workers/src/services/newProfileTimeDefaults.mjs';

const {chromium}=createRequire(import.meta.url)(resolve(process.env.USAGE_PLAN_DEPS||'node_modules','playwright'));
const host='guardian-api.william-xia-cn.workers.dev';
const listen=server=>new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',()=>ok(server.address().port)));
const scratch=await mkdtemp(join(tmpdir(),'time-ui-'));
const out=resolve('.tmp/time-joint');
await mkdir(out,{recursive:true});
const joint=await createJointFixture();
const {fixture}=joint;
const requests=[],sockets=new Set();
let browser,proxy,origin,offline=false;
let native,reader;
async function windowsProbe() {
  const probe=resolve(process.env.PLAN_WINDOWS_PROBE);
  const bin=join(scratch,'isolated-windows');
  await cp(dirname(probe),bin,{recursive:true,filter:file=>!basename(file).startsWith('sandbox-')});
  const token=randomUUID();
  reader=http(async(req,res)=>{
    if(req.method!=='GET'||req.url!=='/plan'||req.headers.authorization!=='Bearer '+token)return res.writeHead(403).end();
    const {status,data}=await fixture.request({});
    res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(data));
  });
  const port=await listen(reader);
  native=spawn('dotnet',[join(bin,basename(probe)),'http://127.0.0.1:'+port+'/plan'],{
    windowsHide:true,stdio:['pipe','pipe','inherit'],env:{...process.env,TOC_USAGE_PLAN_TEST_TOKEN:token,
      TOC_USAGE_PLAN_TEST_CACHE:join(scratch,'isolated-plan.json')}});
  const lines=createInterface({input:native.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]();
  return async command=>{
    let timer;
    native.stdin.write(command+'\n');
    try {
      const line=await Promise.race([lines.next(),new Promise((_,fail)=>{
        timer=setTimeout(()=>fail(Error('Windows 读取超时')),12000);
      })]);
      assert.equal(line.done,false);
      return JSON.parse(line.value);
    }finally{clearTimeout(timer);}
  };
}
try {
  fixture.setUsage({used:160,compositeUsed:20,sequence:2});
  const original=await fixture.parentCall();
  const {templates}=newProfileTimeDefaults('2026-12-14');
  const body={expectedRevision:original.revision,operations:[
    {type:'routine-template',start:fixture.date,template:templates.routines[0].value},
    {type:'budget-template',start:'2026-12-14',template:templates.budgets[0].value},
  ]};
  const before=await fixture.parentCall({method:'POST',body});
  assert.ok(before.canSave);
  const initial=await fixture.parentCall({method:'PUT',body:{...body,proof:before.proof}});
  const send=process.env.PLAN_WINDOWS_PROBE?await windowsProbe():null;
  const observe=()=>send(JSON.stringify({command:'observe',nature:'rest',at:'2026-12-17T14:00:00+08:00'}));
  if(send) {
    assert.equal((await send('refresh')).digest,(await joint.read()).digest);
    assert.equal((await observe()).access.action,'block');
  }
  const keyPath=join(scratch,'key.pem'),certPath=join(scratch,'cert.pem');
  execFileSync(process.env.USAGE_PLAN_OPENSSL||'C:/Program Files/Git/usr/bin/openssl.exe',
    ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN='+host,
      '-addext','subjectAltName=DNS:'+host,'-keyout',keyPath,'-out',certPath],{stdio:'ignore'});
  const cert=await readFile(certPath),key=await readFile(keyPath);
  const pin=createHash('sha256').update(new X509Certificate(cert).publicKey.export({type:'spki',format:'der'})).digest('base64');
  origin=tls({key,cert},async(req,res)=>{
    const path=req.url.split('?')[0];
    if(req.headers.host!==host || !['/device/usage-plan-week/v1','/device/usage-plan-execution/v1'].includes(path))
      return res.writeHead(404).end();
    try{
      const chunks=[];
      for await(const chunk of req)chunks.push(chunk);
      const data=chunks.length?JSON.parse(Buffer.concat(chunks).toString()):undefined;
      const result=await fixture.request({method:req.method,path:req.url,body:data,
        authorization:req.headers.authorization||null,overrides:offline?{USAGE_PLAN_EXECUTION_ENABLED:'false'}:{}});
      requests.push([path,req.method,result.status,result.data.code??result.data.executionRevision]);
      res.writeHead(result.status,{'Content-Type':'application/json'}).end(JSON.stringify(result.data));
    }catch(e){ console.error(e.message); res.writeHead(500).end(); }
  });
  const port=await listen(origin);
  proxy=http((req,res)=>res.writeHead(403).end());
  proxy.on('connect',(req,socket,head)=>{
    socket.on('error',()=>socket.destroy());
    if(req.url!==host+':443')return socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    sockets.add(socket);
    const target=connect(port,'127.0.0.1',()=>{
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if(head.length)target.write(head);
      socket.pipe(target).pipe(socket);
    });
    target.on('error',()=>socket.destroy());
    socket.once('close',()=>{sockets.delete(socket);target.destroy();});
  });
  const proxyPort=await listen(proxy);
  browser=await chromium.launchPersistentContext(join(scratch,'chrome'),{channel:'chrome',headless:true,
    ignoreDefaultArgs:['--disable-extensions'],args:['--enable-unsafe-extension-debugging','--disable-sync',
      '--disable-background-networking','--disable-quic','--no-first-run','--proxy-server=http://127.0.0.1:'+proxyPort,
      '--proxy-bypass-list=<-loopback>','--ignore-certificate-errors-spki-list='+pin]});
  browser.setDefaultTimeout(10000);
  const cdp=await browser.browser().newBrowserCDPSession();
  const {id}=await cdp.send('Extensions.loadUnpacked',{path:resolve('extension')});
  assert.notEqual(id,'jdcancbiocacabbjdkngadmjpjmkdnih');
  const address='chrome-extension://'+id+'/';
  const owns=w=>w.url().startsWith(address);
  const worker=browser.serviceWorkers().find(owns)||await browser.waitForEvent('serviceworker',{predicate:owns});
  await worker.evaluate(async token=>{
    // 固定测试时钟与 Worker 夹具一致。不修改控件文件。
    Date.now=()=>Date.parse('2026-12-17T09:00:00+08:00');
    await chrome.storage.local.set({privacy_consent_v1:{accepted:true,policyVersion:'2026-06-22'},
      cloud_device_token:token,cloud_device_id:'binding-1',cloud_profile_id:'child',
      cloud_profile_config_version:1,cloud_monitoring_enabled:1});
  },fixture.token);
  const popup=await browser.newPage();
  popup.on('pageerror',e=>console.log('popup error',e.message));
  await popup.setViewportSize({width:365,height:680});
  await popup.goto(address+'popup/popup.html');
  await popup.locator('#time-summary').waitFor();
  assert.match(await popup.locator('#time-slots').innerText(),/12:25–13:25/);
  await popup.screenshot({path:join(out,'popup.png'),fullPage:true});
  const opened=browser.waitForEvent('page');
  await popup.locator('#goto-plan').click();
  const admin=await opened;
  admin.on('pageerror',e=>console.log('admin error',e.message));
  await admin.waitForURL(/admin\.html\?view=time&adjust=1/);
  const frame=admin.frameLocator('#page-time iframe');
  await frame.locator('[data-source="745"]').press('Enter');
  await frame.locator('[data-target="840"]').press('Enter');
  await frame.locator('[data-budget="3"] [data-shift="5"]').click();
  await frame.locator('[data-action="apply"]').click();
  await frame.getByText('整周调整已保存，当前控件已采用。').waitFor();
  await admin.screenshot({path:join(out,'adopted.png'),fullPage:true});
  const after=await fixture.parentCall();
  assert.equal(after.revision,initial.revision+1);
  assert.equal(after.week.days[3].budgets.rest.standard,185);
  assert.equal(after.week.days[3].routines.find(row=>row.start===840)?.source,'child');
  const plan=await joint.read();
  assert.equal(plan.days[3].restSeconds,185*60);
  assert.equal(plan.balance.dayRemainingSeconds,185*60-160);
  assert.deepEqual(plan.days[3].rest.find(row=>row[0]===840),[840,870]);
  assert.equal(requests.filter(row=>row[1]==='PUT').length,1);
  const cache=await worker.evaluate(async()=> (await chrome.storage.local.get('usage_plan_execution_cache_v1')).usage_plan_execution_cache_v1);
  assert.equal(cache.plan.digest,plan.digest);
  if(send) {
    const windows=await send('refresh');
    assert.equal(windows.digest,plan.digest);
    assert.deepEqual(windows.plan,plan.days[3]);
    assert.deepEqual(windows.balance,plan.balance);
    assert.equal((await observe()).access.action,'allow');
    assert.equal((await send('refresh')).status,'unchanged');
    console.log('PASS Windows Service 14:00 block → allow',windows.revision,windows.balance);
  }
  assert.equal(await fixture.db.prepare('SELECT duration_seconds FROM usage_segments_v1').first('duration_seconds'),1776);
  // 弹窗作为单独的测试标签打开，提供模拟活动页输入。校验、提交、去重均走真实控件后台。
  const site=async url=>popup.evaluate(url=>{
    lastPopupSnapshot={...lastPopupSnapshot,url,currentDomain:new URL(url).hostname,tabId:null};
    renderRuntimeStatus(lastPopupSnapshot);
    closeSiteRequestPanel();
  },url);
  const submit=async()=>{
    await popup.locator('#site-request-submit-btn').click();
    await popup.locator('#site-request-status.ok').waitFor();
    assert.equal(await popup.locator('#site-request-submit-btn').isDisabled(),true);
  };
  await site('https://learn.example.org/course/1#part');
  await popup.locator('#site-request-open-btn').click();
  assert.equal(await popup.locator('#site-request-input').inputValue(),'https://learn.example.org/course/1');
  await popup.getByText('当前站点',{exact:true}).click();
  assert.equal(await popup.locator('#site-request-input').inputValue(),'learn.example.org');
  await popup.getByText('仅当前页面',{exact:true}).click();
  await submit();
  await popup.locator('#site-request-back-btn').click();
  await popup.getByText('申请其他范围',{exact:true}).waitFor();
  await site('https://www.youtube.com/');
  assert.equal(await popup.locator('#site-request-open-btn').isVisible(),false);
  await site('https://www.youtube.com/watch?v=dcJm4wZ02sE&list=PLmath');
  await popup.locator('#site-request-open-btn').click();
  const input=popup.locator('#site-request-input');
  assert.equal(await input.inputValue(),'https://www.youtube.com/watch?v=dcJm4wZ02sE');
  assert.equal(await input.isEditable(),false);
  await popup.getByText('播放列表',{exact:true}).click();
  assert.equal(await input.inputValue(),'https://www.youtube.com/playlist?list=PLmath');
  await popup.screenshot({path:join(out,'youtube.png')});
  await submit();
  const records=await worker.evaluate(async()=> (await chrome.storage.local.get('site_classification_requests_v1')).site_classification_requests_v1);
  assert.equal(records.filter(item=>item.requestedClassification==='study').length,2);
  const visuals=await popup.evaluate(async()=>{
    const {timeIcon,badgeReading}=await import('../product/time-badge.js');
    const canvas=document.createElement('canvas');
    canvas.width=96;canvas.height=32;
    const context=canvas.getContext('2d');
    for(const [i,key] of ['study','composite','rest'].entries()){
      const icon=timeIcon(badgeReading(key,{studySeconds:6480,compositeSeconds:4080},
        {plan:{restSeconds:14400,weekRestSeconds:75600},balance:{dayRemainingSeconds:9600,weekRemainingSeconds:7200}}));
      await chrome.action.setIcon({imageData:icon});
      context.putImageData(icon[32],32*i,0);
    }
    return canvas.toDataURL();
  });
  const {writeFile}=await import('node:fs/promises');
  await writeFile(join(out,'icons.png'),Buffer.from(visuals.split(',')[1],'base64'));
  console.log('PASS 未归类页面、YouTube 播放列表和 A2 三色图标');
  offline=true;
  await popup.reload();
  await popup.waitForFunction(()=>document.querySelector('#classic-controls').open);
  await popup.waitForTimeout(550);
  assert.equal(requests.at(-1)[2],404);
  assert.equal(await popup.locator('#time-summary').isVisible(),false);
  console.log('PASS',browser.browser().version(),'Popup → 周表 → Guardian/D1 → 控件执行读回 → 关闭回退',requests);
} catch(error) {
  console.error(requests);
  for(const p of browser?.pages()??[])for(const f of p.frames())if(f.url().startsWith('chrome-extension:'))
    console.error((await f.locator('body').innerText({timeout:800}).catch(()=>'' )).slice(0,380));
  throw error;
} finally {
  if(native && native.exitCode===null) {
    const exited=once(native,'exit');
    native.stdin.end('quit\n');
    await exited;
  }
  reader?.close();
  await browser?.close();
  for(const sock of sockets)sock.destroy();
  proxy?.close();origin?.close();
  await joint.close();
  await rm(scratch,{recursive:true,force:true,maxRetries:3});
}
