// runtime/session.js — 当前会话快照（单一真相源）+ 状态切换 + 周期 checkpoint

import { appendEvent, EVENT_TYPE } from '../core/event-log.js';
import { emitTimingInbound, emitTrace } from '../core/timing-trace.js';
import { getReliableCloseTime } from './time-boundary.js';
import { clearUsageSettlementJournal, isCountedState, persistUsageSettlementJournal, settleUsageDuration } from '../core/usage-segments.js';
import { logClientEventBestEffort, logFallbackEventBestEffort } from '../infra/client-logs.js';
import * as managedTargets from '../core/managed-targets.js';
import { normalizeRuntimeSiteAccessConfig } from '../core/site-access-config-normalizer.js';
import { sanitizeIncognitoForPersistence } from '../core/incognito-persistence.js';
import { budgetedLocalSet } from '../infra/storage-budget.js';
import { budgetedSessionSet } from '../infra/session-storage-budget.js';

const sanitizePersistence = typeof sanitizeIncognitoForPersistence === 'function'
  ? sanitizeIncognitoForPersistence
  : (value) => value;
const sessionStorageSet = (items) => typeof budgetedLocalSet === 'function'
  ? budgetedLocalSet(items, { priority: 'foreground', source: 'runtime_session' })
  : chrome.storage.local.set(items);
const sessionDiagnosticStorageSet = (items) => typeof budgetedLocalSet === 'function'
  ? budgetedLocalSet(items, { priority: 'diagnostic', source: 'foreground_diagnostics' })
  : chrome.storage.local.set(items);
const sessionDerivedStorageSet = (items) => typeof budgetedLocalSet === 'function'
  ? budgetedLocalSet(items, { priority: 'derived', source: 'session_derived' })
  : chrome.storage.local.set(items);
const volatileSessionStorageSet = (items) => typeof budgetedSessionSet === 'function'
  ? budgetedSessionSet(items, { priority: 'business', source: 'runtime_session_mirror' })
  : chrome.storage.session.set(items).then(() => ({ ok: true }));
const emitInboundTrace = (...args) => (
  typeof emitTimingInbound === 'function'
    ? emitTimingInbound(...args)
    : null
);

const SESSION_KEY = 'session_v1';
const PERSISTENT_SESSION_KEY = 'session_v1_persistent';
const GUARDIAN_SESSION_KEY = 'guardian_session';
const GUARDIAN_CONFIG_KEY = 'guardian_config';
const CLOUD_PROFILE_ID_KEY = 'cloud_profile_id';
const CLOUD_DEVICE_ID_KEY = 'cloud_device_id';
const CLOUD_DEVICE_TOKEN_KEY = 'cloud_device_token';
const SITE_CLASSIFICATION_REQUESTS_KEY = 'site_classification_requests_v1';
const UI_FLUSH_GUARD_KEY = 'ui_flush_guard_v1';
const UI_FLUSH_MIN_INTERVAL_MS = 30 * 1000;
const PERIODIC_CHECKPOINT_MIN_INTERVAL_MS = 3 * 60 * 1000;
const SESSION_MIRROR_WARNING_COOLDOWN_MS = 30 * 60 * 1000;
let lastSessionMirrorWarningAt = 0;
const recordFallbackLog = typeof logFallbackEventBestEffort === 'function'
  ? logFallbackEventBestEffort
  : () => {};
const recordClientLog = typeof logClientEventBestEffort === 'function' ? logClientEventBestEffort : () => {};
const persistSettlementJournal = typeof persistUsageSettlementJournal === 'function'
  ? persistUsageSettlementJournal
  : async () => ({ id: 'journal-test-fallback', persisted: true });
const clearSettlementJournal = typeof clearUsageSettlementJournal === 'function'
  ? clearUsageSettlementJournal
  : async () => true;
const FOREGROUND_CHECKPOINT_MS = 180 * 1000;
const FOREGROUND_CHECKPOINT_REPAIR_MS = Math.floor(FOREGROUND_CHECKPOINT_MS / 2);
const FOREGROUND_UNKNOWN_DOMAIN = '__unknown__';
const FOREGROUND_DIAGNOSTICS_KEY = 'foreground_page_diagnostics_v1';
const FOREGROUND_DIAGNOSTIC_ASSIGN_KEYS = new Set([
  'lastDropAt',
  'lastCheckpointAt',
  'lastCheckpointFailureAt',
]);
let commitQueue = Promise.resolve();
let bindingCutoverAtMs = null;

export function recordBindingCutover(atMs = Date.now()) {
  bindingCutoverAtMs = atMs;
  compositeRoutes.clear();
}

export function predatesBindingCutover(atMs) {
  return bindingCutoverAtMs !== null && Number.isFinite(atMs) && atMs <= bindingCutoverAtMs;
}

// 缓存的模式上下文 — 在 segment 打开时读取，避免在 segment 关闭后读取到已切换的模式。
// 由 transitionState 在每次打开新 segment 时更新。
let cachedEffectiveMode = 'unknown';

function runSerialized(task, bindingTransition = false) {
  const queuedAt = Date.now();
  const run = () => !bindingTransition && predatesBindingCutover(queuedAt)
    ? { ok: true, skipped: true, reason: 'binding_scope_changed' } : task();
  commitQueue = commitQueue.then(run, run);
  return commitQueue;
}

async function recordForegroundDiagnostic(updates = {}) {
  try {
    const data = await chrome.storage.local.get(FOREGROUND_DIAGNOSTICS_KEY);
    const current = data?.[FOREGROUND_DIAGNOSTICS_KEY] || {};
    updates = sanitizePersistence(updates);
    const next = { ...current };
    for (const [key, value] of Object.entries(updates)) {
      if (typeof value === 'number' && !FOREGROUND_DIAGNOSTIC_ASSIGN_KEYS.has(key)) {
        next[key] = Number(next[key] || 0) + value;
      } else {
        next[key] = value;
      }
    }
    await sessionDiagnosticStorageSet({ [FOREGROUND_DIAGNOSTICS_KEY]: next });
  } catch (_) {
    // diagnostics must never block timing
  }
}

function isForegroundPageSession(session) {
  return session?.state === 'ACTIVE';
}

export function isSettlementDurable(settlement) {
  if (!settlement || settlement.durability === 'rejected') return false;
  if (settlement.error && settlement.durability !== 'journal' && settlement.durability !== 'compacted') return false;
  return true;
}

function getBoundedForegroundClose(session, observedAt = Date.now()) {
  const start = Number(session?.startTime || 0);
  if (!start) return { closeTime: observedAt, capped: false };
  const observed = Number.isFinite(observedAt) ? observedAt : Date.now();
  const cap = start + FOREGROUND_CHECKPOINT_MS;
  return {
    closeTime: Math.max(start, Math.min(observed, cap)),
    capped: observed > cap,
  };
}

function boundedForegroundCloseTime(session, observedAt = Date.now()) {
  return getBoundedForegroundClose(session, observedAt).closeTime;
}

function checkpointEstimatedCloseTime(session, observedAt = Date.now()) {
  const start = Number(session?.startTime || 0);
  const observed = Number.isFinite(observedAt) ? observedAt : Date.now();
  if (!Number.isFinite(start) || start <= 0) return observed;
  const elapsed = Math.max(0, observed - start);
  return start + Math.min(elapsed, FOREGROUND_CHECKPOINT_REPAIR_MS);
}

function checkpointEstimatedOpenTime(observedAt = Date.now()) {
  const observed = Number.isFinite(observedAt) ? observedAt : Date.now();
  return Math.max(0, observed - FOREGROUND_CHECKPOINT_REPAIR_MS);
}

function isForegroundSettlementReasonAllowed(reason) {
  return reason === 'periodic_checkpoint' ||
    reason === 'checkpoint_estimated_close' ||
    reason === 'transition_complete' ||
    reason === 'classification_effective_boundary' ||
    reason === 'binding_scope_changed' ||
    reason === 'idle_inactive_close' ||
    reason === 'mode_effective_boundary' ||
    reason === 'tab_close' ||
    reason === 'popup_open' ||
    reason === 'monitoring_off' ||
    reason === 'event_close_without_open' ||
    reason === 'event_close_domain_mismatch_close' ||
    reason === 'event_close_domain_mismatch_observed' ||
    reason === 'recovery_estimated_close' ||
    reason === 'recovery_gap_close' ||
    reason === 'recovery_persistent_close';
}

function isDropLikeReason(reason) {
  const value = String(reason || '');
  return value.includes('drop') ||
    value.includes('stale') ||
    value.includes('recovery') ||
    value.includes('tab_close') ||
    value.includes('monitoring_off') ||
    value.includes('checkpoint_confirmation_failed') ||
    value.includes('idle_not_active') ||
    value.includes('observed_mismatch') ||
    value.includes('observed_query_failed') ||
    value.includes('candidate_mismatch') ||
    value.includes('candidate_query_failed') ||
    value.includes('idle_query_failed') ||
    value.includes('special_page');
}

function shouldCountForegroundTransitionEnd(reason) {
  if (isDropLikeReason(reason)) return false;
  return true;
}

function markForegroundEndUncounted(event, reason) {
  return {
    ...event,
    countable: false,
    reason: 'foreground_unconfirmed_drop',
    dropReason: reason || 'foreground_unconfirmed_drop',
  };
}

/**
 * @typedef {Object} SessionState
 * @property {string|null} state
 * @property {string|null} domain
 * @property {number|null} startTime
 * @property {number} lastHeartbeat
 * @property {number|null} [tabId]
 * @property {number|null} [windowId]
 * @property {string|null} [domainResolutionReason]
 * @property {string|null} [domainResolutionError]
 */

/**
 * 获取当前会话快照
 * @returns {Promise<SessionState|null>}
 */
export async function getSession() {
  return (await getSessionWithPersistenceSource()).session;
}

export async function getSessionWithPersistenceSource() {
  const [sessionData, persistentData] = await Promise.all([
    chrome.storage.session.get(SESSION_KEY).catch(() => ({})),
    chrome.storage.local.get(PERSISTENT_SESSION_KEY),
  ]);
  const volatileSession = sessionData[SESSION_KEY] || null;
  const persistentSession = persistentData[PERSISTENT_SESSION_KEY] || null;
  if (!volatileSession && !persistentSession) return { session: null, source: 'none' };
  if (!volatileSession) return { session: persistentSession, source: 'persistent' };
  if (!persistentSession) return { session: volatileSession, source: 'session' };
  const freshness = (value) => Math.max(Number(value?.lastHeartbeat || 0), Number(value?.startTime || 0));
  return freshness(persistentSession) > freshness(volatileSession)
    ? { session: persistentSession, source: 'persistent' }
    : { session: volatileSession, source: 'session' };
}

/**
 * 保存当前会话快照
 * @param {SessionState} session
 */
