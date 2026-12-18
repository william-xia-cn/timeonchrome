import { buildEffectiveTimeQuota, weeklyRestLimitFromConfig } from '../../../extension/core/quota-config.js';
import { effectiveTimeWindowsForDay, TIME_WINDOW_DAYS } from '../../../extension/core/time-windows.js';

export const TYPES = ['composite', 'rest'];
const DAY = 86400000;
const BJ = 8 * 3600000;
export const END = 1440;

export class PlanError extends Error {
  constructor(code, context = {}) { super(code); this.code = code; this.context = context; }
}
export function requirePlan(test, code, context) {
  if (!test) throw new PlanError(code, context);
}
export function dateMs(date) {
  const ms = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(date + 'T00:00Z') : NaN;
  requirePlan(Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date, 'INVALID_DATE');
  return ms;
}
export function addDays(date, days) { return new Date(dateMs(date) + days * DAY).toISOString().slice(0, 10); }
export function monday(date) { return addDays(date, -(new Date(dateMs(date)).getUTCDay() + 6) % 7); }
export function clock(now) {
  const local = new Date(now + BJ);
  const today = local.toISOString().slice(0, 10);
  return { today, week: monday(today), minute: Math.ceil(((now + BJ) % DAY) / 60000) };
}

export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export const applies = (versions, date) => versions.findLast(v => v.start <= date)?.value ?? versions[0].value;
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(key => keys.includes(key));
export const minute = (n, max = END) => Number.isInteger(n) && n >= 0 && n <= max;
const bool = n => typeof n === 'boolean';
const str = (n, max) => typeof n === 'string' && n.length > 0 && n.length <= max;
const id = n => typeof n === 'string' && /^[a-zA-Z0-9_-]{1,48}$/.test(n);
const grants = value => Array.isArray(value) && value.length <= 2 && new Set(value).size === value.length
  && value.every(type => TYPES.includes(type));
const ordered = value => TYPES.filter(type => value.includes(type));
const overlaps = (a, b) => a.start < b.end && b.start < a.end;

function visual(value, fallback = false) {
  requirePlan(exact(value, fallback ? ['name','icon','color','open','adjustable'] :
    ['id','name','icon','color','open','adjustable','start','end']) &&
    str(value.name, 60) && str(value.icon, 24) && /^#[a-fA-F0-9]{6}$/.test(value.color) &&
    grants(value.open) && (value.adjustable === undefined || bool(value.adjustable)), 'INVALID_ROUTINE');
  return { name: value.name, icon: value.icon, color: value.color, open: ordered(value.open), adjustable: value.adjustable === true };
}

export function routineTemplate(value) {
  requirePlan(exact(value, ['default','days']) && Array.isArray(value.days) && value.days.length === 7, 'INVALID_ROUTINE_TEMPLATE');
  const days = value.days.map(day => {
    requirePlan(exact(day, ['routines','allow','maxAdded']) && Array.isArray(day.routines) && day.routines.length <= 32 &&
      (day.allow === undefined || Array.isArray(day.allow) && day.allow.length <= 32) &&
      (day.maxAdded === undefined || minute(day.maxAdded)), 'INVALID_ROUTINE_DAY');
    const ids = new Set();
    const routines = day.routines.map(row => {
      const attrs = visual(row);
      requirePlan(id(row.id) && !ids.has(row.id) && minute(row.start, END - 1) &&
        minute(row.end) && row.end !== row.start, 'INVALID_ROUTINE_INTERVAL');
      ids.add(row.id);
      return { id: row.id, start: row.start, end: row.end, ...attrs };
    }).sort((a,b) => a.start - b.start || a.end - b.end);
    const allow = (day.allow ?? []).map(row => {
      requirePlan(exact(row, ['start','end','open']) && minute(row.start, END - 1) && minute(row.end)
        && row.start < row.end && grants(row.open), 'INVALID_ADDITION_PERMISSION');
      return { start: row.start, end: row.end, open: ordered(row.open) };
    }).sort((a,b) => a.start - b.start);
    requirePlan(allow.every((row,i) => i === 0 || !overlaps(allow[i-1],row)), 'OVERLAPPING_ADDITION_PERMISSION');
    return { routines, allow, maxAdded: day.maxAdded ?? 0 };
  });
  const result = { default: visual(value.default, true), days };
  for (let i = 0; i < 7; i++) dayFromTemplate(result, i);
  return result;
}

export function dayFromTemplate(template, day) {
  const prior = (day + 6) % 7;
  const slot = (row, weekday, start, end) => ({ ...row, id: weekday + ':' + row.id,
    templateId: weekday + ':' + row.id, source: 'template', start, end });
  const explicit = [
    ...template.days[prior].routines.filter(row => row.end < row.start && row.end > 0)
      .map(row => slot(row, prior, 0, row.end)),
    ...template.days[day].routines.map(row => slot(row, day, row.start, row.end < row.start ? END : row.end)),
  ].sort((a,b) => a.start - b.start);
  const rows = [];
  let end = 0;
  const fill = (start, end) => ({ ...template.default, id: 'daily', templateId: 'daily', source: 'template', start, end });
  for (const row of explicit) {
    requirePlan(row.start >= end, 'OVERLAPPING_ROUTINE', { weekday: day + 1, minute: row.start });
    if (row.start > end) rows.push(fill(end, row.start));
    rows.push(row);
    end = row.end;
  }
  if (end < END) rows.push(fill(end, END));
  return rows;
}

