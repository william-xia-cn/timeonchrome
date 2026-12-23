// background-new.js — 完整 wiring 入口

import { initSignal } from './core/signal.js';
import { flushUsagePlanNativeRefresh, refreshUsagePlanExecution, readTimePlanScope, readPopupPlanSnapshot, readPendingDisplayContext, setUsagePlanSelectionListener } from './product/usage-plan-runtime.js';
import { LEDGER_BINDING_KEY, sameLedgerBinding } from './infra/ledger-binding.js';
import { handleTimePlanMessage } from './product/time-plan-client.js';
import { badgeReading, paintRestBadge, paintPendingBadge } from './product/time-badge.js';
import { initCompositePageObserver } from './infra/composite-page-observer.js';
import { initSharedReminderContentBridge } from './product/shared-reminder-content-bridge.js';
import { initSharedAccessPolicyV2Reader } from './infra/shared-access-policy-reader.js';
import { initSourceStatisticsShadow } from './infra/source-statistics-shadow.js';
import { initApplicationIdentityBinding } from './infra/shared-web-reusable-binding.js';
import { beginForcedUseContributionRecovery, initForcedUseContributionObserver, markDerivedIncomplete,
  persistForcedUseGrantEvidence, closeForcedUseGrantEvidence } from './infra/forced-use-contribution-store.js';
import { dispatchTimingSignal, drainPendingModeBoundaries } from './core/timing-dispatcher.js';
import { checkOpenWindowMinimized, closeMinimizedWindow, confirmForegroundPageCheckpoint, resolveUnknownDomainForSettlement } from './core/foreground-timing.js';
import { checkOpenMediaWindows, closeMediaForTabLifecycle, handleMediaTabActivated, handleMediaTabReplaced, handleMediaWindowFocusChanged, handleMediaWindowStateChanged, runMediaCheckpoint } from './core/media-timing.js';
import { runForegroundCheckpoint, runTimingCheckpoints } from './core/checkpoint-scheduler.js';
import { closeCurrentSession, initSession, getSession as getTimingSession } from './runtime/session.js';
import { recover } from './runtime/recovery.js';
import { recoverMediaSessionsOnLifecycle } from './runtime/media-session.js';
import { getCappedElapsedMs } from './runtime/time-boundary.js';
import { drainUsageSettlementJournal, reconcileUsageLedger, subscribePersistedUsageSegments } from './core/usage-segments.js';
import { getConfig, saveConfig, resetDailyLockedDomains, cleanOldStats, cleanOldSessions, DEFAULT_CONFIG, CONFIG_KEY, VISIT_SESSIONS_KEY, MIN_SESSION_DURATION, SESSION_KEY, LAST_RESET_DATE_KEY, SITE_CLASSIFICATION_REQUESTS_KEY, getDateKey, formatDate, extractDomain, getStatsRange, clearTemporaryCompositeDomainByTab, clearTemporaryCompositeDomainByTabDomainMismatch } from './infra/storage.js';
import { runV1StorageMaintenance } from './infra/storage-maintenance.js';
import { budgetedLocalSet, registerStoragePressureHandler } from './infra/storage-budget.js';
import { budgetedSessionSet, runSessionStorageMaintenance } from './infra/session-storage-budget.js';
import { recordStreamGameProbe } from './infra/stream-game-probe.js';
import { configureLocalGuardianStateProvider, notifyLocalGuardianBootstrapResult } from './infra/native-host-client.js';
import { updateDeclarativeRules, reSendPendingNoticeDetailed, deliverPendingNoticeForFocusedTab, setModeBoundaryDrainHook, markContentScriptReady, clearModeNoticeTabState, clearModeNoticeTabNavigationState, redirectToReminder } from './product/interceptor.js';
import { handleModeEvent } from './product/mode-service.js';
import { executeModeDecision, recordModeEffectTrace } from './product/mode-effects.js';
import { hydrateCloudSyncStateFromStorage, initCloudSync, syncNow, sendHeartbeat, getSyncState } from './infra/cloud-sync.js';
import { handleMessage, configureForcedUsePromptRequester } from './message-router.js';
import { initFocusLedger, getFocusLedger, resetFocusLedger, exportCalibrationReport } from './debug/focus-ledger.js';
import { getEvents, clearEvents } from './core/event-log.js';
import { createTimingAuditId, emitTrace, getTrace, clearTrace } from './core/timing-trace.js';
import { restStatus, unknownRest } from './product/rest-status.js';
import { logClientEventBestEffort, logFallbackEventBestEffort } from './infra/client-logs.js';
import { resolveManagedTargetAttribution } from './core/managed-targets.js';
import { normalizeRuntimeSiteAccessConfig } from './core/site-access-config-normalizer.js';
import { runClassificationSyncEffects } from './core/classification-effective-boundary.js';
import { acceptPrivacyConsent, getPrivacyConsentPageUrl } from './core/privacy-consent.js';
import { resolveActivationState } from './core/activation-gate.js';
import { getSiteClassificationSpecialTargets, resolveSiteAccessClassification } from './core/site-classification.js';
import { getSiteClassificationRequestRecords } from './infra/storage.js';
import { createDowntimeEnforcement } from './product/downtime-enforcement.js';
import { scheduleConfirmationContext } from './core/autonomy-confirmation.js';
import { readScheduleConfirmationScope, releaseScheduleConfirmationWaiters, clearScheduleConfirmationWaiters } from './product/schedule-confirmation.js';
import { getQuotaUsageForConfig, getQuotaAccountingVersion, buildQuotaStateFromUsage } from './product/quota.js';
import { configureRestUsageReminder, evaluateRestUsageReminder as evaluateLegacyRestUsageReminder, handleRestUsageReminderAction, restoreRestUsageReminderForTab, suspendLegacyRestUsageReminder, REST_USAGE_REMINDER_DEADLINE_ALARM, REST_USAGE_REMINDER_RETRY_ALARM } from './product/rest-usage-reminder.js';
import { createForcedUsePromptRuntime, FORCED_USE_PROMPT_DEADLINE_ALARM } from './product/forced-use-prompt.js';
import { recordAccessDiagnostic } from './infra/access-diagnostics.js';
import { readForcedUsePolicy } from './core/forced-use-policy.js';
import { isSharedAccessRuntimeEnabled, isSharedAccessRuntimeV2Enabled, readSharedAccessRuntime } from './product/shared-access-runtime.js';
import { requestSharedForcedUseConfirmation, ensureSharedForcedUseConfirmation, clearSharedForcedUseContext,
  configureSharedForcedUseCoordinatorV2, pollSharedForcedUseV2,
  releaseSharedForcedUseForLocalBudget } from './product/shared-forced-use-v2.js';
import { hasSharedForcedUseRuntimeV2Capability, readNativeHostDiagnosticState, getDailyRestActivityLease,
  reportSharedBrowserActivity } from './infra/native-host-client.js';
import { createDailyRestReminder } from './product/daily-rest-reminder.js';
import { nextBrowserActivitySequence, readBrowserRestActivity } from './product/shared-browser-activity.js';
import { readNativeHostDeploymentMarker } from './core/deployment-mode.js';
import { readQuotaReadModelV2 } from './core/quota-read-model-v2.js';
import { createSharedAccessPolicyIdentityV2 } from './core/shared-contracts/1.58.0/shared-access.js';
import { readSharedAccessPolicyV2Lkg } from './infra/shared-access-policy-reader.js';
import { pollSharedAccessIntegration, initSharedAccessIntegration } from './product/shared-access-integration.js';
import { registerSharedSyncDiagnosticsReader, createWindowsCoverageReader } from './infra/shared-sync-diagnostics.js';
registerSharedSyncDiagnosticsReader({
  readCoverage: /Windows/i.test(globalThis.navigator?.userAgent || '') ? createWindowsCoverageReader({
    subscribe: subscribePersistedUsageSegments,
    context: () => {
      const { profileId, deviceId, apiBase, deviceToken, v1SyncEnabled } = getSyncState();
      return { profileId, deviceId, apiBase, bound: !!deviceToken, sync: v1SyncEnabled,
        ready: localGuardianBootstrapState === 'ready', monitoring: isMonitoringEnabled() };
    },
  }) : null,
});

async function evaluateRestUsageReminder(options) {
  if (!isSharedAccessRuntimeEnabled() && readForcedUsePolicy(await getConfig()).enabled) {
    await suspendLegacyRestUsageReminder(true).catch(() => {});
    return { ok: true, skipped: 'forced_use_policy_active' };
  }
  if (!isSharedAccessRuntimeEnabled()) await suspendLegacyRestUsageReminder(false).catch(() => {});
  const result = await evaluateLegacyRestUsageReminder(options);
  return isSharedAccessRuntimeEnabled() && result?.skipped === 'shared_runtime_active' ? pollSharedAccessIntegration() : result;
}
import { dispatchOptionalModuleAlarm, dispatchOptionalModuleMessage, getOptionalModuleEntries } from './runtime/optional-module-host.js';

registerStoragePressureHandler((options) => runV1StorageMaintenance(options));
initCompositePageObserver();
initSharedReminderContentBridge();
let sourceStatisticsShadow = null;
initApplicationIdentityBinding({ identityAllowed: isMonitoringEnabled, onIdentityReady: () => {
  void flushUsagePlanNativeRefresh().catch(() => {});
  sourceStatisticsShadow?.invalidate();
  return sourceStatisticsShadow?.refresh({ force: true });
} });
initForcedUseContributionObserver();

let badgeUpdateRunning = false;
let badgeUpdateRequested = false;
let badgeRefresh = null;
let lastActiveTabId = null;
const lastWindowStateById = new Map();
const tabSpecialSiteContexts = new Map();

function rememberTabSpecialSiteContext(tabId, url = '', targets = []) {
  if (!Number.isInteger(tabId) || tabId < 0) return [];
  const normalized = getSiteClassificationSpecialTargets([url, ...(Array.isArray(targets) ? targets : [])]);
  tabSpecialSiteContexts.set(tabId, { url: String(url || ''), targets: normalized });
  return normalized;
}

function getTabSpecialSiteTargets(tabId, url = '') {
  const direct = getSiteClassificationSpecialTargets(url);
  if (!Number.isInteger(tabId) || tabId < 0) return direct;
  const remembered = tabSpecialSiteContexts.get(tabId);
  if (!remembered || (remembered.url && url && remembered.url !== url)) return direct;
  return getSiteClassificationSpecialTargets([...direct, ...(remembered.targets || [])]);
}

function clearTabSpecialSiteContext(tabId) {
  if (Number.isInteger(tabId)) tabSpecialSiteContexts.delete(tabId);
}

const recordFallbackLog = typeof logFallbackEventBestEffort === 'function'
  ? logFallbackEventBestEffort
  : () => {};

const dailyRest = createDailyRestReminder({
  read: keys => chrome.storage.local.get(keys),
  write: items => budgetedLocalSet(items, { source: 'daily_rest_notice', priority: 'derived' }),
  monitor: isMonitoringEnabled, nativeMarker: readNativeHostDeploymentMarker,
  nativeConnected: () => readNativeHostDiagnosticState().connected, shared: isSharedAccessRuntimeEnabled,
  readUsage: readQuotaReadModelV2, sample: readBrowserRestActivity, readRound: () => forcedUsePrompt.readIndependentRound(),
  send: (id, payload) => chrome.tabs.sendMessage(id, payload, { frameId: 0 }),
  readPolicy: readSharedAccessPolicyV2Lkg, policyIdentity: createSharedAccessPolicyIdentityV2,
  dailyLease: getDailyRestActivityLease, report: reportSharedBrowserActivity, nextSequence: nextBrowserActivitySequence,
});
chrome.storage.onChanged.addListener(dailyRest.onChanged);

