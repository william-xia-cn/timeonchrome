// core/media-timing.js — independent media timing signal consumer

import {
  applyMediaFacts,
  classifyMediaFact,
  closeForbiddenPiPSessionsForTab,
  closeMediaForTab,
  getFreshContentMediaFact,
  getMediaFact,
  getMediaFacts,
  getMediaSessions,
  runMediaPeriodicCheckpoint,
  splitOpenMediaSessionsAtModeBoundary,
} from '../runtime/media-session.js';
import { extractDomain } from '../infra/storage.js';
import { closeForbiddenPictureInPicture, isPictureInPictureDisallowed } from './pip-policy.js';
import { emitTrace } from './timing-trace.js';
import { logFallbackEventBestEffort } from '../infra/client-logs.js';

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj || {}, key);
}

function numericTabId(tabId) {
  const n = Number(tabId);
  return Number.isInteger(n) ? n : null;
}

const FORBIDDEN_PIP_CLEANUP_PENDING_MS = 5000;
const pendingForbiddenPiPCleanupByTab = new Map();
const recordFallbackLog = typeof logFallbackEventBestEffort === 'function'
  ? logFallbackEventBestEffort
  : () => {};

function markPendingForbiddenPiPCleanup(tabId, reason, atMs) {
  const normalizedTabId = numericTabId(tabId);
  if (normalizedTabId == null) return null;
  const entry = {
    tabId: normalizedTabId,
    reason: reason || 'pip_forbidden_cleanup',
    markedAt: atMs,
    expiresAt: atMs + FORBIDDEN_PIP_CLEANUP_PENDING_MS,
  };
  pendingForbiddenPiPCleanupByTab.set(normalizedTabId, entry);
  return entry;
}

function clearPendingForbiddenPiPCleanup(tabId) {
  const normalizedTabId = numericTabId(tabId);
  if (normalizedTabId != null) pendingForbiddenPiPCleanupByTab.delete(normalizedTabId);
}

