import { TIME_WINDOW_DAYS } from '../../../extension/core/time-windows.js';
import { END, TYPES, budgetTemplate, routineTemplate } from './usagePlanCalendar.mjs';

const WEEK_REST = 1260;
const REST = { min: 120, standard: 180, max: 240, adjustable: true };
const COMPOSITE = { min: 60, standard: 60, max: 60, adjustable: false };
const SLEEP = { name: '睡觉时间', icon: '☾', color: '#3978cd', open: [], adjustable: false };
const STUDY = { name: '学习时间', icon: '▤', color: '#ce9c42', open: ['composite'], adjustable: true };
const FREE = { name: '自由时间', icon: '☀', color: '#229987', open: TYPES, adjustable: true };

function dayRoutines(day) {
  const afternoon = day < 5 ? 930 : 1020;
  const evening = day < 5 ? 1380 : day === 5 ? 1260 : 1320;
  return [
    { id: 'sleep', start: 0, end: 420, ...SLEEP },
    { id: 'morning-study', start: 420, end: 745, ...STUDY },
    { id: 'midday-free', start: 745, end: 805, ...FREE },
    { id: 'afternoon-study', start: 805, end: afternoon, ...STUDY },
    { id: 'afternoon-free', start: afternoon, end: 1140, ...FREE },
    { id: 'evening-study', start: 1140, end: evening, ...STUDY },
    { id: 'evening-free', start: evening, end: END, ...FREE },
  ];
}

function time(minute) {
  const twoDigits = value => String(value).padStart(2, '0');
  return twoDigits(Math.floor(minute / 60)) + ':' + twoDigits(minute % 60);
}

function windowsFor(routines, type) {
  const windows = [];
  for (const row of routines) {
    if (!row.open.includes(type)) continue;
    const start = time(row.start);
    const end = time(row.end);
    if (windows.at(-1)?.end === start) windows.at(-1).end = end;
    else windows.push({ start, end });
  }
  return windows;
}

export function newProfileTimeDefaults(week) {
  const days = TIME_WINDOW_DAYS.map((_, day) => dayRoutines(day));
  const byWeekday = project => Object.fromEntries(TIME_WINDOW_DAYS.map((day, index) => [day, project(days[index])]));
  const routines = routineTemplate({
    default: { ...STUDY, name: '默认例程', adjustable: false },
    days: days.map(rows => ({
      routines: rows,
      allow: [{ start: rows[0].end, end: END, open: TYPES }],
      maxAdded: 60,
    })),
  });
  const budgets = budgetTemplate({
    weekRest: WEEK_REST,
    days: days.map(() => ({ composite: COMPOSITE, rest: REST })),
  });
  return {
    config: {
      dailyRestQuota: REST.standard,
      dailyUndeterminedQuota: COMPOSITE.standard,
      weeklyRestQuota: WEEK_REST,
      timeQuota: {
        accountingVersion: 1,
        daily: byWeekday(() => ({
          studyMinutes: null, restMinutes: REST.standard, compositeMinutes: COMPOSITE.standard, onlineMinutes: null,
        })),
        weekly: { restMinutes: WEEK_REST },
      },
      timeWindows: {
        daily: byWeekday(rows => ({
          studyWindows: null,
          compositeWindows: windowsFor(rows, 'composite'),
          restWindows: windowsFor(rows, 'rest'),
        })),
      },
      downtimeConfig: {
        schemaVersion: 1,
        enabled: true,
        windowsByWeekday: byWeekday(rows => [{ start: time(rows[0].start), end: time(rows[0].end) }]),
        allowedWebsiteTypes: ['study', 'other'],
        allowedApplicationTypes: ['study', 'other'],
      },
    },
    templates: { routines: [{ start: week, value: routines }], budgets: [{ start: week, value: budgets }] },
  };
}
