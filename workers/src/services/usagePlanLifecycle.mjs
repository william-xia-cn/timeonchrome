import { END, PlanError, addDays, amountSeconds, minuteAmount, monday, requirePlan, validBudgetAmount } from './usagePlanCalendar.mjs';
import { allocate } from './usagePlan.mjs';
import { budgetOverview } from './usagePlanEvidence.mjs';

const requestId = value => typeof value==='string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value);

export function applyBudgetDayEnd(week, date, time, evidence) {
  requirePlan(date<time.today && monday(date)===time.week && week.weekStart===time.week,'DAY_END_OUTSIDE_CURRENT_WEEK',{date});
  const stored=week.dayEnds?.[date];
  if(stored) return {record:stored,replayed:true};

  const basis=budgetOverview(week,evidence,time.today);
  const finalDay=week.days.find(day=>day.date===date);
  const used=basis.days[date];
  if(!finalDay || used?.status!=='confirmed' || basis.status!=='confirmed')
    return {blocker:{code:'DAY_END_EVIDENCE_PENDING',date,weekStart:week.weekStart}};
  const dayCap=amountSeconds(finalDay.budgets.rest.standard);
  const surplus=Number.isFinite(dayCap)?Math.max(0,dayCap-used.restSeconds):null;
  const available=basis.weekRemainingSeconds??Infinity;
  const remainingDays=week.days.filter(day=>day.date>date&&day.date>=time.today);
  const scheduled=remainingDays.reduce((sum,day)=>{
    const alreadyUsed=basis.days[day.date]?.restSeconds??0;
    return sum+Math.max(0,amountSeconds(day.budgets.rest.standard)-alreadyUsed);
  },0);
  const unused=available===Infinity ? Infinity : Math.max(0,available-scheduled);
  const candidates=remainingDays.filter(day=>day.budgets.rest.adjustable && day.budgets.rest.standard!==null)
    .map(day=>({date:day.date,weight:amountSeconds(day.budgets.rest.standard),
      space:amountSeconds(day.budgets.rest.max??END)-amountSeconds(day.budgets.rest.standard)}))
    .filter(day=>day.space>0);
  const totalCapacity=candidates.reduce((n,day)=>n+day.space,0);
  const give=Math.min(surplus??0,unused,totalCapacity);
  const distributed=allocate(give,candidates).rows.filter(row=>row.taken>0);
  const changes=distributed.map(row=>{
    const day=week.days.find(item=>item.date===row.date);
    const beforeSeconds=amountSeconds(day.budgets.rest.standard);
    const afterSeconds=beforeSeconds+row.taken;
    day.budgets.rest.standard=minuteAmount(afterSeconds);
    day.budgetSource.rest='day-end';
    return {date:day.date,beforeSeconds,afterSeconds,addedSeconds:row.taken};
  });
  const record={date,basis:evidence.fingerprint,surplusSeconds:surplus,
    unplannedSeconds:Number.isFinite(unused)?unused:null,capacitySeconds:totalCapacity,
    distributedSeconds:changes.reduce((sum,row)=>sum+row.addedSeconds,0),changes};
  (week.dayEnds??={})[date]=record;
  return {record,replayed:false};
}

/** 阶段三的隔离入库夹具使用此构造器；未对设备或家长公开申请写入口。 */
export function recordBudgetRequest(week, input, time) {
  const {id,minutes}=input;
  requirePlan(week.weekStart===time.week && requestId(id) && minutes!==null &&
    validBudgetAmount(minutes,7*END) && minutes>0,'INVALID_NEXT_WEEK_REQUEST');
  const value={id,targetWeek:addDays(time.week,7),requestedSeconds:amountSeconds(minutes),status:'pending'};
  const current=(week.nextWeekRequests??=[]);
  const prior=current.find(row=>row.id===id);
  if(prior) {
    if(prior.requestedSeconds!==value.requestedSeconds || prior.targetWeek!==value.targetWeek)
      throw new PlanError('NEXT_WEEK_REQUEST_CONFLICT',{id});
    return prior;
  }
  requirePlan(current.length<32,'TOO_MANY_NEXT_WEEK_REQUESTS');
  current.push(value);
  return value;
}

export function decideBudgetRequest(state, operation, time) {
  const {id,decision}=operation;
  requirePlan(requestId(id) && ['approve','partial','reject'].includes(decision),'INVALID_NEXT_WEEK_DECISION');
  const current=state.weeks[time.week], target=addDays(time.week,7);
  const record=current.nextWeekRequests?.find(item=>item.id===id);
  requirePlan(record && record.targetWeek===target,'NEXT_WEEK_REQUEST_NOT_CURRENT',{id});
  const minutes=operation.minutes;
  const approvedSeconds = decision==='approve' ? record.requestedSeconds : decision==='reject' ? 0 : amountSeconds(minutes);
  requirePlan(decision==='partial' ? minutes!==null && validBudgetAmount(minutes,7*END) &&
    approvedSeconds>0 && approvedSeconds<record.requestedSeconds : minutes===undefined,'INVALID_NEXT_WEEK_APPROVAL',{id});
  if(record.status!=='pending') {
    requirePlan(record.status===decision && record.approvedSeconds===approvedSeconds,'NEXT_WEEK_DECISION_CONFLICT',{id});
    return {id,targetWeek:target,decision,approvedSeconds,replayed:true};
  }
  if(approvedSeconds>0) {
    const week=state.weeks[target];
    requirePlan(week && week.weekRest!==null,'NEXT_WEEK_BUDGET_NOT_FINITE',{id});
    const total=amountSeconds(week.weekRest)+approvedSeconds;
    requirePlan(total<=7*END*60,'NEXT_WEEK_BUDGET_LIMIT',{id});
    week.weekRest=minuteAmount(total);
  }
  Object.assign(record,{status:decision,approvedSeconds,decidedDate:time.today});
  return {id,targetWeek:target,decision,approvedSeconds,replayed:false};
}
