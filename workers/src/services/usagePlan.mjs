import { END, TYPES, PlanError, requirePlan, addDays, monday, dateMs, applies, minute,
  same, routineTemplate, budgetTemplate, budgetBand, dayFromTemplate, generatedWeek,
  singleRoutine, clip, coalesce, replace, amountSeconds, minuteAmount, validBudgetAmount } from './usagePlanCalendar.mjs';

import { occupancy, validSeconds } from './usagePlanEvidence.mjs';

const valueOf = value => value === null ? Infinity : value;
const fromNumber = value => value === Infinity ? null : value;
const clamp = (value, min, max) => fromNumber(Math.max(valueOf(min),Math.min(valueOf(max),valueOf(value))));
const dayIndex = date => (new Date(dateMs(date)).getUTCDay() + 6) % 7;
const has = (o, key) => Object.hasOwn(o, key);
const passed = (date,time) => date < time.today ? END : date === time.today ? time.minute : 0;

function recordTemplate(versions, start, value, source) {
  return [...versions.filter(v => v.start !== start), { start, value, ...source }].sort((a,b) => a.start.localeCompare(b.start));
}

const templateId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,48}$/.test(value);
const templateName = value => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 60;

export function templateLibrary(templates, time) {
  return templates.library ?? {
    routine:[{id:'current',name:'当前例程',template:applies(templates.routines,time.today)}],
    budget:[{id:'current',name:'当前预算',template:applies(templates.budgets,time.week)}],
  };
}

function requestedTemplate(templates, operation, kind, time) {
  if (operation.templateId === undefined && operation.templateName === undefined)
    return {value:operation.template};
  requirePlan(templateId(operation.templateId) &&
    (operation.templateName === undefined || templateName(operation.templateName)), 'INVALID_TEMPLATE_SOURCE');
  const entry=templateLibrary(templates,time)[kind].find(row=>row.id===operation.templateId);
  requirePlan(entry && (operation.templateName === undefined || operation.templateName===entry.name), 'INVALID_TEMPLATE_SOURCE');
  requirePlan(operation.template === undefined || same(
    (kind==='routine'?routineTemplate:budgetTemplate)(operation.template),entry.template), 'INVALID_TEMPLATE_SOURCE');
  return {value:entry.template,source:{templateId:entry.id,templateName:entry.name}};
}

export function dayRules(templates, day) {
  const template=applies(templates.routines,day.date);
  const i=dayIndex(day.date);
  const {allow,maxAdded}=day.authorization ?? template.days[i];
  return {allow,maxAdded,templateRoutines:dayFromTemplate(template,i),defaultRoutine:template.default};
}

function checkPermissions(day, start, end, open) {
  let minute = start;
  for (const row of clip(day.allow,start,end)) {
    if (row.start !== minute || !open.every(type => row.open.includes(type))) return false;
    minute = row.end;
  }
  return minute === end;
}
function totalChild(rows) {
  return rows.reduce((n,row) => n + (row.source === 'child' ? row.end - row.start : 0),0);
}
function notify(notices, notice) {
  const prior = notices.at(-1);
  if (prior?.end === notice.start && notice.end !== undefined &&
    same({...prior,start:notice.start,end:notice.end},notice)) prior.end = notice.end;
  else notices.push(notice);
}
function applyRoutineTemplate(day, before, next, time, notices) {
  const cutoff = passed(day.date,time);
  if (cutoff === END) return;
  const i = dayIndex(day.date);
  const oldRows = dayFromTemplate(before,i);
  const expected = dayFromTemplate(next,i);
  const priorRules=day.authorization ?? before.days[i];
  const explicit=day.authorization&&!day.authorization.inherited;
  const nextRules=explicit?day.authorization:{
    allow:coalesce([...clip(priorRules.allow,0,cutoff),...clip(next.days[i].allow,cutoff,END)]),
    maxAdded:next.days[i].maxAdded,
  };
  if (same(oldRows,expected) && same(priorRules.allow,nextRules.allow) && priorRules.maxAdded===nextRules.maxAdded) return;
  if (!explicit&&cutoff>0) day.authorization={...nextRules,inherited:true};
  const frozen = clip(day.routines,0,cutoff);
  let remaining = Math.max(0, nextRules.maxAdded - totalChild(frozen));
  const cuts = [...new Set([cutoff, END, ...[oldRows,expected,day.routines,nextRules.allow]
    .flatMap(rows => rows.flatMap(row => [row.start,row.end])).filter(n => n > cutoff && n < END)])].sort((a,b) => a-b);
  const revised = [...frozen];
  for (let j = 0; j < cuts.length - 1; j++) {
    const start = cuts[j], end = cuts[j+1];
    const at = rows => rows.find(row => row.start <= start && row.end > start);
    const old = at(oldRows), want = at(expected), actual = at(day.routines);
    const changedInterval = old.templateId !== want.templateId && want.templateId !== 'daily';
    const templateChange = actual.source === 'template' && !same(old,want);
    const conflict = actual.source !== 'template' && changedInterval;
    if (templateChange || conflict) {
      revised.push({ ...want,start,end });
      if (conflict) notify(notices,{ code:'TEMPLATE_REPLACED_ADJUSTMENT',date:day.date,start,end });
      continue;
    }
    if (actual.source === 'child') {
      const allowed = want.adjustable && checkPermissions(nextRules,start,end,actual.open);
      const keep = allowed ? Math.min(remaining,end-start) : 0;
      remaining -= keep;
      if (keep) revised.push({...actual,start,end:start+keep});
      if (start+keep < end) {
        revised.push({...want,start:start+keep,end});
        notify(notices,{code: allowed ? 'DAILY_ADDITION_LIMIT' : 'ADDITION_PERMISSION_CHANGED',date:day.date,start:start+keep,end});
      }
      continue;
    }
    revised.push({...actual,start,end});
  }
  day.routines = coalesce(revised);
}

