import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { digestPlan, executionPlanQuotaFacts, usagePlanFacts, validateUsagePlanBudgetProof }
  from '../../extension/core/usage-plan-execution.js';
import { confirmForcedUseAdmission, prepareForcedUseAdmission } from '../../extension/core/forced-use-admission.js';
import { prepareSharedForcedUseAdmission } from '../../extension/core/shared-forced-use-admission.js';
import { restStatus } from '../../extension/product/rest-status.js';
import { createAccessDiagnostics } from '../../extension/infra/access-diagnostics.js';

const date = '2026-12-22';
const now = Date.parse(date + 'T12:00:00+08:00');
const day = { composite: [[0, 1440]], rest: [[0, 1440]], compositeSeconds: 3600,
  restSeconds: 1800, weekRestSeconds: 20000 };
const balance = { date, confirmed: false, dayRemainingSeconds: null, weekRemainingSeconds: null,
  usedRestSeconds: null, compositeRemainingSeconds: null, weekUsedRestSeconds: null };
const seal = async value => ({ ...value, digest: await digestPlan(value) });
const plan = await seal({ schemaVersion: 1, childId: 'isolated-child', bindingId: 'isolated-binding',
  policyVersion: 4, revision: 5, usageRevision: 6, weekStart: '2026-12-21',
  days: Array(14).fill(day), fallback: Array(7).fill(day), balance });
const makeProof = (fields = {}) => seal({ planDigest: plan.digest, date,
  dayRestFloorSeconds: 5886, weekRestFloorSeconds: null, compositeFloorSeconds: 3600, ...fields });
const proof = await makeProof();
assert.deepEqual(await validateUsagePlanBudgetProof(proof, plan), proof);
for (const invalid of [
  { ...proof, dayRestFloorSeconds: 9000 },
  await makeProof({ compositeFloorSeconds: -1 }),
  await makeProof({ weekRestFloorSeconds: Number.MAX_SAFE_INTEGER + 1 }),
  await makeProof({ dayRestFloorSeconds: 1.5 }),
  await makeProof({ date: '2026-12-23' }),
  await makeProof({ planDigest: 'a'.repeat(64) }),
  await makeProof({ childId: 'isolated-child' }),
]) assert.equal(await validateUsagePlanBudgetProof(invalid, plan), null);

const conflictingPlan = await seal({ ...plan, balance: { ...balance, confirmed: true,
  dayRemainingSeconds: 1799, usedRestSeconds: 1, compositeRemainingSeconds: 3599 } });
assert.equal(await validateUsagePlanBudgetProof(await makeProof({ planDigest: conflictingPlan.digest }),
  conflictingPlan), null);
const executionPlan = { plan: day, balance: null, proof, date, minute: 720, fallback: false };
assert.deepEqual(usagePlanFacts(executionPlan, 'rest').reasons, ['dailyRest']);
assert.deepEqual(usagePlanFacts(executionPlan, 'study').reasons, []);
assert.deepEqual(usagePlanFacts({ ...executionPlan, proof: { ...proof, compositeFloorSeconds: null } },
  'composite').reasons, []);
assert.deepEqual(executionPlanQuotaFacts(executionPlan, 'composite', { dailyRest: 120 }),
  [{ id: 'dailyRest', usedSeconds: 5886, limitSeconds: 1800, overrunSeconds: 7200 }]);
assert.equal(restStatus(executionPlan, { enabled: true }, { currentMode: 'rest' }, now).state, 'exhausted');
assert.equal(restStatus({ ...executionPlan, proof: null }, { enabled: true },
  { currentMode: 'rest' }, now).state, 'unknown');

const config = { forcedUsePolicyV1: { schemaVersion: 1, enabled: true, reminderIntervalMinutes: 30,
  quotaOverrunMinutes: { dailyStudy: null, dailyComposite: null, dailyRest: 120, dailyOnline: null,
    weeklyRest: 120, domain: null }, advisoryWindowDailyMaxMinutes: null } };
const admission = { config, usage: { ok: false }, dateKey: date, identityKey: 'isolated-scope',
  ruleKey: 'isolated-rule', forcedUsageSeconds: 0, domain: 'example.test', observedAt: now };
