// core/foreground-timing.js — foreground webpage timing consumer

import { buildContext } from './context.js';
import { resolveState } from './state.js';
import { emitTrace } from './timing-trace.js';
import { queryForegroundMediaForOpenSession } from './media-timing.js';
import { extractDomain } from '../infra/storage.js';
import { logFallbackEventBestEffort } from '../infra/client-logs.js';
import { applyModeEffectiveBoundary, getSession as getTimingSession, transitionStateAt } from '../runtime/session.js';

const UNKNOWN_FOREGROUND_DOMAIN = '__unknown__';
const SHORT_FOREGROUND_GAP_DIAGNOSTIC_MS = 30 * 1000;
const IDLE_DETECTION_SECONDS = 90;
const recordFallbackLog = typeof logFallbackEventBestEffort === 'function'
  ? logFallbackEventBestEffort
  : () => {};

let currentContext = null;
let appliedForegroundBoundary = { state: null, domain: null, tabId: null, windowId: null };
let pendingForegroundGapDiagnostic = null;

function isOrdinaryForegroundFrameworkState(state) {
  return state === 'ACTIVE' || state === 'PASSIVE' || state === 'IDLE';
}

function boundaryFromSession(session) {
  if (!session?.state || !session?.startTime) return null;
  return {
    state: session.state,
    domain: session.state === 'ACTIVE'
      ? (session.domain || UNKNOWN_FOREGROUND_DOMAIN)
      : (session.domain || null),
    tabId: numericTabId(session.tabId),
    windowId: numericTabId(session.windowId),
  };
}

function numericTabId(tabId) {
  const n = Number(tabId);
  return Number.isInteger(n) ? n : null;
}

function sameKnownIdentity(aValue, bValue) {
  const a = numericTabId(aValue);
  const b = numericTabId(bValue);
  if (a == null || b == null) return true;
  return a === b;
}

function sameBoundary(a, b) {
  return (a?.state ?? null) === (b?.state ?? null) &&
    (a?.domain ?? null) === (b?.domain ?? null) &&
    sameKnownIdentity(a?.tabId, b?.tabId) &&
    sameKnownIdentity(a?.windowId, b?.windowId);
}

function appliedBoundaryFrom(state, domain, metadata = {}) {
  return {
    state,
    domain,
    tabId: numericTabId(metadata.tabId),
    windowId: numericTabId(metadata.windowId),
  };
}

function tabMatchesContext(tab, context = {}) {
  if (!tab?.id) return false;
  if (Number.isInteger(context.tabId)) return tab.id === context.tabId;
  if (Number.isInteger(context.windowId) && tab.windowId === context.windowId && tab.active !== false) return true;
  return false;
}

// 伪域名无法区分本控件与第三方扩展，必须按实际 URL 判断。
function isExemptBrowserPage(url) {
  if (!url) return false;
  try {
    const { protocol, hostname } = new URL(url);
    if (protocol === 'chrome-extension:') return hostname === chrome.runtime?.id;
    return protocol === 'chrome:' && (hostname === 'extensions' || hostname === 'settings');
  } catch {
    return false;
  }
}

function domainFromCandidateTab(tab, context = {}, source = 'candidate') {
  if (!tab?.id) return { ok: false, reason: `${source}_missing_tab` };
  if (!tabMatchesContext(tab, context)) {
    return {
      ok: false,
      reason: Number.isInteger(context.tabId) ? 'tab_mismatch' : 'window_mismatch',
      error: `candidate tab ${tab.id} window ${tab.windowId ?? 'unknown'} does not match context`,
    };
  }
  if (!tab.url) return { ok: false, reason: 'active_tab_missing_url' };
  if (isExemptBrowserPage(tab.url)) return { ok: false, reason: 'exempt_browser_page' };
  const domain = extractDomain(tab.url || '');
  if (!domain) return { ok: false, reason: 'special_page', error: tab.url || null };
  return { ok: true, domain, reason: source, tabId: tab.id, windowId: tab.windowId ?? null };
}

