import assert from 'node:assert/strict';
import { applies, clock, initialTemplates } from '../../workers/src/services/usagePlanCalendar.mjs';
import { materialize, planOperation, templateLibrary } from '../../workers/src/services/usagePlan.mjs';
import { adjustUsagePlanWeek } from '../../workers/src/services/usagePlanWeek.mjs';

const time = clock(Date.parse('2026-12-17T09:00:00+08:00'));
const date = time.today;
const weekStart = time.week;
const index = 3;
const original = { min: 120, standard: 120, max: 240, adjustable: true };
const reduced = { min: 60, standard: 60, max: 120, adjustable: true };
const dayNames = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const config = {
  timeQuota: {
    weekly: { restMinutes: 600 },
    daily: Object.fromEntries(dayNames.map(day => [day, { restMinutes: 120, compositeMinutes: 120 }])),
  },
};
const evidence = (actualRestSeconds = 160) => ({
  [weekStart]: {
    days: { [date]: { status: 'confirmed', actualRestSeconds, actualCompositeSeconds: 20 } },
  },
});
const initial = materialize(initialTemplates(config, weekStart), {}, time);
const budget = (state, category) => state.weeks[weekStart].days[index].budgets[category];
const actual = (category, patch) => ({ type: 'actual-budget', date, category, patch });

// 对同一用量证据重放 Guardian 操作，核对预览和保存后的计划一致。
function previewAndApply(state, operation, check) {
  const before = structuredClone(state);
  const preview = planOperation(state, operation, time, evidence());
  assert.deepEqual(preview.blockers, []);
  assert.deepEqual(state, before);
  check(preview.next);

  const application = planOperation(state, operation, time, evidence());
  assert.deepEqual(application, preview);
  const persisted = JSON.parse(JSON.stringify(application.next));
  const readback = materialize(persisted.templates, persisted.weeks, time);
  assert.deepEqual(readback, preview.next);
  return readback;
}

let state = initial;
for (const category of ['rest', 'composite']) {
  for (const band of [original, reduced, original]) {
    state = previewAndApply(state, actual(category, band), result => {
      assert.deepEqual(budget(result, category), band);
      assert.equal(result.weeks[weekStart].weekRest, 600);
      assert.deepEqual(result.templates, state.templates);
      assert.deepEqual(result.weeks[weekStart].days.filter(row => row.date !== date),
        state.weeks[weekStart].days.filter(row => row.date !== date));
      const other = category === 'rest' ? 'composite' : 'rest';
      assert.deepEqual(budget(result, other), budget(state, other));
    });
  }
}

let libraryState = initial;
for (const band of [original, reduced, original]) {
  const name = '日休息预算';
  const template = structuredClone(applies(libraryState.templates.budgets, weekStart));
  template.days[index].rest = band;
  libraryState = previewAndApply(libraryState, {
    type: 'save-template', kind: 'budget', id: 'daily-rest', name, template,
  }, result => {
    const entry = templateLibrary(result.templates, time).budget.find(row => row.id === 'daily-rest');
    assert.equal(entry.name, name);
    assert.deepEqual(entry.template.days[index].rest, band);
    assert.equal(entry.template.weekRest, 600);
    assert.deepEqual(result.templates.budgets, libraryState.templates.budgets);
    assert.deepEqual(result.weeks, libraryState.weeks);
  });
}

for (const [requested, bounded] of [[119, 120], [241, 240]]) {
  const result = adjustUsagePlanWeek(state, weekStart, [
    { kind: 'budget', date, standard: requested, link: false, pinned: [] },
  ], time, evidence()[weekStart]);
  assert.deepEqual(result.blockers, []);
  assert(result.notices.some(row => row.code === 'BUDGET_CLAMPED' && row.requested === requested));
  assert.deepEqual(budget(result.next, 'rest'), { ...original, standard: bounded });
  assert.deepEqual(budget(state, 'rest'), original);
}

const consumed = evidence(80 * 60);
const blocked = planOperation(state, actual('rest', reduced), time, consumed);
assert(blocked.blockers.some(row => row.code === 'BUDGET_EXCESS_WORSENED' && row.date === date));
assert.deepEqual(budget(state, 'rest'), original);
const blockedChild = adjustUsagePlanWeek(state, weekStart, [
  { kind: 'budget', date, standard: 125, link: false, pinned: [] },
], time, consumed[weekStart]);
assert(blockedChild.blockers.some(row => row.code === 'BUDGET_ALREADY_CONSUMED' && row.date === date));

console.log('Guardian daily range: actual rest/composite, rest template, independent week, child bounds and consumption guards passed');