export async function saveSession(session) {
  // Persistent state is the recovery source of truth. Never expose a newer volatile
  // session unless the local durable copy has already succeeded.
  await sessionStorageSet({ [PERSISTENT_SESSION_KEY]: session });
  let mirror;
  try {
    mirror = await volatileSessionStorageSet({ [SESSION_KEY]: session });
  } catch (error) {
    mirror = { ok: false, skipped: 'session_storage_write_failed', error: error?.message || String(error) };
  }
  const now = Date.now();
  if (mirror?.ok === false && now - lastSessionMirrorWarningAt >= SESSION_MIRROR_WARNING_COOLDOWN_MS) {
    lastSessionMirrorWarningAt = now;
    recordFallbackLog({
      level: 'warning',
      category: 'storage',
      eventCode: 'session_mirror_degraded',
      module: 'runtime/session',
      reason: mirror.skipped || 'session_storage_write_failed',
      message: 'Volatile session mirror unavailable; durable session remains authoritative',
      details: { skipped: mirror.skipped || null, error: mirror.error || null },
    });
  }
  return { ok: true, durable: true, mirror: mirror?.ok === true };
}

/**
 * 初始化 session（首次）
 * @returns {Promise<SessionState>}
 */
export async function initSession() {
  const existing = await getSession();
  if (existing) return existing;

  const initial = {
    state: null,
    domain: null,
    startTime: null,
    lastHeartbeat: Date.now(),
  };
  await saveSession(initial);
  return initial;
}

/**
 * 状态切换（统一入口，所有 state 变化必须走这里）
 * @param {string|null} newState
 * @param {string|null} newDomain
 */
export async function transitionState(newState, newDomain, metadata = {}) {
  return transitionStateAt(newState, newDomain, Date.now(), 'transition', metadata);
}

function sessionMetadataFromOptions(options = {}) {
  return {
    tabId: Number.isInteger(options.tabId) ? options.tabId : null,
    windowId: Number.isInteger(options.windowId) ? options.windowId : null,
    incognito: options.incognito === true,
    domainResolutionReason: options.domainResolutionReason || null,
    domainResolutionError: options.domainResolutionError || null,
  };
}

const MANAGED_TARGET_SESSION_FIELDS = [
  'managedTargetId',
  'managedTargetType',
  'managedTargetNamespace',
  'managedTargetValue',
  'managedTargetLabelAtTime',
  'targetSourceAtTime',
  'targetRuleId',
  'targetMatchLevel',
  'targetClassificationAtTime',
  'quotaBucketAtTime',
];

function hasManagedTargetSnapshot(value = {}) {
  return MANAGED_TARGET_SESSION_FIELDS.some((key) => typeof value?.[key] === 'string' && value[key].trim());
}

function managedTargetFieldsFrom(value = {}, mode = null) {
  const out = {};
  for (const key of MANAGED_TARGET_SESSION_FIELDS) {
    const field = value?.[key];
    out[key] = typeof field === 'string' && field.trim() ? field.trim() : null;
  }
  const quotaBucketForModeFn = typeof managedTargets !== 'undefined' && typeof managedTargets.quotaBucketForMode === 'function'
    ? managedTargets.quotaBucketForMode
    : ((inputMode) => {
        const normalized = typeof inputMode === 'string' && inputMode.trim() ? inputMode.trim() : 'unknown';
        return ['study', 'composite', 'rest', 'locked'].includes(normalized) ? normalized : 'unknown';
      });
  out.quotaBucketAtTime = out.targetClassificationAtTime === 'other'
    ? 'other'
    : quotaBucketForModeFn(mode || out.quotaBucketAtTime || cachedEffectiveMode);
  return out;
}

async function readManagedTargetInputs() {
  try {
    const data = await chrome.storage.local.get([GUARDIAN_CONFIG_KEY, SITE_CLASSIFICATION_REQUESTS_KEY]);
    const normalized = normalizeRuntimeSiteAccessConfig(data?.[GUARDIAN_CONFIG_KEY] || {}).config;
    return {
      config: normalized,
      requests: Array.isArray(data?.[SITE_CLASSIFICATION_REQUESTS_KEY])
        ? data[SITE_CLASSIFICATION_REQUESTS_KEY]
        : [],
    };
  } catch (_) {
    return { config: {}, requests: [], unavailable: true };
  }
}

async function resolveManagedTargetForOpen(domain, options = {}, mode = null) {
  if (hasManagedTargetSnapshot(options)) {
    return managedTargetFieldsFrom(options, mode);
  }
  const source = options.url || options.observedUrl || options.eventUrl || domain || '';
  const { config, requests, unavailable } = await readManagedTargetInputs();
  if (unavailable && options.compareOnly) return null;
  const resolveAttribution = typeof managedTargets !== 'undefined' && typeof managedTargets.resolveManagedTargetAttribution === 'function'
    ? managedTargets.resolveManagedTargetAttribution
    : null;
  const fallbackAttribution = typeof managedTargets !== 'undefined' && typeof managedTargets.fallbackDomainAttribution === 'function'
    ? managedTargets.fallbackDomainAttribution
    : ((value) => ({ domain: value || null, fallback: true }));
  const snapshotFields = typeof managedTargets !== 'undefined' && typeof managedTargets.managedTargetSnapshotFields === 'function'
    ? managedTargets.managedTargetSnapshotFields
    : ((attribution, inputMode) => managedTargetFieldsFrom({ targetMatchLevel: attribution?.fallback ? 'domain_fallback' : null }, inputMode));
  const attribution = source && resolveAttribution
    ? resolveAttribution(config, requests, source)
    : fallbackAttribution(domain || '');
  return snapshotFields(attribution, mode);
}

// 路由和计时事件先后均可。仅交接同一对象的最近一次明确借用，不从全局休息模式推断。
const compositeRoutes = new Map();
const ROUTE_HANDOFF_MS = 5000;

export function recordCompositeRoute(scope, at, borrowed, hasModeChange = false) {
  if (!Number.isFinite(at) || predatesBindingCutover(at) || !Number.isInteger(scope?.tabId) || !scope.targetId
      || at < compositeRoutes.get(scope.tabId)?.at) return;
  for (const [tabId, route] of compositeRoutes) {
    if (at - route.at > ROUTE_HANDOFF_MS) compositeRoutes.delete(tabId);
  }
  compositeRoutes.set(scope.tabId, { scope, at, borrowed });
  if (hasModeChange) return;
  // 已经处于休息模式时只有 notice，没有全局 mode boundary。
  // 不在 checkpoint 持有的串行队列里等待自己。
  void applyModeEffectiveBoundary(at, 'composite_route', {
    webScope: scope, routeBucket: borrowed ? 'rest' : 'composite',
  }).catch(error => recordFallbackLog({ level: 'warn', eventCode: 'web_route_boundary_failed',
    module: 'runtime/session', reason: error?.name || 'route_boundary_failed' }));
}

function isCompositeTarget(fields) {
  return ['composite', 'pending_composite'].includes(fields.targetClassificationAtTime);
}

function activeFields(fields, modeAtOpen, identity, at, explicitBorrow = false) {
  let quotaBucketAtTime = fields.quotaBucketAtTime;
  const type = fields.targetClassificationAtTime;
  if (type === 'restricted' || type === 'rejected' || type === 'rest') quotaBucketAtTime = 'rest';
  else if (type === 'study' || type === 'other') quotaBucketAtTime = type;
  else if (isCompositeTarget(fields)) {
    const route = compositeRoutes.get(identity.tabId);
    const recent = route?.borrowed && at >= route.at && at - route.at <= ROUTE_HANDOFF_MS
      && matchesWebScope({ ...identity, managedTargetId: fields.managedTargetId }, route.scope);
    if (recent) compositeRoutes.delete(identity.tabId);
    quotaBucketAtTime = explicitBorrow || recent ? 'rest' : 'composite';
  }
  return { ...fields, modeAtOpen, quotaBucketAtTime };
}

// 旧 ACTIVE 快照没有模式时，优先用已固定的有效桶恢复。
function openedMode(session, fallback) {
  if (session.state !== 'ACTIVE') return fallback;
  return session.modeAtOpen || (['study', 'composite', 'rest', 'locked'].includes(session.quotaBucketAtTime)
    ? session.quotaBucketAtTime : fallback);
}

function frozenFields(session, fallback) {
  const fields = managedTargetFieldsFrom(session, fallback);
  if (session.state === 'ACTIVE' && session.quotaBucketAtTime) {
    fields.quotaBucketAtTime = session.quotaBucketAtTime;
  }
  return fields;
}

async function managedTargetFieldsForReopen(session = {}, domain = null, options = {}, mode = null) {
  if (hasManagedTargetSnapshot(session) && (!domain || !session.domain || domain === session.domain)) {
    return frozenFields(session, openedMode(session, mode));
  }
  return resolveManagedTargetForOpen(domain || session.domain || null, options, mode);
}

function sampleStateFromConfirmation(confirmation) {
  if (!confirmation?.ok) return null;
  return confirmation?.observedState || confirmation?.candidateState || 'ACTIVE';
}

function sampleDomainFromConfirmation(confirmation) {
  if (!confirmation?.ok) return null;
  return confirmation?.observedDomain || confirmation?.candidateDomain || confirmation?.domain || null;
}

function sampleTabIdFromConfirmation(confirmation) {
  const value = Number(confirmation?.tabId ?? confirmation?.observedTabId ?? confirmation?.candidateTabId);
  return Number.isInteger(value) ? value : null;
}

function sampleWindowIdFromConfirmation(confirmation) {
  const value = Number(confirmation?.windowId ?? confirmation?.observedWindowId ?? confirmation?.candidateWindowId);
  return Number.isInteger(value) ? value : null;
}

function observedDomainFromConfirmation(confirmation) {
  return confirmation?.observedDomain || confirmation?.candidateDomain || confirmation?.domain || null;
}

function isCheckpointActiveSample(confirmation) {
  return !!(confirmation?.ok && sampleStateFromConfirmation(confirmation) === 'ACTIVE' && sampleDomainFromConfirmation(confirmation));
}

function checkpointNoSessionFailureReason(confirmation) {
  if (!confirmation) return 'checkpoint_confirmation_unavailable';
  if (confirmation?.ok === false) return confirmation.reason || 'checkpoint_confirmation_failed';
  if (sampleStateFromConfirmation(confirmation) !== 'ACTIVE') {
    return confirmation.reason || 'idle_not_active';
  }
  if (!sampleDomainFromConfirmation(confirmation)) {
    return confirmation.reason || 'domain_unresolved';
  }
  return confirmation.reason || 'no_active_sample';
}

function checkpointSessionReadbackMatches(expected, actual) {
  if (!expected || !actual) return false;
  return actual.state === expected.state &&
    actual.domain === expected.domain &&
    actual.startTime === expected.startTime &&
    actual.lastHeartbeat === expected.lastHeartbeat;
}

function mismatchCheckpointActiveSample(confirmation) {
  const domain = confirmation?.observedDomain || confirmation?.candidateDomain || confirmation?.domain || null;
  if (!domain) return null;
  return {
    state: confirmation?.observedState || confirmation?.candidateState || 'ACTIVE',
    domain,
    tabId: sampleTabIdFromConfirmation(confirmation),
    windowId: sampleWindowIdFromConfirmation(confirmation),
    url: confirmation?.observedUrl || confirmation?.candidateUrl || confirmation?.url || null,
    incognito: confirmation?.incognito === true,
  };
}

