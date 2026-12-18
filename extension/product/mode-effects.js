// product/mode-effects.js — execute Mode Service decisions against Chrome UI.

import { clearTemporaryCompositeDomains, getConfig, getSession } from '../infra/storage.js';
import { recordQuotaDenial } from '../infra/diagnostic-evidence.js';
import { recordAccessDiagnostic } from '../infra/access-diagnostics.js';
import { recordCompositeRoute } from '../runtime/session.js';
import { commitModeChange, normalizeMode } from './mode-service.js';
import {
  applyModeTransitionSideEffects,
  clearTabModeNotice,
  redirectToReminder,
  sendNoticeForDecision,
} from './interceptor.js';
import { budgetedLocalSet } from '../infra/storage-budget.js';
import { budgetedSessionSet } from '../infra/session-storage-budget.js';
import { requestScheduleUsageConfirmation } from './rest-usage-reminder.js';
import { hasScheduleConfirmation, registerScheduleConfirmationWaiter, releaseScheduleConfirmationWaiters,
  resumeScheduleConfirmationWaiter } from './schedule-confirmation.js';

function modeTraceStorageArea(chromeApi = globalThis.chrome) {
  return chromeApi?.storage?.session || chromeApi?.storage?.local || null;
}

const modeTraceStorageSet = (items) => globalThis.chrome?.storage?.session?.set
  ? (typeof budgetedSessionSet === 'function'
    ? budgetedSessionSet(items, { priority: 'diagnostic', source: 'mode_effect_trace' })
    : globalThis.chrome.storage.session.set(items))
  : (typeof budgetedLocalSet === 'function'
    ? budgetedLocalSet(items, { priority: 'diagnostic', source: 'mode_effect_trace' })
    : globalThis.chrome.storage.local.set(items));

export const MODE_EFFECT_TRACE_KEY = 'mode_effect_trace_v1';
const MODE_EFFECT_TRACE_LIMIT = 50;

