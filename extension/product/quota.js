// product/quota.js — 配额事实计算 + 借用逻辑

import { getConfig, saveConfig } from '../infra/storage.js';
import { getQuotaUsageView } from '../stats/managed-statistics.js';
import { getEffectiveQuotaForDate } from '../core/quota-config.js';
import { readQuotaReadModelV2 } from '../core/quota-read-model-v2.js';
import { readForcedUsePolicy } from '../core/forced-use-policy.js';
import { buildForcedUseHardQuotaState } from '../core/forced-use-quota-facts.js';
import { logFallbackEventBestEffort } from '../infra/client-logs.js';
import { rememberQuotaEvaluation } from '../infra/diagnostic-evidence.js';
import { isSharedAccessRuntimeEnabled, readSharedAccessRuntime, projectSharedRuntimeQuota } from './shared-access-runtime.js';
import {
  CLOUD_QUOTA_STATE_FACT_KEY,
  combineQuotaStates,
  getQuotaCalendarContext,
  isCloudQuotaStateFactCurrent,
} from '../core/quota-state-facts.js';

let borrowInProgress = false;
let lastLegacyQuotaFallbackLogAt = 0;
let lastV2QuotaState = null;
const recordFallbackLog = typeof logFallbackEventBestEffort === 'function'
  ? logFallbackEventBestEffort
  : () => {};

// ── Week rest calculation ───────────────────────────────────────────────────────

export async function getWeekRestSeconds() {
  const config = await getConfig();
  const view = await getQuotaUsageForConfig(config, getQuotaCalendarContext().date);
  return view.weekRestSeconds;
}

export function getTodayEffectiveRestLimit(config) {
  return getEffectiveQuotaForDate(config, getQuotaCalendarContext().date).todayEffectiveQuota.restMinutes;
}

// ── Quota check ─────────────────────────────────────────────────────────────────

export function buildQuotaStateFromUsage(config = {}, usage = {}, dateKey = getQuotaCalendarContext().date) {
  const totalMinutes = Math.max(0, Number(usage.totalMinutes) || 0);
  const studyMinutes = Math.max(0, Number(usage.studyMinutes) || 0);
  const restMinutes = Math.max(0, Number(usage.restMinutes) || 0);
  const undeterminedMinutes = Math.max(0, Number(usage.undeterminedMinutes ?? usage.compositeMinutes) || 0);
  const weekRestMinutes = Math.max(0, Number(usage.weekRestMinutes) || 0);

  const quota = getEffectiveQuotaForDate(config, dateKey).todayEffectiveQuota;
  const isLimited = (minutes) => minutes !== null && minutes !== undefined && Number.isFinite(Number(minutes));

  const restLockedByDay = isLimited(quota.restMinutes) && restMinutes >= Number(quota.restMinutes);
  const restLockedByWeek = !usage.weekRestIncomplete && isLimited(quota.weeklyRestMinutes) && weekRestMinutes >= Number(quota.weeklyRestMinutes);

  return {
    onlineLocked: isLimited(quota.onlineMinutes) && totalMinutes >= Number(quota.onlineMinutes),
    studyLocked: isLimited(quota.studyMinutes) && studyMinutes >= Number(quota.studyMinutes),
    restLocked: restLockedByDay || restLockedByWeek,
    undeterminedLocked: isLimited(quota.compositeMinutes) && undeterminedMinutes >= Number(quota.compositeMinutes),
    dailyRestLocked: restLockedByDay,
    weeklyRestLocked: restLockedByWeek,
  };
}

function quotaStateChanged(a = {}, b = {}) {
  return a.onlineLocked !== b.onlineLocked ||
    a.studyLocked !== b.studyLocked ||
    a.restLocked !== b.restLocked ||
    a.undeterminedLocked !== b.undeterminedLocked ||
    a.dailyRestLocked !== b.dailyRestLocked ||
    a.weeklyRestLocked !== b.weeklyRestLocked;
}

export function getQuotaAccountingVersion(config = {}) {
  return Number(config?.timeQuota?.accountingVersion) === 2 ? 2 : 1;
}

