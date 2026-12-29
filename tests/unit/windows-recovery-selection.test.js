// 使用家长页实际渲染和事件处理函数，所有设备与请求均为虚构。
const assert = require('node:assert/strict');
const vm = require('node:vm');
const html = require('node:fs').readFileSync(require('node:path').join(__dirname,'../../pages/index.html'),'utf8');
const part = (a,b) => html.slice(html.indexOf(a),html.indexOf(b,html.indexOf(a)));
const code = part('function deviceRecoveryStatusLabel(', 'async function renderDevicesPage(')
  + part('async function renderDeviceRecoveryRequests()', 'function formatDeviceAuditTime(')
  + part('function escHtml(str)', '</script>');
const a = {id:'aaaaaaaa-1234-4000-8000-000000000001',device_name:'Windows · 原机'};
const b = {id:'bbbbbbbb-1234-4000-8000-000000000002',device_name:'Windows · 第二台'};
const request = {id:'req',platform:'windows',browser:'chrome',created_at:1798561200000,
  status:'pending',device_name_hint:'Windows · Chrome',extension_version:'1.7.83.2',
  candidate_device_id:a.id,candidates:[a,b]};
const locked = {...request,id:'targeted',targetLocked:true,candidates:[a]};
const examples = [locked,request,{...locked,id:'old',status:'recovered',result_device_name:a.device_name}];
function element(action) {
  return {dataset:{action},value:'',addEventListener(name,fn){this[name]=fn;}};
}
async function run() {
  const calls = [], prompts = [];
  let data = [request], allow = false;
  const buttons = ['approve','create_new','ignore'].map(element);
  const select = element();
  const row = {dataset:{recoveryIndex:'0'},querySelector:s=>s==='select'?select:buttons[0],querySelectorAll:()=>buttons};
  const panel = {querySelectorAll:()=>[row]};
  const ctx = {document:{getElementById:()=>panel},currentProfileId:'profile',renderDevicesPage(){},
    toast(message,ok){assert.notEqual(ok,false,message);},
    confirm(message){prompts.push(message);return allow;},
    async api(path,method,body){
      if (!method) return {recoveryRequests:data};
      calls.push([path,method,JSON.parse(JSON.stringify(body))]);
    }};
  ctx.window=ctx;
  vm.runInNewContext(code,ctx);
  await ctx.renderDeviceRecoveryRequests();
  assert.match(panel.innerHTML,/data-action="approve" disabled/);
  assert.match(panel.innerHTML,/value="">请选择原设备/);
  await buttons[0].click();
  assert.equal(prompts.length,0);
  select.value='1';select.change();
  await buttons[0].click();
  assert.ok(prompts[0].includes(b.id));
  assert.equal(calls.length,0);
  allow=true;
  await buttons[0].click();
  assert.deepEqual(calls.pop(),['/profiles/profile/device-recovery-requests/v1/req','PATCH',
    {action:'approve',deviceId:b.id,confirmedDeviceId:b.id}]);
  select.value='0';select.change();
  await buttons[0].click();
  assert.equal(calls.pop()[2].confirmedDeviceId,a.id);
  data=[locked];
  await ctx.renderDeviceRecoveryRequests();
  assert.ok(!panel.innerHTML.includes('<select') && panel.innerHTML.includes(a.id));
  assert.match(panel.innerHTML,/data-action="create_new" disabled/);
  await buttons[1].click();
  assert.equal(calls.length,0);
  await buttons[0].click();
  assert.equal(calls.pop()[2].deviceId,a.id);
  await buttons[2].click();
  assert.deepEqual(calls.pop()[2],{action:'ignore'});
  data=[{...locked,candidates:[b],device_name_hint:'<svg onload="fail">'}];
  await ctx.renderDeviceRecoveryRequests();
  assert.ok(panel.innerHTML.includes('原设备不可用') && !panel.innerHTML.includes('<svg'));
  await buttons[0].click();
  assert.equal(calls.length,0);
  ctx.currentProfileId='other';
  await buttons[2].click();
  assert.equal(calls.length,0);
  panel.innerHTML='';
  const loading=ctx.renderDeviceRecoveryRequests();
  ctx.currentProfileId='profile';
  await loading;
  assert.ok(!panel.innerHTML.includes('原设备不可用'));
  console.log('PASS Windows 选择、二次确认、锁定、取消、转义与旧档案回包');
}
if (require.main===module) run().catch(error=>{console.error(error);process.exitCode=1;});
module.exports={code,examples,html};