async function resolveActiveUnknownDomain(context = {}) {
  let lastFailure = { ok: false, reason: 'no_candidate_context' };

  if (Number.isInteger(context.tabId) && context.tabId > 0) {
    try {
      const tab = await chrome.tabs.get(context.tabId);
      const result = domainFromCandidateTab(tab, context, 'tabs_get');
      if (result.ok || result.reason === 'exempt_browser_page') return result;
      lastFailure = result;
    } catch (err) {
      lastFailure = { ok: false, reason: 'tabs_get_failed', error: err?.message || String(err) };
    }
  }

  if (Number.isInteger(context.windowId) && context.windowId > 0) {
    try {
      const tabs = await chrome.tabs.query({ active: true, windowId: context.windowId });
      const tab = tabs && tabs[0];
      const result = domainFromCandidateTab(tab, context, 'tabs_query_window');
      if (result.ok || result.reason === 'exempt_browser_page') return result;
      lastFailure = result;
    } catch (err) {
      lastFailure = { ok: false, reason: 'tabs_query_window_failed', error: err?.message || String(err) };
    }
  }

  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const tab = tabs && tabs[0];
    const result = domainFromCandidateTab(tab, context, 'tabs_query_last_focused');
    if (result.ok || result.reason === 'exempt_browser_page') return result;
    lastFailure = result;
  } catch (err) {
    lastFailure = { ok: false, reason: 'tabs_query_last_focused_failed', error: err?.message || String(err) };
  }

  return lastFailure;
}

export function getForegroundContext() {
  return currentContext;
}

export async function resolveUnknownDomainForSettlement(session) {
  const context = {
    tabId: Number.isInteger(session?.tabId) ? session.tabId : null,
    windowId: Number.isInteger(session?.windowId) ? session.windowId : null,
  };
  if (!Number.isInteger(context.tabId) && !Number.isInteger(context.windowId)) {
    return { ok: false, reason: 'missing_session_tab_context' };
  }
  const result = await resolveActiveUnknownDomain(context);
  if (!result.ok) return result;
  return { ok: true, domain: result.domain, reason: `unknown_recovered_at_settlement:${result.reason}` };
}

async function readActiveTabSignal(reason = 'active_tab_lookup') {
  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const tab = tabs && tabs[0];
    if (!tab?.id) {
      return {
        tabId: null,
        windowId: null,
        url: null,
        domain: null,
        isFocused: false,
        error: 'active_tab_missing',
        _reason: reason,
      };
    }
    const win = await getWindowSnapshot(tab.windowId);
    const url = tab.url || null;
    return {
      tabId: tab.id,
      windowId: tab.windowId ?? null,
      url,
      domain: url ? extractDomain(url) : null,
      isFocused: win.focused === true && win.state !== 'minimized',
      windowState: win.state,
      error: win.error,
      _reason: reason,
    };
  } catch (err) {
    return {
      tabId: null,
      windowId: null,
      url: null,
      domain: null,
      isFocused: false,
      error: err?.message || String(err),
      _reason: reason,
    };
  }
}

async function getWindowSnapshot(windowId) {
  if (!Number.isInteger(windowId) || !chrome.windows?.get) {
    return { focused: false, state: null };
  }
  try {
    const win = await chrome.windows.get(windowId);
    return {
      focused: !!win?.focused,
      state: win?.state || null,
    };
  } catch (err) {
    return { focused: false, state: null, error: err?.message || String(err) };
  }
}

function isForegroundMediaClassification(classification) {
  return classification?.mediaClass === 'foregroundAudio' || classification?.mediaClass === 'foregroundVideo';
}

function isFreshStrongForegroundMedia(mediaObservation, nowMs = Date.now()) {
  if (!mediaObservation || !isForegroundMediaClassification(mediaObservation.classification)) return false;
  const fact = mediaObservation.fact || {};
  const observedAt = Number(fact.lastObservedAt) || 0;
  const freshBase = fact.evidenceTier === 'content' &&
    fact.isActiveTab === true &&
    fact.windowState !== 'minimized' &&
    fact.documentVisible === true &&
    observedAt > 0 &&
    nowMs >= observedAt &&
    (nowMs - observedAt) <= 90_000;
  if (!freshBase || fact.playing !== true) return false;
  if (fact.mediaKind === 'video') return Number(fact.visibleMediaCount) > 0;
  if (fact.mediaKind === 'audio') return fact.audible === true && fact.muted !== true;
  return false;
}