function sharedWebUsage(model) {
  return model?.ok || model?.usage?.effectiveDayIncomplete ? model.usage : { ok: false };
}

// 同一轮并发读取档案和共享来源，复用这次 web/all 响应。不跨调用或绑定缓存。
async function readSharedQuotaInputs(date) {
  let sharedModel = null;
  const web = await readQuotaReadModelV2({ date, readSource: async scope => {
    sharedModel = await readSharedAccessRuntime(date, scope);
    const snapshot = sharedModel?.sourceStatistics?.web;
    return snapshot ? { ok: true, snapshot } : null;
  } });
  return { web, sharedModel: web?.ok ? sharedModel : null };
}

export async function getQuotaUsageForConfig(config = {}, date = getQuotaCalendarContext().date) {
  if (isSharedAccessRuntimeEnabled()) {
    const { web, sharedModel } = await readSharedQuotaInputs(date);
    const projected = projectSharedRuntimeQuota(config, sharedModel, sharedWebUsage(web), date);
    return { ...projected.usage, quotaReadModel: web };
  }
  if (getQuotaAccountingVersion(config) !== 2) return getQuotaUsageView(date, { config });
  const model = await readQuotaReadModelV2({ date });
  if (!model?.ok) return { ...model, quotaReadModel: model };
  return {
    ...model.usage,
    ok: true,
    date: model.date,
    source: model.source,
    quotaSource: 'quota_read_model_v2',
    quotaReadModel: model,
  };
}

function emptyQuotaState(extra = {}) {
  return {
    onlineLocked: false,
    studyLocked: false,
    restLocked: false,
    undeterminedLocked: false,
    dailyRestLocked: false,
    weeklyRestLocked: false,
    ...extra,
  };
}

async function evaluateQuotaStateV2(config, calendar, effectiveQuota, capturedUsage = null,
  { sharedRuntime = false, sharedPolicyVersion = 1 } = {}) {
  const usage = capturedUsage || await getQuotaUsageForConfig(config, calendar.date);
  await chrome.storage.local.remove(CLOUD_QUOTA_STATE_FACT_KEY).catch(() => {});
  if (usage?.ok === false) {
    const newState = emptyQuotaState({ accountingUnavailable: true });
    const oldState = lastV2QuotaState || emptyQuotaState();
    lastV2QuotaState = newState;
    return {
      ok: true,
      accountingVersion: 2,
      accountingUnavailable: true,
      usage,
      calendar,
      localState: newState,
      cloudState: null,
      oldState,
      newState,
      stateChanged: quotaStateChanged(newState, oldState),
      lockedDomains: [],
      newlyLockedDomains: [],
      config,
    };
  }

  const forcedPolicy = sharedRuntime && sharedPolicyVersion !== 2 ? { enabled: false } : readForcedUsePolicy(config);
  const forcedHard = forcedPolicy.enabled
    ? buildForcedUseHardQuotaState(config, usage, forcedPolicy, { date: calendar.date })
    : null;
  if (forcedHard && !forcedHard.ok) {
    const newState = emptyQuotaState({ accountingUnavailable: true });
    const oldState = lastV2QuotaState || emptyQuotaState();
    lastV2QuotaState = newState;
    return { ok: true, accountingVersion: 2, accountingUnavailable: true,
      error: forcedHard.reason, usage, calendar, localState: newState, cloudState: null,
      oldState, newState, stateChanged: quotaStateChanged(newState, oldState),
      lockedDomains: [], newlyLockedDomains: [], config };
  }
  const newState = forcedHard?.state || buildQuotaStateFromUsage(config, usage, calendar.date);
  const oldState = lastV2QuotaState || emptyQuotaState();
  const stateChanged = quotaStateChanged(newState, oldState);
  lastV2QuotaState = newState;
  const lockedDomains = forcedHard?.lockedDomains || Object.entries(usage.domainSeconds || {})
    .filter(([domain, value]) => {
      const limit = Number(config.domainQuotas?.[domain]);
      return Number.isFinite(limit) && limit > 0 && Math.floor(Number(value || 0) / 60) >= limit;
    })
    .map(([domain]) => domain)
    .sort();

  if (typeof rememberQuotaEvaluation === 'function') {
    rememberQuotaEvaluation({ usage, localState: newState, newState, calendar, cloudFact: null, cloudApplied: false });
  }
  if (stateChanged) {
    recordFallbackLog({
      level: 'info',
      category: 'access',
      eventCode: 'quota_state_v2_evaluated',
      module: 'product/quota',
      reason: 'quota_state_changed',
      message: 'Quota state changed from unified V2 accounting model',
      details: {
        date: calendar.date,
        weekStart: calendar.weekStart,
        restSeconds: usage.restSeconds,
        weekRestSeconds: usage.weekRestSeconds,
        dailyRestLimitMinutes: effectiveQuota.todayEffectiveQuota.restMinutes,
        weeklyRestLimitMinutes: effectiveQuota.todayEffectiveQuota.weeklyRestMinutes,
        source: usage.source,
        otherDevicesUnknown: usage.quotaReadModel?.completeness?.otherDevicesUnknown === true,
      },
    });
  }
  return {
    ok: true,
    accountingVersion: 2,
    usage,
    calendar,
    localState: newState,
    cloudState: null,
    oldState,
    newState,
    stateChanged,
    lockedDomains,
    newlyLockedDomains: lockedDomains.filter((domain) => !(config.lockedDomains || []).includes(domain)),
    config,
  };
}