const forcedUsePrompt = createForcedUsePromptRuntime({
  onVisible: dailyRest.onVisible,
  api: chrome,
  diagnostic: recordAccessDiagnostic,
  storage: { get: key => chrome.storage.session.get(key),
    set: values => budgetedSessionSet(values, { priority: 'critical', source: 'forced_use_prompt' }) },
  recheck: async prompt => {
    if (prompt.admission.identityKey !== await readScheduleConfirmationScope()) return { action: 'block' };
    const tab = await chrome.tabs.get(prompt.tabId).catch(() => null);
    if (!tab?.url || !/^https?:\/\//i.test(tab.url)
      || new URL(tab.url).hostname !== prompt.host) return { action: 'block' };
    const decision = await handleModeEvent({ type: 'ACCESS_OBSERVED', tabId: tab.id, url: tab.url,
      foreground: tab.active === true, source: 'forced_use_confirmation_recheck',
      monitoringEnabled: getSyncState().monitoringEnabled });
    if (decision?.accountingUnavailable === true && decision.access === 'allow') {
      return { accountingUnavailable: true };
    }
    if (prompt.admission.localBudgetConfirmation === true && (decision?.access === 'allow'
      || decision?.access === 'confirmation'
      || decision?.access === 'forced_confirmation' && (!decision.forcedAdmission?.localBudgetConfirmation
        || decision.forcedAdmission.ruleKey !== prompt.admission.ruleKey
        || JSON.stringify(decision.forcedAdmission.reasons) !== JSON.stringify(prompt.admission.reasons)))) {
      return { accountingUnavailable: true };
    }
    return decision?.access === 'forced_confirmation' ? decision.forcedAdmission : { action: 'block' };
  },
  onAccepted: async () => ({ ok: true }),
  persistGrant: grant => persistForcedUseGrantEvidence(grant),
  closeGrants: (host, endedAt) => closeForcedUseGrantEvidence(host, endedAt),
  block: async (prompt, reason) => {
    const tab = await chrome.tabs.get(prompt.tabId).catch(() => null);
    if (!tab?.url || !/^https?:\/\//i.test(tab.url)
      || new URL(tab.url).hostname !== prompt.host) return { ok: true, skipped: 'target_changed' };
    await redirectToReminder(tab.id, prompt.host, 'forced_use_confirmation_blocked', null,
      { confirmationFailure: reason, targetUrl: tab.url });
    return { ok: true };
  },
});
const retireForcedUseGrants = async host => {
  const shared = isSharedAccessRuntimeV2Enabled();
  if (shared) await clearSharedForcedUseContext(host);
  const result = await forcedUsePrompt.retireGrantsForHost(host).catch(() => ({ ok: false }));
  if (!shared && result?.ok !== true) await markDerivedIncomplete({ irrecoverable: true });
  return result;
};
const requestAutonomyPrompt = async input => {
  if (input?.admission?.sharedRuntimeV2) return requestSharedForcedUseConfirmation(input);
  if (input?.admission?.localBudgetConfirmation === true && !await releaseSharedForcedUseForLocalBudget())
    await forcedUsePrompt.resumeIndependent();
  return forcedUsePrompt.request(input);
};
const ensureAutonomyGrant = (admission, host) => admission?.sharedRuntimeV2
  ? ensureSharedForcedUseConfirmation(admission) : forcedUsePrompt.ensureGrantForHost(admission, host);
configureForcedUsePromptRequester(requestAutonomyPrompt, ensureAutonomyGrant, retireForcedUseGrants);
void forcedUsePrompt.recover().catch(() => {});

configureRestUsageReminder({
  getConfig,
  getDateKey,
  getQuotaUsageView: (date, { config } = {}) => getQuotaUsageForConfig(config || {}, date),
  getTimingSession,
  getScheduleContext: async tabId => {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab?.url) return null;
    const config = await getConfig();
    const records = await getSiteClassificationRequestRecords({ includeAll: true });
    const classification = resolveSiteAccessClassification(config, records, { url: tab.url,
      specialSiteTargets: getTabSpecialSiteTargets(tab.id, tab.url) });
    const context = scheduleConfirmationContext(config, classification.classification, tabId, tab.url, Date.now(), classification);
    if (!context) return null;
    const target = resolveManagedTargetAttribution(config, records, tab.url);
    return { ...context, managedTargetId: target?.managedTargetId || null };
  },
  blockSchedule: async ({ prompt, reason }) => {
    if (prompt.identityScope !== await readScheduleConfirmationScope()) return { ok: true, skipped: 'identity_changed' };
    const tab = await chrome.tabs.get(prompt.sourceTabId).catch(() => null);
    if (!tab?.url || new URL(tab.url).hostname !== prompt.schedule.host) return { ok: true, skipped: 'target_changed' };
    return dispatchModeEvent({ type: 'ACCESS_OBSERVED', tabId: tab.id, url: tab.url, foreground: tab.active === true,
      source: 'schedule_confirmation_end', forceScheduleBlock: true, confirmationFailure: reason });
  },
  releaseScheduleWaiters: releaseScheduleConfirmationWaiters,
  clearScheduleWaiters: clearScheduleConfirmationWaiters,
  canContinueRest: async ({ prompt }) => {
    const tab = await chrome.tabs.get(prompt.sourceTabId).catch(() => null);
    if (!tab?.url) return false;
    if (prompt.sourceHost && new URL(tab.url).hostname !== prompt.sourceHost) return false;
    const event = { type: 'ACCESS_OBSERVED', tabId: tab.id, url: tab.url, foreground: tab.active === true,
      monitoringEnabled: getSyncState().monitoringEnabled, source: 'soft_reminder_continue_check' };
    const decision = await handleModeEvent(event);
    if (decision?.ok === false || decision?.access === 'reminder') return false;
    if (decision?.access === 'confirmation') {
      setTimeout(() => reevaluateTabById(tab.id, { source: 'after_soft_confirmation' }).catch(() => {}), 0);
      return true;
    }
    const result = await executeModeDecision(decision, { tabId: tab.id, event, domain: extractDomain(tab.url),
      updateDeclarativeRules, requestForcedUsePrompt: requestAutonomyPrompt,
      ensureForcedUseGrant: ensureAutonomyGrant,
      retireForcedUseGrants });
    return result?.ok !== false && result?.blocked !== true;
  },
  endRestUsage: async ({ prompt, reason }) => {
    const original = await chrome.tabs.get(prompt?.sourceTabId).catch(() => null);
    if (!original?.url || (prompt.sourceHost && new URL(original.url).hostname !== prompt.sourceHost)) return { ok: true, skipped: 'target_changed' };
    const result = await dispatchModeEvent({
    type: 'REQUEST_MODE_CHANGE',
    requestedMode: 'study',
    source: 'rest_usage_reminder',
    reason: `rest_usage_reminder_${reason}`,
    tabId: prompt?.sourceTabId,
    }, { recheck: false });
    const tab = await chrome.tabs.get(prompt?.sourceTabId).catch(() => null);
    if (tab?.url && !tab.url.startsWith(chrome.runtime.getURL('reminder.html'))) {
      await redirectToReminder(tab.id, extractDomain(tab.url), 'rest_confirmation_blocked', null, { confirmationFailure: reason });
      return { ...result, ok: true, blocked: true, reminderSent: true };
    }
    return result;
  },
});

// ── SW 模块引导（幂等）：只保证基础状态与 alarms/listeners 可用，recovery 由 lifecycle 事件触发 ──

let bootstrapPromise = null;
let alarmsSetupPromise = null;
let privacyConsentAccepted = false;
let runtimeActivationState = { activated: false, activationMode: 'disabled', reason: 'privacy_consent_required' };
let localGuardianBootstrapState = 'booting';

const downtimeEnforcement = createDowntimeEnforcement({
  api: chrome, getConfig, configKey: CONFIG_KEY, recordsKey: SITE_CLASSIFICATION_REQUESTS_KEY,
  getRecords: () => getSiteClassificationRequestRecords({ includeAll: true }),
  classify: resolveSiteAccessClassification, specialTargets: getTabSpecialSiteTargets,
  allowed: async () => { await ensureBootstrapped('downtime'); return isMonitoringEnabled(); },
  recheck: reevaluateTabById,
  onError: code => logClientEventBestEffort({ level: 'warning', category: 'access', eventCode: code,
    module: 'product/downtime-enforcement', reason: code, message: '停用时间页面复核暂未完成，将在下次检查重试。' }),
});
downtimeEnforcement.register();

configureLocalGuardianStateProvider(() => ({
  bootstrapState: localGuardianBootstrapState,
  activationState: runtimeActivationState,
  monitoringEnabled: getSyncState().monitoringEnabled,
}));

async function refreshPrivacyConsentCache() {
  const state = await resolveActivationState();
  runtimeActivationState = state;
  privacyConsentAccepted = state.privacyConsent?.accepted === true;
  return state;
}

async function openPrivacyConsentPage(reason = 'privacy_consent_required', next = 'bind.html?welcome=1') {
  const url = getPrivacyConsentPageUrl({ reason, next });
  const tabs = await chrome.tabs.query({ url: chrome.runtime.getURL('privacy-consent.html*') }).catch(() => []);
  if (tabs && tabs[0]?.id) {
    await chrome.tabs.update(tabs[0].id, { active: true }).catch(() => {});
    return { opened: false, focused: true, tabId: tabs[0].id };
  }
  const tab = await chrome.tabs.create({ url }).catch(() => null);
  return { opened: !!tab, tabId: tab?.id || null };
}

function sanitizeActivationForUi(activation = null) {
  if (!activation || typeof activation !== 'object') return activation;
  const managedPolicy = activation.managedPolicy && typeof activation.managedPolicy === 'object'
    ? {
        ...activation.managedPolicy,
        hasManagedDeviceToken: !!activation.managedPolicy.managedDeviceToken,
        managedDeviceToken: undefined,
      }
    : activation.managedPolicy;
  return {
    ...activation,
    managedPolicy,
  };
}

function privacyConsentRequiredResponse() {
  return {
    ok: false,
    error: runtimeActivationState?.reason || 'runtime_activation_required',
    code: runtimeActivationState?.privacyConsentRequired === true ? 'PRIVACY_CONSENT_REQUIRED' : 'RUNTIME_ACTIVATION_REQUIRED',
    privacyConsentRequired: runtimeActivationState?.privacyConsentRequired === true,
    activationRequired: true,
    activation: sanitizeActivationForUi(runtimeActivationState),
  };
}

async function bootstrapServiceWorker(reason) {
  try {
    await runSessionStorageMaintenance({ reason: `bootstrap:${reason}` }).catch(() => null);
    await initSession();
    const forcedUseRecovery = await beginForcedUseContributionRecovery().catch(() => ({ ok: false }));
    if (forcedUseRecovery?.ok !== true) await markDerivedIncomplete();
    await hydrateCloudSyncStateFromStorage();
    await refreshPrivacyConsentCache();
    await setupAlarms();
    scheduleModeBoundaryDrain(`bootstrap:${reason}`);
    localGuardianBootstrapState = 'ready';
    sourceStatisticsShadow = initSourceStatisticsShadow({ isEnabled: isMonitoringEnabled });
    initSharedAccessPolicyV2Reader({ isEnabled: isMonitoringEnabled });
    downtimeEnforcement.start().catch(() => {});
    initSharedAccessIntegration({ onExecutionChanged: suspendLegacyRestUsageReminder,
      v2: { available: hasSharedForcedUseRuntimeV2Capability, policy: readSharedAccessPolicyV2Lkg,
        pollDailyActivity: dailyRest.pollActivity,
        configure: options => configureSharedForcedUseCoordinatorV2({ ...options,
          readRound: forcedUsePrompt.readIndependentRound, retireRound: forcedUsePrompt.retireIndependentRound,
          resumeIndependent: forcedUsePrompt.resumeIndependent, readModel: readSharedAccessRuntime,
          readDecision: tab => handleModeEvent({ type: 'ACCESS_OBSERVED', url: tab.url, domain: extractDomain(tab.url),
            tabId: tab.id, windowId: tab.windowId, foreground: true, monitoringEnabled: getSyncState().monitoringEnabled }),
          onAccepted: id => reevaluateTabById(id, { source: 'shared_forced_use_confirmed' }),
          onLocalConfirmation: tab => reevaluateTabById(tab.id, { source: 'forced_use_periodic_review',
            expectedUrl: tab.url, expectedWindowId: tab.windowId, requireForeground: true }),
          onBlocked: tab => reevaluateTabById(tab.id, { source: 'shared_forced_use_blocked' }) }) },
      allowed: async () => {
      const activation = await resolveActivationState();
      return activation.activated === true && getSyncState().monitoringEnabled !== 0;
    } });
    notifyLocalGuardianBootstrapResult('ready', `bootstrap_complete:${reason}`).catch(() => {});
  } catch (err) {
    localGuardianBootstrapState = 'failed';
    notifyLocalGuardianBootstrapResult('failed', `bootstrap_failed:${reason}`).catch(() => {});
    console.error(`[Bootstrap] failed (${reason}):`, err);
    logClientEventBestEffort({
      level: 'error',
      category: 'runtime',
      eventCode: 'background_bootstrap_failed',
      module: 'background',
      message: err?.message || 'background bootstrap failed',
      details: { reason },
    });
    bootstrapPromise = null;
    throw err;
  }
}

function ensureBootstrapped(reason) {
  if (!bootstrapPromise) {
    bootstrapPromise = bootstrapServiceWorker(reason);
  }
  return bootstrapPromise;
}

function scheduleModeBoundaryDrain(reason = 'scheduled') {
  Promise.resolve()
    .then(() => drainPendingModeBoundaries({
      emitTrace,
      warn: (...args) => console.warn(...args),
      reason,
    }))
    .catch((err) => {
      console.warn('[ModeBoundary] drain failed:', err?.message || err);
      recordFallbackLog({
        level: 'error',
        category: 'mode_transition',
        eventCode: 'mode_boundary_drain_failed',
        module: 'background',
        reason: 'mode_boundary_drain_failed',
        message: err?.message || 'Mode boundary drain failed',
        details: { reason, error: err?.message || String(err) },
      });
    });
}