async function routeCheckpointRepairAccess(sample, now, options = {}) {
  if (!sample?.domain || typeof options.routeForegroundAccess !== 'function') {
    return { ok: false, blocked: false, reason: 'checkpoint_access_route_unavailable' };
  }
  try {
    const result = await options.routeForegroundAccess({
      type: 'ACCESS_OBSERVED',
      source: 'periodic_checkpoint_repair',
      tabId: sample.tabId ?? null,
      windowId: sample.windowId ?? null,
      url: sample.url || `https://${sample.domain}/`,
      domain: sample.domain,
      incognito: sample.incognito === true,
      foreground: true,
      nowMs: now,
    });
    const blocked = result?.blocked === true || result?.access === 'reminder' || result?.decision?.access === 'reminder';
    if (!result || result.ok === false || blocked) {
      return {
        ok: false,
        blocked,
        reason: blocked ? 'checkpoint_access_blocked' : 'checkpoint_access_route_failed',
        result: result || null,
      };
    }
    return { ok: true, blocked: false, reason: 'checkpoint_access_allowed', result };
  } catch (err) {
    return {
      ok: false,
      blocked: false,
      reason: 'checkpoint_access_route_failed',
      error: err?.message || String(err),
    };
  }
}

function emptySession(now = Date.now()) {
  return {
    state: null,
    domain: null,
    startTime: null,
    lastHeartbeat: now,
  };
}

function settlementResolverOptions(options = {}) {
  return {
    bindingScope: options.bindingScope,
    resolveUnknownDomainForSettlement: options.resolveUnknownDomainForSettlement,
    url: options.url || null,
    observedUrl: options.observedUrl || null,
    eventUrl: options.eventUrl || null,
    endReason: options.endReason,
    endOperationSource: options.endOperationSource,
    endAtMs: options.endAtMs,
  };
}

function operationSourceForReason(reason) {
  const value = String(reason || '');
  if (value === 'windowMinimizedCheck') return 'timer';
  if (value === 'exemptBrowserPage' || value === 'windowMinimized' || value === 'tabActivated' ||
    value === 'tabUpdated' ||
    value === 'windowFocusChanged' ||
    value === 'windowFocusLost' ||
    value === 'tabClosedSuccessor' ||
    value === 'tabClosedNoActiveTab' ||
    value === 'idleStateChanged' ||
    value === 'idle_active_reopen' ||
    value === 'idle_inactive_close') return 'chrome_event';
  if (value === 'periodic_checkpoint' ||
    value === 'periodic_checkpoint_reopen' ||
    value === 'checkpoint_estimated_close' ||
    value === 'checkpoint_estimated_open' ||
    value === 'checkpoint_estimated_half_interval_close' ||
    value === 'session_expired' ||
    value.includes('heartbeat')) return 'timer';
  if (value === 'ui_flush' || value === 'ui_flush_reopen' || value === 'popup_open' || value === 'popup_open_reopen') return 'ui_action';
  if (value === 'recovery_gap_close' ||
    value === 'recovery_persistent_close' ||
    value === 'recovery_estimated_close' ||
    value === 'recovery_estimated_half_checkpoint') return 'recovery';
  if (value === 'mode_effective_boundary' || value === 'mode_effective_boundary_reopen' || value.includes('mode_effective')) return 'mode_boundary';
  if (value === 'classification_effective_boundary') return 'config_action';
  if (value === 'controlledTimingSignal' || value.startsWith('debug_')) return 'debug';
  if (value === 'tab_close' || value === 'monitoring_off') return 'chrome_event';
  return 'unknown';
}

function isMediaOnlyTimingReason(reason) {
  const value = String(reason || '');
  return value === 'tabAudible' || value === 'mediaState';
}

function isDisabledTimingReason(reason) {
  return String(reason || '') === 'windowFocusPolled';
}

function isCoalescibleForegroundOpenReason(reason) {
  const value = String(reason || '');
  return value === 'tabActivated' ||
    value === 'tabUpdated' ||
    value === 'webNavigationCommitted' ||
    value === 'tabReplaced' ||
    value === 'windowFocusChanged' ||
    value === 'tabClosedSuccessor' ||
    value === 'idle_active_reopen';
}

function numericIdentity(value) {
  const n = Number(value);
  return Number.isInteger(n) ? n : null;
}

function sameKnownIdentity(aValue, bValue) {
  const a = numericIdentity(aValue);
  const b = numericIdentity(bValue);
  if (a == null || b == null) return true;
  return a === b;
}

// 只在新增的连续对象/借用切点传递不足 1 秒的余数。保持真实起止，不越过自然日或补计被截断的尾部。
function splitRemainder(session, at) {
  if (at < session.startTime || at - session.startTime > FOREGROUND_CHECKPOINT_MS) return 0;
  const dayMs = 86400000;
  const offset = -new Date().getTimezoneOffset() * 60000;
  const midnight = Math.floor((at + offset) / dayMs) * dayMs - offset;
  const prior = session.startTime < midnight ? 0 : (session.targetCarryMs || 0);
  return (at - Math.max(midnight, session.startTime) + prior) % 1000;
}

function changedTarget(session, candidate) {
  return !!candidate && ((session.managedTargetId || null) !== candidate.managedTargetId
    || (session.targetClassificationAtTime || null) !== candidate.targetClassificationAtTime);
}

function isDuplicateForegroundOpen(session, newState, newDomain, reason, options = {}) {
  return isForegroundPageSession(session) &&
    newState === 'ACTIVE' &&
    session.state === newState &&
    session.domain === newDomain &&
    (options.verifyManagedTarget || isCoalescibleForegroundOpenReason(reason)) &&
    sameKnownIdentity(session.tabId, options.tabId) &&
    sameKnownIdentity(session.windowId, options.windowId);
}

function normalizeOperationReason(reason) {
  const value = typeof reason === 'string' && reason.trim() ? reason.trim() : null;
  return value;
}

function makeDescriptionEndpoint(reason, atMs, source = null) {
  const normalized = normalizeOperationReason(reason);
  const when = Number(atMs);
  return {
    reason: normalized,
    operation: normalized,
    source: source || operationSourceForReason(normalized),
    atMs: Number.isFinite(when) && when > 0 ? when : null,
  };
}

function makeSettlementDescription(session, endReason, endAtMs, endSource = null) {
  const rawStartReason = session?.startReason || 'unknown_start';
  const startReason = isMediaOnlyTimingReason(rawStartReason) ? 'unknown_start' : rawStartReason;
  const normalizedEndReason = isMediaOnlyTimingReason(endReason) ? 'unknown_end' : endReason;
  const startAtMs = Number(session?.startAtMs || session?.startTime);
  const start = makeDescriptionEndpoint(
    startReason,
    startAtMs,
    isMediaOnlyTimingReason(rawStartReason)
      ? 'unknown'
      : (session?.startOperationSource || operationSourceForReason(startReason))
  );
  const end = makeDescriptionEndpoint(
    normalizedEndReason,
    endAtMs,
    isMediaOnlyTimingReason(endReason) ? 'unknown' : endSource
  );
  return {
    schemaVersion: 1,
    start,
    end,
    summary: `开始：${start.operation || start.reason || '—'}；结束：${end.operation || end.reason || '—'}`,
  };
}

async function resolveUnknownSessionForSettlement(timingSession, reason, options = {}) {
  if (
    timingSession?.state !== 'ACTIVE' ||
    timingSession?.domain !== FOREGROUND_UNKNOWN_DOMAIN ||
    typeof options.resolveUnknownDomainForSettlement !== 'function'
  ) {
    return timingSession;
  }

  let result = null;
  try {
    result = await options.resolveUnknownDomainForSettlement(timingSession, reason);
  } catch (err) {
    result = { ok: false, reason: 'resolver_exception', error: err?.message || String(err) };
  }

  if (result?.ok && typeof result.domain === 'string' && result.domain.trim()) {
    const recovered = {
      ...timingSession,
      domain: result.domain.trim(),
      domainResolutionReason: result.reason || 'unknown_recovered_at_settlement',
      domainResolutionError: null,
    };
    await emitTrace('unknown_recovered_at_settlement', {
      source: 'runtime-session',
      reason,
      domain: recovered.domain,
      previousState: timingSession.state,
      payload: {
        originalDomain: timingSession.domain,
        recoveredDomain: recovered.domain,
        tabId: timingSession.tabId ?? null,
        windowId: timingSession.windowId ?? null,
        resolutionReason: result.reason || 'unknown_recovered_at_settlement',
      },
    });
    await recordForegroundDiagnostic({
      unknownRecoveredAtSettlement: 1,
      lastUnknownRecoveryAt: Date.now(),
      lastUnknownRecoveryDomain: recovered.domain,
      lastUnknownRecoveryReason: result.reason || 'unknown_recovered_at_settlement',
      incognito: timingSession.incognito === true,
    });
    return recovered;
  }

  await emitTrace('unknown_settlement_unresolved', {
    source: 'runtime-session',
    reason,
    domain: timingSession.domain,
    previousState: timingSession.state,
    payload: {
      tabId: timingSession.tabId ?? null,
      windowId: timingSession.windowId ?? null,
      resolutionReason: result?.reason || 'unknown_resolution_failed',
      resolutionError: result?.error || null,
    },
  });
  await recordForegroundDiagnostic({
    unknownSettlementUnresolved: 1,
    lastUnknownSettlementFailureAt: Date.now(),
    lastUnknownSettlementFailureReason: result?.reason || 'unknown_resolution_failed',
    lastUnknownSettlementFailureError: result?.error || null,
  });
  return timingSession;
}

