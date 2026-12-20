import { END, PlanError, clip, minute, replace, requirePlan, same } from './usagePlanCalendar.mjs';
import { assessBudgets, dayRules } from './usagePlan.mjs';
import { occupancy } from './usagePlanEvidence.mjs';

const totalChild = rows => rows.reduce((minutes,row)=>minutes+(row.source==='child'?row.end-row.start:0),0);
const hasRest = row => row.open.includes('rest');
const shape = (value,keys) => value && typeof value==='object' && !Array.isArray(value) &&
  Object.keys(value).length===keys.length && Object.keys(value).every(key=>keys.includes(key));

function permission(rules, start, end) {
  const grants=clip(rules.allow,start,end);
  if (!grants.length || grants[0].start!==start || grants.at(-1).end!==end ||
      grants.some((row,i)=>!hasRest(row) || (i>0 && grants[i-1].end!==row.start))) return [];
  return grants[0].open.filter(category=>grants.every(row=>row.open.includes(category)));
}

function moveRoutine(day, rules, operation, cutoff, draftOriginals) {
  const {start,end,target}=operation;
  const duration=end-start, targetEnd=target+duration;
  requirePlan(minute(start,END-1)&&minute(end)&&minute(target,END-1)&&duration>0&&duration<=30&&
    targetEnd<=END&&start>=cutoff&&target>=cutoff&&(targetEnd<=start||target>=end), 'INVALID_ROUTINE_MOVE',{date:day.date});
  const source=day.routines.find(row=>row.start<=start&&row.end>=end);
  const destination=day.routines.find(row=>row.start<=target&&row.end>=targetEnd);
  const sourcePermitted=source&&hasRest(source)&&permission(rules,start,end).includes('rest');
  const open=permission(rules,target,targetEnd);
  const targetBoundary=rules.allow.some(row=>row.start===target)||destination?.start===target;
  requirePlan(sourcePermitted&&destination?.adjustable&&destination.source!=='child'&&open.includes('rest')&&
    (target%15===0||targetBoundary),'ROUTINE_MOVE_NOT_AUTHORIZED',{date:day.date});

  let original;
  if (source.source==='child') {
    requirePlan(source.start===start&&source.end===end,'ROUTINE_MOVE_SOURCE_INVALID',{date:day.date});
    original=draftOriginals.get(source.id)??clip(rules.templateRoutines,start,end);
    draftOriginals.delete(source.id);
  } else {
    requirePlan(source.adjustable,'ROUTINE_MOVE_SOURCE_INVALID',{date:day.date});
    const remaining=rules.maxAdded-totalChild(day.routines);
    const anchored=source.start+Math.floor((start-source.start)/30)*30;
    requirePlan(start===Math.max(anchored,cutoff)&&end===Math.min(anchored+30,source.end,start+remaining),
      'ROUTINE_MOVE_SOURCE_INVALID',{date:day.date});
    original=[{...rules.defaultRoutine,id:'daily',templateId:'daily',source:'template',start,end}];
  }

  const id='move-'+target;
  draftOriginals.set(id,clip(day.routines,target,targetEnd));
  const row={...source,id,name:'自由时间',source:'child',start:target,end:targetEnd,open,adjustable:true};
  delete row.templateId;
  day.routines=replace(replace(day.routines,start,end,original),target,targetEnd,[row]);
}

function distribute(candidates, amount) {
  let remaining=amount, pool=candidates;
  while (remaining>0&&pool.length) {
    const totalWeight=pool.reduce((sum,row)=>sum+row.weight,0);
    const denominator=totalWeight||pool.length;
    const shares=pool.map(row=>({row,numerator:remaining*(totalWeight?row.weight:1)}));
    const capped=shares.filter(({row,numerator})=>numerator>=row.capacity*denominator);
    if (capped.length) {
      for (const {row} of capped) {
        row.minutes=row.capacity;
        remaining-=row.minutes;
      }
      pool=pool.filter(row=>!row.minutes);
      continue;
    }
    for (const {row,numerator} of shares) {
      row.minutes=Math.floor(numerator/denominator);
      remaining-=row.minutes;
    }
    shares.sort((a,b)=>(b.numerator%denominator)-(a.numerator%denominator)||a.row.index-b.row.index);
    for (const {row} of shares.slice(0,remaining)) row.minutes++;
    break;
  }
}