async function runPostClassificationSyncEffects({ source = 'cloud_sync' } = {}) {
  return runClassificationSyncEffects({
    source,
    recheckActiveTab: async () => {
      const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
      const tab = tabs && tabs[0] ? tabs[0] : null;
      if (!tab?.id) return { ok: true, rechecked: false, reason: 'no_active_tab' };
      await reevaluateTabById(tab.id, { source: `${source}_recheck` });
      return { ok: true, rechecked: true, tabId: tab.id };
    },
  });
}

function syncNowWithRuntimeEffects(options = {}, source = 'cloud_sync') {
  return syncNow(getConfig, saveConfig, updateDeclarativeRules, {
    ...(options || {}),
    afterClassificationSync: (payload = {}) => runPostClassificationSyncEffects({
      source: payload.source || source,
    }),
  }).then(async result => {
    if (await refreshUsagePlanExecution() === 'adopted') {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
      if (tab?.id) await reevaluateTabById(tab.id, { source: 'usage_plan_execution_refresh' }).catch(() => {});
    }
    return result;
  });
}

async function bootstrapActiveTabTiming(reason = 'bootstrap_active_tab') {
  if (!isMonitoringEnabled()) return { ok: true, skipped: true, reason: 'monitoring_disabled' };
  let tab = null;
  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    tab = tabs && tabs[0] ? tabs[0] : null;
  } catch (err) {
    return { ok: false, skipped: true, reason: 'active_tab_query_failed', error: err?.message || String(err) };
  }
  if (!tab?.id || !tab?.url) return { ok: true, skipped: true, reason: 'no_active_tab' };

  let parsed = null;
  try {
    parsed = new URL(tab.url);
  } catch (_) {
    parsed = null;
  }
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return { ok: true, skipped: true, reason: 'non_http_active_tab' };
  }

  const domain = extractDomain(tab.url || '');
  if (!domain) return { ok: true, skipped: true, reason: 'domain_unresolved' };

  const win = await chrome.windows.get(tab.windowId).catch(() => null);
  if (!win) return { ok: false, skipped: true, reason: 'window_query_failed' };

  return dispatchTimingSignal({
    tabId: tab.id,
    windowId: tab.windowId ?? null,
    url: tab.url,
    domain,
    incognito: tab.incognito === true,
    isFocused: win.focused === true && win.state !== 'minimized',
    windowState: win.state,
    _reason: reason,
  }, {
    ensureBootstrapped,
    scheduleBadgeUpdate: scheduleCurrentTabBadgeUpdate,
    emitTrace,
  });
}

setModeBoundaryDrainHook((reason = 'modeTransition') => drainPendingModeBoundaries({
  emitTrace,
  warn: (...args) => console.warn(...args),
  reason,
}));

async function dispatchModeEvent(event = {}, options = {}) {
  const auditId = event.auditId || createTimingAuditId('mode');
  try {
  const decision = await handleModeEvent({
    ...event,
    auditId,
    monitoringEnabled: event.monitoringEnabled ?? getSyncState().monitoringEnabled,
  });
  if (decision.reminder?.reason === 'downtime') {
    const target = await chrome.tabs.get(event.tabId).catch(() => null);
    if (!target || target.url !== event.url || (event.downtimeOnly && !isMonitoringEnabled())) {
      recordAccessDiagnostic('decision', { auditId, phase: 'skipped', reason: 'downtime_target_changed',
        source: event.source, eventType: event.type, tabId: event.tabId, ok: true });
      return { ok: true, blocked: false, reason: 'downtime_target_changed' };
    }
  }
  const result = await executeModeDecision(decision, {
    tabId: event.tabId,
    domain: decision.domain || event.domain || extractDomain(event.url || ''),
    requestForcedUsePrompt: requestAutonomyPrompt,
    ensureForcedUseGrant: ensureAutonomyGrant,
    retireForcedUseGrants,
    updateDeclarativeRules,
    event: { ...event, auditId },
    drainModeBoundary: options.drainModeBoundary === false
      ? null
      : (reason = 'modeEvent') => drainPendingModeBoundaries({
          emitTrace,
          warn: (...args) => console.warn(...args),
          reason,
        }),
  });
  if (decision.siteClassificationRequestSyncNeeded) {
    syncNowWithRuntimeEffects({}, 'site_request_auto_observed_sync').catch((err) => {
      recordFallbackLog({
        level: 'warning',
        category: 'cloud',
        eventCode: 'site_classification_auto_sync_trigger_failed',
        module: 'background',
        reason: 'site_request_auto_observed_sync_failed',
        message: err?.message || 'Failed to trigger site classification request sync',
        details: { auditId, error: err?.message || String(err) },
      });
    });
  }
  if (decision.recheckActiveTab && options.recheck !== false) {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
    const tab = tabs && tabs[0] ? tabs[0] : null;
    if (tab?.id) {
      let recheckOk = true;
      await reevaluateTabById(tab.id, { source: 'mode_event_recheck' }).catch((err) => {
        recheckOk = false;
        recordFallbackLog({
          level: 'warning',
          category: 'mode_transition',
          eventCode: 'active_tab_recheck_failed',
          module: 'background',
          reason: 'mode_event_recheck_failed',
          message: err?.message || 'Active tab recheck failed after mode event',
          domain: decision.domain || event.domain || extractDomain(event.url || ''),
          details: { auditId, phase: 'active_tab_recheck_completed', tabId: tab.id, source: 'mode_event_recheck', error: err?.message || String(err) },
        });
      });
      if (recheckOk) {
        logClientEventBestEffort({
          level: 'info',
          category: 'mode_transition',
          eventCode: 'active_tab_recheck_completed',
          module: 'background',
          message: 'Active tab rechecked after mode event',
          domain: decision.domain || event.domain || extractDomain(event.url || ''),
          details: {
            auditId,
            phase: 'active_tab_recheck_completed',
            tabId: tab.id,
            source: 'mode_event_recheck',
          },
        });
      }
    }
  }
  return result;
  } catch (error) {
    recordAccessDiagnostic('decision', { auditId, phase: 'failed', reason: 'access_processing_failed',
      source: event.source, eventType: event.type, tabId: event.tabId, ok: false });
    throw error;
  }
}

// 模块级引导：普通 MV3 SW 唤醒只做 runtime wiring，不代表异常恢复边界。
ensureBootstrapped('module-load')
  .then(async () => {
    const activation = await refreshPrivacyConsentCache();
    if (!activation.activated) return { ok: true, skipped: true, reason: activation.reason || 'runtime_activation_required' };
    await reconcileUsageLedger();
    await drainUsageSettlementJournal();
    return bootstrapActiveTabTiming('bootstrap_active_tab');
  })
  .catch((err) => {
    recordFallbackLog({
      level: 'warning',
      category: 'timing',
      eventCode: 'bootstrap_active_tab_timing_failed',
      module: 'background',
      reason: 'bootstrap_active_tab_failed',
      message: err?.message || 'Bootstrap active tab timing failed',
      details: { error: err?.message || String(err) },
    });
  });

// ── Chrome 启动 lifecycle boundary → 恢复残存 open session ─────────────────────

chrome.runtime.onStartup.addListener(async () => {
  await ensureBootstrapped('onStartup');
  const activation = await refreshPrivacyConsentCache();
  if (!activation.activated) {
    if (activation.privacyConsentRequired) await openPrivacyConsentPage('onStartup', 'bind.html?welcome=1');
    return;
  }
  await runV1StorageMaintenance({ reason: 'onStartup_lifecycle' });
  await reconcileUsageLedger();
  await drainUsageSettlementJournal();
  await recoverMediaSessionsOnLifecycle(Date.now(), 'onStartup');
  await recover();
  await forcedUsePrompt.recover().catch(() => {});
  await resetDailyLockedDomains(true);
  await initCloudSync(() => syncNowWithRuntimeEffects({}, 'onStartup_cloud_sync'));
});

// ── 安装/更新 ──────────────────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(async (details) => {
  // 1. 安装路径：优先执行绑定流程，不受 bootstrap 失败影响
  if (details.reason === 'install') {
    const config = { ...DEFAULT_CONFIG };
    try {
      await saveConfig(config);
      await chrome.storage.local.set({ [SESSION_KEY]: { currentMode: 'study', lastActiveDate: null, studySession: { totalSeconds: 0 }, restSession: { totalSeconds: 0 } } });
    } catch (err) {
      console.error('[onInstalled] Failed to save initial config:', err);
    }
    try {
      const activation = await refreshPrivacyConsentCache();
      if (activation.activationMode !== 'managed_policy' && activation.privacyConsentRequired === true) {
        await openPrivacyConsentPage('onInstalled', 'bind.html?welcome=1');
      }
    } catch (err) {
      console.error('[onInstalled] Failed to open bind page:', err);
    }
  }

  // 2. Bootstrap + 规则更新：失败不阻断安装流程
  try {
    await ensureBootstrapped('onInstalled');
    const activation = await refreshPrivacyConsentCache();
    if (activation.activated) {
      if (details.reason === 'update') await runV1StorageMaintenance({ reason: 'onInstalled_update' });
      await reconcileUsageLedger();
      await drainUsageSettlementJournal();
      await recoverMediaSessionsOnLifecycle(Date.now(), 'onInstalled:' + details.reason);
      await recover();
      await updateDeclarativeRules();
    }
  } catch (err) {
    console.error('[onInstalled] Bootstrap/rules failed:', err);
  }

  // 3. 更新路径：配置迁移（仅 update）
  if (details.reason === 'update') {
    const stored = await new Promise(resolve => {
      chrome.storage.local.get(['guardian_config', 'guardian_hash'], resolve);
    });

    if (stored['guardian_config']) {
      const existingConfig = stored['guardian_config'];
      const migratedConfig = {
        ...DEFAULT_CONFIG,
        ...existingConfig,
        version: DEFAULT_CONFIG.version,
        adminPasswordHash: existingConfig.adminPasswordHash || '',
        isInitialized: existingConfig.isInitialized || false,
        restConfig: existingConfig.restConfig || DEFAULT_CONFIG.restConfig,
        autonomyConfig: {
          ...DEFAULT_CONFIG.autonomyConfig,
          ...(existingConfig.autonomyConfig || {}),
        },
        studyList: existingConfig.studyList || DEFAULT_CONFIG.studyList,
        compositeList: existingConfig.compositeList || DEFAULT_CONFIG.compositeList,
        unsafeList: existingConfig.unsafeList || DEFAULT_CONFIG.unsafeList,
        mode: existingConfig.mode || 'study',
        dailyOnlineQuota: existingConfig.dailyOnlineQuota ?? DEFAULT_CONFIG.dailyOnlineQuota,
        dailyStudyQuota: existingConfig.dailyStudyQuota ?? DEFAULT_CONFIG.dailyStudyQuota,
        dailyRestQuota: existingConfig.dailyRestQuota ?? DEFAULT_CONFIG.dailyRestQuota,
        dailyUndeterminedQuota: existingConfig.dailyUndeterminedQuota ?? DEFAULT_CONFIG.dailyUndeterminedQuota,
        weeklyRestQuota: existingConfig.weeklyRestQuota ?? DEFAULT_CONFIG.weeklyRestQuota,
        timeQuota: existingConfig.timeQuota ?? DEFAULT_CONFIG.timeQuota,
        quotaBorrow: existingConfig.quotaBorrow ?? DEFAULT_CONFIG.quotaBorrow,
        classificationRules: existingConfig.classificationRules ?? [],
        quotaState: {
          onlineLocked: false,
          studyLocked: false,
          restLocked: false,
          undeterminedLocked: false,
          dailyRestLocked: false,
          weeklyRestLocked: false,
        }
      };
      delete migratedConfig.tempWhitelist;
      delete migratedConfig.tempWhitelistConfig;
      delete migratedConfig.tempExemptions;

      await saveConfig(migratedConfig);
    }
  }

  // 4. 云同步初始化
  try {
    const activation = await refreshPrivacyConsentCache();
    if (activation.activated) {
      await initCloudSync(() => syncNowWithRuntimeEffects({}, 'onInstalled_cloud_sync'));
    } else if (details.reason === 'update' && activation.privacyConsentRequired === true) {
      await openPrivacyConsentPage('onUpdated', 'admin/admin.html?view=system-management');
    }
  } catch (err) {
    console.error('[onInstalled] initCloudSync failed:', err);
  }
});

// ── 信号接入：background 只负责 wiring，业务分发由 dispatcher 完成 ─────────────