function mediaFactMatchesOpenSession(fact, session) {
  if (session?.state !== 'ACTIVE') return false;
  const factTabId = numericTabId(fact?.tabId);
  const sessionTabId = numericTabId(session?.tabId);
  if (factTabId == null || sessionTabId == null || factTabId !== sessionTabId) return false;
  const factWindowId = numericTabId(fact?.windowId);
  const sessionWindowId = numericTabId(session?.windowId);
  if (factWindowId != null && sessionWindowId != null && factWindowId !== sessionWindowId) return false;
  const factDomain = typeof fact?.domain === 'string' ? fact.domain.toLowerCase() : null;
  const sessionDomain = typeof session?.domain === 'string' ? session.domain.toLowerCase() : null;
  return !factDomain || !sessionDomain || factDomain === sessionDomain;
}

async function enrichContextWithForegroundMedia(context, previousContext, rawEvent, mediaObservation) {
  if (!context || context.idleState === 'locked') {
    return { ...(context || {}), foregroundMediaActive: false };
  }

  let foreground = null;
  let openSession = null;
  if (isFreshStrongForegroundMedia(mediaObservation)) {
    if (context.isFocused !== false) {
      foreground = mediaObservation;
    } else {
      openSession = await getTimingSession();
      if (mediaFactMatchesOpenSession(mediaObservation.fact, openSession)) {
        foreground = mediaObservation;
      }
    }
  }

  const shouldQueryForegroundMedia =
    !foreground &&
    (rawEvent?._reason === 'idleStateChanged' ||
      rawEvent?._reason === 'windowFocusLost' ||
      rawEvent?._reason === 'windowFocusPolled' ||
      context.isFocused === false);

  if (shouldQueryForegroundMedia) {
    openSession = openSession || await getTimingSession();
    const mediaResult = await queryForegroundMediaForOpenSession(
      openSession,
      rawEvent?._reason || 'foreground_media_context_query'
    );
    if (mediaResult?.ok && isFreshStrongForegroundMedia(mediaResult)) {
      recordFallbackLog({
        level: 'info',
        category: 'foreground',
        eventCode: 'foreground_media_compensation_applied',
        module: 'core/foreground-timing',
        reason: rawEvent?._reason || 'foreground_media_context_query',
        message: 'Foreground timing used fresh content media evidence for an open session',
        domain: openSession?.domain || mediaResult.fact?.domain || null,
        details: {
          tabId: openSession?.tabId ?? mediaResult.fact?.tabId ?? null,
          windowId: openSession?.windowId ?? mediaResult.fact?.windowId ?? null,
          source: mediaResult.source || null,
          mediaClass: mediaResult.classification?.mediaClass || null,
          evidenceTier: mediaResult.fact?.evidenceTier || null,
        },
      });
      foreground = mediaResult;
    } else {
      foreground = null;
    }
  }

  if (!foreground) {
    return { ...context, foregroundMediaActive: false };
  }

  const fact = foreground.fact;
  const factTabId = numericTabId(fact.tabId);
  return {
    ...context,
    tabId: context.tabId ?? numericTabId(openSession?.tabId) ?? factTabId ?? null,
    windowId: context.windowId ?? numericTabId(openSession?.windowId) ?? fact.windowId ?? null,
    domain: context.domain || openSession?.domain || fact.domain || 'unknown-page.chrome-local',
    foregroundMediaActive: true,
    mediaSourceTabId: factTabId ?? context.mediaSourceTabId ?? null,
    mediaSourceDomain: fact.domain || context.mediaSourceDomain || null,
    mediaKind: fact.mediaKind || context.mediaKind || null,
    isAudible: fact.audible === true || context.isAudible === true,
    isPiP: fact.isPiP === true || context.isPiP === true,
    windowState: fact.windowState || context.windowState || null,
    mediaFactSource: fact.source || context.mediaFactSource || null,
  };
}

async function applyForegroundBoundary(boundary, applyReason) {
  const result = await transitionStateAt(boundary.state, boundary.domain, boundary.boundaryAt, applyReason, {
    ...(boundary.metadata || {}),
    verifyManagedTarget: boundary.state === 'ACTIVE' && !!boundary.metadata?.url,
    resolveUnknownDomainForSettlement,
  });
  // 空闲中暂停媒体不会结算网页，不能据此去重下一次真实切页。
  if (result?.skipped && result.reason === 'media_signal_not_foreground_boundary') return;
  appliedForegroundBoundary = appliedBoundaryFrom(boundary.state, boundary.domain, boundary.metadata || {});
}

