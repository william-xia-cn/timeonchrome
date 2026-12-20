import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import * as calendar from '../../workers/src/services/usagePlanCalendar.mjs';
import * as evidenceFns from '../../workers/src/services/usagePlanEvidence.mjs';
import * as execution from '../../workers/src/services/usagePlanExecution.mjs';
import * as core from '../../extension/core/usage-plan-execution.js';
const read = file => readFileSync(new URL(file,import.meta.url),'utf8');
const base = '../../extension/';
let now = Date.parse('2026-12-21T02:31:00+08:00');
const scope = {childId:'sample',bindingId:'test'};
const time = calendar.clock(now);
const routines = [{id:'a',start:0,end:1140,name:'原时段',open:['composite']},
  {id:'b',start:1140,end:1440,name:'自由时间',open:['composite','rest']}];
const budgets = {rest:{standard:120},composite:{standard:60}};
const makeWeek = weekStart => ({weekStart,weekRest:71,days:Array.from({length:7},(_,i)=>({
  date:calendar.addDays(weekStart,i),routines,budgets
}))});
const weeks = [time.week,calendar.addDays(time.week,7)].map(makeWeek);
const templates = {routines:[{start:time.week,value:{days:weeks[0].days}}],
  budgets:[{start:time.week,value:{weekRest:71,days:Array(7).fill(budgets)}}]};
const state = {templates,weeks:Object.fromEntries(weeks.map(w=>[w.weekStart,w]))};
const owner = {policy_version:1,plan_revision:3,templates:JSON.stringify(templates)};
const rows = weeks.map(w=>({week_start:w.weekStart,revision:3,data_json:JSON.stringify(w)}));
const evidence = {executionSequence:30322,fingerprint:'sample',days:{[time.today]:{
  status:'confirmed',actualRestSeconds:0,actualCompositeSeconds:2030}},
  displayUsage:{[time.today]:{computerStudySeconds:49}}};
const project = ()=>execution.projectUsagePlanExecution({scope,policyVersion:1,storedRevision:owner.plan_revision,state,time,evidence});
const source = read('../../workers/src/routes/usagePlanWeek.ts').replace(/^import .*$/gm,'');
const route = ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
const loadWeek=vm.runInNewContext(route.replace(/^export /gm,'')+'\nhandleUsagePlanWeek',{
  ...calendar,...evidenceFns,...execution,URL,console,usagePlanTransport:()=>'https',
  verifyDeviceTokenFromRequest:async()=>({profileId:scope.childId,deviceId:scope.bindingId}),
  usagePlanExecutionProfiles:()=>[scope.childId],readScope:async()=>({owner,rows}),readPlanEvidence:async()=>evidence,
  dayRules:()=>({}),reply:(value,code)=>{assert(!code,JSON.stringify(value));return value;}
});
const request=new Request('https://mock.test/device/usage-plan-week/v1?contract=usage-plan-execution-v1',
  {headers:{Authorization:'Bearer sample'}});
const week=await loadWeek(request,{},now);
let plan=await project(), scopes=0, calls=0, revoke=false;
assert.equal(week.cursor.usageRevision + week.executionRevision,plan.usageRevision);
const plain = file => read(file).replace(/^import .*$/gm,'').replace(/^export \{.*$/gm,'const readTimePlanScope=scope;').replace(/^export /gm,'');
async function check(prefix) {
  let changeAt=0;
  const ctx={...core,URL,crypto,TextEncoder,Date:class extends Date{static now(){return now;}},
    getBeijingWeekPeriod:date=>({weekStart:calendar.monday(date)}),
    readSharedAccessPolicyCloudScope:async()=>{scopes++; return {ok:true,apiBase:'http://localhost'};},
    readCloudUsagePlanExecution:async()=>revoke?{ok:false,errorCode:'PLAN_EXECUTION_DISABLED',httpStatus:404}:{ok:true,value:plan},
    requestNativeUsagePlanRefresh:async()=>true,requestTimePlanWeek:async()=>{calls++;return {ok:true,value:week};},
    chrome:{runtime:{id:'ext'},storage:{onChanged:{addListener(){}},local:{
      get:async()=>({cloud_device_token:'dummy',cloud_device_id:scope.bindingId,
        cloud_profile_id:changeAt===scopes?'other':scope.childId,cloud_profile_config_version:1}),
      set:async()=>{},remove:async()=>{}
    }}}
  };
  const app=vm.runInNewContext(plain(prefix+'product/usage-plan-runtime.js')+'\n'+plain(prefix+'product/time-plan-client.js')+
    '\n({adopt:refreshUsagePlanExecution, get:handleTimePlanMessage})',ctx);
  const get=method=>app.get({method},{id:'ext',url:'chrome-extension://ext/popup/popup.html'});
  assert.equal(await app.adopt(),'adopted');
  scopes=0;calls=0;
  const first=await get('POPUP_PREVIEW');
  assert.equal(first.budget.balance.weekRemainingSeconds,4260);
  assert.equal(calls,0);
  assert.equal(scopes,2);
  assert((await get('GET')).ok);
  assert.equal(calls,1);
  const reads=scopes;
  const warm=await get('POPUP_PREVIEW');
  console.log('popup preview',{reads,cloud:calls,fullPreview:!!warm.value,
    weekSequence:week.cursor.usageRevision,executionSequence:plan.usageRevision,revision:plan.revision});
  assert.equal(!!warm.value,true);
  assert.equal(reads,4);
  changeAt=scopes+2;
  assert(!(await get('POPUP_PREVIEW')).ok);
  changeAt=0;
  evidence.executionSequence++;
  evidence.days[time.today].actualRestSeconds=660;
  plan=await project();
  assert.equal(await app.adopt(),'adopted');
  const changed=await get('POPUP_PREVIEW');
  assert.equal(changed.budget.balance.weekRemainingSeconds,3600);
  assert(changed.schedule && !changed.value && !changed.schedule.usage);
  assert(!('budgets' in changed.schedule.days[0]));
  assert.equal(changed.actual.computerStudySeconds,49);
  assert.equal(changed.actual.actualCompositeSeconds,2030);
  assert.equal(changed.actual.actualRestSeconds,0);
  assert.equal(changed.actual.borrowedSeconds,0);
  assert.equal(changed.actual.syncedAtMs,now);
  owner.plan_revision++;
  plan=await project();
  assert.equal(await app.adopt(),'adopted');
  assert(!(await get('POPUP_PREVIEW')).schedule);
  now+=86400000;
  assert(!(await get('POPUP_PREVIEW')).ok);
  now-=86400000;
  revoke=true;
  assert.equal(await app.adopt(),'inactive');
  assert(!(await get('POPUP_PREVIEW')).ok);
  assert.equal(calls,1);
}
await check(base);
console.log('PASS 实际周表路由、执行投影、采用和本机预览对照，隔离身份、用量与时间');