initSignal((rawEvent) => {
  ensureBootstrapped('signal').then(() => isMonitoringEnabled() && dispatchTimingSignal(rawEvent, {
    scheduleBadgeUpdate: scheduleCurrentTabBadgeUpdate,
    emitTrace,
  })).catch((err) => {
    const domain = rawEvent?.domain || extractDomain(rawEvent?.url || '') || null;
    recordFallbackLog({
      level: 'error',
      category: 'timing',
      eventCode: 'timing_dispatch_failed',
      module: 'background',
      reason: rawEvent?._reason || rawEvent?.type || 'timing_signal',
      message: err?.message || 'Timing dispatch failed',
      domain,
      incognito: rawEvent?.incognito === true,
      details: {
        type: rawEvent?.type || null,
        reason: rawEvent?._reason || null,
        tabId: rawEvent?.tabId ?? rawEvent?.mediaSourceTabId ?? null,
        windowId: rawEvent?.windowId ?? null,
        error: err?.message || String(err),
        incognito: rawEvent?.incognito === true,
      },
    });
  });
});

// ── Action badge: current active tab's today duration ─────────────────────────

function normalizeMode(mode) {
  if (mode === 'whitelist') return 'study';
  if (mode === 'blacklist') return 'rest';
  if (mode === 'study' || mode === 'composite' || mode === 'rest' || mode === 'locked' || mode === 'paused') return mode;
  return 'study';
}

function normalizeDomainForFastStatus(domain) {
  if (typeof domain !== 'string') return null;
  const value = domain.trim().toLowerCase().replace(/^www\./, '').replace(/\.+$/g, '');
  return value || null;
}

function normalizeActiveTabHint(tabHint = null) {
  if (!tabHint || typeof tabHint !== 'object') return null;
  const tabId = Number(tabHint.tabId ?? tabHint.id);
  const windowId = Number(tabHint.windowId);
  const lastAccessed = Number(tabHint.lastAccessed);
  const url = typeof tabHint.url === 'string' ? tabHint.url : '';
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  } catch (_) {
    return null;
  }
  const domain = extractDomain(url);
  if (!domain) return null;
  return {
    tab: {
      id: Number.isInteger(tabId) ? tabId : null,
      windowId: Number.isInteger(windowId) ? windowId : null,
      url,
      lastAccessed: Number.isFinite(lastAccessed) && lastAccessed > 0 ? lastAccessed : null,
    },
    domain,
  };
}

async function getCurrentActiveDomain(tabHint = null) {
  const hinted = normalizeActiveTabHint(tabHint);
  if (hinted) return hinted;
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const tab = tabs && tabs[0];
  const domain = extractDomain(tab?.url || '');
  return { tab, domain };
}

function resolvePopupLiveSessionSeconds(timingSession, domain, tab = null) {
  const activeDomain = normalizeDomainForFastStatus(domain);
  if (timingSession?.state === 'ACTIVE' && timingSession?.startTime) {
    const sessionDomain = normalizeDomainForFastStatus(timingSession.domain);
    if (!activeDomain || !sessionDomain || activeDomain === sessionDomain) {
      return Math.max(0, Math.floor(getCappedElapsedMs(timingSession, Date.now()) / 1000));
    }
  }

  const lastAccessed = Number(tab?.lastAccessed);
  if (!activeDomain || !Number.isFinite(lastAccessed) || lastAccessed <= 0) return 0;
  return Math.max(0, Math.floor((Date.now() - lastAccessed) / 1000));
}

async function getPopupFastStatus(tabHint = null) {
  const activation = await resolveActivationState().catch(() => ({ activated: false, reason: 'privacy_consent_required', privacyConsent: { accepted: false } }));
  const privacyConsent = activation.privacyConsent || { accepted: false };
  if (!activation.activated) {
    const { tab, domain } = await getCurrentActiveDomain(tabHint).catch(() => ({ tab: null, domain: null }));
    return {
      mode: 'paused',
      currentDomain: domain || null,
      currentSessionDurationSeconds: 0,
      tabId: Number.isInteger(tab?.id) ? tab.id : null,
      url: tab?.url || null,
      specialSiteTargets: getTabSpecialSiteTargets(Number.isInteger(tab?.id) ? tab.id : null, tab?.url || ''),
      privacyConsent,
      activation,
    };
  }
  const [{ tab, domain }, timingSession, modeData] = await Promise.all([
    getCurrentActiveDomain(tabHint).catch(() => ({ tab: null, domain: null })),
    getTimingSession().catch(() => null),
    chrome.storage.local.get(SESSION_KEY).catch(() => ({})),
  ]);
  const mode = normalizeMode(modeData?.[SESSION_KEY]?.currentMode || 'study');
  const currentSessionDurationSeconds = resolvePopupLiveSessionSeconds(timingSession, domain, tab);
  return {
    mode,
    currentDomain: domain || null,
    currentSessionDurationSeconds,
    currentQuotaBucket: timingSession?.quotaBucketAtTime || null,
    tabId: Number.isInteger(tab?.id) ? tab.id : null,
    url: tab?.url || null,
  };
}

function addPopupModeSeconds(target, source = {}) {
  target.studySeconds += Math.max(0, Number(source.study) || 0);
  target.restSeconds += Math.max(0, Number(source.rest) || 0);
  target.compositeSeconds += Math.max(0, Number(source.composite) || 0);
}

function popupClassificationCategory(classification) {
  if (classification === 'study') return 'study';
  if (classification === 'composite' || classification === 'pending_composite') return 'composite';
  if (classification === 'rest' || classification === 'restricted' || classification === 'rejected') return 'rest';
  return null;
}

function addPopupTargetDisplaySeconds(target, ts = {}, onlineSeconds = 0) {
  const category = popupClassificationCategory(ts.targetClassificationAtTime);
  if (category === 'study') target.studySeconds += onlineSeconds;
  else if (category === 'composite') target.compositeSeconds += onlineSeconds;
  else if (category === 'rest') target.restSeconds += onlineSeconds;
  else addPopupModeSeconds(target, ts.activeByQuotaBucket || {});
}

function buildPopupSettledModeStatsFromDay(dayStats) {
  const summary = {
    studySeconds: 0,
    restSeconds: 0,
    compositeSeconds: 0,
    onlineSeconds: 0,
    backgroundMediaSeconds: 0,
    pipSeconds: 0,
  };
  if (dayStats?.targets && typeof dayStats.targets === 'object') {
    for (const ts of Object.values(dayStats.targets)) {
      if (!ts) continue;
      const online = Math.max(0, Number(ts.activeSeconds) || 0) + Math.max(0, Number(ts.pipSeconds) || 0);
      addPopupTargetDisplaySeconds(summary, ts, online);
      summary.onlineSeconds += online;
      summary.backgroundMediaSeconds += Math.max(0, Number(ts.backgroundMediaSeconds) || 0);
      summary.pipSeconds += Math.max(0, Number(ts.pipSeconds) || 0);
    }
    return summary;
  }
  if (!dayStats?.domains) return summary;
  for (const ds of Object.values(dayStats.domains)) {
    if (!ds) continue;
    addPopupModeSeconds(summary, ds.activeByMode || {});
    summary.onlineSeconds += Math.max(0, Number(ds.activeSeconds) || 0) + Math.max(0, Number(ds.pipSeconds) || 0);
    summary.backgroundMediaSeconds += Math.max(0, Number(ds.backgroundMediaSeconds) || 0);
    summary.pipSeconds += Math.max(0, Number(ds.pipSeconds) || 0);
  }
  return summary;
}

function pickPopupConfig(rawConfig, siteClassificationRequests = []) {
  const config = normalizeRuntimeSiteAccessConfig({ ...DEFAULT_CONFIG, ...(rawConfig || {}) }, { fallbackConfig: DEFAULT_CONFIG }).config;
  return {
    studyList: config.studyList || DEFAULT_CONFIG.studyList,
    compositeList: config.compositeList || DEFAULT_CONFIG.compositeList,
    restrictedEntertainmentList: config.restrictedEntertainmentList || DEFAULT_CONFIG.restrictedEntertainmentList,
    entertainmentList: config.entertainmentList || DEFAULT_CONFIG.entertainmentList,
    unsafeList: config.unsafeList || DEFAULT_CONFIG.unsafeList,
    siteClassificationRulesV1: Array.isArray(config.siteClassificationRulesV1) ? config.siteClassificationRulesV1 : [],
    managedTargetsV1: Array.isArray(config.managedTargetsV1) ? config.managedTargetsV1 : [],
    siteClassificationRequestsV1: Array.isArray(siteClassificationRequests) ? siteClassificationRequests : [],
    dailyOnlineQuota: config.dailyOnlineQuota ?? DEFAULT_CONFIG.dailyOnlineQuota,
    dailyStudyQuota: config.dailyStudyQuota ?? DEFAULT_CONFIG.dailyStudyQuota,
    dailyRestQuota: config.dailyRestQuota ?? DEFAULT_CONFIG.dailyRestQuota,
    dailyUndeterminedQuota: config.dailyUndeterminedQuota ?? DEFAULT_CONFIG.dailyUndeterminedQuota,
    weeklyRestQuota: config.weeklyRestQuota ?? DEFAULT_CONFIG.weeklyRestQuota,
    timeQuota: config.timeQuota ?? DEFAULT_CONFIG.timeQuota,
    quotaBorrow: config.quotaBorrow ?? DEFAULT_CONFIG.quotaBorrow,
    quotaState: config.quotaState || DEFAULT_CONFIG.quotaState,
  };
}

function buildPopupCloudStatus(storage = {}, activation = null, syncSnapshot = null) {
  const runtimeSyncState = syncSnapshot || getSyncState();
  const connectionState = storage.cloud_connection_state_v1 || {};
  const isBound = !!storage.cloud_device_token || !!runtimeSyncState?.deviceToken;
  const hasActivation = !!activation && typeof activation === 'object';
  const runtimeActivated = hasActivation ? activation.activated === true : true;
  const activationReason = hasActivation && !runtimeActivated
    ? (activation.reason || 'runtime_activation_required')
    : null;
  const managedPolicy = activation?.managedPolicy
    ? {
        cloudEndpoint: activation.managedPolicy.cloudEndpoint || null,
        managedDeviceLabel: activation.managedPolicy.managedDeviceLabel || null,
        hasManagedDeviceToken: !!activation.managedPolicy.managedDeviceToken,
        allowIdentityRecovery: activation.managedPolicy.allowIdentityRecovery !== false,
        legacyTenantId: activation.managedPolicy.tenantId || null,
        legacyDevicePolicyId: activation.managedPolicy.devicePolicyId || null,
      }
    : null;
  return {
    isBound,
    localMode: !isBound,
    syncEnabled: isBound && runtimeActivated,
    reason: isBound ? activationReason : 'no_device_token',
    runtimeActivated,
    privacyConsentRequired: activation?.privacyConsentRequired === true,
    deviceId: storage.cloud_device_id || runtimeSyncState?.deviceId || connectionState.deviceId || null,
    profileId: storage.cloud_profile_id || runtimeSyncState?.profileId || connectionState.profileId || null,
    v1SyncEnabled: storage.statsFoundationV1SyncEnabled ?? true,
    activationMode: activation?.activationMode || null,
    activationSource: activation?.source || null,
    managedPolicy,
  };
}
async function getPopupLocalSnapshot(tabHint = null, siteOnly = false) {
  const startedAt = Date.now();
  const timings = {};
  const mark = (key, from) => { timings[key] = Date.now() - from; };
  const activeStartedAt = Date.now();
  const activePromise = getCurrentActiveDomain(tabHint)
    .catch(() => ({ tab: null, domain: null }))
    .then((value) => {
      mark('activeTabMs', activeStartedAt);
      return value;
    });
  const sessionStartedAt = Date.now();
  const timingSessionPromise = getTimingSession()
    .catch(() => null)
    .then((value) => {
      mark('sessionMs', sessionStartedAt);
      return value;
    });
  const storageStartedAt = Date.now();
  const storagePromise = chrome.storage.local.get([
    CONFIG_KEY,
    SESSION_KEY,
    ...(siteOnly ? [] : ['daily_usage_stats_v1']),
    SITE_CLASSIFICATION_REQUESTS_KEY,
    'cloud_profile_name',
    'cloud_device_token',
    'cloud_device_id',
    'cloud_profile_id',
    'cloud_connection_state_v1',
    'statsFoundationV1SyncEnabled',
  ]).catch(() => ({})).then((value) => {
    mark('storageMs', storageStartedAt);
    return value;
  });

  const [{ tab, domain }, timingSession, storage] = await Promise.all([
    activePromise,
    timingSessionPromise,
    storagePromise,
  ]);
  const activation = await resolveActivationState().catch(() => ({ activated: false, reason: 'privacy_consent_required', privacyConsent: { accepted: false } }));
  const privacyConsent = activation.privacyConsent || { accepted: false };
  const mode = normalizeMode(storage?.[SESSION_KEY]?.currentMode || 'study');
  const currentSessionDurationSeconds = activation.activated
    ? resolvePopupLiveSessionSeconds(timingSession, domain, tab)
    : 0;
  const todayStats = storage?.daily_usage_stats_v1?.[getDateKey()] || null;
  const popupConfig = pickPopupConfig(storage?.[CONFIG_KEY], storage?.[SITE_CLASSIFICATION_REQUESTS_KEY]);
  const currentTarget = resolveManagedTargetAttribution(
    popupConfig,
    popupConfig.siteClassificationRequestsV1,
    tab?.url || domain || ''
  );
  const specialSiteTargets = getTabSpecialSiteTargets(Number.isInteger(tab?.id) ? tab.id : null, tab?.url || '');
  const snapshot = {
    ok: true,
    mode: activation.activated ? mode : 'paused',
    currentDomain: domain || null,
    currentSessionDurationSeconds,
    currentQuotaBucket: timingSession?.quotaBucketAtTime || null,
    tabId: Number.isInteger(tab?.id) ? tab.id : null,
    url: tab?.url || null,
    specialSiteTargets,
    currentManagedTarget: currentTarget?.fallback ? null : currentTarget,
    config: popupConfig,
    ...(!siteOnly && { stats: buildPopupSettledModeStatsFromDay(todayStats) }),
    cloudStatus: buildPopupCloudStatus(storage || {}, activation),
    privacyConsent,
    activation,
    childName: storage?.cloud_profile_name || null,
    timings,
  };
  // The current site and application controls need no usage aggregation or network calls.
  if (siteOnly) {

    snapshot.timings.totalMs = Date.now() - startedAt;
    return snapshot;
  }
  if (getQuotaAccountingVersion(popupConfig) === 2) {
    const usage = await getQuotaUsageForConfig(popupConfig, getDateKey());
    snapshot.quotaReadModel = usage?.quotaReadModel || null;
    if (usage?.ok !== false) {
      snapshot.stats = {
        ...snapshot.stats,
        studySeconds: usage.studySeconds,
        restSeconds: usage.restSeconds,
        compositeSeconds: usage.compositeSeconds,
        onlineSeconds: usage.totalSeconds,
      };
      snapshot.config.quotaState = buildQuotaStateFromUsage(popupConfig, usage, getDateKey());
    } else {
      snapshot.config.quotaState = { accountingUnavailable: true };
    }
  }
  const totalMs = Date.now() - startedAt;
  snapshot.timings.totalMs = totalMs;
  if (totalMs > 300) {
    console.warn('[PopupSnapshot] slow local snapshot', snapshot.timings);
    logClientEventBestEffort({
      level: 'warning',
      category: 'popup',
      eventCode: 'popup_local_snapshot_slow',
      module: 'background',
      message: 'Popup local snapshot exceeded target latency',
      details: snapshot.timings,
    });
  }
  return snapshot;
}