function applyBandPatch(old, patch) {
  requirePlan(patch && Object.keys(patch).length &&
    Object.keys(patch).every(k => ['min','max','standard','adjustable'].includes(k)), 'INVALID_BUDGET_PATCH');
  const next = {...old,...patch};
  if (!has(patch,'standard')) next.standard = clamp(old.standard,next.min,next.max);
  return budgetBand(next);
}
function explicitStandard(previous, proposal, marked) {
  const rangeChanged = previous.min !== proposal.min || previous.max !== proposal.max;
  return marked || previous.standard !== proposal.standard &&
    (!rangeChanged || proposal.standard !== clamp(previous.standard,proposal.min,proposal.max));
}
function prepareBudgetTemplate(before, proposed, explicit) {
  requirePlan(Array.isArray(proposed?.days) && proposed.days.length === 7, 'INVALID_BUDGET_TEMPLATE');
  const raw = structuredClone(proposed);
  for (const [i, day] of (raw?.days ?? []).entries()) for (const type of TYPES) {
    const old = before.days[i]?.[type], band = day?.[type];
    if (old && band && !explicitStandard(old,band,explicit.has(i+':'+type)))
      band.standard = clamp(old.standard,band.min,band.max);
  }
  return budgetTemplate(raw);
}
function applyBudgetTemplate(week, before, next, time, notices, explicit) {
  if (before.weekRest !== next.weekRest) week.weekRest = next.weekRest;
  for (const [i, day] of week.days.entries()) {
    if (day.date < time.today) continue;
    for (const type of TYPES) {
      const a = before.days[i][type], b = next.days[i][type];
      const changeStandard = explicitStandard(a,b,explicit.has(i+':'+type));
      const patch = Object.fromEntries(Object.entries(b).filter(([k,v]) => v !== a[k] && k !== 'standard'));
      if (changeStandard) patch.standard = b.standard;
      if (!Object.keys(patch).length) continue;
      const previous = day.budgets[type].standard;
      const oldBand = day.budgets[type];
      const range = {...oldBand,...patch};
      // 一次修改的模板边界可以越过当期曾单独调整的另一侧边界。
      if (valueOf(range.min) > valueOf(range.max)) {
        if (has(patch,'min') && !has(patch,'max')) patch.max = patch.min;
        else if (has(patch,'max') && !has(patch,'min')) patch.min = patch.max;
      }
      if (changeStandard) patch.standard = clamp(patch.standard,has(patch,'min') ? patch.min : oldBand.min,
        has(patch,'max') ? patch.max : oldBand.max);
      const nextBand = applyBandPatch(oldBand,patch);
      day.budgets[type] = nextBand;
      if (has(patch,'standard')) day.budgetSource[type] = 'template';
      if (!has(patch,'standard') && previous !== nextBand.standard)
        notices.push({code:'BUDGET_CLAMPED',date:day.date,type,before:previous,after:nextBand.standard});
    }
  }
}