export async function transitionStateAt(newState, newDomain, timestamp = Date.now(), reason = 'transition', options = {}) {
  return runSerialized(async () => {
    if (predatesBindingCutover(timestamp)) return { ok: true, skipped: true, reason: 'binding_scope_changed' };
    const session = await getSession();
    if (!session) return;

    const now = Number.isFinite(timestamp) ? timestamp : Date.now();
    // 窗口采样与提交之间可能已切页或恢复，迟到的关闭只对原段有效。
    if (options.minimizedWindowId != null && (
      session.state !== 'ACTIVE' || session.windowId !== options.minimizedWindowId ||
      session.startTime > now || (options.expectedStart != null && session.startTime !== options.expectedStart)
    )) return { ok: true, skipped: true, reason: 'minimized_session_changed' };
    if (isDisabledTimingReason(reason)) {
      await emitTrace('transition_skipped', {
        source: 'runtime-session',
        reason,
        domain: newDomain || session.domain || null,
        previousState: session.state || null,
        nextState: newState || null,
        payload: { skippedReason: 'disabled_timing_reason' },
      });
      return { ok: true, skipped: true, reason: 'disabled_timing_reason' };
    }
    if (isMediaOnlyTimingReason(reason)) {
      await emitTrace('transition_skipped', {
        source: 'runtime-session',
        reason,
        domain: newDomain || session.domain || null,
        previousState: session.state || null,
        nextState: newState || null,
        payload: { skippedReason: 'media_signal_not_foreground_boundary' },
      });
      return { ok: true, skipped: true, reason: 'media_signal_not_foreground_boundary' };
    }

    const sessionBefore = { state: session.state, domain: session.domain, startTime: session.startTime };
    const hasOpenSession = !!(session.state && session.startTime);

    const duplicate = hasOpenSession && newState &&
      isDuplicateForegroundOpen(session, newState, newDomain, reason, options);
    let replacement = null;
    let targetCarryMs = 0;
    if (duplicate && options.url && now >= session.startTime && hasManagedTargetSnapshot(session)) {
      const candidate = await resolveManagedTargetForOpen(newDomain, { ...options, compareOnly: true }, cachedEffectiveMode);
      if (changedTarget(session, candidate)) {
        replacement = candidate;
        targetCarryMs = splitRemainder(session, now);
      }
    }
    if (duplicate && !replacement) {
      await emitTrace('transition_skipped', {
        source: 'runtime-session',
        reason,
        domain: newDomain || session.domain || null,
        previousState: session.state || null,
        nextState: newState || null,
        payload: {
          skippedReason: 'duplicate_foreground_open',
          tabId: options.tabId ?? session.tabId ?? null,
          windowId: options.windowId ?? session.windowId ?? null,
        },
      });
      return { ok: true, skipped: true, reason: 'duplicate_foreground_open' };
    }

    if (!hasOpenSession && !newState) {
      const diagnostic = await settleBoundaryDiagnosticSegment({
        domain: observedCloseDomain(options) || newDomain || null,
        state: options.observedState || 'ACTIVE',
        atMs: now,
        settlementReason: 'event_close_without_open',
        startReason: 'event_close_without_open',
        endReason: reason || 'event_close_without_open',
        operationSource: operationSourceForReason(reason),
        tabId: Number.isInteger(options.tabId) ? options.tabId : null,
        windowId: Number.isInteger(options.windowId) ? options.windowId : null,
        incognito: options.incognito === true,
      });
      await emitTrace('event_boundary_diagnostic_segment', {
        source: 'runtime-session',
        reason: 'event_close_without_open',
        domain: diagnostic.domain,
        payload: { appended: diagnostic.appended, originalReason: reason },
      });
      await saveSession(emptySession(now));
      return { ok: true, closed: false, diagnostic: true, reason: 'event_close_without_open' };
    }

    // 1. 关闭旧事件
    if (hasOpenSession) {
      const foreground = isForegroundPageSession(session);
      const boundary = foreground
        ? { ...getBoundedForegroundClose(session, now), stale: false }
        : getReliableCloseTime(session, now);
      const { closeTime, stale } = boundary;
      const closeObservedDomain = !newState ? observedCloseDomain(options) : null;
      const closeDomainMismatch = !!(closeObservedDomain && session.domain && closeObservedDomain !== session.domain);
      const baseEndEvent = {
        type: EVENT_TYPE.END,
        state: session.state,
        domain: session.domain,
        time: closeTime,
        incognito: session.incognito === true,
      };
      const countForegroundEnd = !foreground || shouldCountForegroundTransitionEnd(reason);
      const endEvent = countForegroundEnd
        ? baseEndEvent
        : markForegroundEndUncounted(baseEndEvent, reason);
      await appendEvent(endEvent);
      await emitTrace('event_appended', {
        source: 'event-log',
        reason: stale ? 'transitionStaleClose' : 'transitionClose',
        domain: session.domain,
        previousState: session.state,
        event: endEvent,
        sessionBefore,
      });

      if (foreground && !countForegroundEnd) {
        const droppedMs = Math.max(0, closeTime - session.startTime);
        await recordForegroundDiagnostic({
          droppedUnconfirmedSeconds: Math.floor(droppedMs / 1000),
          lastDropReason: reason,
          lastDropAt: Date.now(),
        });
      } else {
        if (foreground && boundary.capped) {
          await recordForegroundDiagnostic({
            foregroundTailCapped: 1,
            cappedForegroundSeconds: Math.floor(Math.max(0, closeTime - session.startTime) / 1000),
            lastCapReason: reason,
            lastDropReason: 'foreground_tail_capped',
            lastDropAt: Date.now(),
          });
        }
        // 稳定事件边界是普通 foreground_page 的基础落账入口；checkpoint 只负责长段切片。
        const settlementReason = reason === 'idle_inactive_close'
          ? 'idle_inactive_close'
          : (reason === 'classification_effective_boundary'
            ? 'classification_effective_boundary'
            : (closeDomainMismatch ? 'event_close_domain_mismatch_close' : (stale ? 'transition_stale_close' : 'transition_complete')));
        const settlement = await settleCurrentSessionSegment(session, closeTime, settlementReason, {
          ...settlementResolverOptions(options),
          endReason: reason,
          endAtMs: closeTime,
          allowZeroDurationSegment: true,
        });
        if (!isSettlementDurable(settlement)) {
          return { ok: false, reason: 'settlement_not_durable', error: settlement?.error || null };
        }
        if (closeDomainMismatch) {
          await settleBoundaryDiagnosticSegment({
            domain: closeObservedDomain,
            state: options.observedState || session.state,
            atMs: closeTime,
            settlementReason: 'event_close_domain_mismatch_observed',
            startReason: 'event_close_domain_mismatch_observed',
            endReason: reason,
            operationSource: operationSourceForReason(reason),
            tabId: Number.isInteger(options.tabId) ? options.tabId : null,
            windowId: Number.isInteger(options.windowId) ? options.windowId : null,
            incognito: options.incognito === true,
          });
        }
      }
    }

    // 2. 开启新事件
    if (newState) {
      const startEvent = {
        type: EVENT_TYPE.START,
        state: newState,
        domain: newDomain,
        time: now,
        incognito: options.incognito === true,
      };
      await appendEvent(startEvent);
      await emitTrace('event_appended', {
        source: 'event-log',
        reason: 'transitionOpen',
        domain: newDomain,
        nextState: newState,
        event: startEvent,
        sessionBefore,
      });
    }

    // 3. 缓存模式上下文 — 在 segment 打开时读取，确保 segment 模式反映打开时的模式，而不是关闭时的模式
    if (newState) {
      await refreshCachedMode();
    }

    // 4. 更新 session
    const modeAtOpen = cachedEffectiveMode;
    const managedTargetFields = newState
      ? replacement || await resolveManagedTargetForOpen(newDomain, options, modeAtOpen)
      : {};
    const sessionAfter = {
      state: newState,
      domain: newDomain,
      startTime: newState ? now : null,
      lastHeartbeat: now,
      startReason: newState ? reason : null,
      startOperationSource: newState ? operationSourceForReason(reason) : null,
      startAtMs: newState ? now : null,
      ...sessionMetadataFromOptions(options),
      ...(targetCarryMs ? { targetCarryMs } : {}),
      ...(newState === 'ACTIVE' ? activeFields(managedTargetFields, modeAtOpen, options, now) : managedTargetFields),
    };
    await saveSession(sessionAfter);
  });
}

/**
 * Deprecated compatibility hook.
 * Timing facts now come from explicit boundaries and periodicCheckpoint confirmation.
 */
export async function heartbeat() {
  return { ok: true, skipped: true, reason: 'heartbeat_timing_deprecated' };
}

export async function runSessionCommit(task, { bindingTransition = false } = {}) {
  return runSerialized(task, bindingTransition);
}

// ── Mode context cache ──────────────────────────────────────────────────────────

export async function readPersistedEffectiveMode() {
  try {
    const storage = await chrome.storage.local.get(GUARDIAN_SESSION_KEY);
    const gs = storage[GUARDIAN_SESSION_KEY];
    return gs?.currentMode || 'unknown';
  } catch (_) {
    return 'unknown';
  }
}

/**
 * 刷新缓存的模式上下文。
 * 在 segment 打开时调用，以便 segment 记录其打开时的模式，而不是关闭时的模式。
 */
async function refreshCachedMode() {
  cachedEffectiveMode = await readPersistedEffectiveMode();
}

/**
 * 获取当前缓存的模式。segment 打开时会调用 refreshCachedMode，
 * 因此返回的模式是 segment 打开时的模式。
 */
export function getCachedEffectiveMode() {
  return cachedEffectiveMode;
}

export function setCachedEffectiveMode(mode) {
  cachedEffectiveMode = typeof mode === 'string' && mode.trim() ? mode.trim() : 'unknown';
  return cachedEffectiveMode;
}

function matchesWebScope(session, scope) {
  return Number.isInteger(scope?.tabId) && scope.tabId === session.tabId
    && (!Number.isInteger(scope.windowId) || scope.windowId === session.windowId)
    && (!Number.isFinite(scope.startTime) || scope.startTime === session.startTime)
    && (scope.targetId === undefined || scope.targetId === (session.managedTargetId || null));
}

export async function applyModeEffectiveBoundary(effectiveAtMs, reason = 'auto_mode_effective_boundary', options = {}) {
  return runSerialized(async () => {
    const session = await getSession();
    const boundary = Number(effectiveAtMs);
    if (!session?.state || !session?.startTime || !Number.isFinite(boundary)) {
      if (options.toMode) setCachedEffectiveMode(options.toMode);
      return { ok: true, applied: false, reason: 'no_open_session' };
    }

    const sessionBefore = {
      state: session.state,
      domain: session.domain,
      startTime: session.startTime,
      lastHeartbeat: session.lastHeartbeat,
      tabId: session.tabId ?? null,
      windowId: session.windowId ?? null,
    };

    if (predatesBindingCutover(boundary)) return { ok: true, applied: false, reason: 'binding_scope_changed' };
    if (session.state === 'ACTIVE' && !matchesWebScope(session, options.webScope)) {
      return { ok: true, applied: false, reason: 'mode_boundary_scope_mismatch' };
    }
    if (options.routeBucket) {
      const route = compositeRoutes.get(session.tabId);
      if (session.state !== 'ACTIVE' || !isCompositeTarget(session) || boundary < session.startTime
          || route?.scope !== options.webScope || route.at !== boundary) {
        return { ok: true, applied: false, reason: 'route_not_applicable' };
      }
      compositeRoutes.delete(session.tabId);
      if (session.quotaBucketAtTime === options.routeBucket) {
        return { ok: true, applied: false, reason: 'route_unchanged' };
      }
      if (boundary === session.startTime) {
        await saveSession({ ...session, quotaBucketAtTime: options.routeBucket });
        return { ok: true, applied: true, reason: 'route_at_open' };
      }
    }
    if (boundary <= session.startTime) {
      await emitTrace('auto_mode_effective_boundary', {
        source: 'runtime-session',
        reason,
        domain: session.domain || null,
        previousState: session.state,
        nextState: session.state,
        payload: {
          applied: false,
          boundaryAt: boundary,
          sessionBefore,
          refreshedMode: cachedEffectiveMode || 'unknown',
        },
      });
      return { ok: true, applied: false, reason: 'boundary_before_session_start' };
    }

    const endEvent = {
      type: EVENT_TYPE.END,
      state: session.state,
      domain: session.domain,
      time: boundary,
      incognito: session.incognito === true,
    };
    await appendEvent(endEvent);
    await emitTrace('event_appended', {
      source: 'event-log',
      reason: 'modeEffectiveClose',
      domain: session.domain,
      previousState: session.state,
      event: endEvent,
      sessionBefore,
    });

    const settlement = isCountedState(session.state)
      ? await settleCurrentSessionSegment(session, boundary, 'mode_effective_boundary', {
          ...settlementResolverOptions(options),
          modeOverride: options.fromMode || null,
          endReason: 'mode_effective_boundary',
          endOperationSource: 'mode_boundary',
          endAtMs: boundary,
        })
      : { appended: 0, durationSeconds: 0, durability: 'full' };
    if (!isSettlementDurable(settlement)) {
      return { ok: false, applied: false, reason: 'settlement_not_durable', error: settlement?.error || null };
    }

    if (!options.routeBucket) {
      if (options.toMode) setCachedEffectiveMode(options.toMode);
      else await refreshCachedMode();
    }
    const nextMode = options.routeBucket ? openedMode(session, cachedEffectiveMode) : cachedEffectiveMode;
    const nextFields = hasManagedTargetSnapshot(session)
      ? managedTargetFieldsFrom(session, nextMode)
      : await resolveManagedTargetForOpen(session.domain, options, nextMode);

    const startEvent = {
      type: EVENT_TYPE.START,
      state: session.state,
      domain: session.domain,
      time: boundary,
      incognito: session.incognito === true,
    };
    await appendEvent(startEvent);
    await emitTrace('event_appended', {
      source: 'event-log',
      reason: 'modeEffectiveReopen',
      domain: session.domain,
      nextState: session.state,
      event: startEvent,
      sessionBefore,
    });

    await saveSession({
      state: session.state,
      domain: session.domain,
      startTime: boundary,
      lastHeartbeat: Math.max(Number(session.lastHeartbeat) || boundary, boundary),
      startReason: 'mode_effective_boundary_reopen',
      ...(options.routeBucket ? { targetCarryMs: splitRemainder(session, boundary) } : {}),
      startOperationSource: 'mode_boundary',
      startAtMs: boundary,
      tabId: session.tabId ?? null,
      windowId: session.windowId ?? null,
      incognito: session.incognito === true,
      domainResolutionReason: session.domainResolutionReason || null,
      domainResolutionError: session.domainResolutionError || null,
      ...(session.state === 'ACTIVE'
        ? activeFields(nextFields, nextMode, session, boundary,
            options.routeBucket === 'rest' || reason === 'composite_exhausted_to_rest')
        : nextFields),
    });

    await emitTrace('auto_mode_effective_boundary', {
      source: 'runtime-session',
      reason,
      domain: session.domain || null,
      previousState: session.state,
      nextState: session.state,
      payload: {
        applied: true,
        boundaryAt: boundary,
        sessionBefore,
        settlement,
        refreshedMode: nextMode || 'unknown',
      },
    });

    return {
      ok: true,
      applied: true,
      reason,
      boundaryAt: boundary,
      settledSeconds: settlement?.durationSeconds || 0,
      mode: nextMode || 'unknown',
    };
  });
}

