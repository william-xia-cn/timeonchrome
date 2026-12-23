import { createUsagePlanExecution, isUsagePlanEndpoint, unwrapUsagePlanExecution, usagePlanFacts,
  validateUsagePlanBudgetProof } from '../core/usage-plan-execution.js';
import { getBeijingWeekPeriod } from '../core/profile-account-v2.js';
import { readCloudUsagePlanExecution, readSharedAccessPolicyCloudScope } from '../infra/cloud-sync.js';
import { requestNativeUsagePlanRefresh } from '../infra/native-host-client.js';

const CACHE = 'usage_plan_execution_cache_v1';
const KEYS = ['cloud_device_token', 'cloud_device_id', 'cloud_profile_id',
  'cloud_profile_config_version', 'cloud_monitoring_enabled'];
const REVOKED = new Set(['PLAN_EXECUTION_DISABLED', 'PLAN_CONTRACT_UNSUPPORTED', 'PLAN_SCOPE_UNAVAILABLE',
  'PLAN_SCOPE_CHANGED', 'shared_access_unbound', 'shared_access_unauthorized', 'shared_access_unsupported']);
let active = null;
let inFlight = null;
let pendingNative = null;
let onPlanSelectionChanged = () => {};

export function setUsagePlanSelectionListener(listener) {
  onPlanSelectionChanged = listener;
}

export function usagePlanDiagnosticDate(now = Date.now()) {
  return new Date(now + 28_800_000).toISOString().slice(0, 10);
}

function nativeRefreshDiagnostic(sessionKey, identity, policyVersion, revision, usageRevision) {
  const isPlanCurrent = () => {
    const cursor = active?.cursor;
    if (active?.diagnosticKey !== sessionKey || !active.usable || cursor?.revision !== revision
      || cursor?.usageRevision !== usageRevision) return false;
    const beijingDate = usagePlanDiagnosticDate();
    return cursor.balance.date === beijingDate && cursor.weekStart === getBeijingWeekPeriod(beijingDate).weekStart;
  };
  return { revision, usageRevision, isPlanCurrent,
    isScopeCurrent: async () => isPlanCurrent() && same({ identity, policyVersion }, await scope()) && isPlanCurrent() };
}

export async function flushUsagePlanNativeRefresh() {
  const task = pendingNative;
  if (!task || task.sending) return;
  task.sending = true;
  const { session, current, cursor } = task;
  try {
    const sent = await requestNativeUsagePlanRefresh(async () => pendingNative === task
      && session === active && session.usable && session.cursor?.revision === cursor.revision
      && session.cursor?.policyVersion === cursor.policyVersion && same(current, await scope())
      && pendingNative === task && session === active,
    nativeRefreshDiagnostic(session.diagnosticKey, current.identity, cursor.policyVersion, cursor.revision, cursor.usageRevision));
    if (sent && pendingNative === task) pendingNative = null;
  } finally {
    task.sending = false;
    if (pendingNative && pendingNative !== task) void flushUsagePlanNativeRefresh().catch(() => {});
  }
}

export { scope as readTimePlanScope };
async function scope() {
  const cloud = await readSharedAccessPolicyCloudScope();
  if (!cloud?.ok || !isUsagePlanEndpoint(cloud.apiBase)) return null;
  const data = await chrome.storage.local.get(KEYS);
  const [deviceToken, bindingId, childId, policyVersion, monitoring] = KEYS.map(key => data[key]);
  if (![deviceToken, bindingId, childId].every(value => typeof value === 'string' && value)
    || !Number.isSafeInteger(policyVersion) || policyVersion < 0 || monitoring === 0) return null;
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(
    JSON.stringify([cloud.apiBase, deviceToken, bindingId, childId])));
  const identity = Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
  return { apiBase: cloud.apiBase, identity, deviceToken, bindingId, childId, policyVersion };
}

function same(a, b) {
  return !!a && !!b && a.identity === b.identity && a.policyVersion === b.policyVersion;
}

function createSession(current, cursor = null) {
  const session = { scope: current, cursor, proof: null, usable: false, diagnosticKey: Symbol(),
    observedCloud: null, pendingDisplay: null };
  session.runtime = createUsagePlanExecution({
    readScope: async () => { const latest = await scope(); return same(latest, current) ? latest : null; },
    onAdopt: async ({ current: plan }) => { session.cursor = plan; },
  });
  return session;
}

async function cacheSession(session) {
  const { scope: { identity }, cursor: plan, proof } = session;
  await chrome.storage.local.set({ [CACHE]: { identity, plan, ...(proof ? { proof } : {}) } }).catch(() => {});
}