function consumePendingForbiddenPiPCleanup(tabId, atMs) {
  const normalizedTabId = numericTabId(tabId);
  if (normalizedTabId == null) return null;
  const entry = pendingForbiddenPiPCleanupByTab.get(normalizedTabId);
  if (!entry) return null;
  if (Number(entry.expiresAt) < atMs) {
    pendingForbiddenPiPCleanupByTab.delete(normalizedTabId);
    return null;
  }
  pendingForbiddenPiPCleanupByTab.delete(normalizedTabId);
  return entry;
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

export async function queryTabMediaFact(tabId, overrides = {}) {
  const normalizedTabId = numericTabId(tabId);
  const stored = await getMediaFact(normalizedTabId ?? tabId);
  let tab = hasOwn(overrides, 'tabSnapshot') ? overrides.tabSnapshot : null;
  if (!tab && !hasOwn(overrides, 'tabSnapshot') && normalizedTabId != null && chrome.tabs?.get) {
    try {
      tab = await chrome.tabs.get(normalizedTabId);
    } catch (_) {
      tab = null;
    }
  }

  const windowId = Number.isInteger(overrides.windowId)
    ? overrides.windowId
    : (Number.isInteger(tab?.windowId) ? tab.windowId : (Number.isInteger(stored?.windowId) ? stored.windowId : null));
  const win = overrides.windowSnapshot || await getWindowSnapshot(windowId);
  const domain = overrides.mediaSourceDomain ||
    overrides.domain ||
    (tab?.url ? extractDomain(tab.url) : null) ||
    stored?.domain ||
    'unknown-page.chrome-local';
  const frameId = overrides.mediaFrameId ?? overrides.frameId ?? stored?.frameId ?? 'tab';
  const evidenceTier = overrides.evidenceTier === 'content' || overrides.evidenceTier === 'audible_fallback'
    ? overrides.evidenceTier
    : (stored?.evidenceTier === 'content' || stored?.evidenceTier === 'audible_fallback'
      ? stored.evidenceTier
      : (frameId === 'tab' ? 'audible_fallback' : 'content'));
  const contentEvidence = evidenceTier === 'content';
  const explicitAudible = hasOwn(overrides, 'isAudible')
    ? overrides.isAudible
    : (hasOwn(overrides, 'audible') ? overrides.audible : stored?.audible);
  const explicitPlaying = hasOwn(overrides, 'playing') ? overrides.playing : stored?.playing;
  const explicitPiP = hasOwn(overrides, 'isPiP') ? overrides.isPiP : stored?.isPiP;
  const audible = contentEvidence
    ? explicitAudible === true
    : (explicitAudible !== undefined ? explicitAudible === true : tab?.audible === true);
  const isPiP = contentEvidence && explicitPiP === true;
  const playing = contentEvidence
    ? (explicitPlaying === true || isPiP)
    : audible;
  const mediaKind = contentEvidence
    ? (overrides.mediaKind || stored?.mediaKind || (isPiP ? 'video' : null))
    : (audible ? 'audio' : null);
  const visibleMediaCount = contentEvidence
    ? (hasOwn(overrides, 'visibleMediaCount')
      ? (Number(overrides.visibleMediaCount) || 0)
      : (Number(stored?.visibleMediaCount) || 0))
    : 0;
  const documentVisible = contentEvidence
    ? (hasOwn(overrides, 'documentVisible')
      ? overrides.documentVisible === true
      : stored?.documentVisible === true)
    : false;

  return {
    tabId: normalizedTabId ?? tabId,
    frameId,
    documentId: overrides.mediaDocumentId ?? overrides.documentId ?? undefined,
    windowId,
    domain,
    playing,
    mediaKind,
    isPiP,
    audible,
    muted: overrides.isMuted === true || overrides.muted === true || tab?.mutedInfo?.muted === true || stored?.muted === true,
    visibleMediaCount,
    documentVisible,
    isActiveTab: typeof tab?.active === 'boolean'
      ? tab.active === true
      : (hasOwn(overrides, 'isActiveTab') && overrides.isActiveTab === true),
    isWindowFocused: typeof win?.focused === 'boolean'
      ? win.focused === true
      : (hasOwn(overrides, 'isWindowFocused') && overrides.isWindowFocused === true),
    windowState: win?.state || overrides.windowState || stored?.windowState || null,
    evidenceTier,
    source: overrides.mediaFactSource || overrides.source || stored?.source || 'chrome_tab_query',
    incognito: overrides.incognito === true || tab?.incognito === true || stored?.incognito === true,
    clearMediaFrames: overrides.clearMediaFrames === true,
    contextOnly: overrides.contextOnly === true,
    lastObservedAt: overrides.contextOnly === true
      ? (Number(stored?.lastObservedAt) || Date.now())
      : Date.now(),
  };
}

function isForegroundMediaClassification(classification) {
  return classification?.mediaClass === 'foregroundAudio' || classification?.mediaClass === 'foregroundVideo';
}

function cleanupSucceededForTab(cleanup, tabId) {
  const normalized = numericTabId(tabId);
  const tabResult = (cleanup?.tabResults || []).find((result) => numericTabId(result?.tabId) === normalized);
  return tabResult?.ok === true || tabResult?.closed === true || tabResult?.confirmedNoPiP === true;
}

async function emitPiPPolicyTrace(action, payload) {
  if (typeof emitTrace !== 'function') return;
  try {
    await emitTrace(action, {
      source: 'media-timing',
      reason: payload?.reason || 'pip_forbidden_cleanup',
      domain: payload?.domain || null,
      payload,
    });
  } catch {}
}

async function enforceForbiddenPiPForTab(tabId, reason = 'pip_forbidden_cleanup', atMs = Date.now(), domain = null, incognito = false) {
  const normalizedTabId = numericTabId(tabId);
  if (normalizedTabId == null) return { ok: false, skipped: 'invalid_tab_id' };
  const disallowed = typeof isPictureInPictureDisallowed === 'function'
    ? isPictureInPictureDisallowed()
    : true;
  if (!disallowed) return { ok: true, skipped: 'pip_allowed_by_policy' };

  markPendingForbiddenPiPCleanup(normalizedTabId, reason, atMs);
  const cleanup = typeof closeForbiddenPictureInPicture === 'function'
    ? await closeForbiddenPictureInPicture({ preferredTabId: normalizedTabId, reason })
    : { ok: false, attempted: false, handled: false, tabResults: [], reason };
  if (!cleanupSucceededForTab(cleanup, normalizedTabId)) {
    await emitPiPPolicyTrace('pip_forbidden_cleanup_failed', {
      reason,
      tabId: normalizedTabId,
      domain,
      cleanup,
    });
    recordFallbackLog({
      level: 'error',
      category: 'media',
      eventCode: 'pip_forbidden_cleanup_failed',
      module: 'core/media-timing',
      reason: 'pip_forbidden_cleanup_failed',
      message: 'PiP policy cleanup fallback failed; PiP session remains factual until confirmed closed',
      domain,
      incognito: incognito === true,
      details: { tabId: normalizedTabId, cleanup, incognito: incognito === true },
    });
    return { ok: false, cleanup, reason: 'pip_forbidden_cleanup_failed' };
  }

  const ledger = typeof closeForbiddenPiPSessionsForTab === 'function'
    ? await closeForbiddenPiPSessionsForTab(normalizedTabId, 'pip_forbidden_cleanup', { now: atMs })
    : { ok: false, reason: 'pip_ledger_cleanup_unavailable' };
  clearPendingForbiddenPiPCleanup(normalizedTabId);
  await emitPiPPolicyTrace('pip_forbidden_cleanup_applied', {
    reason,
    tabId: normalizedTabId,
    domain,
    cleanup,
    ledger,
  });
  return { ok: true, cleanup, ledger };
}

export async function enforceForbiddenPiPForOpenSessions(reason, atMs = Date.now()) {
  const sessions = await getMediaSessions();
  const pipSessions = Object.values(sessions || {})
    .filter((session) => session?.startTime != null && session.mediaClass === 'pip');
  const results = [];
  for (const session of pipSessions) {
    results.push(await enforceForbiddenPiPForTab(session.tabId, reason, atMs, session.domain, session.incognito === true));
  }
  return {
    ok: results.every((result) => result.ok !== false),
    attempted: results.length,
    results,
  };
}

function domainMismatchReason(domain) {
  return domain === 'unknown-page.chrome-local' || !domain ? 'unknown_domain' : 'observed_mismatch';
}

function buildTabSnapshotFact(tab, win, reason) {
  const domain = tab?.url ? (extractDomain(tab.url) || 'unknown-page.chrome-local') : 'unknown-page.chrome-local';
  return {
    tabId: numericTabId(tab?.id),
    windowId: numericTabId(tab?.windowId),
    domain,
    playing: tab?.audible === true,
    mediaKind: tab?.audible === true ? 'audio' : null,
    isPiP: false,
    audible: tab?.audible === true,
    muted: tab?.mutedInfo?.muted === true,
    isActiveTab: tab?.active === true,
    isWindowFocused: win?.focused === true,
    windowState: win?.state || null,
    evidenceTier: 'audible_fallback',
    source: reason || 'tab_query',
  };
}

export async function queryForegroundMediaForOpenSession(sessionLike = {}, reason = 'foreground_media_open_session_query') {
  const sessionTabId = numericTabId(sessionLike?.tabId);
  if (sessionLike?.state !== 'ACTIVE' || sessionTabId == null) {
    return { ok: false, reason: 'invalid_open_session' };
  }

  const sessionWindowId = numericTabId(sessionLike?.windowId);
  const sessionDomain = sessionLike?.domain || null;
  let tab = null;
  if (chrome.tabs?.get) {
    try {
      tab = await chrome.tabs.get(sessionTabId);
    } catch (_) {
      tab = null;
    }
  }

  if (!tab) return { ok: false, reason: 'tab_unavailable', source: 'tab_query' };
  const tabWindowId = numericTabId(tab.windowId);
  const win = await getWindowSnapshot(tabWindowId);
  const tabFact = buildTabSnapshotFact(tab, win, reason);
  if (sessionWindowId != null && tabWindowId != null && tabWindowId !== sessionWindowId) {
    return { ok: false, reason: 'window_mismatch', source: 'tab_query', fact: tabFact };
  }
  if (tab.active !== true) {
    return { ok: false, reason: 'not_active_tab', source: 'tab_query', fact: tabFact };
  }
  if (win.state === 'minimized') {
    return { ok: false, reason: 'window_minimized', source: 'tab_query', fact: tabFact };
  }
  if (sessionDomain && tabFact.domain !== sessionDomain) {
    return { ok: false, reason: domainMismatchReason(tabFact.domain), source: 'tab_query', fact: tabFact };
  }

  let storedContentFact = await getFreshContentMediaFact(sessionTabId, Date.now());
  let contentSource = 'content_media_fact';
  if (!storedContentFact || !isForegroundMediaClassification(classifyMediaFact({
    ...storedContentFact,
    isActiveTab: true,
    isWindowFocused: win.focused === true,
    windowState: win.state || storedContentFact.windowState || null,
  }))) {
    const snapshotResult = await requestContentMediaSnapshot(sessionTabId, reason);
    const snapshot = snapshotResult?.ok === true ? snapshotResult.snapshot : null;
    if (snapshot && isPositiveMediaSnapshot(snapshot)) {
      storedContentFact = await queryTabMediaFact(sessionTabId, {
        tabSnapshot: tab,
        windowSnapshot: win,
        mediaFrameId: 'foreground_probe',
        evidenceTier: 'content',
        playing: snapshot.playing === true || snapshot.isPiP === true,
        isPiP: snapshot.isPiP === true,
        mediaKind: snapshot.mediaKind || (snapshot.isPiP ? 'video' : null),
        audible: snapshot.audible === true,
        visibleMediaCount: Number(snapshot.visibleMediaCount) || 0,
        documentVisible: snapshot.documentVisible === true,
        mediaFactSource: reason || 'foreground_media_content_snapshot',
      });
      contentSource = 'content_media_snapshot';
    }
  }
  if (!storedContentFact) {
    return { ok: false, reason: 'no_fresh_content_media', source: contentSource, fact: tabFact };
  }
  const fact = {
    ...storedContentFact,
    windowId: tabWindowId,
    isActiveTab: true,
    isWindowFocused: win.focused === true,
    windowState: win.state || storedContentFact.windowState || null,
    evidenceTier: 'content',
  };
  const factTabId = numericTabId(fact?.tabId);
  if (factTabId !== sessionTabId) {
    return { ok: false, reason: 'tab_mismatch', source: contentSource, fact };
  }
  const factWindowId = numericTabId(fact?.windowId);
  if (sessionWindowId != null && factWindowId != null && factWindowId !== sessionWindowId) {
    return { ok: false, reason: 'window_mismatch', source: contentSource, fact };
  }
  const classification = classifyMediaFact(fact);
  if (sessionDomain && fact?.domain !== sessionDomain) {
    return {
      ok: false,
      reason: domainMismatchReason(fact?.domain),
      source: contentSource,
      fact,
      classification,
    };
  }
  if (!isForegroundMediaClassification(classification)) {
    return { ok: false, reason: 'no_foreground_media', source: contentSource, fact, classification };
  }
  return { ok: true, source: contentSource, fact, classification };
}

export async function queryKnownForegroundMediaFacts(requests = []) {
  const facts = [];
  const seen = new Set();
  for (const request of requests || []) {
    const tabId = numericTabId(request?.tabId ?? request);
    if (tabId == null || seen.has(tabId)) continue;
    seen.add(tabId);
    const fact = await queryTabMediaFact(tabId, {
      ...(request?.overrides || {}),
      mediaFactSource: request?.overrides?.mediaFactSource || 'foreground_media_tab_query',
    });
    const classification = classifyMediaFact(fact);
    if (isForegroundMediaClassification(classification)) {
      facts.push({ fact, classification });
    }
  }
  return facts;
}

export async function observeMediaFromSignal(rawEvent = {}) {
  const hasMediaFields = rawEvent.mediaSourceTabId != null ||
    hasOwn(rawEvent, 'playing') ||
    hasOwn(rawEvent, 'isAudible') ||
    hasOwn(rawEvent, 'isPiP') ||
    hasOwn(rawEvent, 'mediaKind');
  if (!hasMediaFields) return null;
  const sourceTabId = rawEvent.mediaSourceTabId ?? rawEvent.tabId;
  if (sourceTabId == null) return null;
  const fact = await queryTabMediaFact(sourceTabId, rawEvent);
  const atMs = Date.now();
  const classification = classifyMediaFact(fact);
  let pipPolicy = null;
  const isPiPFact = fact?.isPiP === true || classification?.mediaClass === 'pip';
  if (!isPiPFact) {
    const pendingCleanup = consumePendingForbiddenPiPCleanup(fact.tabId, atMs);
    if (pendingCleanup && typeof closeForbiddenPiPSessionsForTab === 'function') {
      const ledger = await closeForbiddenPiPSessionsForTab(fact.tabId, 'pip_forbidden_cleanup', { now: atMs });
      pipPolicy = {
        ok: true,
        reason: 'pip_forbidden_cleanup_confirmed_by_media_fact',
        pendingCleanup,
        ledger,
      };
    }
  }
  const result = await applyMediaFacts(fact, rawEvent._reason || 'media_fact', atMs);
  if (isPiPFact) {
    pipPolicy = await enforceForbiddenPiPForTab(fact.tabId, rawEvent._reason || 'media_fact', atMs, fact.domain, fact.incognito === true);
  }
  return {
    fact,
    classification,
    result,
    pipPolicy,
  };
}

export function isMediaOnlyTimingSignal(rawEvent = {}) {
  const reason = rawEvent?._reason || null;
  if (reason === 'tabAudible' || reason === 'mediaState') return true;
  if (rawEvent?.mediaFactSource) return true;
  return rawEvent.mediaSourceTabId != null &&
    rawEvent.domain == null &&
    !hasOwn(rawEvent, 'url');
}

async function hasKnownMediaForTab(tabId) {
  const normalized = numericTabId(tabId);
  if (normalized == null) return false;
  const fact = await getMediaFact(normalized);
  if (fact && (fact.playing || fact.audible || fact.isPiP)) return true;
  const sessions = await getMediaSessions();
  return Object.values(sessions || {}).some((session) =>
    numericTabId(session?.tabId) === normalized && session?.startTime != null
  );
}

export async function refreshKnownMediaTab(tabId, reason = 'media_reclassify', overrides = {}) {
  const normalized = numericTabId(tabId);
  if (normalized == null) return { ok: false, reason: 'invalid_tab_id' };
  if (!(await hasKnownMediaForTab(normalized))) {
    return { ok: true, skipped: 'unknown_media_tab', tabId: normalized };
  }
  const fact = await queryTabMediaFact(normalized, {
    ...overrides,
    contextOnly: true,
    mediaFactSource: overrides.mediaFactSource || reason,
  });
  const result = await applyMediaFacts(fact, reason, Date.now());
  return {
    ok: true,
    tabId: normalized,
    fact,
    classification: classifyMediaFact(fact),
    result,
  };
}

export async function reclassifyKnownMediaTabs(tabIds = [], reason = 'media_reclassify') {
  const ids = [...new Set((tabIds || []).map(numericTabId).filter((tabId) => tabId != null))];
  const results = [];
  for (const tabId of ids) {
    results.push(await refreshKnownMediaTab(tabId, reason));
  }
  return { ok: true, reason, results };
}

export async function handleMediaTabActivated(previousTabId, nextTabId) {
  return reclassifyKnownMediaTabs([previousTabId, nextTabId], 'tabActivated_reclassify');
}

export async function handleMediaTabReplaced(addedTabId, removedTabId) {
  const removedKnown = await hasKnownMediaForTab(removedTabId);
  if (!removedKnown) {
    return { ok: true, skipped: 'unknown_replaced_media_tab', addedTabId, removedTabId };
  }
  const close = await closeMediaForTab(removedTabId, 'tab_replaced');
  const fact = await queryTabMediaFact(addedTabId, { mediaFactSource: 'tab_replaced_reopen' });
  const reopen = await applyMediaFacts(fact, 'tab_replaced_reopen', Date.now());
  return { ok: true, addedTabId, removedTabId, close, reopen };
}

// 窗口最小化不一定触发 bounds 或 focus。只核对已有活动标签的媒体段，
// 不能依赖可能早已结束的网页 ACTIVE，也不把查询当成新的播放心跳。
export async function checkOpenMediaWindows() {
  const sessions = Object.values(await getMediaSessions()).filter(session =>
    session?.startTime && session.mediaClass !== 'pip' && Number.isInteger(session.windowId)
  );
  if (!sessions.length || !chrome.tabs?.get) return;
  const facts = await getMediaFacts();
  const windows = new Map();
  for (const session of sessions) {
    const { tabId, windowId } = session;
    const fact = facts[tabId];
    if (!fact?.isActiveTab || fact.windowId !== windowId) continue;
    if (!windows.has(windowId)) windows.set(windowId, await getWindowSnapshot(windowId));
    const win = windows.get(windowId);
    if (!win.state || (win.state === 'minimized') === (fact.windowState === 'minimized')) continue;
    const tab = await chrome.tabs.get(Number(tabId)).catch(() => null);
    if (!tab?.active || tab.windowId !== windowId) continue;
    if (fact.evidenceTier === 'audible_fallback' && !tab.audible) continue;
    await applyMediaFacts({
      tabId, windowId, windowState: win.state, isActiveTab: true,
      isWindowFocused: win.focused, contextOnly: true,
    }, 'media_window_check', Date.now(), session);
  }
}

export async function handleMediaWindowStateChanged(windowId, windowState = null) {
  if (!Number.isInteger(windowId) || !chrome.tabs?.query) {
    return { ok: false, reason: 'invalid_window_id' };
  }
  const tabs = await chrome.tabs.query({ active: true, windowId });
  const tab = tabs && tabs[0];
  if (!tab?.id) return { ok: true, skipped: 'no_active_tab', windowId };
  return refreshKnownMediaTab(tab.id, 'window_state_reclassify', {
    windowId,
    windowState,
    isActiveTab: true,
    isAudible: tab.audible === true,
    domain: tab.url ? extractDomain(tab.url) : undefined,
  });
}

export async function handleMediaWindowFocusChanged() {
  const sessions = await getMediaSessions();
  const tabIds = Object.values(sessions || {})
    .map((session) => numericTabId(session?.tabId))
    .filter((tabId) => tabId != null);
  return reclassifyKnownMediaTabs(tabIds, 'window_focus_reclassify');
}

export async function closeMediaForTabLifecycle(tabId, reason) {
  return closeMediaForTab(tabId, reason);
}

async function queryTabsSafe(queryInfo, reason) {
  if (!chrome.tabs?.query) return { ok: false, reason: 'tabs_query_unavailable', tabs: [] };
  try {
    const tabs = await chrome.tabs.query(queryInfo);
    return { ok: true, reason, tabs: Array.isArray(tabs) ? tabs : [] };
  } catch (err) {
    return { ok: false, reason: `${reason}_failed`, error: err?.message || String(err), tabs: [] };
  }
}

async function getTabSafe(tabId, reason) {
  const normalized = numericTabId(tabId);
  if (normalized == null) return { ok: false, reason: 'invalid_tab_id', tab: null };
  if (!chrome.tabs?.get) return { ok: false, reason: 'tabs_get_unavailable', tab: null };
  try {
    const tab = await chrome.tabs.get(normalized);
    return { ok: !!tab?.id, reason, tab: tab || null };
  } catch (err) {
    return { ok: false, reason: `${reason}_failed`, error: err?.message || String(err), tab: null };
  }
}

function isPositiveMediaSnapshot(snapshot) {
  return snapshot?.playing === true || snapshot?.isPiP === true || snapshot?.audible === true;
}

function isHttpTab(tab) {
  if (!tab?.url) return false;
  try {
    const parsed = new URL(tab.url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

function normalizedMediaSnapshot(snapshot = {}) {
  return {
    playing: snapshot.playing === true,
    isPiP: snapshot.isPiP === true,
    mediaKind: snapshot.mediaKind || snapshot.kind || null,
    audible: snapshot.audible === true,
    visibleMediaCount: Number(snapshot.visibleMediaCount) || 0,
    documentVisible: snapshot.documentVisible === true || snapshot.visible === true,
  };
}

async function listContentFrameIds(tabId) {
  const frameIds = new Set([0]);
  if (!chrome.webNavigation?.getAllFrames) return [...frameIds];
  try {
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    for (const frame of frames || []) {
      if (Number.isInteger(frame?.frameId)) frameIds.add(frame.frameId);
    }
  } catch {}
  return [...frameIds].sort((a, b) => a - b);
}

function aggregateContentMediaSnapshots(snapshots = []) {
  const normalized = snapshots.map((entry) => normalizedMediaSnapshot(entry));
  const active = normalized.filter((snapshot) => isPositiveMediaSnapshot(snapshot));
  const hasPiP = active.some((snapshot) => snapshot.isPiP === true);
  const hasVideo = active.some((snapshot) =>
    snapshot.mediaKind === 'video' && (snapshot.playing === true || snapshot.isPiP === true)
  );
  const hasAudio = active.some((snapshot) => snapshot.mediaKind === 'audio' && snapshot.playing === true);
  return {
    playing: active.some((snapshot) => snapshot.playing === true) || hasPiP,
    isPiP: hasPiP,
    mediaKind: hasVideo || hasPiP ? 'video' : (hasAudio ? 'audio' : null),
    audible: active.some((snapshot) => snapshot.audible === true),
    visibleMediaCount: active.reduce((sum, snapshot) => sum + (Number(snapshot.visibleMediaCount) || 0), 0),
    documentVisible: active.some((snapshot) => snapshot.documentVisible === true),
  };
}

async function requestContentMediaSnapshot(tabId, reason) {
  const normalized = numericTabId(tabId);
  if (normalized == null) return { ok: false, reason: 'invalid_tab_id' };
  if (!chrome.tabs?.sendMessage) return { ok: false, reason: 'content_snapshot_unavailable' };
  const frameIds = await listContentFrameIds(normalized);
  const responses = [];
  const failures = [];
  for (const frameId of frameIds) {
    try {
      const response = await chrome.tabs.sendMessage(normalized, {
        type: 'GET_MEDIA_SNAPSHOT',
        source: reason,
      }, { frameId });
      if (response?.ok === true) {
        responses.push({ ...normalizedMediaSnapshot(response), frameId });
      } else {
        failures.push({ frameId, reason: response?.reason || 'content_snapshot_failed' });
      }
    } catch (err) {
      failures.push({ frameId, reason: 'content_snapshot_missing_listener', error: err?.message || String(err) });
    }
  }
  if (responses.length === 0) {
    return {
      ok: false,
      reason: failures[0]?.reason || 'content_snapshot_missing_listener',
      error: failures[0]?.error || null,
      frameCount: frameIds.length,
      failures: failures.length,
    };
  }
  return {
    ok: true,
    snapshot: aggregateContentMediaSnapshots(responses),
    frames: responses,
    frameCount: frameIds.length,
    responses: responses.length,
    failures: failures.length,
  };
}

function addMediaCandidate(candidates, candidate) {
  const tabId = numericTabId(candidate?.tabId ?? candidate?.tab?.id);
  if (tabId == null) return;
  const existing = candidates.get(tabId);
  candidates.set(tabId, {
    ...(existing || {}),
    ...candidate,
    tabId,
    sources: [...new Set([...(existing?.sources || []), ...(candidate?.sources || [candidate?.source]).filter(Boolean)])],
  });
}

async function discoverCheckpointMediaFacts(now = Date.now()) {
  const candidates = new Map();
  const activeResult = await queryTabsSafe({ active: true, lastFocusedWindow: true }, 'active_tab_query');
  const activeTab = activeResult.tabs[0] || null;
  if (activeTab?.id) {
    addMediaCandidate(candidates, {
      tabId: activeTab.id,
      tab: activeTab,
      source: 'checkpoint_active_tab',
      requestSnapshot: isHttpTab(activeTab),
    });
  }

  const audibleResult = await queryTabsSafe({ audible: true }, 'audible_tabs_query');
  for (const tab of audibleResult.tabs) {
    if (!tab?.id) continue;
    addMediaCandidate(candidates, {
      tabId: tab.id,
      tab,
      source: 'checkpoint_audible_tab',
      audible: true,
      requestSnapshot: isHttpTab(tab),
    });
  }

  let knownSessions = {};
  try {
    knownSessions = await getMediaSessions();
  } catch (err) {
    recordFallbackLog({
      level: 'warning',
      category: 'media',
      eventCode: 'media_checkpoint_session_scan_failed',
      module: 'core/media-timing',
      reason: 'media_session_scan_failed',
      message: err?.message || 'Media checkpoint could not scan known media sessions',
      details: { error: err?.message || String(err) },
    });
    knownSessions = {};
  }
  for (const session of Object.values(knownSessions || {})) {
    const tabId = numericTabId(session?.tabId);
    if (tabId == null || !session?.startTime) continue;
    const candidate = candidates.get(tabId);
    if (candidate?.tab) {
      addMediaCandidate(candidates, {
        tabId,
        source: 'checkpoint_known_media_session',
        session,
        requestSnapshot: isHttpTab(candidate.tab),
      });
      continue;
    }
    const tabResult = await getTabSafe(tabId, 'known_media_tab_get');
    addMediaCandidate(candidates, {
      tabId,
      tab: tabResult.tab,
      source: 'checkpoint_known_media_session',
      session,
      requestSnapshot: isHttpTab(tabResult.tab),
      tabError: tabResult.ok ? null : (tabResult.error || tabResult.reason),
    });
  }

  const summary = {
    ok: true,
    reason: 'media_checkpoint_discovery',
    candidates: candidates.size,
    snapshotsRequested: 0,
    snapshotFailures: 0,
    factsObserved: 0,
    factsApplied: 0,
    sessionsOpened: 0,
    warnings: [],
  };

  for (const candidate of candidates.values()) {
    const tab = candidate.tab || null;
    let snapshotResult = null;
    if (candidate.requestSnapshot) {
      summary.snapshotsRequested++;
      snapshotResult = await requestContentMediaSnapshot(candidate.tabId, 'media_checkpoint_discovery');
      if (snapshotResult.ok !== true) {
        summary.snapshotFailures++;
        const warning = {
          tabId: candidate.tabId,
          reason: snapshotResult.reason,
          source: candidate.sources?.join('+') || candidate.source || null,
        };
        summary.warnings.push(warning);
        recordFallbackLog({
          level: 'warning',
          category: 'media',
          eventCode: 'media_checkpoint_content_snapshot_unavailable',
          module: 'core/media-timing',
          reason: snapshotResult.reason || 'content_snapshot_unavailable',
          message: 'Media checkpoint could not read content media snapshot',
          domain: tab?.url ? extractDomain(tab.url) : candidate.session?.domain || null,
          incognito: tab?.incognito === true || candidate.session?.incognito === true,
          details: {
            tabId: candidate.tabId,
            windowId: tab?.windowId ?? candidate.session?.windowId ?? null,
            source: warning.source,
            error: snapshotResult.error || null,
            incognito: tab?.incognito === true || candidate.session?.incognito === true,
          },
        });
      }
    }

    const snapshot = snapshotResult?.ok === true ? snapshotResult.snapshot : null;
    const hasAudibleEvidence = candidate.audible === true || tab?.audible === true;
    const hasSnapshotEvidence = isPositiveMediaSnapshot(snapshot);
    if (!hasAudibleEvidence && !hasSnapshotEvidence) continue;

    const fact = await queryTabMediaFact(candidate.tabId, {
      tabSnapshot: tab,
      isAudible: hasAudibleEvidence,
      mediaFrameId: 'tab',
      evidenceTier: 'audible_fallback',
      mediaFactSource: candidate.sources?.join('+') || candidate.source || 'media_checkpoint_discovery',
    });
    // 合并快照供网页查询。媒体账按真实帧补证，一次提交，避免产生独立的播放源。
    const evidence = hasSnapshotEvidence
      ? snapshotResult.frames.filter(isPositiveMediaSnapshot).map(frame => ({
        ...fact,
        ...frame,
        evidenceTier: 'content',
        playing: frame.playing || frame.isPiP,
        mediaKind: frame.mediaKind || (frame.isPiP ? 'video' : null),
      }))
      : [fact];
    summary.factsObserved++;
    const applied = await applyMediaFacts(evidence.length === 1 ? evidence[0] : evidence, 'media_checkpoint_discovery', now);
    if (applied?.skipped) continue;
    summary.factsApplied++;
    if (applied?.opened === true || applied?.sessionOpened === true || applied?.created === true) {
      summary.sessionsOpened++;
    }
  }

  return summary;
}

export async function runMediaCheckpoint(now = Date.now()) {
  const discovery = await discoverCheckpointMediaFacts(now);
  const pipPolicy = await enforceForbiddenPiPForOpenSessions('media_checkpoint_pip_policy', now);
  const checkpoint = await runMediaPeriodicCheckpoint(now);
  return {
    ...checkpoint,
    discovery,
    pipPolicy,
  };
}

export async function processMediaModeBoundary(intent = {}) {
  const boundary = Number(intent.boundaryAtMs ?? intent.effectiveAtMs ?? intent.atMs);
  const pipPolicy = await enforceForbiddenPiPForOpenSessions(
    intent.reason || 'mode_boundary_pip_policy',
    Number.isFinite(boundary) ? boundary : Date.now()
  );
  const split = await splitOpenMediaSessionsAtModeBoundary(intent);
  return {
    ...split,
    pipPolicy,
  };
}
