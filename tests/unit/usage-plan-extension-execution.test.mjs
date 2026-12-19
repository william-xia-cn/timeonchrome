import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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
// Exercise the real plan runtime with isolated cloud and Native boundaries.
const runtimeUrl = new URL('../../extension/product/usage-plan-runtime.js', import.meta.url);
const wiredSource = (await readFile(runtimeUrl, 'utf8'))
  .replace(/from '(\.\.\/core\/[^']+)'/g, (_, specifier) => `from '${new URL(specifier, runtimeUrl).href}'`)
  .replace(/^import .* from '\.\.\/infra\/cloud-sync\.js';$/m,
    'const { readCloudUsagePlanExecution, readSharedAccessPolicyCloudScope } = globalThis.__usagePlanTest;')
  .replace(/^import .* from '\.\.\/infra\/native-host-client\.js';$/m,
    'const { requestNativeUsagePlanRefresh } = globalThis.__usagePlanTest;');
const cacheKey = 'usage_plan_execution_cache_v1';
const storage = { cloud_device_token: 'synthetic-token', cloud_device_id: binding.bindingId,
  cloud_profile_id: binding.childId, cloud_profile_config_version: binding.policyVersion, cloud_monitoring_enabled: 1 };
const diagnosticContexts = [];
let cloudReply = { ok: true, value: plan };
const realNow = Date.now;
Date.now = () => now;
try {
  globalThis.chrome = { storage: { local: {
    get: async keys => Object.fromEntries([keys].flat().map(key => [key, storage[key]])),
    set: async items => Object.assign(storage, structuredClone(items)),
    remove: async key => { delete storage[key]; },
  } } };
  globalThis.__usagePlanTest = {
    readCloudUsagePlanExecution: async () => cloudReply,
    readSharedAccessPolicyCloudScope: async () => ({ ok: true, apiBase: 'http://127.0.0.1:8787' }),
    requestNativeUsagePlanRefresh: async (isCurrent, context) => {
      assert.equal(await isCurrent(), true);
      diagnosticContexts.push(context);
      return true;
    },
  };
  const load = suffix => import('data:text/javascript;base64,' + Buffer.from(`${wiredSource}\n// ${suffix}`).toString('base64'));
  async function waitForNative(count) {
    const deadline = performance.now() + 500;
    while (diagnosticContexts.length < count && performance.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    assert.equal(diagnosticContexts.length, count);
  }
  const running = await load('first service worker');
  assert.equal(await running.readBrowserUsagePlanStatusDiagnostic(), null);
  assert.equal(await running.refreshUsagePlanExecution(), 'adopted');
  const adoptedDiagnostic = { status: 'adopted', revision: 1, usageRevision: 1,
    balance: { date: value.balance.date, confirmed: true, dayRemainingSeconds: 0, weekRemainingSeconds: 0 } };
  assert.deepEqual(await running.readBrowserUsagePlanStatusDiagnostic(), adoptedDiagnostic);
  await waitForNative(1);
  const first = diagnosticContexts[0];
  assert.equal(await first.isScopeCurrent(), true);
  Date.now = () => Date.parse('2026-12-18T00:00:00+08:00');
  assert.equal(first.isPlanCurrent(), false);
  assert.equal(await running.readBrowserUsagePlanStatusDiagnostic(), null);
  Date.now = () => Date.parse('2026-12-21T00:00:00+08:00');
  assert.equal(first.isPlanCurrent(), false);
  Date.now = () => now;
  storage.cloud_device_token = 'different-token';
  assert.equal(await first.isScopeCurrent(), false);
  assert.equal(await running.readBrowserUsagePlanStatusDiagnostic(), null);
  storage.cloud_device_token = 'synthetic-token';
  cloudReply = { ok: true, value: await seal({ ...value, usageRevision: 2 }) };
  assert.equal(await running.refreshUsagePlanExecution(), 'adopted');
  await running.flushUsagePlanNativeRefresh();
  assert.equal(diagnosticContexts.length, 1, 'a usage-only revision must preserve the existing Native hint throttle');
  assert.equal(await first.isScopeCurrent(), false);

  assert.equal(storage[cacheKey].plan.usageRevision, 2);
  const restarted = await load('new service worker with cached browser plan');
  cloudReply = { ok: false, errorCode: 'shared_access_unavailable' };
  assert.equal(await restarted.refreshUsagePlanExecution(), 'offline_cache');
  assert.equal(await restarted.readBrowserUsagePlanStatusDiagnostic(), null);
  cloudReply = { ok: true, value: await seal({ ...value, usageRevision: 2 }) };
  assert.equal(await restarted.refreshUsagePlanExecution(), 'unchanged');
  await restarted.flushUsagePlanNativeRefresh();
  assert.equal(diagnosticContexts.length, 1, 'cloud success or a browser cache alone cannot create a Native receipt');
  cloudReply = { ok: true, value: await seal({ ...value, revision: 2, usageRevision: 3 }) };
  assert.equal(await running.refreshUsagePlanExecution(), 'adopted');
  await waitForNative(2);
  assert.equal(await diagnosticContexts[1].isScopeCurrent(), true);
  cloudReply = { ok: false, errorCode: 'PLAN_EXECUTION_DISABLED' };
  assert.equal(await running.refreshUsagePlanExecution(), 'inactive');
  assert.equal(await running.readBrowserUsagePlanStatusDiagnostic(), null, 'local endpoint rejection proves no cloud withdrawal');
  assert.equal(await diagnosticContexts[1].isScopeCurrent(), false);
  assert.equal(storage[cacheKey], undefined);
  cloudReply = { ok: false, errorCode: 'PLAN_EXECUTION_DISABLED', httpStatus: 503 };
  assert.equal(await running.refreshUsagePlanExecution(), 'inactive');
  assert.equal(await running.readBrowserUsagePlanStatusDiagnostic(), null);
  cloudReply = { ok: false, errorCode: 'PLAN_EXECUTION_DISABLED', httpStatus: 404 };
  assert.equal(await running.refreshUsagePlanExecution(), 'inactive');
  assert.deepEqual(await running.readBrowserUsagePlanStatusDiagnostic(), { status: 'inactive' });
  Date.now = () => Date.parse('2026-12-18T00:00:00+08:00');
  assert.equal(await running.readBrowserUsagePlanStatusDiagnostic(), null);
} finally {
  Date.now = realNow;
  delete globalThis.chrome;
  delete globalThis.__usagePlanTest;
}
console.log('usage plan negotiation, quota facts and Native receipt scope/rollover/usage-only or revoked plan behavior passed');
