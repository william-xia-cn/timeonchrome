import assert from 'node:assert/strict';
import { prepareForcedUseAdmission } from '../../extension/core/forced-use-admission.js';
import { prepareSharedForcedUseAdmission } from '../../extension/core/shared-forced-use-admission.js';
import { createUsagePlanExecution, digestPlan, executionPlanQuotaFacts, isUsagePlanEndpoint,
  usagePlanFacts, weeklyBalanceStatus } from '../../extension/core/usage-plan-execution.js';

const binding = { childId: 'child', bindingId: 'binding-1', policyVersion: 1 };
let scope = binding;
const day = { composite: [[480, 720]], rest: [[840, 1200]], compositeSeconds: 3600,
  restSeconds: 7200, weekRestSeconds: 50400 };
const value = { ...binding, schemaVersion: 1, revision: 1, usageRevision: 1, weekStart: '2026-12-14',
  days: Array(14).fill(day), fallback: Array(7).fill(day), balance: { date: '2026-12-17', confirmed: true,
    dayRemainingSeconds: 0, weekRemainingSeconds: 0, usedRestSeconds: 8100, weekUsedRestSeconds: 51600,
    compositeRemainingSeconds: 0 } };
const seal = async input => ({ ...input, digest: await digestPlan(input) });
const runtime = createUsagePlanExecution({ readScope: () => scope });
const plan = await seal(value);
assert.equal(await runtime.adoptAuthenticated(plan, binding), 'adopted');
assert.equal(await runtime.adoptAuthenticated(plan, binding), 'unchanged');
const now = Date.parse('2026-12-17T09:00:00+08:00');
const selection = runtime.select(now, binding);
assert.deepEqual(usagePlanFacts(selection, 'composite'), { windowOpen: true, reasons: ['dailyRest', 'weeklyRest'] });
assert.deepEqual(executionPlanQuotaFacts(selection, 'composite', { dailyRest: 15, weeklyRest: 20 }), [
  { id: 'dailyRest', limitSeconds: 7200, usedSeconds: 8100, overrunSeconds: 900 },
  { id: 'weeklyRest', limitSeconds: 50400, usedSeconds: 51600, overrunSeconds: 1200 },
]);
selection.balance.weekRemainingSeconds = selection.balance.weekUsedRestSeconds = null;
assert.equal(weeklyBalanceStatus(selection), 'unknown');
assert.deepEqual(usagePlanFacts(selection, 'rest').reasons, ['dailyRest']);
assert.equal(runtime.select(Date.parse('2026-12-18T00:00:00+08:00'), binding).balance, null);
assert.equal(runtime.select(Date.parse('2026-12-28T00:00:00+08:00'), binding).fallback, true);
assert.equal(await runtime.adoptAuthenticated(await seal({ ...value, revision: 0 }), binding), 'stale');
assert.equal(await runtime.adoptAuthenticated(await seal({ ...value, balance: { ...value.balance, usedRestSeconds: 8200 } }), binding), 'conflict');
scope = { ...scope, bindingId: 'new-binding' };
assert.equal(await runtime.adoptAuthenticated(plan, binding), 'rejected');
assert.equal(runtime.select(now, scope), null);
assert.equal(isUsagePlanEndpoint('https://guardian-api.william-xia-cn.workers.dev'), true);
assert.equal(isUsagePlanEndpoint('http://127.0.0.1:8787'), true);
assert.equal(isUsagePlanEndpoint('https://guardian-api.william-xia-cn.workers.dev.example'), false);
assert.equal(isUsagePlanEndpoint('https://guardian-api.william-xia-cn.workers.dev/path'), false);
const openPlan = { ...selection, balance: null };
const config = { timeQuota: { daily: { thursday: { onlineMinutes: 1, restMinutes: 1 } } },
  domainQuotas: { 'example.test': 1 }, autonomyConfig: { quotaOverrunConfirmationRequired: false },
  forcedUsePolicyV1: { schemaVersion: 1, enabled: true, reminderIntervalMinutes: 30,
    quotaOverrunMinutes: { dailyStudy: null, dailyComposite: null, dailyRest: null, dailyOnline: null,
      weeklyRest: null, domain: null }, advisoryWindowDailyMaxMinutes: null } };
const admission = { config, dateKey: '2026-12-17', domain: 'example.test', quotaBucket: 'rest',
  classification: 'restricted', executionPlan: openPlan };
for (const prepare of [prepareForcedUseAdmission, prepareSharedForcedUseAdmission]) {
  for (const [usage, reasons] of [
    [{ ok: false, totalSeconds: 60, domainSeconds: { 'example.test': 60 } }, ['dailyOnline', 'domain']],
    [{ ok: false, domainSeconds: { 'example.test': 60 } }, ['domain']],
    [{ ok: false, totalSeconds: 60 }, ['dailyOnline']],
  ]) {
    const result = prepare({ ...admission, usage });
    assert.equal(result.action, 'block', prepare.name);
    assert.deepEqual(result.reasons, reasons, prepare.name);
  }
  assert.equal(prepare({ ...admission, usage: { ok: false } }).action, 'allow');
}
console.log('usage plan negotiation payload, scope, date, endpoint and quota facts passed');