export function amountSeconds(minutes) { return minutes === null ? Infinity : Math.round(minutes*60); }
export const minuteAmount = seconds => seconds === Infinity ? null : seconds/60;
export function validBudgetAmount(minutes, max = END) {
  return minutes===null || typeof minutes==='number' && Number.isFinite(minutes) && minutes>=0 && minutes<=max &&
    Math.abs(minutes*60-Math.round(minutes*60))<1e-7;
}
const budgetValue = validBudgetAmount;
const n = value => value === null ? Infinity : value;
export function budgetBand(value) {
  requirePlan(exact(value, ['min','standard','max','adjustable']) && budgetValue(value.min)
    && budgetValue(value.standard) && budgetValue(value.max) && n(value.min) <= n(value.standard)
    && n(value.standard) <= n(value.max) && (value.adjustable === undefined || bool(value.adjustable)), 'INVALID_BUDGET_RANGE');
  return { min: value.min, standard: value.standard, max: value.max, adjustable: value.adjustable === true };
}
export function budgetTemplate(value) {
  requirePlan(exact(value, ['weekRest','days']) && budgetValue(value.weekRest, 7 * END) &&
    Array.isArray(value.days) && value.days.length === 7, 'INVALID_BUDGET_TEMPLATE');
  return { weekRest: value.weekRest, days: value.days.map(day => {
    requirePlan(exact(day, TYPES), 'INVALID_BUDGET_DAY');
    return { composite: budgetBand(day.composite), rest: budgetBand(day.rest) };
  }) };
}

function numberFromTime(s) {
  const m = /^(\d\d?):([0-5]\d)$/.exec(String(s));
  if (!m) return NaN;
  const minute = Number(m[1]) * 60 + Number(m[2]);
  return minute <= END ? minute : NaN;
}
const windowsContain = (list, min) => list === null || list.some(row => min >= numberFromTime(row.start) && min < numberFromTime(row.end));
const legacyForDay = (config, i) => effectiveTimeWindowsForDay(config, TIME_WINDOW_DAYS[i]);
const bounds = (val, max = END) => Number.isFinite(val) ? Math.max(0, Math.min(max, Math.floor(val))) : null;

export function initialTemplates(config, start) {
  const quotas = buildEffectiveTimeQuota(config);
  const base = { name: '日常', icon: '◷', color: '#427d75', open: [], adjustable: false };
  const routine = routineTemplate({ default: base, days: TIME_WINDOW_DAYS.map((_, i) => {
    const legacy = legacyForDay(config, i);
    const endpoints = [...new Set([0, END, ...TYPES.flatMap(type => (legacy[type + 'Windows'] ?? [])
      .flatMap(row => [numberFromTime(row.start),numberFromTime(row.end)]).filter(Number.isFinite))])].sort((a,b) => a-b);
    return { routines: endpoints.slice(0,-1).map((start, j) => ({ ...base,
      name: '原时段', id: 'legacy-' + j, start, end: endpoints[j+1],
      open: TYPES.filter(type => windowsContain(legacy[type + 'Windows'],start)) })) };
  }) });
  const budget = budgetTemplate({ weekRest: bounds(weeklyRestLimitFromConfig(config, quotas).value, END * 7),
    days: TIME_WINDOW_DAYS.map(day => Object.fromEntries(TYPES.map(type => {
      const value = bounds(quotas.daily[day][type + 'Minutes']);
      return [type, { min: value, standard: value, max: value, adjustable: false }];
    }))) });
  return { routines: [{ start, value: routine }], budgets: [{ start, value: budget }] };
}

export function generatedWeek(templates, weekStart) {
  const budget = applies(templates.budgets,weekStart);
  return { weekStart, weekRest: budget.weekRest, days: Array.from({length:7}, (_,i) => {
    const date = addDays(weekStart, i);
    return { date, routines: dayFromTemplate(applies(templates.routines,date),i), budgets: structuredClone(budget.days[i]),
      budgetSource: { composite: 'template', rest: 'template' } };
  }) };
}

export function legacyComparison(plan, config) {
  return plan.days.map((day, i) => {
    const old = legacyForDay(config, i);
    const compatibility = TYPES.filter(type => !day.routines.some(row => row.open.includes(type)))
      .map(type => ({ type, start: 1439, end: END }));
    const difference = {};
    for (const type of ['study',...TYPES]) {
      let opened = 0, closed = 0, wasOpen = 0;
      let pos = 0;
      for (let min = 0; min < END; min++) {
        while (min >= day.routines[pos].end) pos++;
        const before = windowsContain(old[type + 'Windows'], min);
        const after = type === 'study' || day.routines[pos].open.includes(type)
          || compatibility.some(row => row.type === type && min >= row.start && min < row.end);
        if (before) wasOpen++;
        if (!before && after) opened++;
        if (before && !after) closed++;
      }
      difference[type] = { opened, closed, wasOpen };
    }
    return { date: day.date, difference, compatibility, legacyLearning: old.studyWindows };
  });
}

export function clip(rows, start, end) {
  return rows.filter(row => row.start < end && row.end > start).map(row =>
    ({ ...row, start: Math.max(start,row.start), end: Math.min(end,row.end) }));
}
export function coalesce(rows) {
  const result = [];
  for (const row of rows) {
    const previous = result.at(-1);
    if (previous && previous.end === row.start &&
      same({ ...previous, start: row.start, end: row.end }, row)) previous.end = row.end;
    else if (row.start < row.end) result.push({ ...row });
  }
  return result;
}
export function replace(rows, start, end, replacement) {
  return coalesce([...clip(rows,0,start), ...replacement, ...clip(rows,end,END)]);
}
export function singleRoutine(input, source) {
  const attrs = visual(input);
  requirePlan(id(input.id) && minute(input.start,END-1) && minute(input.end)
    && input.start < input.end, 'INVALID_ACTUAL_ROUTINE_INTERVAL');
  return { id: input.id, start: input.start, end: input.end, ...attrs, source };
}