async function readRestDisplay() {
  if (!isMonitoringEnabled()) return {status:unknownRest};
  const [scope, data] = await Promise.all([
    readTimePlanScope(),
    chrome.storage.local.get([CONFIG_KEY, SESSION_KEY, SITE_CLASSIFICATION_REQUESTS_KEY]),
  ]);
  const snapshot = scope && await readPopupPlanSnapshot(scope);
  if (!isMonitoringEnabled()) return {status:unknownRest};
  if (snapshot) {
    const selection = snapshot.selection;
    return {status:restStatus(selection, data[CONFIG_KEY], data[SESSION_KEY]), selection, data};
  }
  if (!scope || !data[CONFIG_KEY] || data[CONFIG_KEY].enabled === false ||
      data[SESSION_KEY]?.currentMode === 'paused') return {status:unknownRest};
  const pending = await readPendingDisplayContext(scope);
  if (!pending || !isMonitoringEnabled()) return {status:unknownRest};
  const status = pending.exhausted
    ? {state:'exhausted', label:'休息预算已用完', detail:pending.detail}
    : {...unknownRest, detail:pending.detail};
  return { status, pending, scope, data };
}

async function readTabBadge(tab, {selection, pending, scope, data}) {
  if ((!selection && !pending) || !data?.[CONFIG_KEY] || !/^https?:/.test(tab?.url || '')) return null;
  const config = normalizeRuntimeSiteAccessConfig({...DEFAULT_CONFIG, ...data[CONFIG_KEY]}, {fallbackConfig:DEFAULT_CONFIG}).config;
  const records = Array.isArray(data[SITE_CLASSIFICATION_REQUESTS_KEY]) ? data[SITE_CLASSIFICATION_REQUESTS_KEY] : [];
  const {classification} = resolveSiteAccessClassification(config,records,{url:tab.url,
    specialSiteTargets:getTabSpecialSiteTargets(tab.id,tab.url)});
  const kind = !classification || classification === 'unclassified' ? 'composite' : popupClassificationCategory(classification);
  let stats;
  if (pending && (kind === 'study' || kind === 'composite')) {
    const {daily_usage_stats_v1:daily, [LEDGER_BINDING_KEY]:book} =
      await chrome.storage.local.get(['daily_usage_stats_v1', LEDGER_BINDING_KEY]);
    const today = daily?.[pending.date];
    const entries = today?.targets ?? today?.domains;
    if (pending.date === getDateKey() && sameLedgerBinding(book, {
      apiBase: scope.apiBase, profileId: scope.childId, deviceId: scope.bindingId,
    }) && entries && typeof entries === 'object' && !Array.isArray(entries) && Object.keys(entries).length) {
      stats = buildPopupSettledModeStatsFromDay(today);
    }
    return badgeReading(kind, stats, null, pending);
  }
  if (pending) return badgeReading(kind, null, null, pending);
  if (kind && kind !== 'rest') {
    const {daily_usage_stats_v1:daily} = await chrome.storage.local.get('daily_usage_stats_v1');
    const today = daily?.[selection.date];
    if (today) stats = buildPopupSettledModeStatsFromDay(today);
    const live = await getTimingSession();
    if (live?.state === 'ACTIVE' && live.startTime && live.tabId === tab.id &&
      popupClassificationCategory(live.targetClassificationAtTime ?? live.mode) === kind) {
      const seconds = Math.floor(getCappedElapsedMs(live,Date.now())/1000);
      stats ??= {};
      stats[kind+'Seconds'] = (stats[kind+'Seconds'] ?? 0) + Math.max(0,seconds);
    }
  }
  return badgeReading(kind,stats,selection);
}

async function updateCurrentTabBadge(signal) {
  if (!chrome.action?.setBadgeText) return;
  const [display, active] = await Promise.all([
    readRestDisplay().catch(() => ({status:unknownRest})),
    getCurrentActiveDomain().catch(() => null),
  ]);
  if (signal?.aborted) return;
  const tab = active?.tab;
  if (!tab?.url || (tab.pendingUrl && tab.pendingUrl !== tab.url)) {
    return paintRestBadge(null, unknownRest, null, signal);
  }
  let reading;
  try {
    reading = await readTabBadge(tab, display);
  } catch {
    if (!signal?.aborted) await paintRestBadge(null, unknownRest, null, signal);
    return;
  }
  if (signal?.aborted) return;
  const stillPending = display.pending && (async () => {
    try {
      const current = await readPendingDisplayContext(display.scope);
      const data = await chrome.storage.local.get([CONFIG_KEY, SESSION_KEY]);
      return isMonitoringEnabled() && data[CONFIG_KEY] && data[CONFIG_KEY].enabled !== false &&
        data[SESSION_KEY]?.currentMode !== 'paused' && current?.date === display.pending.date &&
        (!reading || reading.rest || current.date === getDateKey()) &&
        current.exhausted === display.pending.exhausted && current.detail === display.pending.detail;
    } catch {
      return false;
    }
  });
  await paintRestBadge(reading, display.status, stillPending, signal);
}

function invalidateTabBadge() {
  badgeRefresh?.abort();
  void scheduleCurrentTabBadgeUpdate();
}

async function scheduleCurrentTabBadgeUpdate() {
  badgeUpdateRequested = true;
  if (badgeUpdateRunning) return;
  badgeUpdateRunning = true;
  try {
    while (badgeUpdateRequested) {
      badgeUpdateRequested = false;
      // Only the display has a deadline. Never interrupt accounting or plan adoption.
      const controller = new AbortController();
      badgeRefresh = controller;
      const cancelled = new Promise(resolve => controller.signal.addEventListener('abort', resolve, { once:true }));
      const fallback = () => {
        if (controller.signal.aborted) return;
        controller.abort();
        void paintPendingBadge().catch(() => {});
      };
      const timer = setTimeout(fallback, 2500);
      try {
        await Promise.race([cancelled, updateCurrentTabBadge(controller.signal).catch(fallback)]);
      } finally {
        clearTimeout(timer);
        badgeRefresh = null;
      }
    }
  } finally {
    badgeUpdateRunning = false;
  }
}

setUsagePlanSelectionListener(invalidateTabBadge);
const badgeTimer = setInterval(scheduleCurrentTabBadgeUpdate, 1000);
badgeTimer?.unref?.();

// Chrome 可能同时漏发失焦和窗口尺寸变化。网页与媒体分别核实已开段，不从采样发现新对象。
let checkingMediaWindows = false;
let checkingMinimized = false;
const minimizedTimer = setInterval(async () => {
  if (!isMonitoringEnabled()) return;
  if (!checkingMediaWindows) {
    checkingMediaWindows = true;
    checkOpenMediaWindows()
      .catch(err => console.warn('[Timing] media window check failed', err?.message))
      .finally(() => { checkingMediaWindows = false; });
  }
  if (checkingMinimized) return;
  checkingMinimized = true;
  try {
    await checkOpenWindowMinimized();
  } catch (err) {
    console.warn('[Timing] minimized check failed', err?.message);
  } finally {
    checkingMinimized = false;
  }
}, 1000);
minimizedTimer?.unref?.();
scheduleCurrentTabBadgeUpdate();

async function processDebugControlledTimingSignal(rawEvent = {}) {
  const { _debugNow, ...event } = rawEvent;
  const originalNow = Date.now;
  if (typeof _debugNow === 'number' && Number.isFinite(_debugNow)) {
    Date.now = () => _debugNow;
  }

  try {
    const controlledEvent = {
      ...event,
      ...(event.url == null && typeof event.domain === 'string' && event.domain.trim()
        ? { url: `https://${event.domain.trim().replace(/\.+$/g, '')}/` }
        : {}),
      _reason: event._reason || 'controlledTimingSignal',
    };
    return await dispatchTimingSignal({
      ...controlledEvent,
    }, {
      ensureBootstrapped,
      scheduleBadgeUpdate: scheduleCurrentTabBadgeUpdate,
    });
  } finally {
    Date.now = originalNow;
  }
}

// ── Focus Ledger 双重校准（诊断用，不影响业务逻辑）──────────────────────────────

initFocusLedger(extractDomain);

// ── webNavigation → 拦截检查 ───────────────────────────────────────────────────

chrome.webNavigation.onCommitted.addListener(async (details) => {
  if (details.frameId !== 0) return;
  const { url, tabId } = details;
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {}
  const foreground = await isForegroundTab(tab);
  await dispatchModeEvent({
    type: 'ACCESS_OBSERVED',
    source: 'webNavigationCommitted',
    tabId,
    windowId: tab?.windowId,
    url: url || tab?.url || '',
    incognito: tab?.incognito === true,
    foreground,
  }, { recheck: false });
  scheduleModeBoundaryDrain('webNavigationCommitted');
});

chrome.webNavigation.onHistoryStateUpdated?.addListener?.(async (details) => {
  if (details.frameId !== 0) return;
  const { url, tabId } = details;
  if (!url || url.includes('reminder.html')) return;
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {}
  if (!tab?.active) return;
  const foreground = await isForegroundTab(tab);
  await dispatchModeEvent({
    type: 'ACCESS_OBSERVED',
    source: 'webNavigationHistoryStateUpdated',
    tabId,
    windowId: tab?.windowId,
    url: url || tab?.url || '',
    incognito: tab?.incognito === true,
    foreground,
  }, { recheck: false });
  scheduleModeBoundaryDrain('webNavigationHistoryStateUpdated');
});


chrome.tabs.onActivated.addListener(async (activeInfo) => {
  invalidateTabBadge();
  const previousTabId = Number.isInteger(lastActiveTabId) ? lastActiveTabId : null;
  lastActiveTabId = activeInfo.tabId;
  await handleMediaTabActivated(previousTabId, activeInfo.tabId).catch(() => {});
  await reevaluateTabById(activeInfo.tabId, { source: 'tabActivated' });
  await deliverPendingModeNoticeForTabWithDelayedRetry(activeInfo.tabId, 'tabActivated');
});