function normalizeIdentityValue(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function pickIdentity(candidates) {
  for (const candidate of candidates) {
    const value = normalizeIdentityValue(candidate.value);
    if (value) return { value, source: candidate.source };
  }
  return { value: null, source: 'missing' };
}

export async function resolveSettlementIdentity(timingSession = null, reason = 'settlement') {
  let storage = {};
  try {
    storage = await chrome.storage.local.get([
      CLOUD_PROFILE_ID_KEY,
      CLOUD_DEVICE_ID_KEY,
      CLOUD_DEVICE_TOKEN_KEY,
      GUARDIAN_CONFIG_KEY,
      GUARDIAN_SESSION_KEY,
    ]);
  } catch (e) {
    console.warn('[Settlement] identity storage read failed; falling back to null identity', {
      reason,
      error: e?.message || String(e),
    });
    storage = {};
  }

  const config = storage[GUARDIAN_CONFIG_KEY] || {};
  const guardianSession = storage[GUARDIAN_SESSION_KEY] || {};
  const profile = pickIdentity([
    { value: storage[CLOUD_PROFILE_ID_KEY], source: CLOUD_PROFILE_ID_KEY },
    { value: config.profileId, source: `${GUARDIAN_CONFIG_KEY}.profileId` },
    { value: guardianSession.profileId, source: `${GUARDIAN_SESSION_KEY}.profileId` },
  ]);
  const device = pickIdentity([
    { value: storage[CLOUD_DEVICE_ID_KEY], source: CLOUD_DEVICE_ID_KEY },
    { value: config.deviceId, source: `${GUARDIAN_CONFIG_KEY}.deviceId` },
    { value: guardianSession.deviceId, source: `${GUARDIAN_SESSION_KEY}.deviceId` },
  ]);

  if (!profile.value || !device.value) {
    const hasDeviceToken = !!normalizeIdentityValue(storage[CLOUD_DEVICE_TOKEN_KEY]);
    const fallback = {
      reason,
      domain: timingSession?.domain || null,
      sourceState: timingSession?.state || null,
      hasProfileId: !!profile.value,
      hasDeviceId: !!device.value,
      hasDeviceToken,
      profileIdSource: profile.source,
      deviceIdSource: device.source,
    };
    console.warn('[Settlement] identity fallback to null because explicit profile/device identity is missing', fallback);
    try {
      await emitTrace('settlement_identity_fallback', {
        source: 'runtime-session',
        reason,
        domain: timingSession?.domain || null,
        payload: fallback,
      });
    } catch (_) {}
  }

  return {
    profileId: profile.value,
    deviceId: device.value,
    profileIdSource: profile.source,
    deviceIdSource: device.source,
  };
}

// ── Usage segment settlement ────────────────────────────────────────────────────

/**
 * 从已完成的时间段会话结算使用 segment。
 * 使用 segment 打开时缓存的模式（而不是关闭后可能已切换的模式）。
 *
 * 可从外部调用（例如 background.js 的 tab close / monitoring off）。
 *
 * @param {{startTime: number, state: string, domain: string}} timingSession - 时间段的 session
 * @param {number} closeTimeMs - 结束的 epoch 毫秒
 * @param {string} reason - settlement 原因
 */
export async function settleCurrentSessionSegment(timingSession, closeTimeMs, reason, options = {}) {
  let journalId = null;
  try {
    const effectiveSession = await resolveUnknownSessionForSettlement(timingSession, reason, options);
    const startMs = timingSession.startTime;
    let endMs = closeTimeMs;
    if (!startMs || !endMs || endMs < startMs || (endMs === startMs && !options.allowZeroDurationSegment)) {
      return { appended: 0, durationSeconds: 0 };
    }

    let capped = false;
    if (effectiveSession.state === 'ACTIVE' && (endMs - startMs) > FOREGROUND_CHECKPOINT_MS) {
      endMs = startMs + FOREGROUND_CHECKPOINT_MS;
      capped = true;
    }

    const durationMs = endMs - startMs;
    const carry = effectiveSession.state === 'ACTIVE' ? effectiveSession.targetCarryMs : 0;
    const targetCarryMs = Number.isInteger(carry) && carry > 0 && carry < 1000 ? carry : 0;
    const durationSeconds = Math.floor((durationMs + targetCarryMs) / 1000);
    if (effectiveSession.state && !isCountedState(effectiveSession.state)) {
      return { appended: 0, durationSeconds: 0, skipped: 'non_counted_state' };
    }
    if (effectiveSession.state === 'ACTIVE') {
      if (!isForegroundSettlementReasonAllowed(reason)) {
        return { appended: 0, durationSeconds: 0, skipped: 'foreground_checkpoint_required' };
      }
      if (durationMs > FOREGROUND_CHECKPOINT_MS) {
        return { appended: 0, durationSeconds: 0, skipped: 'foreground_window_too_large' };
      }
    }

    // 使用 segment 打开时缓存的模式（而不是当前 guardian_session 中的模式）
    const mode = openedMode(effectiveSession, options.modeOverride || cachedEffectiveMode || 'unknown');
    const identity = reason === 'binding_scope_changed' && options.bindingScope
      ? options.bindingScope : await resolveSettlementIdentity(effectiveSession, reason);
    const managedTargetFields = hasManagedTargetSnapshot(effectiveSession)
      ? frozenFields(effectiveSession, mode)
      : await resolveManagedTargetForOpen(effectiveSession.domain || null, options, mode);

    const settlementInput = {
      startMs,
      endMs,
      ...(targetCarryMs ? { targetCarryMs, durationSeconds } : {}),
      domain: effectiveSession.domain || null,
      tabId: Number.isInteger(effectiveSession.tabId) ? effectiveSession.tabId : null,
      windowId: Number.isInteger(effectiveSession.windowId) ? effectiveSession.windowId : null,
      incognito: effectiveSession.incognito === true || options.incognito === true,
      ...managedTargetFields,
      sourceState: effectiveSession.state,
      settlementReason: reason,
      description: makeSettlementDescription(
        effectiveSession,
        options.endReason || reason,
        options.endAtMs || endMs,
        options.endOperationSource || null
      ),
      mode,
      profileId: identity.profileId,
      deviceId: identity.deviceId,
      allowZeroDurationSegment: !!options.allowZeroDurationSegment,
    };
    const journal = await persistSettlementJournal(settlementInput, {
      oldSession: effectiveSession,
      nextSessionHint: options.nextSessionHint || null,
    });
    journalId = journal.id;
    const appended = await settleUsageDuration(settlementInput);
    await clearSettlementJournal(journalId);
    journalId = null;
    if (effectiveSession.state === 'ACTIVE' && capped) {
      await recordForegroundDiagnostic({
        foregroundTailCapped: 1,
        cappedForegroundSeconds: durationSeconds,
        lastCapReason: reason,
        lastDropReason: 'foreground_tail_capped',
        lastDropAt: Date.now(),
      });
    }
    return {
      appended,
      durationSeconds,
      domain: effectiveSession.domain || null,
      state: effectiveSession.state || null,
      mode,
      profileIdSource: identity.profileIdSource,
      deviceIdSource: identity.deviceIdSource,
      durability: 'full',
    };
  } catch (e) {
    console.error('[Settlement] settleCurrentSessionSegment failed:', e?.message || e, { reason, domain: timingSession?.domain, sourceState: timingSession?.state });
    recordClientLog({
      level: 'error',
      category: 'timing',
      eventCode: 'settlement_failed',
      module: 'runtime/session',
      message: e?.message || 'Settlement failed',
      domain: timingSession?.domain || null,
      incognito: timingSession?.incognito === true,
      details: { reason, sourceState: timingSession?.state || null, incognito: timingSession?.incognito === true },
    });
    // 结算失败不破坏现有的管线；后续明确边界或 periodicCheckpoint 可再次推进。
    return {
      appended: 0,
      durationSeconds: 0,
      error: e?.message || String(e),
      durability: journalId ? 'journal' : 'rejected',
      journalId,
    };
  }
}

async function settleBoundaryDiagnosticSegment({
  domain,
  state = 'ACTIVE',
  atMs = Date.now(),
  settlementReason,
  startReason,
  endReason,
  operationSource,
  tabId = null,
  windowId = null,
  incognito = false,
}) {
  const boundaryAt = Number.isFinite(atMs) ? atMs : Date.now();
  const diagnosticDomain = typeof domain === 'string' && domain.trim()
    ? domain.trim()
    : 'unknown-page.chrome-local';
  const diagnosticState = isCountedState(state) ? state : 'ACTIVE';
  const timingSession = {
    state: diagnosticState,
    domain: diagnosticDomain,
    startTime: boundaryAt,
    lastHeartbeat: boundaryAt,
    startReason: startReason || settlementReason,
    startOperationSource: operationSource || operationSourceForReason(settlementReason),
    startAtMs: boundaryAt,
    tabId: Number.isInteger(tabId) ? tabId : null,
    windowId: Number.isInteger(windowId) ? windowId : null,
    incognito: incognito === true,
  };
  const identity = await resolveSettlementIdentity(timingSession, settlementReason);
  const managedTargetFields = await resolveManagedTargetForOpen(diagnosticDomain, {}, cachedEffectiveMode || 'unknown');
  const appended = await settleUsageDuration({
    startMs: boundaryAt,
    endMs: boundaryAt,
    domain: diagnosticDomain,
    tabId: Number.isInteger(tabId) ? tabId : null,
    windowId: Number.isInteger(windowId) ? windowId : null,
    incognito: incognito === true,
    ...managedTargetFields,
    sourceState: diagnosticState,
    settlementReason,
    description: makeSettlementDescription(
      timingSession,
      endReason || settlementReason,
      boundaryAt,
      operationSource || operationSourceForReason(settlementReason)
    ),
    mode: cachedEffectiveMode || 'unknown',
    profileId: identity.profileId,
    deviceId: identity.deviceId,
    allowZeroDurationSegment: true,
  });
  return { appended, durationSeconds: 0, domain: diagnosticDomain };
}

function observedCloseDomain(options = {}) {
  const domain = options.observedDomain || options.eventDomain || options.domain || null;
  return typeof domain === 'string' && domain.trim() ? domain.trim() : null;
}

function shouldAuditFlushInbound(reason, options = {}) {
  if (options.skipInboundAudit) return false;
  if (reason === 'periodic_checkpoint') return false;
  return reason === 'popup_open' || reason === 'ui_flush' || !!options.auditSource;
}

export async function flushOpenSessionToStats(reason = 'ui_flush', options = {}) {
  const task = async () => {
    let auditId = null;
    const auditFlush = shouldAuditFlushInbound(reason, options);
    if (auditFlush) {
      auditId = await emitInboundTrace('timing_inbound_received', {
        type: 'action_flush',
        _reason: reason,
        source: options.auditSource || options.source || 'flushOpenSessionToStats',
        timestamp: Date.now(),
      }, {
        source: 'runtime-session',
        payload: {
          actionSource: options.auditSource || options.source || null,
          allowForeground: options.allowForeground === true,
          alreadySerialized: options.alreadySerialized === true,
        },
      });
    }
    const session = await getSession();
    const now = Date.now();

    if (!session?.state || !session?.startTime) {
      if (auditFlush) {
        await emitInboundTrace('timing_inbound_skipped', {
          type: 'action_flush',
          _reason: reason,
          source: options.auditSource || options.source || 'flushOpenSessionToStats',
          timestamp: now,
          auditId,
        }, {
          auditId,
          source: 'runtime-session',
          reason: 'no_open_session',
          payload: { skippedReason: 'no_open_session' },
        });
      }
      return { ok: true, flushed: false, flushedSeconds: 0, reason: 'no_open_session' };
    }
    if (!isCountedState(session.state)) {
      if (auditFlush) {
        await emitInboundTrace('timing_inbound_skipped', {
          type: 'action_flush',
          _reason: reason,
          source: options.auditSource || options.source || 'flushOpenSessionToStats',
          timestamp: now,
          auditId,
          domain: session.domain || null,
        }, {
          auditId,
          source: 'runtime-session',
          reason: 'non_counted_state',
          payload: { skippedReason: 'non_counted_state', state: session.state || null },
        });
      }
      return {
        ok: true,
        flushed: false,
        flushedSeconds: 0,
        domain: session.domain || null,
        state: session.state || null,
        reason: 'non_counted_state',
      };
    }
    if (isForegroundPageSession(session) && !options.allowForeground) {
      if (auditFlush) {
        await emitInboundTrace('timing_inbound_skipped', {
          type: 'action_flush',
          _reason: reason,
          source: options.auditSource || options.source || 'flushOpenSessionToStats',
          timestamp: now,
          auditId,
          domain: session.domain || null,
          tabId: session.tabId,
          windowId: session.windowId,
        }, {
          auditId,
          source: 'runtime-session',
          reason: 'foreground_checkpoint_required',
          payload: { skippedReason: 'foreground_checkpoint_required', state: session.state || null },
        });
      }
      return {
        ok: true,
        flushed: false,
        flushedSeconds: 0,
        domain: session.domain || null,
        state: session.state || null,
        reason: 'foreground_checkpoint_required',
      };
    }

    // Guardrail: popup-driven ui_flush should not fragment segments when opened frequently.
    // Only skip when state/domain/mode are exactly the same and last flush is recent.
    if (reason === 'ui_flush') {
      const mode = cachedEffectiveMode || 'unknown';
      const sessionState = session.state || null;
      const sessionDomain = session.domain || null;
      let guard = null;
      try {
        const guardData = await chrome.storage.local.get(UI_FLUSH_GUARD_KEY);
        guard = guardData?.[UI_FLUSH_GUARD_KEY] || null;
      } catch (_) {
        guard = null;
      }

      const isSameContext = !!guard &&
        guard.state === sessionState &&
        guard.domain === sessionDomain &&
        guard.mode === mode;
      const lastFlushAt = Number(guard?.lastFlushAt) || 0;
      if (isSameContext && (now - lastFlushAt) < UI_FLUSH_MIN_INTERVAL_MS) {
        if (auditFlush) {
          await emitInboundTrace('timing_inbound_skipped', {
            type: 'action_flush',
            _reason: reason,
            source: options.auditSource || options.source || 'flushOpenSessionToStats',
            timestamp: now,
            auditId,
            domain: sessionDomain,
          }, {
            auditId,
            source: 'runtime-session',
            reason: 'ui_flush_guard_interval',
            payload: {
              skippedReason: 'ui_flush_guard_interval',
              guardIntervalMs: UI_FLUSH_MIN_INTERVAL_MS,
              sinceLastFlushMs: Math.max(0, now - lastFlushAt),
            },
          });
        }
        return {
          ok: true,
          flushed: false,
          flushedSeconds: 0,
          domain: sessionDomain,
          state: sessionState,
          reason: 'ui_flush_guard_interval',
          guardIntervalMs: UI_FLUSH_MIN_INTERVAL_MS,
          sinceLastFlushMs: Math.max(0, now - lastFlushAt),
        };
      }
    }

    const closeBoundary = options.closeTime
      ? { closeTime: options.closeTime, stale: false }
      : getReliableCloseTime(session, now);
    const { closeTime, stale } = closeBoundary;
    if (closeTime <= session.startTime) {
      if (auditFlush) {
        await emitInboundTrace('timing_inbound_skipped', {
          type: 'action_flush',
          _reason: reason,
          source: options.auditSource || options.source || 'flushOpenSessionToStats',
          timestamp: now,
          auditId,
          domain: session.domain || null,
          tabId: session.tabId,
          windowId: session.windowId,
        }, {
          auditId,
          source: 'runtime-session',
          reason: 'non_positive_duration',
          payload: { skippedReason: 'non_positive_duration', state: session.state || null },
        });
      }
      return {
        ok: true,
        flushed: false,
        flushedSeconds: 0,
        domain: session.domain || null,
        state: session.state || null,
        reason: 'non_positive_duration',
      };
    }

    const sessionBefore = {
      state: session.state,
      domain: session.domain,
      startTime: session.startTime,
      lastHeartbeat: session.lastHeartbeat,
    };
    const endEvent = {
      type: EVENT_TYPE.END,
      state: session.state,
      domain: session.domain,
      time: closeTime,
    };
    await appendEvent(endEvent);
    await emitTrace('event_appended', {
      source: 'event-log',
      reason: stale ? 'uiFlushStaleClose' : 'uiFlushClose',
      domain: session.domain,
      previousState: session.state,
      event: endEvent,
      sessionBefore,
    });

    const settlement = await settleCurrentSessionSegment(session, closeTime, reason, {
      ...settlementResolverOptions(options),
      endReason: options.endReason || reason,
      endAtMs: closeTime,
    });
    if (!isSettlementDurable(settlement)) {
      return {
        ok: false,
        flushed: false,
        reason: 'settlement_not_durable',
        error: settlement?.error || null,
        settlement,
      };
    }
    const reopenedDomain = settlement?.domain || session.domain;
    const reopenTime = Number.isFinite(options.reopenTime) ? options.reopenTime : now;
    const startEvent = {
      type: EVENT_TYPE.START,
      state: session.state,
      domain: reopenedDomain,
      time: reopenTime,
      incognito: session.incognito === true,
    };
    await appendEvent(startEvent);
    await emitTrace('event_appended', {
      source: 'event-log',
      reason: 'uiFlushReopen',
      domain: reopenedDomain,
      nextState: session.state,
      event: startEvent,
      sessionBefore,
    });

    await saveSession({
      state: session.state,
      domain: reopenedDomain,
      startTime: reopenTime,
      lastHeartbeat: reopenTime,
      startReason: reason === 'periodic_checkpoint' ? 'periodic_checkpoint_reopen' : `${reason}_reopen`,
      startOperationSource: reason === 'periodic_checkpoint' ? 'timer' : operationSourceForReason(reason),
      startAtMs: reopenTime,
      tabId: session.tabId ?? null,
      windowId: session.windowId ?? null,
      incognito: session.incognito === true,
      domainResolutionReason: settlement?.domain && settlement.domain !== session.domain
        ? 'unknown_recovered_at_settlement'
        : session.domainResolutionReason || null,
      domainResolutionError: null,
      ...(session.state === 'ACTIVE' ? { modeAtOpen: openedMode(session, cachedEffectiveMode) } : {}),
      ...(await managedTargetFieldsForReopen(session, reopenedDomain, options, cachedEffectiveMode)),
    });

    if (reason === 'ui_flush') {
      try {
        await sessionDerivedStorageSet(sanitizePersistence({
          [UI_FLUSH_GUARD_KEY]: {
            state: session.state || null,
            domain: reopenedDomain || null,
            mode: cachedEffectiveMode || 'unknown',
            lastFlushAt: now,
            incognito: session.incognito === true,
          },
        }, { incognito: session.incognito === true }));
      } catch (_) {
        // Guard write failure must not block popup/read path.
      }
    }

    if (auditFlush) {
      await emitInboundTrace('timing_inbound_routed', {
        type: 'action_flush',
        _reason: reason,
        source: options.auditSource || options.source || 'flushOpenSessionToStats',
        timestamp: now,
        auditId,
        domain: reopenedDomain || null,
        tabId: session.tabId,
        windowId: session.windowId,
      }, {
        auditId,
        source: 'runtime-session',
        reason,
        payload: {
          route: 'flush_open_session',
          flushedSegments: settlement?.appended || 0,
          flushedSeconds: settlement?.durationSeconds || 0,
          stale: !!stale,
          reopened: true,
        },
      });
    }

    return {
      ok: true,
      flushed: (settlement?.appended || 0) > 0,
      flushedSegments: settlement?.appended || 0,
      flushedSeconds: settlement?.durationSeconds || 0,
      domain: reopenedDomain || null,
      state: session.state || null,
      reason,
      stale: !!stale,
      reopened: true,
      startTime: session.startTime,
      closeTime,
      reopenedAt: reopenTime,
    };
  };
  return options.alreadySerialized ? task() : runSerialized(task);
}

export async function closeCurrentSession(reason = 'close', options = {}) {
  const task = async () => {
    const session = await getSession();
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    if (isDisabledTimingReason(reason)) {
      await emitTrace('transition_skipped', {
        source: 'runtime-session',
        reason,
        domain: session?.domain || observedCloseDomain(options) || null,
        previousState: session?.state || null,
        nextState: null,
        payload: { skippedReason: 'disabled_timing_reason' },
      });
      return { ok: true, closed: false, skipped: true, reason: 'disabled_timing_reason' };
    }
    if (!session?.state || !session?.startTime) {
      const diagnostic = await settleBoundaryDiagnosticSegment({
        domain: observedCloseDomain(options),
        state: options.observedState || 'ACTIVE',
        atMs: now,
        settlementReason: 'event_close_without_open',
        startReason: 'event_close_without_open',
        endReason: reason,
        operationSource: operationSourceForReason(reason),
        tabId: Number.isInteger(options.tabId) ? options.tabId : null,
        windowId: Number.isInteger(options.windowId) ? options.windowId : null,
        incognito: options.incognito === true,
      });
      await saveSession({
        state: null,
        domain: null,
        startTime: null,
        lastHeartbeat: now,
      });
      return {
        ok: true,
        closed: false,
        diagnostic: true,
        reason: 'event_close_without_open',
        diagnosticSegment: diagnostic,
      };
    }

    const foreground = isForegroundPageSession(session);
    const closeObservedDomain = observedCloseDomain(options);
    const closeDomainMismatch = !!(closeObservedDomain && session.domain && closeObservedDomain !== session.domain);
    const foregroundBoundary = foreground ? getBoundedForegroundClose(session, now) : null;
    const closeTime = foreground
      ? foregroundBoundary.closeTime
      : getReliableCloseTime(session, now).closeTime;
    const endEvent = {
      type: EVENT_TYPE.END,
      state: session.state,
      domain: session.domain,
      time: closeTime,
      incognito: session.incognito === true,
    };
    await appendEvent(endEvent);

    let settlement = null;
    if (isCountedState(session.state)) {
      settlement = await settleCurrentSessionSegment(session, closeTime, closeDomainMismatch ? 'event_close_domain_mismatch_close' : reason, {
        ...settlementResolverOptions(options),
        endReason: reason,
        endAtMs: closeTime,
        allowZeroDurationSegment: true,
      });
      if (!isSettlementDurable(settlement)) {
        return { ok: false, closed: false, reason: 'settlement_not_durable', error: settlement?.error || null, settlement };
      }
      if (closeDomainMismatch) {
        await settleBoundaryDiagnosticSegment({
          domain: closeObservedDomain,
          state: options.observedState || session.state,
          atMs: closeTime,
          settlementReason: 'event_close_domain_mismatch_observed',
          startReason: 'event_close_domain_mismatch_observed',
          endReason: reason,
          operationSource: operationSourceForReason(reason),
          tabId: Number.isInteger(options.tabId) ? options.tabId : null,
          windowId: Number.isInteger(options.windowId) ? options.windowId : null,
          incognito: session.incognito === true || options.incognito === true,
        });
      }
    }
    if (foreground) {
      const cappedSeconds = Math.floor(Math.max(0, closeTime - session.startTime) / 1000);
      await recordForegroundDiagnostic({
        ...(foregroundBoundary?.capped ? { foregroundTailCapped: 1 } : {}),
        cappedForegroundSeconds: cappedSeconds,
        lastCapReason: reason,
        lastDropReason: foregroundBoundary?.capped ? 'foreground_tail_capped' : reason,
        lastDropAt: Date.now(),
      });
    }

    await saveSession({
      state: null,
      domain: null,
      startTime: null,
      lastHeartbeat: now,
    });
    return {
      ok: true,
      closed: true,
      reason,
      state: session.state,
      domain: session.domain || null,
      closeTime,
      foregroundClosed: foreground,
      foregroundCapped: !!foregroundBoundary?.capped,
      foregroundSettled: foreground ? (settlement?.appended || 0) > 0 : false,
      observedDomain: closeObservedDomain || null,
      domainMismatch: closeDomainMismatch,
      settlement,
    };
  };
  return options.alreadySerialized ? task() : runSerialized(task);
}

/**
 * 后台定时 checkpoint：每次触发时尝试把当前 open counted session 落账为 durable segment。
 * 仅在满足最低条件时才执行；执行后会重开同一 state/domain 的 session。
 */
export async function runPeriodicCheckpoint(now = Date.now(), options = {}) {
  return runSerialized(async () => {
    const session = await getSession();
    if (!session?.state || !session?.startTime) {
      const confirmation = typeof options.confirmForegroundPage === 'function'
        ? await options.confirmForegroundPage(null, now)
        : null;
      if (!isCheckpointActiveSample(confirmation)) {
        const failureReason = checkpointNoSessionFailureReason(confirmation);
        await recordForegroundDiagnostic({
          lastCheckpointAt: Date.now(),
          lastCheckpointFailureAt: Date.now(),
          lastCheckpointFailureReason: failureReason,
          lastCheckpointObservedDomain: observedDomainFromConfirmation(confirmation),
          lastCheckpointIdleState: confirmation?.idleState || null,
          ...(failureReason === 'observed_query_failed' ? { observedQueryFailures: 1 } : {}),
          ...(failureReason === 'idle_query_failed' ? { idleQueryFailures: 1 } : {}),
        });
        recordFallbackLog({
          level: 'warning',
          category: 'timing',
          eventCode: 'foreground_checkpoint_no_session_repair_skipped',
          module: 'runtime/session',
          reason: failureReason,
          message: 'Foreground checkpoint could not repair missing open session',
          domain: observedDomainFromConfirmation(confirmation),
          incognito: confirmation?.incognito === true,
          details: {
            observedDomain: observedDomainFromConfirmation(confirmation),
            observedState: confirmation?.observedState || confirmation?.candidateState || null,
            idleState: confirmation?.idleState || null,
            tabId: sampleTabIdFromConfirmation(confirmation),
            windowId: sampleWindowIdFromConfirmation(confirmation),
            error: confirmation?.error || null,
            incognito: confirmation?.incognito === true,
          },
        });
        return {
          ok: true,
          checkpointed: false,
          opened: false,
          repaired: false,
          reason: 'no_open_session',
          failureReason,
          domain: observedDomainFromConfirmation(confirmation),
        };
      }
      const openAt = checkpointEstimatedOpenTime(now);
      const state = sampleStateFromConfirmation(confirmation);
      const domain = sampleDomainFromConfirmation(confirmation);
      const sample = {
        state,
        domain,
        tabId: sampleTabIdFromConfirmation(confirmation),
        windowId: sampleWindowIdFromConfirmation(confirmation),
        url: confirmation?.observedUrl || confirmation?.candidateUrl || confirmation?.url || null,
        incognito: confirmation?.incognito === true,
      };
      const accessRoute = await routeCheckpointRepairAccess(sample, now, options);
      if (!accessRoute.ok) {
        recordFallbackLog({
          level: accessRoute.blocked ? 'info' : 'warning',
          category: 'timing',
          eventCode: 'foreground_checkpoint_access_route_skipped',
          module: 'runtime/session',
          reason: accessRoute.reason,
          message: 'Foreground checkpoint skipped repair before access routing completed',
          domain,
          incognito: sample.incognito,
          details: {
            tabId: sample.tabId,
            windowId: sample.windowId,
            blocked: accessRoute.blocked,
            error: accessRoute.error || null,
            incognito: sample.incognito,
          },
        });
        return {
          ok: accessRoute.blocked,
          checkpointed: false,
          opened: false,
          repaired: false,
          reason: 'no_open_session',
          failureReason: accessRoute.reason,
          domain,
        };
      }
      const startEvent = {
        type: EVENT_TYPE.START,
        state,
        domain,
        time: openAt,
        incognito: confirmation?.incognito === true,
      };
      await appendEvent(startEvent);
      await emitTrace('event_appended', {
        source: 'event-log',
        reason: 'checkpointEstimatedOpen',
        domain,
        nextState: state,
        event: startEvent,
      });
      await refreshCachedMode();
      const repairedSession = {
        state,
        domain,
        startTime: openAt,
        lastHeartbeat: now,
        startReason: 'checkpoint_estimated_open',
        startOperationSource: 'timer',
        startAtMs: openAt,
        tabId: sample.tabId,
        windowId: sample.windowId,
        incognito: sample.incognito,
        ...activeFields(await resolveManagedTargetForOpen(domain, { observedUrl: sample.url || null }, cachedEffectiveMode),
            cachedEffectiveMode, sample, now, accessRoute.result?.decision?.notice?.kind === 'composite_exhausted_to_rest'),
      };
      try {
        await saveSession(repairedSession);
        const readBack = await getSession();
        if (!checkpointSessionReadbackMatches(repairedSession, readBack)) {
          recordFallbackLog({
            level: 'error',
            category: 'timing',
            eventCode: 'foreground_checkpoint_open_readback_failed',
            module: 'runtime/session',
            reason: 'session_readback_mismatch',
            message: 'Foreground checkpoint repaired session was not readable after save',
            domain,
            incognito: confirmation?.incognito === true,
            details: {
              expectedState: repairedSession.state,
              actualState: readBack?.state || null,
              expectedDomain: repairedSession.domain,
              actualDomain: readBack?.domain || null,
              expectedStartTime: repairedSession.startTime,
              actualStartTime: readBack?.startTime || null,
              tabId: repairedSession.tabId ?? null,
              windowId: repairedSession.windowId ?? null,
              incognito: confirmation?.incognito === true,
            },
          });
          return {
            ok: false,
            checkpointed: false,
            opened: false,
            repaired: false,
            reason: 'checkpoint_estimated_open_failed',
            failureReason: 'session_readback_mismatch',
            state,
            domain,
            openAt,
          };
        }
      } catch (err) {
        recordFallbackLog({
          level: 'error',
          category: 'timing',
          eventCode: 'foreground_checkpoint_open_save_failed',
          module: 'runtime/session',
          reason: 'session_save_failed',
          message: err?.message || 'Foreground checkpoint failed to save repaired session',
          domain,
          incognito: confirmation?.incognito === true,
          details: {
            state,
            tabId: sampleTabIdFromConfirmation(confirmation),
            windowId: sampleWindowIdFromConfirmation(confirmation),
            error: err?.message || String(err),
            incognito: confirmation?.incognito === true,
          },
        });
        return {
          ok: false,
          checkpointed: false,
          opened: false,
          repaired: false,
          reason: 'checkpoint_estimated_open_failed',
          failureReason: 'session_save_failed',
          error: err?.message || String(err),
          state,
          domain,
          openAt,
        };
      }
      await recordForegroundDiagnostic({
        checkpointEstimatedOpens: 1,
        estimatedOpenSeconds: Math.floor(Math.max(0, now - openAt) / 1000),
        lastCheckpointAt: Date.now(),
        lastCheckpointDomain: domain,
        lastCheckpointIdleState: confirmation?.idleState || null,
      });
      return {
        ok: true,
        checkpointed: false,
        opened: true,
        repaired: true,
        reason: 'checkpoint_estimated_open',
        sessionOpened: true,
        readBackVerified: true,
        state,
        domain,
        openAt,
      };
    }
    if (!isCountedState(session.state)) {
      return { ok: true, checkpointed: false, reason: 'non_counted_state' };
    }
    if (typeof session.domain !== 'string' || !session.domain.trim()) {
      return { ok: true, checkpointed: false, reason: 'invalid_domain' };
    }
    if (!Number.isFinite(session.startTime) || session.startTime <= 0) {
      return { ok: true, checkpointed: false, reason: 'invalid_start_time' };
    }
    const minIntervalMs = isForegroundPageSession(session)
      ? FOREGROUND_CHECKPOINT_MS
      : PERIODIC_CHECKPOINT_MIN_INTERVAL_MS;
    if ((now - session.startTime) < minIntervalMs) {
      return {
        ok: true,
        checkpointed: false,
        reason: 'interval_not_reached',
        minIntervalMs,
      };
    }

    if (isForegroundPageSession(session)) {
      const confirmation = typeof options.confirmForegroundPage === 'function'
        ? await options.confirmForegroundPage(session, now)
        : { ok: true };
      if (!confirmation?.ok) {
        const closeTime = checkpointEstimatedCloseTime(session, now);
        const endEvent = {
          type: EVENT_TYPE.END,
          state: session.state,
          domain: session.domain,
          time: closeTime,
          incognito: session.incognito === true,
        };
        await appendEvent(endEvent);
        await emitTrace('event_appended', {
          source: 'event-log',
          reason: 'checkpointEstimatedClose',
          domain: session.domain,
          previousState: session.state,
          event: endEvent,
        });
        const settlement = await settleCurrentSessionSegment(session, closeTime, 'checkpoint_estimated_close', {
          endReason: 'checkpoint_estimated_half_interval_close',
          endOperationSource: 'timer',
          endAtMs: closeTime,
          resolveUnknownDomainForSettlement: options.resolveUnknownDomainForSettlement,
        });
        if (!isSettlementDurable(settlement)) {
          return { ok: false, checkpointed: false, repaired: false, reason: 'settlement_not_durable', error: settlement?.error || null };
        }
        const nextSample = mismatchCheckpointActiveSample(confirmation);
        const openAt = nextSample ? checkpointEstimatedOpenTime(now) : null;
        const accessRoute = nextSample
          ? await routeCheckpointRepairAccess(nextSample, now, options)
          : null;
        if (nextSample && accessRoute?.ok) {
          const startEvent = {
            type: EVENT_TYPE.START,
            state: nextSample.state,
            domain: nextSample.domain,
            time: openAt,
            incognito: nextSample.incognito === true || session.incognito === true,
          };
          await appendEvent(startEvent);
          await emitTrace('event_appended', {
            source: 'event-log',
            reason: 'checkpointEstimatedSwitchOpen',
            domain: nextSample.domain,
            nextState: nextSample.state,
            event: startEvent,
          });
          await refreshCachedMode();
          await saveSession({
            state: nextSample.state,
            domain: nextSample.domain,
            startTime: openAt,
            lastHeartbeat: now,
            startReason: 'checkpoint_estimated_open',
            startOperationSource: 'timer',
            startAtMs: openAt,
            tabId: nextSample.tabId,
            windowId: nextSample.windowId,
            incognito: nextSample.incognito === true || session.incognito === true,
            ...activeFields(await resolveManagedTargetForOpen(nextSample.domain, { observedUrl: nextSample.url || null }, cachedEffectiveMode),
                cachedEffectiveMode, nextSample, now, accessRoute.result?.decision?.notice?.kind === 'composite_exhausted_to_rest'),
          });
        } else {
          await saveSession(emptySession(now));
        }
        await recordForegroundDiagnostic({
          checkpointEstimatedCloses: 1,
          droppedUnconfirmedSeconds: Math.floor(Math.max(0, closeTime - session.startTime) / 1000),
          lastDropReason: confirmation?.reason || 'checkpoint_confirmation_failed',
          lastDropAt: Date.now(),
          lastCheckpointFailureAt: Date.now(),
          lastCheckpointFailureReason: confirmation?.reason || 'checkpoint_confirmation_failed',
          lastCheckpointObservedDomain: observedDomainFromConfirmation(confirmation),
          lastCheckpointIdleState: confirmation?.idleState || null,
          incognito: session.incognito === true || confirmation?.incognito === true,
          ...(nextSample && accessRoute?.ok ? {
            checkpointEstimatedOpens: 1,
            estimatedOpenSeconds: Math.floor(Math.max(0, now - openAt) / 1000),
          } : {}),
          ...(confirmation?.reason === 'unknown_domain' ? { unknownDomainSeconds: Math.floor(Math.max(0, closeTime - session.startTime) / 1000) } : {}),
          ...((confirmation?.reason === 'observed_query_failed' || confirmation?.reason === 'candidate_query_failed') ? { observedQueryFailures: 1 } : {}),
          ...(confirmation?.reason === 'idle_query_failed' ? { idleQueryFailures: 1 } : {}),
        });
        recordFallbackLog({
          level: 'warning',
          category: 'timing',
          eventCode: 'foreground_checkpoint_estimated_close',
          module: 'runtime/session',
          reason: confirmation?.reason || 'checkpoint_confirmation_failed',
          message: 'Foreground checkpoint used estimated close fallback',
          domain: session.domain || null,
          incognito: session.incognito === true || confirmation?.incognito === true,
          details: {
            state: session.state || null,
            tabId: session.tabId ?? null,
            windowId: session.windowId ?? null,
            closeAt: closeTime,
            opened: !!(nextSample && accessRoute?.ok),
            accessRouteReason: accessRoute?.reason || null,
            observedDomain: observedDomainFromConfirmation(confirmation),
            incognito: session.incognito === true || confirmation?.incognito === true,
          },
        });
        return {
          ok: true,
          checkpointed: false,
          repaired: true,
          reason: 'checkpoint_estimated_close',
          failureReason: confirmation?.reason || 'checkpoint_confirmation_failed',
          flushedSeconds: settlement?.durationSeconds || 0,
          flushedSegments: settlement?.appended || 0,
          closeAt: closeTime,
          opened: !!(nextSample && accessRoute?.ok),
          openAt,
          domain: nextSample?.domain || session.domain || null,
        };
      }

      const checkpointEnd = session.startTime + FOREGROUND_CHECKPOINT_MS;
      const flushResult = await flushOpenSessionToStats('periodic_checkpoint', {
        alreadySerialized: true,
        closeTime: checkpointEnd,
        reopenTime: checkpointEnd,
        allowForeground: true,
        resolveUnknownDomainForSettlement: options.resolveUnknownDomainForSettlement,
      });
      if (flushResult?.ok === false || flushResult?.error) {
        console.warn('[Checkpoint] foreground checkpoint settlement failed', {
          error: flushResult?.error || 'unknown_error',
          state: session.state,
          domain: session.domain,
        });
        recordClientLog({
          level: 'warning',
          category: 'timing',
          eventCode: 'foreground_checkpoint_settlement_failed',
          module: 'runtime/session',
          message: flushResult?.error || 'Foreground checkpoint settlement failed',
          domain: session.domain || null,
          incognito: session.incognito === true || confirmation?.incognito === true,
          details: { state: session.state || null, incognito: session.incognito === true || confirmation?.incognito === true },
        });
        return { ok: false, checkpointed: false, reason: 'settlement_failed', error: flushResult?.error || null };
      }
      if (flushResult?.flushed) {
        await recordForegroundDiagnostic({
          confirmedCheckpointWindows: 1,
          confirmedCheckpointSeconds: flushResult?.flushedSeconds || 0,
          lastCheckpointAt: Date.now(),
          lastCheckpointDomain: session.domain || FOREGROUND_UNKNOWN_DOMAIN,
          lastCheckpointIdleState: confirmation?.idleState || null,
          incognito: session.incognito === true || confirmation?.incognito === true,
        });
      }
      // URL 变化事件可能缺失。只从已确认的同一前台页更新下一段，强媒体补偿仍沿用原对象。
      const observedUrl = confirmation?.observedUrl;
      const checkpointMode = openedMode(session, cachedEffectiveMode);
      let checkpointFields = {
        modeAtOpen: checkpointMode,
        ...await managedTargetFieldsForReopen(session, session.domain || FOREGROUND_UNKNOWN_DOMAIN,
          { observedUrl }, checkpointMode),
      };
      if (observedUrl && !confirmation.foregroundMediaActive && confirmation.observedDomain === session.domain
          && sampleTabIdFromConfirmation(confirmation) === session.tabId
          && sampleWindowIdFromConfirmation(confirmation) === session.windowId) {
        const candidate = await resolveManagedTargetForOpen(session.domain, { observedUrl, compareOnly: true }, checkpointMode);
        if (changedTarget(session, candidate)) {
          checkpointFields = activeFields(candidate, checkpointMode, session, checkpointEnd);
        }
      }
      await saveSession({
        state: session.state,
        domain: session.domain || FOREGROUND_UNKNOWN_DOMAIN,
        startTime: checkpointEnd,
        lastHeartbeat: now,
        startReason: 'periodic_checkpoint_reopen',
        startOperationSource: 'timer',
        startAtMs: checkpointEnd,
        tabId: session.tabId ?? sampleTabIdFromConfirmation(confirmation),
        windowId: session.windowId ?? sampleWindowIdFromConfirmation(confirmation),
        incognito: session.incognito === true || confirmation?.incognito === true,
        ...checkpointFields,
      });
      return {
        ok: true,
        checkpointed: !!flushResult?.flushed,
        flushedSeconds: flushResult?.flushedSeconds || 0,
        flushedSegments: flushResult?.flushedSegments || 0,
        reason: 'periodic_checkpoint',
      };
    }

    const flushResult = await flushOpenSessionToStats('periodic_checkpoint', {
      alreadySerialized: true,
      closeTime: now,
      reopenTime: now,
      resolveUnknownDomainForSettlement: options.resolveUnknownDomainForSettlement,
    });
    if (flushResult?.ok === false || flushResult?.error) {
      console.warn('[Checkpoint] periodic checkpoint settlement failed', {
        error: flushResult?.error || 'unknown_error',
        state: session.state,
        domain: session.domain,
      });
      recordClientLog({
        level: 'warning',
        category: 'timing',
        eventCode: 'periodic_checkpoint_settlement_failed',
        module: 'runtime/session',
        message: flushResult?.error || 'Periodic checkpoint settlement failed',
        domain: session.domain || null,
        incognito: session.incognito === true,
        details: { state: session.state || null, incognito: session.incognito === true },
      });
      return { ok: false, checkpointed: false, reason: 'settlement_failed', error: flushResult?.error || null };
    }
    return {
      ok: true,
      checkpointed: !!flushResult?.flushed,
      flushedSeconds: flushResult?.flushedSeconds || 0,
      flushedSegments: flushResult?.flushedSegments || 0,
      reason: 'periodic_checkpoint',
    };
  });
}