function adjustBudget(week,index,operation,time,evidence,notices) {
  const day=week.days[index], band=day.budgets.rest;
  requirePlan(band.adjustable&&Number.isFinite(band.standard),'BUDGET_NOT_AUTHORIZED',{date:day.date});
  const used=row=>Math.ceil((occupancy(row,evidence?.days?.[row.date])?.restSeconds??0)/60);
  const floor=row=>Math.max(row.budgets.rest.min,used(row));
  const bounded=Math.min(band.max??END,Math.max(Math.min(band.standard,floor(day)),operation.standard));
  const delta=bounded-band.standard;
  if(bounded!==operation.standard) notices.push({code:'BUDGET_CLAMPED',date:day.date,requested:operation.standard,standard:bounded});
  if(!delta) return;
  const increasing=delta>0;
  if(operation.link) {
    const candidates=week.days.slice(index+1).flatMap((row,i)=>{
      const {adjustable,standard,max}=row.budgets.rest;
      if(!adjustable||!Number.isFinite(standard)||row.date<time.today||operation.pinned.includes(row.date)) return [];
      const capacity=Math.floor(increasing?standard-floor(row):(max??END)-standard);
      return capacity>0?[{day:row,index:index+i+1,weight:standard,capacity,minutes:0}]:[];
    });
    const transferable=Math.min(candidates.reduce((sum,row)=>sum+row.capacity,0),Math.floor(Math.abs(delta)));
    distribute(candidates,transferable);
    for (const entry of candidates.filter(row=>row.minutes>0)) {
      const rest=entry.day.budgets.rest, before=rest.standard;
      rest.standard+=increasing?-entry.minutes:entry.minutes;
      entry.day.budgetSource.rest='child';
      notices.push({code:'LINKED_BUDGET',date:entry.day.date,before,standard:rest.standard});
    }
    if(transferable<Math.abs(delta)) notices.push({code:'LINK_CAPACITY_INSUFFICIENT',date:day.date,requested:Math.abs(delta),allocated:transferable});
    band.standard=increasing?band.standard+transferable:bounded;
  } else band.standard=bounded;
  if(delta<0||band.standard!==bounded-delta) day.budgetSource.rest='child';
}

export function adjustUsagePlanWeek(state,weekStart,operations,time,evidence) {
  const week=structuredClone(state.weeks[weekStart]);
  const dates=week.days.map(row=>row.date);
  const originals=new Map(), notices=[], blockers=[];
  for(const operation of operations) {
    const index=dates.indexOf(operation?.date);
    requirePlan(index>=0&&operation.date>=time.today,'PLAN_DATE_NOT_EDITABLE',{date:operation?.date});
    const day=week.days[index];
    if(operation.kind==='move') {
      requirePlan(shape(operation,['kind','date','start','end','target']),'PLAN_INTENT_INVALID');
      if(!originals.has(day.date)) originals.set(day.date,new Map());
      moveRoutine(day,dayRules(state.templates,day),operation,day.date===time.today?time.minute:0,originals.get(day.date));
      continue;
    }
    requirePlan(operation.kind==='budget'&&shape(operation,['kind','date','standard','link','pinned'])&&
      minute(operation.standard)&&typeof operation.link==='boolean'&&Array.isArray(operation.pinned)&&
      operation.pinned.length<=7&&new Set(operation.pinned).size===operation.pinned.length&&
      operation.pinned.every(date=>dates.includes(date)),'PLAN_INTENT_INVALID');
    adjustBudget(week,index,operation,time,evidence,notices);
  }
  const before=state.weeks[weekStart];
  for (const [index,day] of week.days.entries()) {
    const previous=before.days[index];
    if(!same(previous.routines,day.routines)&&totalChild(day.routines)>dayRules(state.templates,day).maxAdded)
      throw new PlanError('DAILY_ADDITION_LIMIT',{date:day.date});
    if(day.date!==time.today||previous.budgets.rest.standard===day.budgets.rest.standard) continue;
    const used=occupancy(previous,evidence?.days?.[day.date]);
    if(!used||used.restSeconds>180) blockers.push({code:used?'BUDGET_ALREADY_CONSUMED':'OCCUPANCY_UNKNOWN',date:day.date});
  }
  const next={...state,weeks:{...state.weeks,[weekStart]:week}};
  blockers.push(...assessBudgets(state,next,time,{[weekStart]:evidence}));
  return {next,notices,blockers};
}