function dateDay(state,date, time, child = false) {
  requirePlan(dateMs(date) >= dateMs(time.today), 'PAST_DATE', {date});
  const w = monday(date);
  requirePlan(!child || w === time.week, 'ADJUSTMENT_OUTSIDE_CURRENT_WEEK', {date});
  const week = state.weeks[w];
  requirePlan(week, 'WEEK_OUTSIDE_PREVIEW', {date});
  return week.days[dayIndex(date)];
}

// 整数分钟按调整前标准预算加权，余数按日期确定分配，封顶后在余下日期继续。
export function allocate(amount, candidates) {
  const rows = candidates.map(row => ({...row,taken:0}));
  let remaining = amount;
  while (remaining > 0) {
    const live = rows.filter(row => row.taken < row.space);
    if (!live.length) break;
    const sum = live.reduce((n,row) => n + row.weight,0);
    const shares = live.map(row => ({row, exact: remaining * (sum ? row.weight / sum : 1 / live.length)}));
    const capped = shares.filter(({row,exact}) => row.space-row.taken <= exact);
    if (capped.length) {
      for (const {row} of capped) {
        remaining -= row.space-row.taken;
        row.taken = row.space;
      }
      continue;
    }
    for (const {row,exact} of shares) {
      const integer = Math.floor(exact);
      row.taken += integer;
      remaining -= integer;
    }
    const fraction = exact => exact-Math.floor(exact);
    shares.sort((a,b) => fraction(b.exact)-fraction(a.exact) || a.row.date.localeCompare(b.row.date));
    for (const {row} of shares) {
      if (!remaining) break;
      row.taken++;
      remaining--;
    }
  }
  return { rows, remaining };
}

function changeStandard(week, day, type, standard, link, time, usage, needs, notices) {
  const band = day.budgets[type];
  requirePlan(TYPES.includes(type) && band.adjustable && standard!==null && validBudgetAmount(standard) &&
    band.standard !== null && standard >= valueOf(band.min) && standard <= valueOf(band.max),
    'BUDGET_NOT_AUTHORIZED',{date:day.date,type});
  const delta = amountSeconds(standard) - amountSeconds(band.standard);
  if (!delta) return;
  if (link === true) {
    const later = week.days.filter(row => row.date > day.date && row.budgets[type].adjustable &&
      row.budgets[type].standard !== null).map(row => {
      const b = row.budgets[type];
      const used=occupancy(row,usage?.days?.[row.date]);
      const bound=delta>0 ? amountSeconds(b.standard)-amountSeconds(b.min) :
        amountSeconds(b.max ?? END)-amountSeconds(b.standard);
      if (bound>0 && delta>0 && row.date<=time.today && !used)
        needs.push({code:'OCCUPANCY_UNKNOWN',date:row.date,type});
      const space=delta>0 && type==='rest' && used
        ? Math.min(bound,Math.max(0,amountSeconds(b.standard)-used.restSeconds)) : bound;
      return {date:row.date,weight:amountSeconds(b.standard),space:Math.max(0,space)};
    });
    const allocation = allocate(Math.abs(delta),later);
    if (delta > 0 && allocation.remaining) {
      needs.push({code:'LINK_CAPACITY_INSUFFICIENT',date:day.date,maximumIncrease:minuteAmount(delta-allocation.remaining)});
    }
    if (delta < 0 && allocation.remaining) notices.push({code:'LINK_UNALLOCATED',date:day.date,minutes:minuteAmount(allocation.remaining)});
    for (const move of allocation.rows.filter(row => row.taken > 0)) {
      const laterDay = week.days.find(row => row.date === move.date);
      const initial = laterDay.budgets[type].standard;
      const final = minuteAmount(amountSeconds(initial) - Math.sign(delta)*move.taken);
      laterDay.budgets[type].standard = final;
      laterDay.budgetSource[type] = 'child';
      notices.push({code:'LINKED_BUDGET',date:move.date,type,before:initial,after:final});
    }
  }
  band.standard = standard;
  day.budgetSource[type] = 'child';
}

