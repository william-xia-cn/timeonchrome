import { END, addDays, amountSeconds, applies, dateMs, dayFromTemplate, minute, requirePlan,
  validBudgetAmount } from './usagePlanCalendar.mjs';
import { budgetOverview, canonicalHash, validSeconds } from './usagePlanEvidence.mjs';

export const CONTRACT = 'usage-plan-execution-v1';
const ID = /^[a-zA-Z0-9:_-]{1,128}$/;
const DAY_MS = 86400000;

function availability(routines) {
  requirePlan(Array.isArray(routines) && routines.length>0,'PLAN_NOT_READY');
  const types={composite:[],rest:[]};
  let cursor=0;
  for (const row of routines) {
    requirePlan(row?.start===cursor && minute(row.end) && row.end>cursor && Array.isArray(row.open) &&
      row.open.every(type=>type==='composite'||type==='rest'), 'PLAN_NOT_READY');
    for (const type of row.open) {
      const intervals=types[type];
      const previous=intervals.at(-1);
      if (previous?.[1]===row.start) previous[1]=row.end;
      else intervals.push([row.start,row.end]);
    }
    cursor=row.end;
  }
  requirePlan(cursor===END,'PLAN_NOT_READY');
  for (const type of ['composite','rest']) if(!types[type].length) types[type].push([END-1,END]);
  return types;
}
const cap=(value,max=END)=>{
  requirePlan(validBudgetAmount(value,max),'PLAN_NOT_READY');
  return value===null?null:amountSeconds(value);
};
function wireDay(day,weekRest) {
  return {...availability(day.routines),compositeSeconds:cap(day.budgets?.composite?.standard),
    restSeconds:cap(day.budgets?.rest?.standard),weekRestSeconds:cap(weekRest,7*END)};
}

export async function projectUsagePlanExecution({scope,policyVersion,storedRevision,state,time,evidence}) {
  const {childId,bindingId}=scope;
  requirePlan(ID.test(childId ?? '') && ID.test(bindingId ?? '') &&
    validSeconds(policyVersion) && policyVersion>0 && validSeconds(storedRevision) && storedRevision>0,'PLAN_NOT_READY');
  requirePlan(validSeconds(evidence?.executionSequence) && typeof evidence?.fingerprint==='string','PLAN_EVIDENCE_UNAVAILABLE');
  const next=addDays(time.week,7);
  const current=state.weeks[time.week], following=state.weeks[next];
  requirePlan(current?.weekStart===time.week && following?.weekStart===next &&
    current.days?.length===7 && following.days?.length===7,'PLAN_NOT_READY');
  const days=[current,following].flatMap(week=>week.days.map((day,i)=>{
    requirePlan(day?.date===addDays(week.weekStart,i),'PLAN_NOT_READY');
    return wireDay(day,week.weekRest);
  }));

  const routineTemplate=applies(state.templates.routines,time.today);
  const budgetTemplate=applies(state.templates.budgets,time.week);
  const fallback=Array.from({length:7},(_,i)=>wireDay({
    routines:dayFromTemplate(routineTemplate,i),budgets:budgetTemplate.days[i],
  },budgetTemplate.weekRest));
  const occupancy=budgetOverview(current,evidence,time.today);
  const today=occupancy.days[time.today];
  const confirmed=today?.status==='confirmed';
  // 只使用已确认整日，缺日的零散证据和超额使用量均不作推断。
  const weekCap=amountSeconds(current.weekRest);
  const completeDayTotal=Object.values(occupancy.days).reduce((sum,day)=>
    day.status==='confirmed'?sum+day.restSeconds:sum,0);
  const weekRemaining=occupancy.weekRemainingSeconds ??
    (Number.isFinite(weekCap)&&completeDayTotal>=weekCap?0:null);
  const todayPlan=current.days.find(day=>day.date===time.today);
  const compositeCap=amountSeconds(todayPlan?.budgets.composite.standard);
  const balance={date:time.today,confirmed,
    compositeRemainingSeconds:confirmed && compositeCap!==Infinity?Math.max(0,compositeCap-today.actualCompositeSeconds):null,
    dayRemainingSeconds:confirmed?today.dailyRemainingSeconds:null,
    weekRemainingSeconds:confirmed?weekRemaining:null,
    usedRestSeconds:confirmed?today.restSeconds:null,
    weekUsedRestSeconds:confirmed && occupancy.status==='confirmed'?occupancy.weekUsedSeconds:null,
  };

  // 周中预排模板可能在零点改变回退周表，因此执行修订以自然日为界。
  const localDay=dateMs(time.today)/DAY_MS;
  const revision=storedRevision+localDay;
  const usageRevision=evidence.executionSequence+revision;
  requirePlan(validSeconds(revision) && validSeconds(usageRevision),'PLAN_REVISION_OVERFLOW');
  const payload={schemaVersion:1,childId,bindingId,policyVersion,revision,usageRevision,
    weekStart:time.week,days,fallback,balance};
  return {...payload,digest:await canonicalHash(payload)};
}

export function checkUsagePlanCursor(projected, cursor) {
  if (!cursor) return;
  requirePlan(cursor && typeof cursor==='object' && !Array.isArray(cursor) &&
    Object.keys(cursor).length===6 && Object.keys(cursor).every(k=>
      ['childId','bindingId','policyVersion','revision','usageRevision','digest'].includes(k)) &&
    ID.test(cursor.childId ?? '') && ID.test(cursor.bindingId ?? '') &&
    validSeconds(cursor.policyVersion) && validSeconds(cursor.revision) && validSeconds(cursor.usageRevision) &&
    typeof cursor.digest==='string' && /^[a-f0-9]{64}$/.test(cursor.digest),'PLAN_CURSOR_INVALID');
  requirePlan(cursor.childId===projected.childId && cursor.bindingId===projected.bindingId,'PLAN_SCOPE_CHANGED');
  requirePlan(projected.policyVersion>=cursor.policyVersion && projected.revision>=cursor.revision &&
    projected.usageRevision>=cursor.usageRevision,'PLAN_VERSION_ROLLBACK');
  const equal=projected.policyVersion===cursor.policyVersion && projected.revision===cursor.revision &&
    projected.usageRevision===cursor.usageRevision;
  requirePlan(!equal || projected.digest===cursor.digest,'PLAN_DIGEST_CONFLICT');
}
