import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../../extension/product/time-plan-client.js',import.meta.url),'utf8');
const initial = Date.parse('2026-12-21T12:30:00+08:00');
const date = '2026-12-21';
const scope = {identity:'profile-device-key',childId:'child',bindingId:'device',policyVersion:3};
const balance = {date,confirmed:true,dayRemainingSeconds:500,weekRemainingSeconds:350,
  usedRestSeconds:700,weekUsedRestSeconds:850,compositeRemainingSeconds:20};
const usage = {computerStudySeconds:49,actualCompositeSeconds:210,actualRestSeconds:0,borrowedSeconds:5};
let clock = initial;
let onChange;
let active = true;
let selectedDate = date;
let executionRevision = 4;
let usageRevision = 9;
let publishedStatus = 'confirmed';
let publishedStudy = 49;
let identity = scope.identity;
let request = async () => week();
function week() {
  return {ok:true,value:{today:date,weekStart:date,executionRevision:4,balance,
    cursor:{...scope,today:date,weekStart:date,usageRevision:5},
    days:Array(7).fill({date,routines:[],budgets:{}}),
    usage:{[date]:{computerStudySeconds:publishedStudy}},
    occupancy:{days:{[date]:{...usage,status:publishedStatus,dailyRemainingSeconds:999}}}}};
}
const context = {
  URL,Date:class extends Date{static now(){return clock;}},
  chrome:{runtime:{id:'ext'},storage:{onChanged:{addListener(listener){onChange=listener;}}}},
  readTimePlanScope:async()=>({...scope,identity}),
  readPopupPlanSnapshot:async()=>active ? {revision:executionRevision,usageRevision,weekStart:date,
    selection:{date:selectedDate,minute:750,plan:{restSeconds:1200,weekRestSeconds:1200},balance}} : null,
  requestTimePlanWeek:async()=>request()
};
const handle = vm.runInNewContext(source.replace(/^import .*$/gm,'').replace(/^export /gm,'')+
  '\nhandleTimePlanMessage',context);
const sender = {id:'ext',url:'chrome-extension://ext/popup/popup.html'};
const preview = () => handle({method:'POPUP_PREVIEW'},sender);
const refresh = () => handle({method:'GET'},sender);
const clear = () => onChange({cloud_profile_id:{}},'local');

assert.equal((await preview()).actual,undefined);
await refresh();
assert((await preview()).value);
usageRevision++;
const stale = await preview();
assert.deepEqual({...stale.actual},{...usage,syncedAtMs:initial});
assert.equal(stale.budget.balance.dayRemainingSeconds,500);
assert(!stale.value && !('budgets' in stale.schedule.days[0]));
balance.confirmed = false;
assert((await preview()).actual && !(await preview()).budget);
balance.confirmed = true;
clock += 300000;
assert((await preview()).actual);
clock++;
assert.equal((await preview()).actual,null);
clock = initial-1;
assert.equal((await preview()).actual,undefined);
clock = initial;

identity = 'different';
assert.equal((await preview()).actual,undefined);
identity = scope.identity;
executionRevision++;
assert.equal((await preview()).actual,undefined);
executionRevision--;
active = false;
assert.equal((await preview()).ok,false);
active = true;
selectedDate = '2026-12-22';
assert.equal((await preview()).ok,false);
selectedDate = date;
clear();
assert.equal((await preview()).actual,undefined);

publishedStatus = 'unconfirmed';
await refresh();
assert.equal((await preview()).actual,null);
publishedStatus = 'confirmed';
publishedStudy = null;
await refresh();
assert.equal((await preview()).actual,null);
publishedStudy = 49;
await refresh();
let olderResult;
let olderStarted;
const started = new Promise(resolve=>{olderStarted=resolve;});
request = ()=>new Promise(resolve=>{olderResult=resolve;olderStarted();});
const older = refresh();
await started;
request = async()=>({ok:false,errorCode:'shared_access_unbound'});
assert.equal((await refresh()).ok,false);
olderResult(week());
await older;
assert.equal((await preview()).actual,undefined);

request = async()=>week();
await refresh();
request = async()=>{throw new Error('offline');};
await assert.rejects(refresh,/offline/);
assert.equal((await preview()).actual,undefined);
console.log('PASS 用量快照、预算隔离、5 分钟边界、跨日换档撤销、未确认值、失败及迟到响应');