async function handleForegroundBoundary(state, domain, reason, boundaryAt, metadata = {}) {
  const target = appliedBoundaryFrom(
    state,
    state === 'ACTIVE' ? (domain || UNKNOWN_FOREGROUND_DOMAIN) : domain || null,
    metadata
  );

  if (appliedForegroundBoundary.state === 'ACTIVE' && target.state !== 'ACTIVE') {
    pendingForegroundGapDiagnostic = {
      startAt: boundaryAt,
      fromDomain: appliedForegroundBoundary.domain || null,
      intermediateState: target.state || null,
      reason,
    };
  } else if (target.state === 'ACTIVE' && pendingForegroundGapDiagnostic) {
    const gapMs = Math.max(0, boundaryAt - pendingForegroundGapDiagnostic.startAt);
    if (gapMs > 0 && gapMs <= SHORT_FOREGROUND_GAP_DIAGNOSTIC_MS) {
      await emitTrace('foreground_short_gap_detected', {
        source: 'foreground-boundary',
        reason,
        domain: target.domain || null,
        nextState: target.state,
        payload: {
          gapStartAt: pendingForegroundGapDiagnostic.startAt,
          gapEndAt: boundaryAt,
          gapMs,
          fromDomain: pendingForegroundGapDiagnostic.fromDomain,
          toDomain: target.domain || null,
          intermediateState: pendingForegroundGapDiagnostic.intermediateState,
          intermediateReason: pendingForegroundGapDiagnostic.reason,
        },
      });
    }
    pendingForegroundGapDiagnostic = null;
  }

  // URL 可匹配到同域下的另一个管理对象。交给 session 在串行区内比较对象快照。
  const checkTarget = state === 'ACTIVE' && !!metadata.url;
  if (!checkTarget && sameBoundary(target, appliedForegroundBoundary)) return;

  const openSessionBoundary = boundaryFromSession(await getTimingSession());
  if (!checkTarget && sameBoundary(target, openSessionBoundary)) {
    appliedForegroundBoundary = { ...target };
    await emitTrace('foreground_boundary_skipped', {
      source: 'foreground-boundary',
      reason,
      domain: target.domain || null,
      tabId: target.tabId ?? null,
      windowId: target.windowId ?? null,
      nextState: target.state,
      payload: {
        skippedReason: 'persisted_session_same_boundary',
        boundaryAt,
      },
    });
    return;
  }

  await emitTrace('foreground_boundary_applied', {
    source: 'foreground-boundary',
    reason,
    domain: target.domain || null,
    nextState: target.state,
    payload: {
      boundaryAt,
      immediate: true,
    },
  });
  await applyForegroundBoundary({
    state: target.state,
    domain: target.domain,
    boundaryAt,
    metadata,
  }, reason || 'foreground_boundary');
}

// 只结束匹配的前台段。即使强媒体上一帧仍然新鲜，也不能跨过最小化。
export async function closeMinimizedWindow(windowId, observedAt, expectedStart = null) {
  if (!Number.isInteger(windowId)) return;
  const before = currentContext;
  const reason = expectedStart == null ? 'windowMinimized' : 'windowMinimizedCheck';
  const result = await transitionStateAt('IDLE', null, observedAt, reason, {
    windowId, minimizedWindowId: windowId, expectedStart, resolveUnknownDomainForSettlement,
  });
  if (result?.skipped || result?.ok === false) return result;
  if (before === currentContext && before?.windowId === windowId) {
    currentContext = { ...before, domain: null, isFocused: false, windowState: 'minimized', foregroundMediaActive: false };
    appliedForegroundBoundary = appliedBoundaryFrom('IDLE', null, before);
  }
  return result;
}

export async function checkOpenWindowMinimized() {
  const session = await getTimingSession();
  if (session?.state !== 'ACTIVE' || !Number.isInteger(session.windowId)) return;
  const win = await getWindowSnapshot(session.windowId);
  if (win.state === 'minimized') {
    return closeMinimizedWindow(session.windowId, Date.now(), session.startTime);
  }
}