export async function evaluateQuotaState() {
  const config = await getConfig();
  if (!config.enabled) {
    return { ok: true, skipped: 'config_disabled', stateChanged: false, config };
  }

  const calendar = getQuotaCalendarContext();
  const effectiveQuota = getEffectiveQuotaForDate(config, calendar.date);
  if (isSharedAccessRuntimeEnabled()) {
    const { web, sharedModel } = await readSharedQuotaInputs(calendar.date);
    const projected = projectSharedRuntimeQuota(config, sharedModel, sharedWebUsage(web), calendar.date);
    const runtimeConfig = projected.config || { ...config, timeQuota: { ...config.timeQuota, accountingVersion: 2 } };
    return { ...await evaluateQuotaStateV2(runtimeConfig, calendar, getEffectiveQuotaForDate(runtimeConfig, calendar.date), projected.usage,
      { sharedRuntime: true, sharedPolicyVersion: sharedModel?.policy?.schemaVersion }),
      sharedRuntime: true, sharedModel: sharedModel?.ok ? sharedModel : null };
  }
  if (getQuotaAccountingVersion(config) === 2) {
    return evaluateQuotaStateV2(config, calendar, effectiveQuota);
  }
  const daySources = effectiveQuota?.source?.day || {};
  const usesLegacyQuota = Object.values(daySources).includes('legacy') ||
    effectiveQuota?.source?.online === 'legacy' ||
    effectiveQuota?.source?.weeklyRest === 'legacy';
  const nowMs = Date.now();
  if (usesLegacyQuota && nowMs - lastLegacyQuotaFallbackLogAt > 60 * 60 * 1000) {
    lastLegacyQuotaFallbackLogAt = nowMs;
    recordFallbackLog({
      level: 'warning',
      category: 'access',
      eventCode: 'quota_eval_fallback_legacy_config',
      module: 'product/quota',
      reason: 'legacy_quota_config',
      message: 'Quota evaluation used legacy quota fields as compatibility fallback',
      details: {
        dateKey: calendar.date,
        daySources,
        onlineSource: effectiveQuota?.source?.online || null,
        weeklyRestSource: effectiveQuota?.source?.weeklyRest || null,
      },
    });
  }

  const usage = await getQuotaUsageView(calendar.date, { config });
  if (usage?.ok === false) {
    recordFallbackLog({
      level: 'error',
      category: 'storage',
      eventCode: 'quota_usage_view_failed',
      module: 'product/quota',
      reason: 'quota_usage_view_failed',
      message: usage.error || 'Quota usage view failed',
      details: { dateKey: calendar.date, quotaSource: usage.quotaSource || usage.source || null },
    });
    return {
      ok: true,
      skipped: 'quota_usage_unavailable',
      error: usage.error || 'Quota usage view failed',
      usage,
      config,
      stateChanged: false,
    };
  }
  const oldState = config.quotaState || {};
  const localState = buildQuotaStateFromUsage(config, usage, calendar.date);
  const factStorage = await chrome.storage.local.get([CLOUD_QUOTA_STATE_FACT_KEY]);
  const cloudFact = factStorage?.[CLOUD_QUOTA_STATE_FACT_KEY] || null;
  const cloudFactCurrent = isCloudQuotaStateFactCurrent(cloudFact, calendar);
  if (cloudFact && !cloudFactCurrent) {
    await chrome.storage.local.remove(CLOUD_QUOTA_STATE_FACT_KEY);
    recordFallbackLog({
      level: 'warning',
      category: 'access',
      eventCode: 'cloud_quota_fact_period_mismatch',
      module: 'product/quota',
      reason: 'quota_period_changed',
      message: 'Stale cloud quota fact ignored for current quota period',
      details: {
        currentDate: calendar.date,
        currentWeekStart: calendar.weekStart,
        factDate: cloudFact.date || null,
        factWeekStart: cloudFact.weekStart || null,
      },
    });
  }
  const newState = combineQuotaStates(localState, cloudFactCurrent ? cloudFact : null, calendar);
  if (typeof rememberQuotaEvaluation === 'function') rememberQuotaEvaluation({ usage, localState, newState, calendar, cloudFact, cloudApplied: cloudFactCurrent });
  const stateChanged = quotaStateChanged(newState, oldState);

  if (stateChanged) {
    config.quotaState = newState;
    await saveConfig(config);
    recordFallbackLog({
      level: 'info',
      category: 'access',
      eventCode: 'quota_state_evaluated',
      module: 'product/quota',
      reason: 'quota_state_changed',
      message: 'Quota state changed from current-period facts',
      details: {
        date: calendar.date,
        weekStart: calendar.weekStart,
        localRestSeconds: Math.max(0, Number(usage.restSeconds) || 0),
        localWeekRestSeconds: Math.max(0, Number(usage.weekRestSeconds) || 0),
        cloudRestSeconds: cloudFactCurrent ? cloudFact.usage?.restSeconds || 0 : null,
        cloudWeekRestSeconds: cloudFactCurrent ? cloudFact.usage?.weekRestSeconds || 0 : null,
        dailyRestLimitMinutes: effectiveQuota.todayEffectiveQuota.restMinutes,
        weeklyRestLimitMinutes: effectiveQuota.todayEffectiveQuota.weeklyRestMinutes,
        dailyRestLocked: newState.dailyRestLocked,
        weeklyRestLocked: newState.weeklyRestLocked,
      },
    });
  }

  // Single domain quota check
  const newlyLocked = [];
  for (const [domain, seconds] of Object.entries(usage.domainSeconds || {})) {
    const minutes = Math.floor(seconds / 60);
    const quota = config.domainQuotas?.[domain];
    if (quota && quota > 0 && minutes >= quota) {
      if (!(config.lockedDomains || []).includes(domain)) {
        newlyLocked.push(domain);
      }
    }
  }

  if (newlyLocked.length > 0) {
    config.lockedDomains = [...(config.lockedDomains || []), ...newlyLocked];
    await saveConfig(config);
  }

  return {
    ok: true,
    usage,
    calendar,
    localState,
    cloudState: cloudFactCurrent ? cloudFact.state : null,
    oldState,
    newState,
    stateChanged,
    newlyLockedDomains: newlyLocked,
    config,
  };
}

// ── Borrow rest quota ───────────────────────────────────────────────────────────

export async function borrowRestQuota(updateDeclarativeRulesFn) {
  return { ok: false, error: 'TIME_BORROWING_DISABLED_FOR_V1_MINIMAL' };
}
