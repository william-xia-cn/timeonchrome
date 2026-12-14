// 两种真实挂载方式，共用隔离目录和内存响应，所有网络请求均被拦截。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');
const {stageRuntimeManagementComponent} = require('./stage-management-component.cjs');
const output = path.resolve('output/playwright/runtime-blacklist');
const children = [{id:'sample',name:'隔离样本'}];
const assets = path.join(output,'component-'+Date.now());
fs.mkdirSync(output,{recursive:true});
stageRuntimeManagementComponent(__dirname,assets);
const manifest = JSON.parse(fs.readFileSync(path.join(assets,'manifest.json'),'utf8'));

async function run(browser, embedded, view, width) {
  const mode = embedded?'embedded':'standalone', errors=[];
  const page = await browser.newPage({viewport:{width,height:960}});
  page.setDefaultTimeout(5000);
  page.on('pageerror',e=>errors.push(e.message));
  const now=Date.now(), machineId='fixture-machine';
  const identities=['music-player','chess-app','puzzle-app','editor-app'];
  const names=['音乐播放器','国际象棋','拼图游戏','编辑器'];
  const status=(state,changes={})=>({configurationVersion:12,assignmentVersion:3,receivedAtMs:now,currentState:'reported',state,...changes});
  const appReports=[
    [status('terminated'),status(null,{configurationVersion:null,receivedAtMs:null,currentState:'unknown'})],
    [status('ready'),status('conflict')],
    [status('failed'),status('exit_unconfirmed')],
    [status('revoked'),status('revoked')],
  ];
  let policy={version:12,nativeApplications:identities.map((nativeId,i)=>({target:{machineId,nativeId},
    classification:i===3?'study':'blocked',specialApplication:false,dailyQuotaMinutes:null}))};
  const writes=[];
  const request=async(url,options={})=>{
    const route=new URL(url,'https://fixture.invalid').pathname;
    if(route==='/v2/module/app-policy'){
      if(options.method==='PUT'){
        const change=JSON.parse(options.body).nativeApplicationChanges[0];writes.push(change);
        policy={...policy,version:13,nativeApplications:policy.nativeApplications.map(a=>
          a.target.nativeId===change.target.nativeId?{...a,...change}:a)};
      }
      return policy;
    }
    if(route==='/v2/module/applications')return {schemaVersion:1,state:'available',childId:'sample',policyVersion:policy.version,nextOffset:null,
      items:policy.nativeApplications.map(({target},i)=>({target,platform:'windows',presentations:[{name:names[i],origin:'scan'}],
        control:{policyVersion:policy.version,users:appReports[i]}}))};
    if(route==='/v2/module/machines')return {machines:[{id:machineId,displayName:'书房电脑',platform:'windows',
      architecture:'x64',serviceVersion:'隔离样本',lastSyncAtMs:now,lastSeenAtMs:now,status:'online',
      appliedPolicyVersion:40,desiredPolicyVersion:40,policyState:'applied'}]};
    if(route==='/v2/module/machines/'+machineId+'/users')return {users:['日常账户','备用账户'].map((displayName,i)=>({
      displayName,localUserId:'user'+i,childId:'sample',assignmentVersion:3,protected:true,policyState:'applied',sessionActive:i===0,
      programInstancePolicy:{assignmentVersion:3,receivedAtMs:now,currentState:'accepted',catalogVersion:8},
      nativeApplicationControl:i?null:{assignmentVersion:3,configurationVersion:12,receivedAtMs:now,currentState:'reported',
        items:identities.map((nativeId,j)=>({nativeId,state:appReports[j][0].state,resultId:j===0?'a'.repeat(32):j===2?'b'.repeat(32):null}))}}))};
    errors.push('未预期请求 '+route);throw Error(route);
  };
  await page.exposeFunction('fixtureRequest',request);
  await page.addInitScript(({children})=>{
    sessionStorage.setItem('timeonchrome_runtime_browser_session_v1',JSON.stringify({children,token:'fixture',expiresAt:Date.now()+60000}));
    const local=window.fetch.bind(window);
    window.fetch=async(url,options)=>url==='/runtime-management-component/manifest.json'?local(url,options):Response.json(await window.fixtureRequest(url,options));
  },{children});
  await page.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin!=='https://fixture.invalid')return route.abort();
    const file=path.basename(url.pathname);
    if(file==='index.html'&&embedded)return route.fulfill({contentType:'text/html; charset=utf-8',body:
      '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="margin:0"><div id="host"></div></body></html>'});
    if(embedded&&file==='runtime-management-loader.js')return route.fulfill({path:path.resolve('pages/runtime-management-loader.js')});
    if(embedded&&file==='manifest.json')return route.fulfill({json:manifest});
    if(!/^[\w.-]+\.(html|css|js)$/.test(file))return route.abort();
    return route.fulfill({path:path.join(embedded?assets:__dirname,file)});
  });
  await page.goto('https://fixture.invalid/index.html?view='+view);
  if(embedded){
    await page.addScriptTag({url:'/runtime-management-loader.js'});
    await page.evaluate(async({view,children})=>{
      const controller=await RuntimeManagementLoader.mount({host:document.querySelector('#host'),view,children,childId:'sample',request:window.fixtureRequest});
      await controller.ready;
    },{view,children});
  }
  const screenshot=async name=>{
    await page.waitForTimeout(300);
    await page.screenshot({path:path.join(output,mode+'-'+name+'-'+width+'.png')});
    assert.deepEqual(errors,[]);
  };
  if(view==='apps'){
    await page.locator('[data-app-category="blocked"]').click();
    const list=page.locator('#managed-app-list');
    await list.scrollIntoViewIfNeeded();
    const text=await list.innerText();
    for(const label of ['黑名单已保存','已确认关闭 × 1','未报告 × 1','已关联，等待运行','关联冲突','关闭失败','退出未确认'])assert(text.includes(label),text);
    await list.locator('.native-control').first().scrollIntoViewIfNeeded();
    await screenshot('apps');
    assert(await list.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'应用卡片溢出');
    await page.locator('[data-native-save="0"]').click();
    await page.waitForFunction(()=>((document.querySelector('#host')?.shadowRoot||document).querySelector('#managed-app-list')?.textContent||'').includes('v13'));
    assert.doesNotMatch(await list.innerText(),/已确认关闭/);
    assert.match(await list.innerText(),/待采用/);
    assert.equal(writes.length,1);
    await page.locator('[data-app-category="study"]').click();
    assert.doesNotMatch(await list.innerText(),/已撤销/);
  }else{
    await page.locator('[data-open-machine]').click();
    const drawer=page.locator('#drawer-content');
    const text=await drawer.innerText();
    for(const label of ['已接纳 v8','应用黑名单 v12','music-player · 已确认关闭','已撤销','关闭失败','应用黑名单 · 未报告'])assert(text.includes(label),text);
    await drawer.locator('.native-control').first().evaluate(el=>el.scrollIntoView({block:'center'}));
    await screenshot('devices');
    assert(await drawer.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'设备抽屉溢出');
    assert.equal(writes.length,0);
  }
  await page.close();
}
(async()=>{
  const browser=await chromium.launch({headless:true,...(process.env.APP_RUNTIME_CHROME?{executablePath:process.env.APP_RUNTIME_CHROME}:{})});
  try{
    for(const embedded of [false,true])for(const view of ['apps','devices'])for(const width of [1440,390])await run(browser,embedded,view,width);
    console.log('PASS: 主站嵌入组件与独立 Runtime 的应用及设备状态，桌面和窄屏，隔离保存后旧回执失效。');
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