export async function processForegroundSignal(rawEvent, options = {}) {
  let signal = rawEvent || {};
  const scheduleBadgeUpdate = typeof options.scheduleBadgeUpdate === 'function'
    ? options.scheduleBadgeUpdate
    : () => {};

  if (signal?._reason === 'idleStateChanged' && signal.idleState === 'active') {
    const activeTabSignal = await readActiveTabSignal('idle_active_reopen_lookup');
    signal = {
      ...signal,
      ...activeTabSignal,
      idleState: 'active',
      isIdle: false,
      _reason: 'idleStateChanged',
    };
    await emitTrace('idle_active_reopen', {
      source: 'signal',
      reason: 'idleStateChanged',
      tabId: signal.tabId ?? null,
      windowId: signal.windowId ?? null,
      domain: signal.domain ?? null,
      payload: {
        phase: 'active_tab_lookup',
        idleDetectionSeconds: IDLE_DETECTION_SECONDS,
        urlPresent: !!signal.url,
        error: signal.error || null,
      },
    });
  }

  if (signal.windowState === 'minimized' && Number.isInteger(signal.windowId)) {
    return closeMinimizedWindow(signal.windowId, Date.now());
  }

  await emitTrace('signal_received', {
    source: 'signal',
    reason: signal._reason || 'unknown',
    tabId: signal.tabId ?? null,
    windowId: signal.windowId ?? null,
    domain: signal.domain ?? null,
    payload: { event: signal },
  });

  const previousContext = currentContext;
  const observed = buildContext(previousContext, signal);
  if (isExemptBrowserPage(signal.url)) {
    // 其他失焦窗口的内部页事件不能打断当前网页，也不能继承旧媒体续计。
    if (!observed.isFocused) {
      const session = await getTimingSession();
      if (session?.windowId !== signal.windowId) return { skipped: true, reason: 'other_window' };
    }
    currentContext = { ...observed, domain: null, isFocused: false, foregroundMediaActive: false,
      isAudible: false, isPiP: false, mediaSourceTabId: null, mediaSourceDomain: null };
    await handleForegroundBoundary('IDLE', null, 'exemptBrowserPage', Date.now(), {
      tabId: observed.tabId, windowId: observed.windowId, incognito: observed.incognito,
    });
    scheduleBadgeUpdate();
    return { state: 'IDLE', domain: null, context: currentContext };
  }
  const snapshot = await enrichContextWithForegroundMedia(observed, previousContext, signal, options.mediaObservation || null);
  currentContext = snapshot;
  return applyForegroundSnapshot(snapshot, signal, scheduleBadgeUpdate);
}

