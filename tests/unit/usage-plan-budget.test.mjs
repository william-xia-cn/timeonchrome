import assert from 'node:assert/strict';
import { addDays, amountSeconds, clock, initialTemplates } from '../../workers/src/services/usagePlanCalendar.mjs';
import { assessBudgets,materialize } from '../../workers/src/services/usagePlan.mjs';
import { budgetOverview,canonicalHash,normalizeUsageEvidence } from '../../workers/src/services/usagePlanEvidence.mjs';
import { applyBudgetDayEnd,decideBudgetRequest,recordBudgetRequest } from '../../workers/src/services/usagePlanLifecycle.mjs';

const week='2026-12-14', day='2026-12-16', next='2026-12-21';
const now=Date.parse(day+'T00:01:00+08:00');
const scope={accountId:'p',profileId:'c',weekStart:week,through:day};
const effectiveRevision='effective:20';
const fakeHash='f'.repeat(64);
const cutoff=date=>Date.parse(date+'T00:00:00+08:00')+30000;
const row=(id,seconds,category,quotaBucket=category,originalCategory=category)=>
  ({id,seconds,endMs:cutoff(day),category,quotaBucket,originalCategory,duplicateWeb:false});
async function manifest(kind,source,rows){
  return {kind,source,profileId:scope.profileId,accountId:scope.accountId,date:day,manifestId:'fixture-'+source,
    revision:9,rawHash:fakeHash,evidenceCutoffMs:cutoff(day),factCount:kind==='application'?5:rows.length,
    originalVerified:true,complete:true,published:true,effectiveRevision,nonSpecialUnion:kind==='application',
    projectionHash:await canonicalHash({effectiveRevision,rows:[...rows].sort((a,b)=>a.id.localeCompare(b.id))}),rows};
}
const web=await manifest('web','w',[row('w1',3600,'composite'),row('w2',1200,'unclassified','rest','unclassified'),row('w3',1800,'rest')]);
const app=await manifest('application','application-all',[row('a1',2400,'composite'),row('a2',600,'rest')]);
const empty=date=>({date,coverageComplete:true,emptyKinds:['web','application'],manifest:[],expected:[],manifests:[]});
const source={...scope,effectiveRevision,days:[empty(week),empty(addDays(week,1)),
  {date:day,coverageComplete:true,expected:[web,app],manifests:[web,web,app]}]};
const evidence=await normalizeUsageEvidence(source,scope,now);
const read=evidence.days[day];
assert.deepEqual([read.actualCompositeSeconds,read.actualRestSeconds,read.legacyBorrowSeconds],[7200,2400,1200]);
assert.equal(evidence.complete,true);
for(const corrupt of [value=>value.days[2].manifests.pop(),
  value=>value.days[1].emptyKinds=[], value=>value.days[2].manifests[1].effectiveRevision='stale',
  value=>{value.days[2].manifests[1]={...value.days[2].manifests[1],revision:10};}, value=>value.days[2].manifests[0].rows[0].seconds++,
  value=>value.days[2].manifests[0].accountId='other',value=>value.days[2].manifests[0].rows[0].endMs+=1000,
  value=>value.profileId='other']) {
  const input=structuredClone(source); corrupt(input);
  assert.equal((await normalizeUsageEvidence(input,scope,now)).complete,false);
}
const corrected=await manifest('web','w',[row('w1',3600,'composite'),row('w2',1200,'study','rest','unclassified'),row('w3',1800,'rest')]);
const correctionBasis=await normalizeUsageEvidence({...source,days:[...source.days.slice(0,2),
  {date:day,coverageComplete:true,expected:[corrected,app],manifests:[corrected,app]}]},scope,now);
assert.equal(correctionBasis.days[day].actualCompositeSeconds,6000);
assert.equal(correctionBasis.days[day].legacyBorrowSeconds,0);
assert.notEqual(correctionBasis.fingerprint,evidence.fingerprint);

const time=clock(now);
const state=materialize(initialTemplates({timeQuota:{weekly:{restMinutes:600}}},week),{},time);
const w=state.weeks[week];
const finite=(standard,max=standard,adjustable=false)=>({min:0,standard,max,adjustable});
for(const d of w.days){d.budgets.composite=finite(60);d.budgets.rest=finite(60);}
w.days[2].budgets.rest=finite(180);
assert.equal(budgetOverview(w,evidence,day).days[day].restSeconds,6000);
const release=structuredClone(state);release.weeks[week].days[2].budgets.composite.standard=120;
assert.equal(budgetOverview(release.weeks[week],evidence,day).days[day].restSeconds,2400);
release.weeks[week].days[2].budgets.rest.standard=40;
assert.deepEqual(assessBudgets(state,release,time,{[week]:evidence}),[]);
release.weeks[week].days[2].budgets.rest.standard=2399/60;
assert.equal(assessBudgets(state,release,time,{[week]:evidence})[0].usedAfter,2400);

const constrained=structuredClone(state);
constrained.weeks[week].weekRest=100;
const lowerBuffer=structuredClone(constrained);lowerBuffer.weeks[week].days[2].budgets.composite.standard=59;
assert.deepEqual(assessBudgets(constrained,lowerBuffer,time,{[week]:evidence}).map(x=>x.code),['BUDGET_EXCESS_WORSENED']);
assert.deepEqual(assessBudgets(constrained,lowerBuffer,time,{}).map(x=>x.code),['OCCUPANCY_UNKNOWN','OCCUPANCY_UNKNOWN']);
const lowered=structuredClone(lowerBuffer);lowered.weeks[week].days[2].budgets.rest.standard=99;
assert.deepEqual(assessBudgets(constrained,lowered,time,{[week]:evidence}).map(x=>x.code),['BUDGET_EXCESS_WORSENED','BUDGET_EXCESS_WORSENED']);