function excess(seconds, cap) { return Math.max(0,seconds-amountSeconds(cap)); }

export function assessBudgets(before, after, time, evidence, parentRestWarnings = undefined) {
  const blockers=[];
  const inspect=(scope,beforeCap,afterCap,beforeUsed,afterUsed,knownMinimum)=>{
    if(afterCap===null) return;
    if(beforeUsed===null || afterUsed===null) {
      const change={...scope,before:beforeCap,after:afterCap};
      if(!parentRestWarnings) blockers.push({code:'OCCUPANCY_UNKNOWN',...change});
      // 仅家长调低实际休息额度时，占用不会因本次操作变化。下界只用于判定超支，不作为余额。
      else if(validSeconds(knownMinimum) && knownMinimum>amountSeconds(afterCap))
        blockers.push({code:'BUDGET_EXCESS_WORSENED',...change});
      else parentRestWarnings.push({code:'PARENT_BUDGET_PENDING',...change});
    } else if(excess(afterUsed,afterCap)>excess(beforeUsed,beforeCap))
      blockers.push({code:'BUDGET_EXCESS_WORSENED',...scope,before:beforeCap,after:afterCap,usedBefore:beforeUsed,usedAfter:afterUsed});
  };
  for(const [key,next] of Object.entries(after.weeks)) {
    if(key>time.week) continue;
    const old=before.weeks[key];
    let weekBefore=0,weekAfter=0,unknown=false,newBorrow=false,observed=0;
    for(const [i,day] of next.days.entries()) {
      if(day.date>time.today) continue;
      const prior=old.days[i];
      const usage=evidence?.[key]?.days?.[day.date];
      const previous=occupancy(prior,usage), revised=occupancy(day,usage);
      const lowerBuffer=amountSeconds(day.budgets.composite.standard)<amountSeconds(prior.budgets.composite.standard);
      const lowerRest=amountSeconds(day.budgets.rest.standard)<amountSeconds(prior.budgets.rest.standard);
      const increases=previous && revised ? revised.restSeconds>previous.restSeconds : lowerBuffer;
      newBorrow||=Boolean(increases);
      if(previous && revised){weekBefore+=previous.restSeconds;weekAfter+=revised.restSeconds;}
      else {
        unknown=true;
        if(validSeconds(usage?.observedRestSeconds)) observed+=usage.observedRestSeconds;
      }
      if(lowerRest || increases)
        inspect({date:day.date,type:'rest'},prior.budgets.rest.standard,day.budgets.rest.standard,
          previous?.restSeconds??null,revised?.restSeconds??null,usage?.observedRestSeconds);
    }
    if(amountSeconds(next.weekRest)<amountSeconds(old.weekRest) || newBorrow)
      inspect({weekStart:key,type:'rest'},old.weekRest,next.weekRest,unknown?null:weekBefore,unknown?null:weekAfter,weekAfter+observed);
  }
  return blockers;
}