// 一次处理持有自己的上下文，异步 trace/查询期间不得将下一事件的 tab 与本事件 URL 拼接。
async function applyForegroundSnapshot(currentContext, signal, scheduleBadgeUpdate) {
  const foregroundDiagnostics = {
    eventDomain: currentContext?.domain ?? null,
    idleState: currentContext?.idleState ?? null,
    isIdle: currentContext?.isIdle ?? null,
    isFocused: currentContext?.isFocused ?? null,
    foregroundMediaActive: currentContext?.foregroundMediaActive ?? false,
  };
  await emitTrace('snapshot_created', {
    source: 'context',
    reason: signal._reason || 'unknown',
    tabId: currentContext?.tabId ?? null,
    windowId: currentContext?.windowId ?? null,
    domain: currentContext?.domain ?? null,
    payload: {
      ...foregroundDiagnostics,
      isAudible: currentContext?.isAudible,
      isPiP: currentContext?.isPiP,
      mediaSourceDomain: currentContext?.mediaSourceDomain,
      mediaFactSource: currentContext?.mediaFactSource,
    },
  });

  const state = resolveState(currentContext);
  let domain = (state === 'BACKGROUND_ACTIVE' || state === 'PIP_ACTIVE')
    ? (currentContext?.mediaSourceDomain || currentContext?.domain || null)
    : (state === 'ACTIVE' ? (currentContext?.domain || UNKNOWN_FOREGROUND_DOMAIN) : (currentContext?.domain || null));
  let domainResolution = {
    reason: currentContext?.domain ? 'event_domain' : 'context_domain',
    error: currentContext?.error || null,
  };
  if (
    state === 'ACTIVE' &&
    domain === UNKNOWN_FOREGROUND_DOMAIN &&
    (Number.isInteger(currentContext?.tabId) || Number.isInteger(currentContext?.windowId))
  ) {
    const resolved = await resolveActiveUnknownDomain(currentContext);
    if (resolved.reason === 'exempt_browser_page') {
      await handleForegroundBoundary('IDLE', null, 'exemptBrowserPage', Date.now(), {
        tabId: currentContext.tabId, windowId: currentContext.windowId, incognito: currentContext.incognito,
      });
      scheduleBadgeUpdate();
      return { state: 'IDLE', domain: null, context: currentContext };
    }
    if (resolved.ok) {
      domain = resolved.domain;
      domainResolution = { reason: `pre_open_recheck:${resolved.reason}`, error: null };
    } else {
      domainResolution = { reason: resolved.reason || 'pre_open_recheck_failed', error: resolved.error || null };
      await emitTrace('unknown_pre_open_recheck_failed', {
        source: 'state',
        reason: signal._reason || 'unknown',
        tabId: currentContext?.tabId ?? null,
        windowId: currentContext?.windowId ?? null,
        domain,
        nextState: state,
        payload: {
          foreground: foregroundDiagnostics,
          resolutionReason: domainResolution.reason,
          resolutionError: domainResolution.error,
        },
      });
    }
  }
  await emitTrace('state_resolved', {
    source: 'state',
    reason: signal._reason || 'unknown',
    tabId: currentContext?.tabId ?? null,
    windowId: currentContext?.windowId ?? null,
    domain,
    nextState: state,
    payload: {
      context: currentContext,
      foreground: {
        ...foregroundDiagnostics,
        resolvedDomain: domain,
        domainResolution,
      },
    },
  });

  await emitTrace('transition_begin', {
    source: 'session',
    reason: signal._reason || 'unknown',
    tabId: currentContext?.tabId ?? null,
    windowId: currentContext?.windowId ?? null,
    domain,
    previousState: state,
    nextState: state,
    payload: { state, domain, foreground: foregroundDiagnostics },
  });

  const metadata = {
    tabId: currentContext?.tabId ?? null,
    windowId: currentContext?.windowId ?? null,
    url: currentContext?.foregroundMediaActive && !currentContext?.isFocused
      ? null : currentContext?.url || signal.url || null,
    incognito: currentContext?.incognito === true || signal.incognito === true,
    domainResolutionReason: domainResolution.reason,
    domainResolutionError: domainResolution.error,
  };
  const idleBoundarySignal = signal._reason === 'idleStateChanged' && signal.isIdle === true;
  const idleActiveSignal = signal._reason === 'idleStateChanged' && signal.idleState === 'active';

  if (idleBoundarySignal && currentContext?.foregroundMediaActive !== true) {
    const session = await getTimingSession();
    if (session?.state === 'ACTIVE') {
      await emitTrace('idle_inactive_close', {
        source: 'runtime-session',
        reason: 'idleStateChanged',
        tabId: session.tabId ?? currentContext?.tabId ?? null,
        windowId: session.windowId ?? currentContext?.windowId ?? null,
        domain: session.domain || domain || null,
        previousState: session.state,
        nextState: 'IDLE',
        payload: {
          idleState: signal.idleState || 'idle',
          idleDetectionSeconds: IDLE_DETECTION_SECONDS,
          sessionStartTime: session.startTime || null,
        },
      });
      await transitionStateAt('IDLE', null, Date.now(), 'idle_inactive_close', {
        ...metadata,
        resolveUnknownDomainForSettlement,
      });
      appliedForegroundBoundary = appliedBoundaryFrom('IDLE', null, metadata);
      scheduleBadgeUpdate();
      return { state: 'IDLE', domain: null, context: currentContext };
    }
  }

  if (idleActiveSignal && state === 'ACTIVE') {
    await transitionStateAt('ACTIVE', domain, Date.now(), 'idle_active_reopen', {
      ...metadata,
      resolveUnknownDomainForSettlement,
    });
    appliedForegroundBoundary = appliedBoundaryFrom('ACTIVE', domain, metadata);
    await emitTrace('idle_active_reopen', {
      source: 'runtime-session',
      reason: 'idleStateChanged',
      tabId: currentContext?.tabId ?? null,
      windowId: currentContext?.windowId ?? null,
      domain,
      nextState: 'ACTIVE',
      payload: {
        phase: 'session_reopen',
        idleDetectionSeconds: IDLE_DETECTION_SECONDS,
        domainResolution,
      },
    });
    scheduleBadgeUpdate();
    return { state, domain, context: currentContext };
  }

  const unfocusedMediaWithoutWebContinuation =
    currentContext?.isFocused === false &&
    currentContext?.foregroundMediaActive !== true &&
    (state === 'BACKGROUND_ACTIVE' || state === 'PIP_ACTIVE');
  if (unfocusedMediaWithoutWebContinuation) {
    const session = await getTimingSession();
    if (session?.state === 'ACTIVE') {
      await transitionStateAt('IDLE', null, Date.now(), 'foreground_media_continuation_ended', {
        ...metadata,
        resolveUnknownDomainForSettlement,
      });
      appliedForegroundBoundary = appliedBoundaryFrom('IDLE', null, metadata);
    }
    scheduleBadgeUpdate();
    return {
      state: 'IDLE',
      domain: null,
      context: currentContext,
      mediaState: state,
    };
  }

  if (isOrdinaryForegroundFrameworkState(state)) {
    await handleForegroundBoundary(state, domain, signal._reason || 'unknown', Date.now(), {
      ...metadata,
    });
  } else if (state !== 'BACKGROUND_ACTIVE' && state !== 'PIP_ACTIVE') {
    await transitionStateAt(state, domain, Date.now(), signal._reason || 'unknown', {
      ...metadata,
      resolveUnknownDomainForSettlement,
    });
    appliedForegroundBoundary = { state, domain };
  }
  scheduleBadgeUpdate();

  await emitTrace('transition_end', {
    source: 'session',
    reason: signal._reason || 'unknown',
    tabId: currentContext?.tabId ?? null,
    windowId: currentContext?.windowId ?? null,
    domain,
    previousState: state,
    nextState: state,
    payload: { state, domain, foreground: foregroundDiagnostics },
  });

  return { state, domain, context: currentContext };
}