// 一天待核不能遮掉其他天已确认的消费（含借用），也不能把已核实的下界当作余额。
{
  const partial=structuredClone(evidence);
  partial.days[week]={status:'unconfirmed',observedRestSeconds:60};
  partial.complete=false;
  const next=structuredClone(state), warnings=[];
  next.weeks[week].weekRest=99;
  const check=()=>assessBudgets(state,next,time,{[week]:partial},warnings);
  assert.equal(check()[0].code,'BUDGET_EXCESS_WORSENED');
  next.weeks[week].weekRest=100;
  assert.equal(check()[0].code,'BUDGET_EXCESS_WORSENED');
  next.weeks[week].weekRest=101;
  assert.deepEqual(check(),[]);
  assert.deepEqual(warnings.map(item=>[item.code,item.weekStart]),[['PARENT_BUDGET_PENDING',week]]);
  assert.equal(assessBudgets(state,next,time,{[week]:partial})[0].code,'OCCUPANCY_UNKNOWN');
  assert.equal(budgetOverview(w,partial,day).weekRemainingSeconds,null);
  next.weeks[week].weekRest=w.weekRest;
  next.weeks[week].days[2].budgets.rest.standard=90;
  partial.days[day]={status:'unconfirmed',observedRestSeconds:5401};
  assert.equal(check()[0].code,'BUDGET_EXCESS_WORSENED');
  partial.days[day].observedRestSeconds=5400;
  assert.deepEqual(check(),[]);
  assert.equal(warnings.at(-1).date,day);
}

const dated=week;
const distributable=structuredClone(w);
distributable.days[0].budgets.rest=finite(60);
distributable.days[2].budgets.rest=finite(60,300,true);
distributable.days[3].budgets.rest=finite(60,300,true);
const prior={
 ...evidence,fingerprint:'before',
 days:{...evidence.days,[dated]:{status:'confirmed',actualRestSeconds:3599,actualCompositeSeconds:0,legacyBorrowSeconds:0}},
};
assert.equal(applyBudgetDayEnd(distributable,dated,time,{days:{}}).blocker.code,'DAY_END_EVIDENCE_PENDING');
assert.equal(distributable.dayEnds,undefined);
assert.equal(applyBudgetDayEnd(distributable,dated,time,prior).record.distributedSeconds,1);
assert.equal(amountSeconds(distributable.days[2].budgets.rest.standard),3601);
const once=structuredClone(distributable);
assert.equal(applyBudgetDayEnd(distributable,dated,time,{...prior,fingerprint:'late'}).replayed,true);
assert.deepEqual(distributable,once);
const noRoom=structuredClone(w);
noRoom.weekRest=0;
assert.equal(applyBudgetDayEnd(noRoom,dated,time,prior).record.distributedSeconds,0);
assert.equal(applyBudgetDayEnd(noRoom,dated,time,prior).replayed,true);
const capacity=structuredClone(w);
capacity.days[0].budgets.rest=finite(120);
capacity.days[2].budgets.rest=finite(60,60+1/60,true);
assert.equal(applyBudgetDayEnd(capacity,dated,time,prior).record.distributedSeconds,1);
const unplanned=structuredClone(w);
unplanned.days[0].budgets.rest=finite(120);
unplanned.days[2].budgets.rest=finite(60,300,true);
const before=budgetOverview(unplanned,prior,day);
const scheduled=60*3*60+Math.max(0,3600-before.days[day].restSeconds)+3600;
unplanned.weekRest=(before.weekUsedSeconds+scheduled+7)/60;
assert.equal(applyBudgetDayEnd(unplanned,dated,time,prior).record.distributedSeconds,7);
assert.throws(()=>applyBudgetDayEnd(distributable,'2026-12-20',clock(Date.parse(next+'T00:01:00+08:00')),prior),
  {code:'DAY_END_OUTSIDE_CURRENT_WEEK'});

const nextBefore=state.weeks[next].weekRest;
for(const [id,n] of [['all',20],['part',30],['no',15]]) recordBudgetRequest(w,{id,minutes:n},time);
assert.throws(()=>recordBudgetRequest(w,{id:'all',minutes:19},time),{code:'NEXT_WEEK_REQUEST_CONFLICT'});
const decisions=[{id:'all',decision:'approve'},{id:'part',decision:'partial',minutes:12},{id:'no',decision:'reject'}];
for(const d of decisions){
  assert.equal(decideBudgetRequest(state,d,time).replayed,false);
  assert.equal(decideBudgetRequest(state,d,time).replayed,true);
}
assert.equal(state.weeks[next].weekRest,nextBefore+32);
assert.equal(state.templates.budgets[0].value.weekRest,600);
assert.throws(()=>decideBudgetRequest(state,{id:'no',decision:'approve'},time),{code:'NEXT_WEEK_DECISION_CONFLICT'});
console.log('usage-plan budget PASS · 清单去重、旧借用、改类、缺证、日周秒级校验、日终三重边界、重复审批');