async function drainQueuedModeBoundary(drainModeBoundary, reason) {
  if (typeof drainModeBoundary !== 'function') return { ok: true, skipped: true };
  try {
    return await drainModeBoundary(reason);
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

function compactModeChange(change) {
  if (!change) return null;
  return {
    toMode: change.toMode || null,
    fromMode: change.fromMode || null,
    reason: change.reason || null,
    source: change.source || null,
    effectiveAtMs: Number.isFinite(Number(change.effectiveAtMs)) ? Number(change.effectiveAtMs) : null,
    setRestExitGrace: change.setRestExitGrace === true,
    clearRestExitGrace: change.clearRestExitGrace === true,
    changed: change.changed === true,
  };
}

function compactDecision(decision = {}) {
  return {
    ok: decision.ok !== false,
    access: decision.access || null,
    reason: decision.reason || null,
    domain: decision.domain || null,
    modeChange: compactModeChange(decision.modeChange),
    reminder: decision.reminder || null,
    notice: decision.notice || null,
    recheckActiveTab: decision.recheckActiveTab === true,
  };
}

function compactModeEffectResult(result = {}) {
  return {
    ok: result.ok !== false,
    blocked: result.blocked === true,
    reminderSent: result.reminderSent === true,
    confirmationStatus: result.confirmationStatus || null,
    confirmationPending: result.confirmationPending === true,
    modeChange: compactModeChange(result.modeChange),
    noticeAttempted: result.noticeAttempted === true,
    noticeTargetTabId: Number.isInteger(result.noticeTargetTabId) ? result.noticeTargetTabId : null,
    noticeSent: result.noticeSent === true,
    noticeAck: result.noticeAck ?? null,
    noticeRendered: result.noticeRendered === true,
    noticeVisible: result.noticeVisible === true || result.noticeDelivery?.visible === true,
    noticeError: result.noticeError || null,
    noticeDeferred: result.noticeDelivery?.deferred === true,
  };
}

function reminderTargetUrlFromEvent(event = {}) {
  const raw = event?.url;
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.hash = '';
    return parsed.toString();
  } catch (_) {
    return null;
  }
}

export async function recordModeEffectTrace(entry = {}) {
  try {
    const chromeApi = globalThis.chrome;
    const storageArea = modeTraceStorageArea(chromeApi);
    if (!storageArea?.get || !storageArea?.set) return null;
    const event = entry.event || {};
    const traceEntry = {
      atMs: Date.now(),
      auditId: entry.auditId || event.auditId || entry.result?.modeChange?.boundary?.intent?.auditId || null,
      event: {
        type: event.type || null,
        source: event.source || null,
        tabId: Number.isInteger(event.tabId) ? event.tabId : null,
        url: event.url || null,
        domain: event.domain || null,
        frameId: Number.isInteger(event.frameId) ? event.frameId : null,
        hasPending: event.hasPending === true,
        readyReason: event.readyReason || null,
        foreground: event.foreground === true,
      },
      domain: entry.domain || null,
      decision: compactDecision(entry.decision || {}),
      result: compactModeEffectResult(entry.result || {}),
    };
    const stored = await storageArea.get(MODE_EFFECT_TRACE_KEY).catch(() => ({}));
    const existing = Array.isArray(stored?.[MODE_EFFECT_TRACE_KEY]) ? stored[MODE_EFFECT_TRACE_KEY] : [];
    const next = [traceEntry, ...existing].slice(0, MODE_EFFECT_TRACE_LIMIT);
    await modeTraceStorageSet({ [MODE_EFFECT_TRACE_KEY]: next });
    return traceEntry;
  } catch {
    return null;
  }
}

export async function getModeEffectTrace(limit = MODE_EFFECT_TRACE_LIMIT) {
  try {
    const chromeApi = globalThis.chrome;
    const storageArea = modeTraceStorageArea(chromeApi);
    if (!storageArea?.get) return [];
    const stored = await storageArea.get(MODE_EFFECT_TRACE_KEY);
    const rows = Array.isArray(stored?.[MODE_EFFECT_TRACE_KEY]) ? stored[MODE_EFFECT_TRACE_KEY] : [];
    return rows.slice(0, Math.max(1, Math.min(MODE_EFFECT_TRACE_LIMIT, Number(limit) || MODE_EFFECT_TRACE_LIMIT)));
  } catch {
    return [];
  }
}

export async function executeModeDecision(decision = {}, context = {}) {
  if (decision.reminder?.reason === 'accounting_unavailable') {
    decision = { ...decision, ok: true, access: 'allow', reminder: null, modeChange: null,
      notice: null, forcedAdmission: null, accountingUnavailable: true,
      accountingEvidence: { stage: 'execution', causeCode: 'accounting_unavailable' } };
  }
  const decisionAuditId = context.event?.auditId || decision.modeChange?.auditId || `access-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tabId = Number.isInteger(context.tabId) ? context.tabId : null;
  const domain = context.domain || decision.domain || null;
  const config = context.config || decision.config || await getConfig().catch(() => null);
  const session = context.session || await getSession().catch(() => null);
  const fromMode = normalizeMode(decision.modeSnapshot?.mode || session?.currentMode || config?.mode);
  const result = {
    ok: decision.ok !== false,
    blocked: false,
    decision,
    modeChange: null,
    noticeAttempted: false,
    noticeTargetTabId: decision.notice ? tabId : null,
    noticeSent: false,
    noticeAck: null,
    noticeRendered: false,
    noticeVisible: false,
    noticeError: null,
    noticeDelivery: null,
    reminderSent: false,
  };
  let diagnosticFailure = null;

  const finalize = async () => {
    if (typeof recordAccessDiagnostic === 'function') recordAccessDiagnostic('decision', {
      auditId: decisionAuditId, evaluationId: decision.evaluationId, phase: 'executed', source: context.event?.source,
      eventType: context.event?.type, tabId, foreground: context.event?.foreground,
      access: decision.access,
      reason: diagnosticFailure || (result.noticeError ? 'notice_delivery_failed' : null)
        || decision.reminder?.reason || decision.reason,
      reasons: decision.forcedAdmission?.reasons, kind: decision.forcedAdmission?.kind,
      quotaBucket: decision.forcedAdmission?.quotaBucket,
      forcedUsageSeconds: decision.forcedAdmission?.progress?.forcedUsageSeconds,
      baselineSeconds: decision.forcedAdmission?.progress?.baselineSeconds,
      quotaRead: decision.quotaEvidence?.bucketReadStatus,
      recoveryEligible: decision.quotaEvidence?.bucketReadStatus === 'ok' && decision.auxiliaryEvidence?.ok !== false,
      ok: result.ok && !diagnosticFailure && !result.noticeError && decision.accountingUnavailable !== true,
      visible: result.confirmationStatus ? result.confirmationStatus === 'visible' : result.noticeVisible,
      blocked: result.blocked, confirmationPending: result.confirmationPending,
      reminderSent: result.reminderSent,
    });
    if (typeof recordAccessDiagnostic === 'function' && (decision.accountingEvidence || diagnosticFailure?.startsWith('forced_use_grant'))) {
      recordAccessDiagnostic('accounting', { auditId: decisionAuditId, evaluationId: decision.evaluationId, tabId,
        phase: decision.accountingEvidence?.stage || (diagnosticFailure === 'forced_use_grant_close_failed' ? 'grant_close' : 'grant_open'),
        causeCode: decision.accountingEvidence?.causeCode || diagnosticFailure,
        quotaRead: decision.quotaEvidence?.bucketReadStatus || 'not_executed',
        access: decision.access, blocked: result.blocked, ok: false,
        ...(decision.auxiliaryEvidence || {}) });
    }
    await recordModeEffectTrace({
      event: context.event || {},
      auditId: decisionAuditId,
      domain,
      decision,
      result,
    });
    return result;
  };

  if (decision.access === 'confirmation' && decision.confirmation) {
    const delivery = await requestScheduleUsageConfirmation(decision.confirmation);
    result.blocked = true;
    result.confirmationPending = delivery?.ok === true;
    if (delivery?.pendingElsewhere === true) {
      const targetUrl = reminderTargetUrlFromEvent(context.event);
      if (targetUrl) await registerScheduleConfirmationWaiter(decision.confirmation, targetUrl).catch(() => false);
      await redirectToReminder(tabId, domain, `${decision.confirmation.mode}_schedule_locked`, config?.blockMessage,
        { confirmationFailure: 'pending_elsewhere', targetUrl });
      result.reminderSent = true;
      if (targetUrl && await hasScheduleConfirmation(decision.confirmation)) {
        await resumeScheduleConfirmationWaiter(decision.confirmation, tabId, targetUrl);
        await releaseScheduleConfirmationWaiters(decision.confirmation);
      }
    } else if (delivery?.ok !== true) {
      diagnosticFailure = 'schedule_confirmation_delivery_failed';
      await redirectToReminder(tabId, domain, `${decision.confirmation.mode}_schedule_locked`, config?.blockMessage,
        { confirmationFailure: 'delivery_failed', targetUrl: reminderTargetUrlFromEvent(context.event) });
      result.reminderSent = true;
    }
    return await finalize();
  }
  if (decision.access === 'forced_confirmation' && decision.forcedAdmission) {
    const delivery = tabId === null ? { ok: false, error: 'tab_missing' }
      : typeof context.requestForcedUsePrompt !== 'function'
        ? { ok: false, error: 'forced_use_handler_missing' }
        : await context.requestForcedUsePrompt({ tabId, host: domain, admission: decision.forcedAdmission,
          auditId: decisionAuditId, evaluationId: decision.evaluationId })
          .catch(() => ({ ok: false, error: 'forced_use_delivery_failed' }));
    if (delivery?.accountingUnavailable === true) {
      diagnosticFailure = 'forced_use_grant_failed';
      return await finalize();
    }
    result.blocked = true;
    if (decision.forcedAdmission.sharedRuntimeV2 === true) {
      result.confirmationStatus = delivery?.confirmationStatus || 'unconfirmed';
      result.confirmationPending = delivery?.ok === true && !delivery.skipped
        && ['offered', 'visible'].includes(result.confirmationStatus);
      if (!result.confirmationPending) diagnosticFailure = 'shared_confirmation_' + result.confirmationStatus;
    } else {
      result.confirmationPending = delivery?.ok === true;
    }
    if (delivery?.ok !== true) {
      diagnosticFailure = delivery?.error || delivery?.errorCode || 'forced_use_delivery_failed';
      await redirectToReminder(tabId, domain, 'forced_use_confirmation_blocked', config?.blockMessage,
        { confirmationFailure: delivery?.error || 'delivery_failed', targetUrl: reminderTargetUrlFromEvent(context.event) });
      result.reminderSent = true;
    }
    return await finalize();
  }
  if (decision.access === 'reminder' && decision.reminder) {
    if (typeof recordQuotaDenial === 'function') void recordQuotaDenial({
      auditId: decisionAuditId,
      reason: decision.reminder.reason, config, decisionUsage: decision.diagnosticUsage,
      evaluationId: decision.evaluationId, evaluation: decision.quotaEvidence,
    });
    await redirectToReminder(tabId, domain, decision.reminder.reason, config?.blockMessage, {
      ...(decision.reminder.params || {}),
      targetUrl: reminderTargetUrlFromEvent(context.event),
      restLocked: config?.quotaState?.restLocked ? '1' : null,
    });
    result.blocked = true;
    result.reminderSent = true;
    return await finalize();
  }

  if (decision.access === 'allow' && decision.forcedAdmission?.reasons?.length) {
    const grant = typeof context.ensureForcedUseGrant === 'function'
      ? await context.ensureForcedUseGrant(decision.forcedAdmission, domain)
        .catch(() => ({ ok: false })) : { ok: false };
    if (grant?.ok !== true) {
      diagnosticFailure = 'forced_use_grant_failed';
      return await finalize();
    }
  } else if (decision.access === 'allow' && decision.forcedAdmission) {
    const retired = typeof context.retireForcedUseGrants === 'function'
      ? await context.retireForcedUseGrants(domain).catch(() => ({ ok: false })) : { ok: false };
    if (retired?.ok !== true) {
      diagnosticFailure = 'forced_use_grant_close_failed';
      return await finalize();
    }
  }

  if (decision.access === 'allow' && decision.webScope && !decision.accountingUnavailable
      && ['composite', 'pending_composite'].includes(decision.classification)
      && context.event?.foreground !== false && typeof recordCompositeRoute === 'function') {
    const borrowed = decision.notice?.kind === 'composite_exhausted_to_rest'
      || decision.modeChange?.reason === 'composite_exhausted_to_rest';
    recordCompositeRoute(decision.webScope, decision.observedAtMs, borrowed, !!decision.modeChange);
  }

  if (decision.modeChange) {
    const change = await commitModeChange({
      toMode: decision.modeChange.toMode,
      reason: decision.modeChange.reason,
      source: decision.modeChange.source,
      effectiveAtMs: decision.modeChange.effectiveAtMs,
      persistConfigMode: decision.modeChange.persistConfigMode === true,
      setRestExitGrace: decision.modeChange.setRestExitGrace === true,
      clearRestExitGrace: decision.modeChange.clearRestExitGrace === true,
      webScope: decision.webScope,
      auditId: decision.modeChange.auditId || context.event?.auditId || null,
      config,
      session,
      drainModeBoundary: (reason) => drainQueuedModeBoundary(context.drainModeBoundary, reason),
    });
    result.modeChange = change;

    if (decision.modeChange.persistConfigMode === true) {
      await clearTemporaryCompositeDomains();
      if (typeof context.updateDeclarativeRules === 'function') {
        const latestConfig = await getConfig().catch(() => null);
        await context.updateDeclarativeRules(latestConfig || config).catch(() => {});
      }
    }

    if (change.changed) {
      await applyModeTransitionSideEffects({
        fromMode: change.fromMode || fromMode,
        toMode: change.toMode,
        tabId,
        domain,
        sendStudyNotice: false,
      });
    }
  }

  if (decision.notice) {
    result.noticeAttempted = true;
    if (tabId === null) {
      result.noticeError = 'notice_target_missing';
      return await finalize();
    }
    try {
      if (tabId >= 0) {
        await clearTabModeNotice(tabId, 'mode_changed');
      }
      const delivery = await sendNoticeForDecision(decision, {
        tabId,
        domain,
        fromMode: result.modeChange?.fromMode || fromMode,
        config,
      });
      result.noticeDelivery = delivery || null;
      result.noticeSent = delivery?.sent === true;
      result.noticeAck = delivery?.ack ?? null;
      result.noticeRendered = delivery?.rendered === true;
      result.noticeVisible = delivery?.visible === true;
      if (delivery?.ok !== true && delivery?.deferred !== true) {
        result.noticeError = delivery?.error || 'notice_send_failed';
      }
    } catch (err) {
      result.noticeSent = false;
      result.noticeAck = null;
      result.noticeRendered = false;
      result.noticeVisible = false;
      result.noticeError = err?.message || String(err);
    }
  }

  return await finalize();
}