for (const prepare of [prepareForcedUseAdmission, prepareSharedForcedUseAdmission]) {
  for (const quotaBucket of ['rest', 'composite']) {
    for (const [dayFloor, weekFloor, compositeFloor, action, reasons] of [
      [1799, null, 3600, 'allow', []],
      [1800, null, 3600, 'confirm', ['dailyRest']],
      [5886, null, 3600, 'confirm', ['dailyRest']],
      [8999, null, 3600, 'confirm', ['dailyRest']],
      [9000, null, 3600, 'block', ['dailyRest']],
      [null, 20000, 3600, 'confirm', ['weeklyRest']],
      [1800, 20000, 3600, 'confirm', ['dailyRest', 'weeklyRest']],
      [null, 27200, 3600, 'block', ['weeklyRest']],
    ]) {
      const result = prepare({ ...admission, quotaBucket,
        classification: quotaBucket === 'rest' ? 'restricted' : 'composite',
        executionPlan: { ...executionPlan, proof: await makeProof({ dayRestFloorSeconds: dayFloor,
          weekRestFloorSeconds: weekFloor, compositeFloorSeconds: compositeFloor }) } });
      assert.equal(result.action, action, prepare.name);
      assert.deepEqual(result.reasons, reasons);
    }
    const withNoOverrun = prepare({ ...admission, quotaBucket, executionPlan,
      config: { ...config, autonomyConfig: { quotaOverrunConfirmationRequired: false } } });
    assert.equal(withNoOverrun.action, 'block');
  }
  assert.equal(prepare({ ...admission, quotaBucket: 'composite', executionPlan: { ...executionPlan,
    proof: await makeProof({ dayRestFloorSeconds: 9000, compositeFloorSeconds: 3599 }) } }).action, 'allow');
}
const restAdmission = { ...admission, quotaBucket: 'rest', classification: 'restricted', executionPlan };
const localPrompt = prepareForcedUseAdmission(restAdmission);
const localAck = confirmForcedUseAdmission(localPrompt, localPrompt, null);
assert.equal(localAck.ok, true);
assert.deepEqual(localAck.state.grants[restAdmission.ruleKey], ['dailyRest']);
const localAllowed = prepareForcedUseAdmission({ ...restAdmission, reminderState: localAck.state });
assert.equal(localAllowed.action, 'allow');
assert.deepEqual(localAllowed.reasons, ['dailyRest']);
const repeat = prepareForcedUseAdmission({ ...restAdmission, reminderState: localAck.state, forcedUsageSeconds: 1800 });
assert.equal(repeat.kind, 'repeat');
const sharedAllowed = prepareSharedForcedUseAdmission({ ...restAdmission, confirmed: true });
assert.equal(sharedAllowed.action, 'allow');
assert.deepEqual(sharedAllowed.reasons, ['dailyRest']);
const hardCap = { ...executionPlan, proof: await makeProof({ dayRestFloorSeconds: 9000 }) };
assert.equal(prepareForcedUseAdmission({ ...restAdmission, reminderState: localAck.state,
  executionPlan: hardCap }).action, 'block');
assert.equal(prepareSharedForcedUseAdmission({ ...restAdmission, confirmed: true,
  executionPlan: hardCap }).action, 'block');

const output = [];
const record = createAccessDiagnostics({ write: event => output.push(event) });
record('decision', { planBudgetEvidence: { revision: 5, usageRevision: 6, pending: true,
  reached: ['dailyRest', 'private.test'], overrunAuthorized: true, childId: plan.childId, proof } });
assert.deepEqual(output[0].details.planBudget, { revision: 5, usageRevision: 6,
  pending: true, reached: ['dailyRest'], overrunAuthorized: true });
assert.ok(!JSON.stringify(output).includes(plan.childId));
assert.ok(!JSON.stringify(output).includes(proof.digest));

// Load the actual Extension runtime with isolated storage, authenticated GET and Native boundaries.
const runtimeUrl = new URL('../../extension/product/usage-plan-runtime.js', import.meta.url);
const wiredSource = (await readFile(runtimeUrl, 'utf8'))
  .replace(/from '(\.\.\/core\/[^']+)'/g, (_, specifier) => `from '${new URL(specifier, runtimeUrl).href}'`)
  .replace(/^import .* from '\.\.\/infra\/cloud-sync\.js';$/m,
    'const { readCloudUsagePlanExecution, readSharedAccessPolicyCloudScope } = globalThis.__budgetProofTest;')
  .replace(/^import .* from '\.\.\/infra\/native-host-client\.js';$/m,
    'const { requestNativeUsagePlanRefresh } = globalThis.__budgetProofTest;');