async function discardProof(session) {
  if (!session.proof) return;
  session.proof = null;
  await cacheSession(session);
}

async function refresh() {
  const current = await scope();
  if (!current) {
    active = null;
    pendingNative = null;
    const { [CACHE]: saved } = await chrome.storage.local.get(CACHE);
    if (saved?.proof) await chrome.storage.local.remove(CACHE);
    return 'inactive';
  }
  let validatedCache = false;
  if (!same(active?.scope, current)) {
    pendingNative = null;
    const { [CACHE]: saved } = await chrome.storage.local.get(CACHE);
    const cursor = saved?.identity === current.identity ? saved.plan : null;
    active = createSession(current, cursor);
    if (cursor?.policyVersion === current.policyVersion) {
      const status = await active.runtime.adoptAuthenticated(cursor, current);
      validatedCache = status === 'adopted';
      if (status === 'adopted' && saved.proof?.date === usagePlanDiagnosticDate()) {
        active.proof = await validateUsagePlanBudgetProof(saved.proof, cursor);
      }
    }
    if (saved?.proof && !active.proof) await chrome.storage.local.remove(CACHE);
  }
  const session = active;
  if (session.proof && session.proof.date !== usagePlanDiagnosticDate()) await discardProof(session);
  const response = await readCloudUsagePlanExecution(current, session.cursor);
  const canShowLocal = validatedCache || session.observedCloud?.status === 'adopted' || !!session.pendingDisplay;
  session.pendingDisplay = null;
  if (session !== active || !same(current, await scope())) {
    if (session === active) await discardProof(session);
    return 'scope_changed';
  }
  if (REVOKED.has(response.errorCode)) {
    pendingNative = null;
    session.usable = false;
    session.runtime.clear();
    session.cursor = null;
    session.proof = null;
    session.observedCloud = response.errorCode === 'PLAN_EXECUTION_DISABLED' && response.httpStatus === 404
      ? { status: 'inactive', date: usagePlanDiagnosticDate() } : null;
    await chrome.storage.local.remove(CACHE);
    return 'inactive';
  }
  session.observedCloud = null;
  if (!response.ok) {
    // A transient service outage does not rescind a live decision. Do not activate a cold proof on HTTP errors.
    const serviceOutage = session.usable && [502, 503, 504].includes(response.httpStatus)
      && ['shared_access_unavailable', 'PLAN_EXECUTION_UNAVAILABLE', 'PLAN_EVIDENCE_UNAVAILABLE'].includes(response.errorCode);
    if (canShowLocal && session.cursor && (serviceOutage || response.transportFailure === true)) {
      session.pendingDisplay = { cursor: session.cursor };
    }
    if (response.transportFailure !== true && !serviceOutage) await discardProof(session);
    if (response.errorCode !== 'shared_access_unavailable' || !session.cursor) return 'unavailable';
    const status = await session.runtime.adoptAuthenticated(session.cursor, current);
    session.usable = ['adopted', 'unchanged'].includes(status);
    return session.usable ? 'offline_cache' : status;
  }
  const { plan, proof } = unwrapUsagePlanExecution(response.value);
  if (session.cursor && plan?.policyVersion === current.policyVersion
    && (plan.revision < session.cursor.revision || plan.usageRevision < session.cursor.usageRevision)) {
    await discardProof(session);
    return 'stale';
  }
  const verifiedProof = proof?.date === usagePlanDiagnosticDate()
    ? await validateUsagePlanBudgetProof(proof, plan) : null;
  const previous = session.cursor;
  const previousProof = session.proof?.digest;
  const status = await session.runtime.adoptAuthenticated(plan, current);
  if (session !== active || !same(current, await scope())) {
    if (session === active) await discardProof(session);
    return 'scope_changed';
  }
  if (['adopted', 'unchanged'].includes(status)) {
    session.usable = true;
    session.proof = verifiedProof;
    session.observedCloud = { status: 'adopted', cursor: session.cursor };
    if (status === 'adopted' || previousProof !== session.proof?.digest) await cacheSession(session);
  } else {
    await discardProof(session);
  }
  if (status === 'adopted' && (previous?.revision !== session.cursor.revision
    || previous?.policyVersion !== session.cursor.policyVersion)) {
    pendingNative = { session, current, cursor: session.cursor, sending: false };
  }
  if (['adopted', 'unchanged'].includes(status)) void flushUsagePlanNativeRefresh().catch(() => {});
  return status === 'unchanged' && previousProof !== session.proof?.digest ? 'adopted' : status;
}