export async function processForegroundMediaContinuationSignal(rawEvent, options = {}) {
  const session = await getTimingSession();
  const sourceTabId = numericTabId(rawEvent?.mediaSourceTabId ?? rawEvent?.tabId);
  if (session?.state !== 'ACTIVE' || sourceTabId == null || sourceTabId !== numericTabId(session?.tabId)) {
    return { ok: true, skipped: true, reason: 'no_matching_active_web_session' };
  }
  const sourceWindowId = numericTabId(rawEvent?.windowId);
  if (numericTabId(session?.windowId) != null && sourceWindowId != null && sourceWindowId !== numericTabId(session.windowId)) {
    return { ok: true, skipped: true, reason: 'web_session_window_mismatch' };
  }
  return processForegroundSignal({
    ...rawEvent,
    mediaSourceDomain: session.domain || rawEvent?.mediaSourceDomain || null,
  }, options);
}

export async function processForegroundModeBoundary(intent = {}) {
  const boundaryAtMs = Number(intent.boundaryAtMs ?? intent.effectiveAtMs ?? intent.atMs);
  if (!Number.isFinite(boundaryAtMs)) {
    return { ok: false, reason: 'invalid_mode_boundary_time' };
  }
  return applyModeEffectiveBoundary(boundaryAtMs, intent.reason || 'mode_boundary', {
    fromMode: intent.fromMode || null,
    toMode: intent.toMode || null,
    modeBoundaryIntentId: intent.id || null,
    webScope: intent.webScope || null,
  });
}

function queryIdleState(seconds) {
  return new Promise((resolve, reject) => {
    try {
      chrome.idle.queryState(seconds, (state) => {
        const err = chrome.runtime?.lastError;
        if (err) reject(new Error(err.message));
        else resolve(state);
      });
    } catch (err) {
      reject(err);
    }
  });
}