const load = tag => import('data:text/javascript;base64,' + Buffer.from(`${wiredSource}\n// ${tag}`).toString('base64'));
const storage = { cloud_device_token: 'isolated-token', cloud_device_id: plan.bindingId,
  cloud_profile_id: plan.childId, cloud_profile_config_version: plan.policyVersion, cloud_monitoring_enabled: 1 };
const cache = 'usage_plan_execution_cache_v1';
let reply = { ok: true, value: { plan, proof } };
let lastCursor = null;
const realNow = Date.now;
Date.now = () => now;
try {
  globalThis.chrome = { storage: { local: {
    get: async keys => Object.fromEntries([keys].flat().map(key => [key, storage[key]])),
    set: async data => Object.assign(storage, structuredClone(data)),
    remove: async key => { delete storage[key]; },
  } } };
  globalThis.__budgetProofTest = {
    readCloudUsagePlanExecution: async (_, cursor) => { lastCursor = cursor; return reply; },
    readSharedAccessPolicyCloudScope: async () => ({ ok: true, apiBase: 'http://127.0.0.1:8787' }),
    requestNativeUsagePlanRefresh: async () => true,
  };
  const running = await load('running');
  let changes = 0;
  running.setUsagePlanSelectionListener(() => { changes++; });
  assert.equal(await running.refreshUsagePlanExecution(), 'adopted');
  assert.equal(changes, 1);
  const displayScope = await running.readTimePlanScope();
  const pendingLimit = { date, exhausted: true, detail: '今日已核实消费达到限额，正在同步' };
  const pendingUnknown = { date, exhausted: false, detail: '正在同步休息预算' };
  assert.equal(await running.readPendingDisplayContext(displayScope), null);
  const selected = await running.selectUsagePlanExecution(now);
  assert.equal(selected.balance, null);
  assert.equal(selected.proof.digest, proof.digest);
  assert.equal((await running.readPopupPlanSnapshot(await running.readTimePlanScope())).selection.proof.digest,
    proof.digest);
  assert.deepEqual(storage[cache].plan, plan);
  reply = { ok: false, errorCode: 'shared_access_unavailable', transportFailure: true };
  const restarted = await load('restarted');
  assert.equal(await restarted.refreshUsagePlanExecution(), 'offline_cache');
  assert.deepEqual(lastCursor, plan);
  assert.equal((await restarted.selectUsagePlanExecution(now)).proof.digest, proof.digest);
  assert.deepEqual(await restarted.readPendingDisplayContext(displayScope), pendingLimit);
  assert.equal(await restarted.readPopupPlanSnapshot(displayScope), null);
  assert.equal(await restarted.readBrowserUsagePlanStatusDiagnostic(), null);
  assert.equal(await restarted.readPendingDisplayContext({ ...displayScope, identity: 'other' }), null);
  for (const [key, value] of Object.entries({ cloud_device_token: 'other', cloud_profile_id: 'other',
    cloud_device_id: 'other', cloud_monitoring_enabled: 0, cloud_profile_config_version: 5 })) {
    const original = storage[key];
    storage[key] = value;
    assert.equal(await restarted.readPendingDisplayContext(displayScope), null, key);
    storage[key] = original;
  }
  Date.now = () => now + 86400000;
  assert.equal(await restarted.readPendingDisplayContext(displayScope), null);
  assert.equal((await restarted.selectUsagePlanExecution(now)).proof, null);
  assert.equal((await restarted.selectUsagePlanExecution(Date.now())).proof, null);
  Date.now = () => now;
  const lower = await makeProof({ dayRestFloorSeconds: 1799 });
  reply = { ok: true, value: { plan, proof: lower } };
  assert.equal(await running.refreshUsagePlanExecution(), 'adopted');
  assert.equal(changes, 2);
  reply = { ok: false, errorCode: 'PLAN_EVIDENCE_UNAVAILABLE', httpStatus: 503 };
  await running.refreshUsagePlanExecution();
  assert.deepEqual(await running.readPendingDisplayContext(displayScope), pendingUnknown);
  assert.equal(await running.readPopupPlanSnapshot(displayScope), null);
  assert.equal(changes, 3);
  assert.deepEqual(usagePlanFacts(await running.selectUsagePlanExecution(now), 'rest').reasons, []);
  reply = { ok: true, value: { plan, proof: lower } };
  assert.equal(await running.refreshUsagePlanExecution(), 'unchanged');
  assert.equal(await running.readPendingDisplayContext(displayScope), null);
  assert.ok(await running.readPopupPlanSnapshot(displayScope));
  assert.equal(changes, 4);
  assert.deepEqual(usagePlanFacts(await running.selectUsagePlanExecution(now), 'rest').reasons, []);
  reply = { ok: true, value: { plan, proof: { ...proof, dayRestFloorSeconds: 9000 } } };
  await running.refreshUsagePlanExecution();
  assert.equal((await running.selectUsagePlanExecution(now)).proof, null);
  assert.equal(storage[cache].proof, undefined);
  reply = { ok: true, value: { plan, proof } };
  await running.refreshUsagePlanExecution();
  for (const [errorCode, httpStatus] of [['shared_access_unavailable', 502], ['shared_access_unavailable', 503],
    ['PLAN_EXECUTION_UNAVAILABLE', 503], ['PLAN_EVIDENCE_UNAVAILABLE', 503], ['shared_access_unavailable', 504]]) {
    reply = { ok: false, errorCode, httpStatus };
    await running.refreshUsagePlanExecution();
    assert.equal((await running.selectUsagePlanExecution(now)).proof.digest, proof.digest);
    assert.equal(await running.readBrowserUsagePlanStatusDiagnostic(), null);
    assert.deepEqual(await running.readPendingDisplayContext(displayScope), pendingLimit);
  }
  reply = { ok: false, errorCode: 'PLAN_NOT_READY', httpStatus: 503 };
  await running.refreshUsagePlanExecution();
  assert.equal(await running.readPendingDisplayContext(displayScope), null);
  reply = { ok: false, errorCode: 'shared_access_unavailable', transportFailure: true };
  await running.refreshUsagePlanExecution();
  assert.equal(await running.readPendingDisplayContext(displayScope), null);
  assert.equal((await running.selectUsagePlanExecution(now)).proof, null);
  reply = { ok: true, value: { plan, proof } };
  await running.refreshUsagePlanExecution();
  storage.cloud_profile_id = 'other-isolated-child';
  assert.equal(await running.selectUsagePlanExecution(now), null);
  storage.cloud_profile_id = plan.childId;
  assert.equal((await running.selectUsagePlanExecution(now)).proof, null);
  reply = { ok: true, value: { plan, proof } };
  await running.refreshUsagePlanExecution();
  reply = { ok: false, errorCode: 'PLAN_SCOPE_CHANGED', httpStatus: 409 };
  assert.equal(await running.refreshUsagePlanExecution(), 'inactive');
  assert.equal(await running.readPendingDisplayContext(displayScope), null);
  assert.equal(await running.selectUsagePlanExecution(now), null);
  assert.equal(storage[cache], undefined);
  reply = { ok: true, value: plan };
  assert.equal(await running.refreshUsagePlanExecution(), 'adopted');
  assert.equal((await running.selectUsagePlanExecution(now)).proof, null);
  const offline = { ok: false, errorCode: 'shared_access_unavailable', transportFailure: true };
  reply = offline;
  await running.refreshUsagePlanExecution();
  assert.deepEqual(await running.readPendingDisplayContext(displayScope), pendingUnknown);
  const positive = await seal({ ...plan, usageRevision: 7, balance: { ...balance, confirmed: true,
    dayRemainingSeconds: 1799, usedRestSeconds: 1, compositeRemainingSeconds: 3599,
    weekUsedRestSeconds: 1, weekRemainingSeconds: 19999 } });
  reply = { ok: true, value: positive };
  assert.equal(await running.refreshUsagePlanExecution(), 'adopted');
  reply = offline;
  await running.refreshUsagePlanExecution();
  assert.deepEqual(await running.readPendingDisplayContext(displayScope), pendingUnknown);
  assert.equal(await running.readPopupPlanSnapshot(displayScope), null);
  reply = { ok: false, errorCode: 'PLAN_EXECUTION_DISABLED', httpStatus: 404 };
  assert.equal(await running.refreshUsagePlanExecution(), 'inactive');
  assert.equal(await running.readPendingDisplayContext(displayScope), null);
} finally {
  Date.now = realNow;
  delete globalThis.chrome;
  delete globalThis.__budgetProofTest;
}
console.log('Budget proof validation, partial quota edges, local/shared admission, diagnostics and cache passed');