export function planOperation(initial, operation, time, usage, validateBudget = true) {
  const next = structuredClone(initial);
  const notices = [], blockers = [];
  let simulated = false;
  switch (operation.type) {
    case 'ensure': break;
    case 'save-template': {
      const {kind,id,name,template}=operation;
      requirePlan(['routine','budget'].includes(kind) && templateId(id) && templateName(name),'INVALID_TEMPLATE_LIBRARY_ENTRY');
      const library=templateLibrary(next.templates,time);
      const value=(kind==='routine'?routineTemplate:budgetTemplate)(template);
      requirePlan(library[kind].length<32 || library[kind].some(entry=>entry.id===id),'TEMPLATE_LIBRARY_FULL');
      next.templates.library={...library,[kind]:[...library[kind].filter(entry=>entry.id!==id),{id,name,template:value}]};
      break;
    }
    case 'routine-template': {
      const {value:input,source} = requestedTemplate(next.templates,operation,'routine',time);
      const value = routineTemplate(input);
      const start = operation.start;
      dateMs(start);
      requirePlan(start >= time.today,'PAST_TEMPLATE_START');
      next.templates.routines = recordTemplate(next.templates.routines,start,value,source);
      for (const week of Object.values(next.weeks)) for (const day of week.days) {
        const previous = applies(initial.templates.routines,day.date);
        const future = applies(next.templates.routines,day.date);
        if (!same(previous,future)) applyRoutineTemplate(day,previous,future,time,notices);
      }
      break;
    }
    case 'budget-template': {
      const start = operation.start;
      requirePlan(monday(start) === start && start >= time.week,'INVALID_BUDGET_START');
      const standardEdits = operation.standardEdits ?? [];
      requirePlan(Array.isArray(standardEdits) && standardEdits.length <= 14 &&
        standardEdits.every(key => typeof key === 'string' && /^[0-6]:(composite|rest)$/.test(key)), 'INVALID_BUDGET_EDITS');
      const explicit = new Set(standardEdits);
      const {value:input,source} = requestedTemplate(next.templates,operation,'budget',time);
      const value = source ? budgetTemplate(input) : prepareBudgetTemplate(applies(initial.templates.budgets,start),input,explicit);
      if (source) for (const [i] of value.days.entries()) for (const type of TYPES) explicit.add(i+':'+type);
      next.templates.budgets = recordTemplate(next.templates.budgets,start,value,source);
      for (const [key,week] of Object.entries(next.weeks)) {
        const previous = applies(initial.templates.budgets,key);
        const future = applies(next.templates.budgets,key);
        if (!same(previous,future)) applyBudgetTemplate(week,previous,future,time,notices,explicit);
      }
      break;
    }
    case 'actual-routines': {
      const day=dateDay(next,operation.date,time);
      const cutoff=passed(day.date,time);
      const previous=dayRules(next.templates,day);
      const raw=operation.routines ?? day.routines;
      requirePlan(Array.isArray(raw) && raw.length>0 && raw.length<=96,'INVALID_ACTUAL_ROUTINES');
      let edge=0;
      const parsed=raw.map(item=>{
        requirePlan(item && item.start===edge && minute(item.end) && item.end>edge,'INVALID_ACTUAL_ROUTINES');
        edge=item.end;
        const existing=day.routines.find(row=>row.id===item.id&&row.start<=item.start&&row.end>=item.end&&
          ['name','icon','color','open','adjustable'].every(key=>same(row[key],item[key])));
        if (existing) return {...existing,start:item.start,end:item.end};
        const {start,end,name,icon,color,open,adjustable}=item;
        const id=templateId(item.id)?item.id:'actual-'+start;
        const row=singleRoutine({id,start,end,name,icon,color,open,adjustable},'parent');
        return /^[0-6]:[a-zA-Z0-9_-]{1,48}$/.test(item.id??'') ? {...row,id:item.id} : row;
      });
      requirePlan(edge===END,'INVALID_ACTUAL_ROUTINES');
      const allow=operation.allow ?? previous.allow;
      const maxAdded=operation.maxAdded ?? previous.maxAdded;
      const normalized=routineTemplate({
        default:previous.defaultRoutine,
        days:Array.from({length:7},()=>({routines:[],allow,maxAdded})),
      }).days[0];
      const protectedPast=clip(previous.allow,0,cutoff);
      const rules={allow:coalesce([...protectedPast,...clip(normalized.allow,cutoff,END)]),maxAdded:normalized.maxAdded};
      const frozen=clip(day.routines,0,cutoff);
      let capacity=Math.max(0,rules.maxAdded-totalChild(frozen));
      const future=clip(parsed,cutoff,END).flatMap(row=>{
        if(row.source!=='child') return [row];
        const permitted=checkPermissions(rules,row.start,row.end,row.open);
        const keep=permitted?Math.min(capacity,row.end-row.start):0;
        capacity-=keep;
        return [...(keep?[{...row,end:row.start+keep}]:[]),
          ...clip(previous.templateRoutines,row.start+keep,row.end)];
      });
      day.routines=coalesce([...frozen,...future]);
      day.authorization=rules;
      break;
    }
    case 'insert-routine':
    case 'simulate-child-insert': {
      simulated = operation.type.startsWith('simulate');
      const input = operation.routine;
      requirePlan(input && minute(input.end) && minute(input.start,END-1) && input.end !== input.start,'INVALID_ACTUAL_ROUTINE_INTERVAL');
      const spans = input.end > input.start ? [[operation.date,input.start,input.end]] :
        [[operation.date,input.start,END],...(input.end > 0 ? [[addDays(operation.date,1),0,input.end]] : [])];
      for (const [date,start,end] of spans) {
        const day = dateDay(next,date,time,simulated);
        requirePlan(start >= passed(date,time),'PAST_ROUTINE_INTERVAL',{date,start});
        const row = singleRoutine({...input,start,end},simulated ? 'child' : 'parent');
        requirePlan(!day.routines.some(item => item.source !== 'template' && item.id === row.id), 'DUPLICATE_ROUTINE_ID',{date});
        if (!simulated) requirePlan(clip(day.routines,start,end).every(item => item.source === 'template'),
          'OVERLAPPING_ACTUAL_ROUTINE',{date,start,end});
        if (simulated) {
          const rule = dayRules(next.templates,day);
          requirePlan(clip(day.routines,start,end).every(item => item.adjustable),'ROUTINE_LOCKED',{date,start,end});
          requirePlan(checkPermissions(rule,start,end,row.open),'ADDITION_NOT_AUTHORIZED',{date,start,end});
        }
        day.routines = replace(day.routines,start,end,[row]);
        if (simulated) {
          const limit = dayRules(next.templates,day).maxAdded;
          requirePlan(totalChild(day.routines) <= limit,'DAILY_ADDITION_LIMIT',{date,limit});
        }
      }
      break;
    }
    case 'edit-routine': {
      const day = dateDay(next,operation.date,time);
      const current = day.routines.find(row => row.start === operation.start && row.id === operation.id);
      requirePlan(current && current.end > passed(day.date,time),'ADJUSTMENT_NOT_FOUND',{date:day.date});
      const start = Math.max(current.start,passed(day.date,time));
      const row = singleRoutine({ ...operation.routine,start,end:current.end },'parent');
      day.routines = replace(day.routines,start,current.end,[row]);
      break;
    }
    case 'remove-routine':
    case 'simulate-child-cancel': {
      simulated = operation.type.startsWith('simulate');
      const day = dateDay(next,operation.date,time,simulated);
      const cutoff = passed(day.date,time);
      const targets = day.routines.filter(row => row.source !== 'template' && row.id === operation.id && row.end > cutoff);
      requirePlan(targets.length && (!simulated || targets.every(row => row.source === 'child')),'ADJUSTMENT_NOT_FOUND',{date:day.date});
      const template = dayFromTemplate(applies(next.templates.routines,day.date),dayIndex(day.date));
      for (const row of targets) {
        const start = Math.max(row.start,cutoff);
        day.routines = replace(day.routines,start,row.end,clip(template,start,row.end));
      }
      break;
    }
    case 'actual-budget': {
      const day = dateDay(next,operation.date,time);
      requirePlan(TYPES.includes(operation.category),'INVALID_BUDGET_CATEGORY');
      const band = applyBandPatch(day.budgets[operation.category],operation.patch);
      const before = day.budgets[operation.category].standard;
      day.budgets[operation.category] = band;
      if (before !== band.standard && !has(operation.patch,'standard'))
        notices.push({code:'BUDGET_CLAMPED',date:day.date,type:operation.category,before,after:band.standard});
      if (before !== band.standard) day.budgetSource[operation.category] = 'parent';
      break;
    }
    case 'actual-week': {
      const week = has(next.weeks,operation.weekStart) && next.weeks[operation.weekStart];
      requirePlan(week && operation.weekStart >= time.week && (validBudgetAmount(operation.weekRest, 7*END)),
        'INVALID_WEEK_BUDGET');
      week.weekRest = operation.weekRest;
      break;
    }
    case 'simulate-child-budget': {
      simulated = true;
      const day = dateDay(next,operation.date,time,true);
      changeStandard(next.weeks[time.week],day,operation.category,operation.standard,operation.link,time,usage?.[time.week],blockers,notices);
      break;
    }
    default: throw new PlanError('UNKNOWN_PLAN_OPERATION');
  }
  if (validateBudget) blockers.push(...assessBudgets(initial,next,time,usage));
  return { next, notices, blockers, simulated };
}

export function materialize(templates, weeks, time) {
  const results = {...weeks};
  for (const key of [time.week,addDays(time.week,7)]) {
    if (!has(results,key)) results[key] = generatedWeek(templates,key);
  }
  return {templates,weeks:results};
}