export async function confirmForegroundPageCheckpoint(session) {
  try {
    const idleState = await queryIdleState(180).catch((err) => ({ error: err?.message || String(err) }));
    if (idleState && typeof idleState === 'object' && idleState.error) {
      return { ok: false, reason: 'idle_query_failed', error: idleState.error };
    }
    if (idleState === 'locked') {
      return { ok: false, reason: 'idle_not_active', idleState };
    }

    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const tab = tabs && tabs[0];
    let win = { focused: false, state: null };
    if (tab?.id && tab.windowId && chrome.windows?.get) {
      win = await getWindowSnapshot(tab.windowId);
      if (win.error) {
        return { ok: false, reason: 'observed_query_failed', error: win.error };
      }
    }
    if (win.state === 'minimized' && (!session || session.windowId === tab?.windowId)) {
      return { ok: false, reason: 'window_minimized' };
    }
    if (isExemptBrowserPage(tab?.url) && (win.focused || !session || session.windowId === tab.windowId)) {
      return { ok: false, reason: 'exempt_browser_page' };
    }
    const observedDomain = tab?.id
      ? (extractDomain(tab.url || '') || 'unknown-page.chrome-local')
      : null;

    const foregroundMediaSample = async (failureReason) => {
      if (session?.state !== 'ACTIVE' || numericTabId(session?.tabId) == null) return null;
      const mediaResult = await queryForegroundMediaForOpenSession(session, 'checkpoint_session_media_query');
      if (!mediaResult?.ok) {
        if (mediaResult?.reason === 'observed_mismatch' || mediaResult?.reason === 'unknown_domain') {
          return {
            ok: false,
            reason: mediaResult.reason,
            observedDomain: mediaResult.fact?.domain ?? null,
            observedState: 'ACTIVE',
            tabId: numericTabId(mediaResult.fact?.tabId ?? session?.tabId),
            windowId: Number.isInteger(mediaResult.fact?.windowId) ? mediaResult.fact.windowId : null,
            idleState,
            foregroundMediaActive: false,
            mediaClass: mediaResult.classification?.mediaClass ?? null,
            mediaCompensationAttempted: true,
            mediaCompensationFailureReason: failureReason || null,
          };
        }
        return null;
      }
      const fact = mediaResult.fact || {};
      const result = {
        observedDomain: fact.domain,
        observedState: 'ACTIVE',
        tabId: numericTabId(fact.tabId ?? session?.tabId),
        windowId: Number.isInteger(fact.windowId) ? fact.windowId : null,
        incognito: fact.incognito === true || session?.incognito === true,
        idleState,
        foregroundMediaActive: true,
        mediaClass: mediaResult.classification?.mediaClass ?? null,
        mediaFactSource: mediaResult.source || null,
      };
      return {
        ...result,
        ok: true,
        reason: failureReason ? `foreground_media_compensated:${failureReason}` : 'foreground_media_compensated',
      };
    };

    if (idleState !== 'active') {
      const mediaSample = await foregroundMediaSample('idle_not_active');
      if (mediaSample) return mediaSample;
      return { ok: false, reason: 'idle_not_active', idleState };
    }

    if (!tab?.id) {
      const mediaSample = await foregroundMediaSample('no_active_tab');
      if (mediaSample) return mediaSample;
      return { ok: false, reason: 'no_active_tab' };
    }

    if (!win.focused || win.state === 'minimized') {
      const mediaSample = await foregroundMediaSample('window_unfocused');
      if (mediaSample) return mediaSample;
      return { ok: false, reason: 'window_unfocused' };
    }

    if (!session?.domain) {
      return { ok: true, observedDomain, observedUrl: tab.url || null, observedState: 'ACTIVE', tabId: numericTabId(tab.id), windowId: tab.windowId ?? null, incognito: tab.incognito === true, idleState };
    }
    if (observedDomain !== session.domain) {
      return {
        ok: false,
        reason: observedDomain === 'unknown-page.chrome-local' ? 'unknown_domain' : 'observed_mismatch',
        observedDomain,
        observedUrl: tab.url || null,
        observedState: 'ACTIVE',
        tabId: numericTabId(tab.id),
        windowId: tab.windowId ?? null,
        incognito: tab.incognito === true,
        idleState,
      };
    }
    return { ok: true, observedDomain, observedUrl: tab.url || null, observedState: 'ACTIVE', tabId: numericTabId(tab.id), windowId: tab.windowId ?? null, incognito: tab.incognito === true, idleState };
  } catch (err) {
    return { ok: false, reason: 'observed_query_failed', error: err?.message || String(err) };
  }
}