chrome.tabs.onReplaced?.addListener?.(async (addedTabId, removedTabId) => {
  invalidateTabBadge();
  clearModeNoticeTabState(removedTabId, 'tab_replaced');
  clearModeNoticeTabState(addedTabId, 'tab_replaced');
  await handleMediaTabReplaced(addedTabId, removedTabId).catch(() => {});
  if (Number.isInteger(lastActiveTabId) && lastActiveTabId === removedTabId) {
    lastActiveTabId = addedTabId;
    await reevaluateTabById(addedTabId, { source: 'tabReplaced' });
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  clearModeNoticeTabState(tabId, 'tab_removed');
  await clearTemporaryCompositeDomainByTab(tabId);
  await closeMediaForTabLifecycle(tabId, 'tab_close').catch(() => {});
  // 如果被关闭的标签页是当前跟踪的活跃标签页，结算当前的 timing session
  if (Number.isInteger(lastActiveTabId) && lastActiveTabId === tabId) {
    try {
      await closeCurrentSession('tab_close', { resolveUnknownDomainForSettlement });
    } catch (_) { /* 尽力而为 */ }
    lastActiveTabId = null;
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (tab?.active && (changeInfo.url || changeInfo.status === 'loading' || changeInfo.status === 'complete')) {
    invalidateTabBadge();
  }
  if (Object.prototype.hasOwnProperty.call(changeInfo, 'url') || changeInfo.status === 'loading') {
    await closeMediaForTabLifecycle(tabId, 'navigation').catch(() => {});
  }
  const hasUrlChange = Object.prototype.hasOwnProperty.call(changeInfo, 'url');
  const hasUrlFact = hasUrlChange || changeInfo.status === 'complete';
  if (hasUrlChange) {
    const domain = extractDomain(changeInfo.url || tab?.url || '');
    clearModeNoticeTabNavigationState(tabId, domain);
    clearTabSpecialSiteContext(tabId);
    await clearTemporaryCompositeDomainByTabDomainMismatch(tabId, domain);
  }
  if (hasUrlFact && tab?.active) {
    await reevaluateTabById(tabId, {
      source: hasUrlChange ? 'tabUpdatedUrl' : 'tabUpdatedComplete',
    });
  }
});

chrome.windows.onFocusChanged.addListener(async (windowId) => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) invalidateTabBadge();
  await handleMediaWindowFocusChanged(windowId).catch(() => {});
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    return;
  }
  await reevaluateFocusedWindowActiveTab(windowId);
});

chrome.windows.onBoundsChanged?.addListener?.(async (win) => {
  const previousState = Number.isInteger(win?.id) ? lastWindowStateById.get(win.id) : null;
  if (Number.isInteger(win?.id) && win?.state) lastWindowStateById.set(win.id, win.state);
  const observedAt = Date.now();
  const media = handleMediaWindowStateChanged(win?.id, win?.state || null).catch(() => {});
  if (win?.state === 'minimized') {
    await ensureBootstrapped('windowMinimized');
    if (isMonitoringEnabled()) await closeMinimizedWindow(win.id, observedAt);
    return;
  }
  await media;
  const currentWindow = Number.isInteger(win?.id)
    ? await chrome.windows.get(win.id).catch(() => null)
    : null;
  if (currentWindow?.focused === true && previousState !== win.state) {
    await dispatchWindowStateTiming(win.id, 'windowStateChanged').catch(() => {});
  }
  if (currentWindow?.focused === true && currentWindow?.state !== 'minimized' && previousState !== win.state) {
    await reevaluateFocusedWindowActiveTab(win.id);
  }
});

chrome.windows.onRemoved?.addListener?.((windowId) => {
  lastWindowStateById.delete(windowId);
});

function isMonitoringEnabled() {
  return runtimeActivationState?.activated === true && getSyncState().monitoringEnabled !== 0;
}


async function isForegroundTab(tab) {
  if (!tab?.active) return false;
  try {
    const win = await chrome.windows.get(tab.windowId);
    return win?.focused === true && win?.state !== 'minimized';
  } catch {
    return tab.active === true;
  }
}

async function dispatchWindowStateTiming(windowId, source = 'windowStateChanged') {
  if (!isMonitoringEnabled() || !Number.isInteger(windowId)) return;
  const tabs = await chrome.tabs.query({ active: true, windowId });
  const tab = tabs && tabs[0];
  if (!tab?.id || !tab?.url) return;
  const currentWindow = await chrome.windows.get(windowId).catch(() => null);
  if (!currentWindow?.focused || currentWindow.state === 'minimized') return;
  const domain = extractDomain(tab.url);
  if (!domain) return;
  await dispatchTimingSignal({
    tabId: tab.id,
    windowId,
    url: tab.url,
    domain,
    incognito: tab.incognito === true,
    windowState: currentWindow.state,
    isFocused: currentWindow?.focused === true && currentWindow?.state !== 'minimized',
    _reason: source,
  }, {
    ensureBootstrapped,
    scheduleBadgeUpdate: scheduleCurrentTabBadgeUpdate,
    emitTrace,
  });
}

async function reevaluateTabById(tabId, options = {}) {
  const reportReview = (reason, ok = true) => {
    if (options.source === 'forced_use_periodic_review') recordAccessDiagnostic('periodic', {
      auditId: options.auditId, phase: 'review', source: 'quota_check', tabId, reason, ok,
    });
  };
  if (!isMonitoringEnabled()) { reportReview('monitoring_disabled'); return; }
  if (!tabId) { reportReview('tab_missing'); return; }

  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    reportReview('tab_read_failed', false);
    return;
  }
  if (!tab?.url) { reportReview('tab_url_missing'); return; }

  if (options.expectedUrl && (tab.url !== options.expectedUrl || tab.windowId !== options.expectedWindowId)) return;

  // Avoid periodic self-redirect loops while user is interacting with reminder UI.
  if (tab.url.includes('reminder.html')) {
    reportReview('reminder_page_skipped');
    return;
  }

  let targetUrl = tab.url;

  const foreground = await isForegroundTab(tab);
  if (options.requireForeground && !foreground) return;
  const result = await dispatchModeEvent({
    type: 'ACCESS_OBSERVED',
    source: options.source || 'tabReevaluate',
    auditId: options.auditId,
    tabId,
    windowId: tab?.windowId,
    url: targetUrl,
    incognito: tab?.incognito === true,
    foreground,
    specialSiteTargets: getTabSpecialSiteTargets(tabId, targetUrl),
    downtimeOnly: options.downtimeOnly === true,
  }, { recheck: false });
  reportReview('review_completed');
  scheduleModeBoundaryDrain('reevaluateTab');
  if (!result.blocked && targetUrl !== tab.url) {
    await chrome.tabs.update(tabId, { url: targetUrl }).catch(() => {});
  }
  return result;
}

async function reevaluateFocusedWindowActiveTab(windowId) {
  if (!windowId || windowId === chrome.windows.WINDOW_ID_NONE) return;
  const tabs = await chrome.tabs.query({ active: true, windowId });
  const tab = tabs && tabs[0];
  if (!tab?.id) return;
  lastActiveTabId = tab.id;
  await reevaluateTabById(tab.id, { source: 'windowFocusChanged' });
  await deliverPendingModeNoticeForTabWithDelayedRetry(tab.id, 'windowFocusChanged');
}

async function deliverPendingModeNoticeForTabWithDelayedRetry(tabId, source) {
  await deliverPendingModeNoticeForTab(tabId, source);
  setTimeout(() => {
    deliverPendingModeNoticeForTab(tabId, `${source}_delayed`).catch(() => {});
  }, 250);
}

async function deliverPendingModeNoticeForTab(tabId, source) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  let delivery = null;
  try {
    delivery = await deliverPendingNoticeForFocusedTab(tabId, source);
  } catch (err) {
    delivery = {
      ok: false,
      error: err?.message || String(err),
      tabId,
      source,
    };
  }
  if (!delivery || delivery.error === 'pending_notice_missing') return;
  if (delivery.attempted !== true && delivery.sent !== true && !delivery.ack && delivery.deferred !== true && !delivery.error) return;
  await recordModeEffectTrace({
    event: {
      type: 'PENDING_NOTICE_DELIVERY',
      source,
      tabId,
      domain: delivery.domain || null,
      foreground: true,
    },
    domain: delivery.domain || null,
    decision: {
      ok: true,
      access: 'allow',
      notice: delivery?.payload || null,
    },
    result: {
      ok: delivery.ok === true,
      noticeAttempted: delivery.attempted === true,
      noticeTargetTabId: tabId,
      noticeSent: delivery.sent === true,
      noticeAck: delivery.ack ?? null,
      noticeRendered: delivery.rendered === true,
      noticeVisible: delivery.visible === true,
      noticeError: delivery.ok === true || delivery.deferred === true ? null : (delivery.error || 'pending_notice_delivery_failed'),
      noticeDelivery: delivery || null,
    },
  });
}

// ── Alarms ──────────────────────────────────────────────────────────────────────

const REQUIRED_ALARMS = Object.freeze([
  ['periodicCheckpoint', 3],
  ['quota_check', 1],
  ['daily_cleanup', 60],
  ['cloudSync', 3],
  ['cloudHeartbeat', 5],
]);

async function ensureAlarm(name, periodInMinutes) {
  const existing = await chrome.alarms.get(name);
  if (existing && Number(existing.periodInMinutes) === periodInMinutes) {
    if (name === 'quota_check') recordAccessDiagnostic('periodic', {
      phase: 'schedule', reason: 'quota_alarm_ready', ok: true,
    });
    return { name, created: false, scheduledTime: existing.scheduledTime ?? null };
  }
  await chrome.alarms.create(name, { periodInMinutes });
  if (name === 'quota_check') recordAccessDiagnostic('periodic', {
    phase: 'schedule', reason: 'quota_alarm_created', ok: true,
  });
  return { name, created: true, scheduledTime: null };
}