export function refreshUsagePlanExecution(hint) {
  if (hint !== undefined && (hint?.type !== 'usage-plan-invalidated' || Object.keys(hint).length !== 1)) {
    return Promise.resolve('invalid_hint');
  }
  if (inFlight) return inFlight;
  const previous = active?.usable ? active.cursor : null;
  const previousProof = active?.usable ? active.proof?.digest : null;
  const wasPending = !!active?.pendingDisplay;
  inFlight = refresh().catch(() => 'unavailable').then(status => {
    if (wasPending !== !!active?.pendingDisplay || (active?.usable ? active.cursor : null) !== previous
      || (active?.usable ? active.proof?.digest : null) !== previousProof) onPlanSelectionChanged();
    return status;
  }).finally(() => { inFlight = null; });
  return inFlight;
}

export async function readBrowserUsagePlanStatusDiagnostic() {
  const session = active, observation = session?.observedCloud;
  if (!observation) return null;
  const current = await scope().catch(() => null);
  if (active !== session || observation !== session.observedCloud || !same(session.scope, current)) return null;
  const date = usagePlanDiagnosticDate();
  if (observation.status === 'inactive') return observation.date === date ? { status: 'inactive' } : null;
  const cursor = session.cursor;
  if (!session.usable || cursor !== observation.cursor || cursor?.balance.date !== date
    || cursor.weekStart !== getBeijingWeekPeriod(date).weekStart) return null;
  const { confirmed, dayRemainingSeconds, weekRemainingSeconds } = cursor.balance;
  return { status: 'adopted', revision: cursor.revision, usageRevision: cursor.usageRevision,
    balance: { date, confirmed, dayRemainingSeconds, weekRemainingSeconds } };
}

export async function selectUsagePlanExecution(nowMs) {
  if (!active?.usable) return null;
  const session = active;
  const current = await scope().catch(() => null);
  if (session !== active) return null;
  if (!same(session.scope, current)) {
    await discardProof(session);
    return null;
  }
  if (session.proof && session.proof.date !== usagePlanDiagnosticDate()) await discardProof(session);
  return selectSession(session, nowMs, current);
}

function selectSession(session, nowMs, current) {
  const selection = session.runtime.select(nowMs, current);
  if (!selection || selection.fallback) return selection;
  const proof = session.proof?.date === selection.date
    && session.proof.date === usagePlanDiagnosticDate()
    && session.proof.planDigest === session.cursor.digest ? structuredClone(session.proof) : null;
  return { ...selection, proof, revision: session.cursor.revision, usageRevision: session.cursor.usageRevision };
}

// For the toolbar and status line only. Never expose a cached positive balance
// or present a failed refresh as a fresh cloud observation.
export async function readPendingDisplayContext(expected) {
  const session = active, pending = session?.pendingDisplay;
  if (!pending || !session.usable || session.observedCloud || !same(session.scope, expected)) return null;
  const current = await scope().catch(() => null);
  if (session !== active || !session.usable || pending !== session.pendingDisplay ||
      session.observedCloud || session.cursor !== pending.cursor || !same(session.scope, current)) return null;
  const now = Date.now(), date = usagePlanDiagnosticDate(now);
  if (session.cursor.balance.date !== date || session.cursor.weekStart !== getBeijingWeekPeriod(date).weekStart) return null;
  const selection = selectSession(session, now, current);
  if (!selection || selection.fallback || selection.date !== date) return null;
  const reasons = usagePlanFacts(selection, 'rest').reasons;
  const exhausted = reasons.length > 0;
  const period = reasons.length === 2 ? '今日和本周' : reasons.includes('dailyRest') ? '今日' : '本周';
  return { date, exhausted, detail: exhausted ? period + '已核实消费达到限额，正在同步' : '正在同步休息预算' };
}

// Popup only. Select from the same confirmed observation before and after the binding recheck.
export async function readPopupPlanSnapshot(expected) {
  const session = active, observation = session?.observedCloud;
  if (!session?.usable || observation?.status !== 'adopted' || !same(session.scope, expected)) return null;
  const current = await scope().catch(() => null);
  if (active !== session || !session.usable || observation !== session.observedCloud ||
      observation.cursor !== session.cursor || !same(session.scope, current)) return null;
  const now = Date.now(), date = usagePlanDiagnosticDate(now);
  const {revision, usageRevision, weekStart, balance} = session.cursor;
  if (balance.date !== date || weekStart !== getBeijingWeekPeriod(date).weekStart) return null;
  const selection = selectSession(session, now, current);
  if (!selection || selection.fallback || selection.date !== date) return null;
  return {revision, usageRevision, weekStart, selection};
}