function setupAlarms() {
  if (!alarmsSetupPromise) {
    alarmsSetupPromise = Promise.all(
      REQUIRED_ALARMS.map(([name, periodInMinutes]) => ensureAlarm(name, periodInMinutes))
    ).catch((err) => {
      recordAccessDiagnostic('periodic', { phase: 'schedule', reason: 'alarm_setup_failed', ok: false });
      alarmsSetupPromise = null;
      throw err;
    });
  }
  return alarmsSetupPromise;
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  const optionalModuleAlarmDispatch = dispatchOptionalModuleAlarm(alarm).catch(() => ({ handled: false, handledBy: [] }));
  if (alarm.name === 'periodicCheckpoint') {
    if (!isMonitoringEnabled()) {
      await runTimingCheckpoints({
        isMonitoringEnabled,
        emitTrace,
        warn: (...args) => console.warn(...args),
      });
      return;
    }
    await drainPendingModeBoundaries({
      emitTrace,
      warn: (...args) => console.warn(...args),
      reason: 'periodicCheckpoint',
    });
    await runTimingCheckpoints({
      isMonitoringEnabled,
      confirmForegroundPage: confirmForegroundPageCheckpoint,
      resolveUnknownDomainForSettlement,
      routeForegroundAccess: (event) => dispatchModeEvent(event, { recheck: false, drainModeBoundary: false }),
      emitTrace,
      warn: (...args) => console.warn(...args),
    });
    await drainPendingModeBoundaries({
      emitTrace,
      warn: (...args) => console.warn(...args),
      reason: 'periodicCheckpointPostRoute',
    });
  } else if (alarm.name === 'quota_check') {
    const reviewAuditId = `access-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const reviewLog = (reason, extra = {}) => recordAccessDiagnostic('periodic', {
      auditId: reviewAuditId, phase: 'review', source: 'quota_check', reason, ok: true, ...extra,
    });
    if (!isMonitoringEnabled()) { reviewLog('monitoring_disabled'); return; }
    try {
    const result = await handleMessage({
      type: 'EVALUATE_QUOTA_STATE',
      source: 'quota_alarm',
    }, { id: chrome.runtime.id });
    if (result?.modeChange?.changed) {
      scheduleModeBoundaryDrain('quotaCheckModeSwitch');
    }
    const priorReminder = await evaluateRestUsageReminder({ reason: 'quota_check' }).catch((err) => {
      recordFallbackLog({
        level: 'warning',
        category: 'access',
        eventCode: 'rest_usage_reminder_evaluation_failed',
        module: 'background',
        reason: 'quota_check',
        message: err?.message || 'Rest usage reminder evaluation failed',
      });
    });
    if (isSharedAccessRuntimeV2Enabled()) {
      await pollSharedForcedUseV2();
    } else if (!isSharedAccessRuntimeEnabled() && readForcedUsePolicy(await getConfig()).enabled) {
      let queryFailed = false;
      const focused = await chrome.windows.getLastFocused().catch(() => {
        queryFailed = true;
        reviewLog('window_query_failed', { ok: false });
        return null;
      });
      if (focused?.focused && focused.id !== chrome.windows.WINDOW_ID_NONE) {
        const tabs = await chrome.tabs.query({ active: true, windowId: focused.id }).catch(() => {
          queryFailed = true;
          reviewLog('tab_query_failed', { ok: false });
          return [];
        });
        if (tabs?.[0]?.id != null) {
          const review = await reevaluateTabById(tabs[0].id, { source: 'forced_use_periodic_review', auditId: reviewAuditId })
            .catch(() => reviewLog('review_failed', { tabId: tabs[0].id, ok: false }));
          if (review?.ok === true && !review.blocked) await dailyRest.tick();
        } else if (!queryFailed) reviewLog('no_active_tab');
      } else if (!queryFailed) reviewLog('no_focused_window', { foreground: false });
    } else {
      reviewLog(isSharedAccessRuntimeEnabled() ? 'shared_runtime_owner' : 'legacy_policy');
      if (!isSharedAccessRuntimeEnabled() && priorReminder?.ok && !priorReminder.pending && !priorReminder.prompted
          && !priorReminder.deliveryPending) await dailyRest.tick();
    }
    } catch (error) {
      reviewLog('quota_check_failed', { ok: false });
      throw error;
    }
  } else if (alarm.name === FORCED_USE_PROMPT_DEADLINE_ALARM) {
    await forcedUsePrompt.checkDeadline().catch(() => recordAccessDiagnostic('prompt', {
      phase: 'failed', reason: 'deadline_check_failed', ok: false,
    }));
  } else if (alarm.name === REST_USAGE_REMINDER_DEADLINE_ALARM) {
    await evaluateRestUsageReminder({ reason: 'deadline_alarm' }).catch(() => {});
  } else if (alarm.name === REST_USAGE_REMINDER_RETRY_ALARM) {
    await evaluateRestUsageReminder({ reason: 'delivery_retry' }).catch(() => {});
  } else if (alarm.name === 'daily_cleanup') {
    await cleanOldStats();
    await cleanOldSessions();
    try {
      await runV1StorageMaintenance({ reason: 'daily_cleanup' });
    } catch (maintenanceError) {
      console.warn('[Storage] V1 maintenance failed:', maintenanceError?.message || maintenanceError);
    }
    await resetDailyLockedDomains();
    const result = await handleMessage({
      type: 'EVALUATE_QUOTA_STATE',
      source: 'daily_cleanup',
    }, { id: chrome.runtime.id });
    if (result?.modeChange?.changed) {
      scheduleModeBoundaryDrain('dailyCleanupModeSwitch');
    }
  } else if (alarm.name === 'cloudSync') {
    const wasEnabled = isMonitoringEnabled();
    await syncNowWithRuntimeEffects({}, 'cloudSync_alarm');
    // 监控被远程关闭时，结算当前的 timing session
    if (wasEnabled && !isMonitoringEnabled()) {
      try {
        await closeCurrentSession('monitoring_off', { resolveUnknownDomainForSettlement });
      } catch (_) { /* 尽力而为 */ }
    }
  } else if (alarm.name === 'cloudHeartbeat') {
    await sendHeartbeat(() => syncNowWithRuntimeEffects({}, 'cloudHeartbeat_recovery_sync'));
  }
  await optionalModuleAlarmDispatch;
});

// ── 消息路由 ────────────────────────────────────────────────────────────────────

// Expose debug functions on globalThis for Playwright SW evaluate calls
// (dynamic import() is disallowed in ServiceWorkerGlobalScope)
globalThis.debugExportCalibration = async ({ targetDomain, expectedSeconds, thresholdSeconds, since }) => {
  try {
    const ledger = await getFocusLedger();
    const events = await getEvents();
    const sessionData = await chrome.storage.session.get('session_v1');
    const session = sessionData['session_v1'] || null;
    const report = exportCalibrationReport(
      ledger, events, session,
      thresholdSeconds || 10,
      since || 0,
      targetDomain || null,
      expectedSeconds || 0
    );
    return { success: true, ...report };
  } catch (err) {
    return { success: false, error: err.message, stack: err.stack };
  }
};

globalThis.debugResetFocusLedger = async () => {
  try {
    await resetFocusLedger();
    return { success: true, resetAt: Date.now() };
  } catch (err) {
    return { success: false, error: err.message };
  }
};

globalThis.debugGetFocusLedger = async () => {
  try {
    const ledger = await getFocusLedger();
    return { success: true, ledger, count: ledger.length };
  } catch (err) {
    return { success: false, error: err.message };
  }
};

globalThis.debugGetTimingTrace = async () => {
  try {
    const trace = await getTrace();
    return { success: true, trace, count: trace.length };
  } catch (err) {
    return { success: false, error: err.message };
  }
};

globalThis.debugGetTodayStats = async () => {
  try {
    const stats = await handleMessage({ type: 'GET_STATS' }, { id: 'debug' });
    return { success: true, stats };
  } catch (err) {
    return { success: false, error: err.message, stack: err.stack };
  }
};

async function debugGetTimingCalibrationSnapshot() {
  const trace = await getTrace();
  const events = await getEvents();
  const sessionData = await chrome.storage.session.get('session_v1');
  const session = sessionData['session_v1'] || null;
  const ledger = await getFocusLedger();
  const stats = await handleMessage({ type: 'GET_STATS' }, { id: 'debug' });
  const statsRange = await getStatsRange(2);
  const profile = await chrome.storage.local.get(['guardian_config', 'guardian_session']);

  return {
    success: true,
    capturedAt: Date.now(),
    trace,
    traceCount: trace.length,
    eventLog: events,
    eventLogCount: events.length,
    session,
    stats,
    statsRange,
    focusLedger: ledger,
    focusLedgerCount: ledger.length,
    mode: profile['guardian_config']?.mode || null,
    currentMode: profile['guardian_session']?.currentMode || null,
  };
}

async function debugResetTimingCalibrationData() {
  await clearTrace();
  await resetFocusLedger();
  await clearEvents();
  await budgetedSessionSet({
    session_v1: {
      state: null,
      domain: null,
      startTime: null,
      lastHeartbeat: Date.now(),
    },
  }, { priority: 'business', source: 'debug_reset_session' });
  await chrome.storage.local.set({
    session_v1_persistent: {
      state: null,
      domain: null,
      startTime: null,
      lastHeartbeat: Date.now(),
    },
  });

  const allLocal = await chrome.storage.local.get(null);
  const statsKeys = Object.keys(allLocal).filter(key =>
    key === 'event_log_last_compact' ||
    key.startsWith('stats_') ||
    key.startsWith('undetermined_stats_')
  );
  if (statsKeys.length > 0) {
    await chrome.storage.local.remove(statsKeys);
  }

  return { success: true, resetAt: Date.now(), clearedStatsKeys: statsKeys };
}

globalThis.debugExportTimingCalibration = async () => {
  try {
    return await debugGetTimingCalibrationSnapshot();
  } catch (err) {
    return { success: false, error: err.message, stack: err.stack };
  }
};

globalThis.debugResetTimingCalibration = async () => {
  try {
    return await debugResetTimingCalibrationData();
  } catch (err) {
    return { success: false, error: err.message, stack: err.stack };
  }
};

globalThis.debugSetRestMode = async () => {
  try {
    const session = await handleMessage({ type: 'SWITCH_TO_REST' }, { id: 'debug' });
    scheduleModeBoundaryDrain('debugSetRestModeGlobal');
    return { success: true, session };
  } catch (err) {
    return { success: false, error: err.message, stack: err.stack };
  }
};

globalThis.debugSendModeSwitchMessage = async (msg = {}) => {
  try {
    const type = msg?.type;
    if (!['SWITCH_TO_STUDY', 'SWITCH_TO_REST', 'SWITCH_TO_COMPOSITE'].includes(type)) {
      return { success: false, error: 'unsupported_mode_switch_type' };
    }
    const response = await handleMessage({
      type,
      noticeTabId: msg?.noticeTabId ?? null,
    }, {
      id: chrome.runtime.id,
      url: chrome.runtime.getURL('debug-mode-switch'),
    });
    scheduleModeBoundaryDrain('debugSendModeSwitchMessage');
    return { success: true, response };
  } catch (err) {
    return { success: false, error: err.message, stack: err.stack };
  }
};

globalThis.debugApplyControlledTimingSignal = async (rawEvent = {}) => {
  try {
    const result = await processDebugControlledTimingSignal(rawEvent);
    return { success: true, ...result };
  } catch (err) {
    return { success: false, error: err.message, stack: err.stack };
  }
};

globalThis.debugClearTimingTrace = async () => {
  try {
    await clearTrace();
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
};

globalThis.debugRunPeriodicCheckpoint = async (now = Date.now()) => {
  try {
    const result = await runForegroundCheckpoint(now, {
      confirmForegroundPage: confirmForegroundPageCheckpoint,
      resolveUnknownDomainForSettlement,
      routeForegroundAccess: (event) => dispatchModeEvent(event, { recheck: false, drainModeBoundary: false }),
    });
    await drainPendingModeBoundaries({
      emitTrace,
      warn: (...args) => console.warn(...args),
      reason: 'debugPeriodicCheckpointPostRoute',
    });
    return result;
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
};

globalThis.debugRunMediaPeriodicCheckpoint = async (now = Date.now()) => {
  try {
    return await runMediaCheckpoint(now);
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
};

globalThis.debugTriggerAutoTransition = async (options = {}) => {
  try {
    let tab = null;
    if (Number.isInteger(options.tabId) && options.tabId > 0) {
      try {
        tab = await chrome.tabs.get(options.tabId);
      } catch {
        tab = null;
      }
    }
    if (!tab?.id || !tab?.url) {
      const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      tab = tabs && tabs[0];
    }
    if (!tab?.id || !tab?.url) {
      return { success: false, error: 'no_target_tab' };
    }
    const startMs = Number(options.nowStartMs ?? 0);
    const endMs = Number(options.nowEndMs ?? 0);
    const startResult = await dispatchModeEvent({
      type: 'ACCESS_OBSERVED',
      source: 'debug_auto_transition_start',
      tabId: tab.id,
      url: tab.url,
      incognito: tab?.incognito === true,
      nowMs: startMs,
      foreground: true,
    }, { recheck: false });
    const endResult = await dispatchModeEvent({
      type: 'ACCESS_OBSERVED',
      source: 'debug_auto_transition_end',
      tabId: tab.id,
      url: tab.url,
      incognito: tab?.incognito === true,
      nowMs: endMs,
      foreground: true,
    }, { recheck: false });
    const sessionData = await chrome.storage.local.get(SESSION_KEY);
    return {
      success: true,
      blockedStart: startResult.blocked,
      blockedEnd: endResult.blocked,
      mode: sessionData?.[SESSION_KEY]?.currentMode || null,
      tabId: tab.id,
      tabUrl: tab.url,
    };
  } catch (err) {
    return { success: false, error: err?.message || String(err) };
  }
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'GET_POPUP_REST_STATUS') {
    if (sender.id !== chrome.runtime.id || sender.url?.split(/[?#]/)[0] !== chrome.runtime.getURL('popup/popup.html')) return false;
    readRestDisplay().then(({status}) => sendResponse(status), () => sendResponse(unknownRest));
    return true;
  }
  if (msg?.type === 'TIME_PLAN_WEEK') {
    handleTimePlanMessage(msg, sender, async () => {
      scheduleCurrentTabBadgeUpdate();
      const [tab] = await chrome.tabs.query({ active:true, lastFocusedWindow:true });
      if (tab?.id) await reevaluateTabById(tab.id,{source:'usage_plan_execution_refresh'});
    }).then(sendResponse, () => sendResponse({ok:false,code:'PLAN_WEEK_UNAVAILABLE'}));
    return true;
  }
  // These messages belong exclusively to native-host-client.js (or its UI
  // notification). Do not race its asynchronous response with generic routing.
  if (msg?.type === 'TIMEONCHROME_LOCAL_HEALTH_PROBE'
    || msg?.type === 'TIMEONCHROME_LOCAL_HEALTH_RECHECK'
    || msg?.type === 'TIMEONCHROME_SHARED_SYNC_DIAGNOSTICS_READ'
    || msg?.type === 'TIMEONCHROME_APPLICATION_USAGE_READ'
    || msg?.type === 'TIMEONCHROME_APPLICATION_IDENTITY_USAGE_READ'
    || msg?.type === 'TIMEONCHROME_APPLICATION_IDENTITY_BINDING_ENSURE'
    || msg?.type === 'TIMEONCHROME_APPLICATION_USAGE_AVAILABLE'
    || msg?.type === 'SHARED_REMINDER_ACTION' || msg?.type === 'SHARED_REMINDER_DISMISSED') return false;

  const isInternalTestSender = () => {
    if (sender?.id !== chrome.runtime.id) return false;
    if (!sender?.url) return true;
    return sender.url.startsWith(chrome.runtime.getURL(''));
  };

  if (msg?.type === 'GET_OPTIONAL_MODULE_ENTRIES') {
    sendResponse(isInternalTestSender()
      ? { ok: true, entries: getOptionalModuleEntries() }
      : { ok: false, code: 'OPTIONAL_MODULE_FORBIDDEN', entries: [] });
    return true;
  }

  if (msg?.optionalModuleId) {
    (async () => {
      if (!isInternalTestSender()) {
        sendResponse({ ok: false, code: 'OPTIONAL_MODULE_FORBIDDEN' });
        return;
      }
      const result = await dispatchOptionalModuleMessage(msg, sender);
      sendResponse(result.handled === true
        ? (result.response ?? { ok: true })
        : { ok: false, code: 'OPTIONAL_MODULE_UNAVAILABLE' });
    })().catch((error) => {
      sendResponse({ ok: false, code: 'OPTIONAL_MODULE_HOST_ERROR', error: error?.message || String(error) });
    });
    return true;
  }

  if (msg.type === 'GET_PRIVACY_CONSENT_STATUS') {
    (async () => {
      const state = await refreshPrivacyConsentCache();
      sendResponse(state);
    })();
    return true;
  }

  if (msg.type === 'GET_ACTIVATION_STATUS') {
    (async () => {
      const state = await refreshPrivacyConsentCache();
      sendResponse({ ok: true, ...sanitizeActivationForUi(state) });
    })();
    return true;
  }
  if (msg.type === 'OPEN_PRIVACY_CONSENT') {
    (async () => {
      const result = await openPrivacyConsentPage(msg?.reason || 'user_requested', msg?.next || 'bind.html?welcome=1');
      sendResponse({ ok: true, ...result });
    })();
    return true;
  }

  if (msg.type === 'PRIVACY_CONSENT_ACCEPTED') {
    (async () => {
      const result = await acceptPrivacyConsent(msg?.source || 'runtime_message');
      await refreshPrivacyConsentCache();
      await ensureBootstrapped('privacyConsentAccepted');
      await initCloudSync(() => syncNowWithRuntimeEffects({}, 'privacy_consent_accepted_sync')).catch((err) => {
        logClientEventBestEffort({
          level: 'warning',
          category: 'cloud',
          eventCode: 'privacy_consent_initial_sync_failed',
          module: 'background',
          message: err?.message || 'Initial sync after privacy consent failed',
          details: { error: err?.message || String(err) },
        });
      });
      sendResponse({ ok: true, ...result });
    })();
    return true;
  }
  // Content script ready: re-send any pending auto-mode notice for this tab.
  // This handles the case where the background sent AUTO_MODE_PENDING_SUCCESS
  // before the content script's listener was registered (e.g., after page reload).
  if (msg.type === 'SPECIAL_SITE_CONTEXT') {
    const tabId = sender?.tab?.id;
    if (Number.isInteger(tabId) && tabId > 0) {
      const targets = rememberTabSpecialSiteContext(tabId, sender?.tab?.url || msg.url || '', msg.specialSiteTargets || []);
      if (targets.length) {
        reevaluateTabById(tabId, { source: 'specialSiteContext' }).catch(() => {});
      }
    }
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'CONTENT_SCRIPT_READY') {
    const tabId = sender?.tab?.id;
    const frameId = Number.isInteger(sender?.frameId) ? sender.frameId : null;
    if (frameId !== null && frameId !== 0) {
      sendResponse({ ok: true, skipped: true, reason: 'non_top_frame' });
      return true;
    }
    if (Number.isInteger(tabId) && tabId > 0) {
      (async () => {
        const currentDomain = extractDomain(sender?.tab?.url || '');
        markContentScriptReady(tabId, currentDomain);
        const delivery = await reSendPendingNoticeDetailed(tabId, currentDomain);
        await restoreRestUsageReminderForTab(tabId).catch(() => null);
        if (delivery?.attempted === true || delivery?.sent === true || delivery?.ack || delivery?.deferred === true) {
          await recordModeEffectTrace({
            event: {
              type: 'CONTENT_SCRIPT_READY',
              source: 'content_script_ready',
              tabId,
              domain: currentDomain || null,
              frameId: frameId ?? 0,
              hasPending: !!delivery?.payload,
              readyReason: typeof msg.readyReason === 'string' ? msg.readyReason : null,
              foreground: sender?.tab?.active === true,
            },
            domain: currentDomain || null,
            decision: {
              ok: true,
              access: 'allow',
              notice: delivery?.payload || null,
            },
            result: {
              ok: delivery?.ok === true,
              noticeAttempted: delivery?.attempted === true,
              noticeTargetTabId: tabId,
              noticeSent: delivery?.sent === true,
              noticeAck: delivery?.ack ?? null,
              noticeRendered: delivery?.rendered === true,
              noticeVisible: delivery?.visible === true,
              noticeError: delivery?.ok === true || delivery?.deferred === true ? null : (delivery?.error || 'pending_notice_resend_failed'),
              noticeDelivery: delivery || null,
            },
          });
        }
      })();
    }
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'REST_USAGE_REMINDER_ACTION') {
    (async () => {
      const result = await handleRestUsageReminderAction(msg, sender);
      sendResponse(result);
    })().catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg.type === 'FORCED_USE_REMINDER_ACTION') {
    forcedUsePrompt.handleAction(msg, sender).then((result) => {
      sendResponse(result);
      if (result?.action === 'continue' && result.accountingUnavailable !== true && sender?.tab?.id != null) {
        setTimeout(() => reevaluateTabById(sender.tab.id,
          { source: 'forced_use_confirmed' }).catch(() => {}), 0);
      }
    }).catch(() => sendResponse({ ok: false, error: 'forced_use_action_failed' }));
    return true;
  }

  if (msg.type === 'STREAM_GAME_PROBE') {
    recordStreamGameProbe(msg.sample, sender)
      .then((result) => sendResponse(result))
      .catch(() => sendResponse({ ok: false, skipped: 'stream_game_probe_failed' }));
    return true;
  }

  if (msg.type === 'MEDIA_STATE' || msg.type === 'TITLE_CHANGE') {
    sendResponse({ ok: true, handledBy: msg.type === 'MEDIA_STATE' ? 'signal' : 'content_metadata' });
    return false;
  }

  if (msg.type === 'GET_POPUP_FAST_STATUS') {
    (async () => {
      try {
        sendResponse(await getPopupFastStatus(msg?.activeTabHint || msg?.activeTab || null));
      } catch (err) {
        sendResponse({
          mode: 'study',
          currentDomain: null,
          currentSessionDurationSeconds: 0,
          error: err?.message || String(err),
        });
      }
    })();
    return true;
  }

  if (msg.type === 'GET_POPUP_LOCAL_SNAPSHOT') {
    (async () => {
      try {
        sendResponse(await getPopupLocalSnapshot(msg?.activeTabHint || msg?.activeTab || null, msg.siteOnly === true));
      } catch (err) {
        const storage = await chrome.storage.local.get([
          'cloud_device_token',
          'cloud_device_id',
          'cloud_profile_id',
          'cloud_connection_state_v1',
          'statsFoundationV1SyncEnabled',
          'cloud_profile_name',
        ]).catch(() => ({}));
        sendResponse({
          ok: false,
          mode: 'study',
          currentDomain: null,
          currentSessionDurationSeconds: 0,
          config: pickPopupConfig(null),
          stats: buildPopupSettledModeStatsFromDay(null),
          cloudStatus: buildPopupCloudStatus(storage || {}, null),
          childName: storage?.cloud_profile_name || null,
          error: err?.message || String(err),
        });
      }
    })();
    return true;
  }

  // Debug/test-only message handlers (do not affect business logic)
  if (msg.type === 'DEBUG_EXPORT_CALIBRATION') {
    (async () => {
      try {
        const ledger = await getFocusLedger();
        const events = await getEvents();
        const sessionData = await chrome.storage.session.get('session_v1');
        const session = sessionData['session_v1'] || null;
        const report = exportCalibrationReport(
          ledger, events, session,
          msg.thresholdSeconds || 10,
          msg.since || 0,
          msg.targetDomain || null,
          msg.expectedSeconds || 0
        );
        sendResponse({ success: true, ...report });
      } catch (err) {
        sendResponse({ success: false, error: err.message, stack: err.stack });
      }
    })();
    return true;
  }

  if (msg.type === 'DEBUG_FOCUS_LEDGER_RESET') {
    (async () => {
      try {
        await resetFocusLedger();
        sendResponse({ success: true, resetAt: Date.now() });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (msg.type === 'DEBUG_GET_FOCUS_LEDGER') {
    (async () => {
      try {
        const ledger = await getFocusLedger();
        sendResponse({ success: true, ledger, count: ledger.length });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (msg.type === 'DEBUG_GET_TIMING_TRACE') {
    (async () => {
      try {
        const trace = await getTrace();
        sendResponse({ success: true, trace, count: trace.length });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (msg.type === 'DEBUG_GET_TODAY_STATS') {
    (async () => {
      try {
        const stats = await handleMessage({ type: 'GET_STATS' }, sender);
        sendResponse({ success: true, stats });
      } catch (err) {
        sendResponse({ success: false, error: err.message, stack: err.stack });
      }
    })();
    return true;
  }

  if (msg.type === 'DEBUG_EXPORT_TIMING_CALIBRATION') {
    (async () => {
      try {
        sendResponse(await debugGetTimingCalibrationSnapshot());
      } catch (err) {
        sendResponse({ success: false, error: err.message, stack: err.stack });
      }
    })();
    return true;
  }

  if (msg.type === 'DEBUG_RESET_TIMING_CALIBRATION') {
    (async () => {
      try {
        sendResponse(await debugResetTimingCalibrationData());
      } catch (err) {
        sendResponse({ success: false, error: err.message, stack: err.stack });
      }
    })();
    return true;
  }

  if (msg.type === 'DEBUG_SET_REST_MODE') {
    (async () => {
      try {
        const session = await handleMessage({ type: 'SWITCH_TO_REST' }, sender);
        sendResponse({ success: true, session });
        scheduleModeBoundaryDrain('debugSetRestMode');
      } catch (err) {
        sendResponse({ success: false, error: err.message, stack: err.stack });
      }
    })();
    return true;
  }

  if (msg.type === 'DEBUG_APPLY_CONTROLLED_TIMING_SIGNAL') {
    (async () => {
      try {
        const result = await processDebugControlledTimingSignal(msg.event || {});
        sendResponse({ success: true, ...result });
      } catch (err) {
        sendResponse({ success: false, error: err.message, stack: err.stack });
      }
    })();
    return true;
  }

  if (msg.type === 'DEBUG_CLEAR_TIMING_TRACE') {
    (async () => {
      try {
        await clearTrace();
        sendResponse({ success: true });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (msg.type === 'DEBUG_TEST_TRIGGER_AUTO_TRANSITION') {
    (async () => {
      try {
        if (!isInternalTestSender()) {
          sendResponse({ success: false, error: 'unauthorized_test_sender' });
          return;
        }
        const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        const tab = tabs && tabs[0];
        if (!tab?.id || !tab?.url) {
          sendResponse({ success: false, error: 'no_active_tab' });
          return;
        }
        const startMs = Number(msg.nowStartMs ?? 0);
        const endMs = Number(msg.nowEndMs ?? 0);
        const startResult = await dispatchModeEvent({
          type: 'ACCESS_OBSERVED',
          source: 'debug_auto_transition_start',
          tabId: tab.id,
          url: tab.url,
          incognito: tab?.incognito === true,
          nowMs: startMs,
          foreground: true,
        }, { recheck: false });
        const endResult = await dispatchModeEvent({
          type: 'ACCESS_OBSERVED',
          source: 'debug_auto_transition_end',
          tabId: tab.id,
          url: tab.url,
          incognito: tab?.incognito === true,
          nowMs: endMs,
          foreground: true,
        }, { recheck: false });
        const sessionData = await chrome.storage.local.get(SESSION_KEY);
        sendResponse({
          success: true,
          blockedStart: startResult.blocked,
          blockedEnd: endResult.blocked,
          mode: sessionData?.[SESSION_KEY]?.currentMode || null,
          tabId: tab.id,
          tabUrl: tab.url,
        });
      } catch (err) {
        sendResponse({ success: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (!runtimeActivationState?.activated) {
    sendResponse(privacyConsentRequiredResponse());
    return true;
  }

  ensureBootstrapped('runtimeMessage')
    .then(() => handleMessage(msg, sender))
    .then((response) => {
      sendResponse(response);
      if (msg?.type === 'SWITCH_TO_STUDY' ||
          msg?.type === 'SWITCH_TO_REST' ||
          msg?.type === 'SWITCH_TO_COMPOSITE' ||
          msg?.type === 'REQUEST_MODE_CHANGE' ||
          msg?.type === 'EVALUATE_QUOTA_STATE') {
        scheduleModeBoundaryDrain('runtimeMessageModeSwitch');
      }
    }).catch(err => {
      logClientEventBestEffort({
        level: 'error',
        category: 'runtime',
        eventCode: 'runtime_message_failed',
        module: 'background',
        message: err?.message || 'runtime message failed',
        details: { type: msg?.type || null },
      });
      sendResponse({ error: err.message });
    });
  return true;
});
