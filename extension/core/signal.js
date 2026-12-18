// core/signal.js — Chrome API 输入层 + micro-batching 事件合并
import { domainForUrl } from './domain-semantics.js';

const BATCH_WINDOW = 80; // 80ms 覆盖 Chrome 事件簇
const IDLE_DETECTION_SECONDS = 90;

/**
 * 初始化信号监听
 * @param {(rawEvent: Object) => void} onContextChange
 */
export function initSignal(onContextChange) {
  let pending = {};
  let batchTimer = null;
  let focusRevision = 0;

  try {
    chrome.idle?.setDetectionInterval?.(IDLE_DETECTION_SECONDS);
  } catch (err) {
    console.warn('[Signal] failed to set idle detection interval:', err?.message || err);
  }

  function emitMerged() {
    if (batchTimer) {
      clearTimeout(batchTimer);
      batchTimer = null;
    }
    if (Object.keys(pending).length > 0) {
      onContextChange({ ...pending });
    }
    pending = {};
  }

  function scheduleMerge() {
    if (!batchTimer) {
      batchTimer = setTimeout(emitMerged, BATCH_WINDOW);
    }
  }

  function isMediaOnlyRawEvent(event = {}) {
    const reason = event?._reason || null;
    if (reason === 'tabAudible' || reason === 'mediaState') return true;
    if (event?.mediaFactSource && reason !== 'tabUpdated') return true;
    return event?.mediaSourceTabId != null &&
      event?.domain == null &&
      !Object.prototype.hasOwnProperty.call(event || {}, 'url') &&
      reason !== 'tabUpdated';
  }

  /**
   * 字段优先级合并：incoming 的 null/undefined 不覆盖 pending 的值
   */
  function mergeEvent(pending, incoming) {
    return {
      tabId: incoming.tabId ?? pending.tabId,
      windowId: incoming.windowId ?? pending.windowId,
      url: incoming.url ?? pending.url,
      domain: incoming.domain ?? pending.domain,
      isFocused: incoming.isFocused ?? pending.isFocused,
      idleState: incoming.idleState ?? pending.idleState,
      isIdle: incoming.isIdle ?? pending.isIdle,
      isAudible: incoming.isAudible ?? pending.isAudible,
      playing: incoming.playing ?? pending.playing,
      mediaKind: incoming.mediaKind === 'video' || pending.mediaKind === 'video'
        ? 'video'
        : (incoming.mediaKind ?? pending.mediaKind),
      mediaSourceTabId: incoming.mediaSourceTabId ?? pending.mediaSourceTabId,
      mediaFrameId: incoming.mediaFrameId ?? pending.mediaFrameId,
      mediaDocumentId: incoming.mediaDocumentId ?? pending.mediaDocumentId,
      mediaSourceDomain: incoming.mediaSourceDomain ?? pending.mediaSourceDomain,
      isMuted: incoming.isMuted ?? pending.isMuted,
      isPiP: incoming.isPiP ?? pending.isPiP,
      isActiveTab: incoming.isActiveTab ?? pending.isActiveTab,
      isWindowFocused: incoming.isWindowFocused ?? pending.isWindowFocused,
      windowState: incoming.windowState ?? pending.windowState,
      evidenceTier: incoming.evidenceTier ?? pending.evidenceTier,
      documentVisible: incoming.documentVisible ?? pending.documentVisible,
      mediaFactSource: incoming.mediaFactSource ?? pending.mediaFactSource,
      clearMediaFrames: incoming.clearMediaFrames ?? pending.clearMediaFrames,
      replacedTabId: incoming.replacedTabId ?? pending.replacedTabId,
      incognito: incoming.incognito ?? pending.incognito,
      error: incoming.error ?? pending.error,
      _reason: incoming._reason ?? pending._reason ?? 'unknown',
      timestamp: Date.now(),
    };
  }

  function onEvent(rawEvent) {
    if (isMediaOnlyRawEvent(rawEvent)) {
      if (Object.keys(pending).length > 0) emitMerged();
      onContextChange({ ...rawEvent, timestamp: Date.now() });
      return;
    }
    if (Object.keys(pending).length > 0 && isMediaOnlyRawEvent(pending) !== isMediaOnlyRawEvent(rawEvent)) {
      emitMerged();
    }
    pending = mergeEvent(pending, rawEvent);
    scheduleMerge();
  }

  async function getWindowFocusState(windowId) {
    if (!windowId || windowId === chrome.windows.WINDOW_ID_NONE) return { isFocused: false };
    try {
      const win = await chrome.windows.get(windowId);
      return { isFocused: win?.focused === true && win?.state !== 'minimized', windowState: win?.state || null };
    } catch (err) {
      return { isFocused: false, error: err?.message || String(err) };
    }
  }

  async function emitFocusedWindowSignal(windowId, reason, revision) {
    let tab;
    let error;
    try {
      [tab] = await chrome.tabs.query({ active: true, windowId });
    } catch (err) {
      error = err?.message || String(err);
    }
    const focus = await getWindowFocusState(windowId);
    // tabs.query 返回时可能已切换或最小化，旧回调不能盖掉失焦。
    if (revision !== focusRevision) return;
    const url = tab?.url || null;
    onEvent({
      windowId, ...focus,
      isFocused: focus.isFocused === true && !!tab?.id,
      tabId: tab?.id ?? null,
      url,
      domain: url ? extractDomain(url) : null,
      incognito: tab?.incognito === true,
      error: error || focus.error,
      _reason: reason,
    });
  }

  // ── Chrome 事件监听 ─────────────────────────────────────────────

  // 标签页激活
  chrome.tabs.onActivated.addListener(async (activeInfo) => {
    const revision = focusRevision;
    // 主动查询 tab URL（onActivated 不提供 URL，onUpdated 对已加载标签不触发）
    try {
      const tab = await chrome.tabs.get(activeInfo.tabId);
      if (tab.active === false) return;
      const url = tab.url || null;
      const domain = url ? extractDomain(url) : null;
      const focus = await getWindowFocusState(activeInfo.windowId);
      if (revision !== focusRevision) return;
      onEvent({
        tabId: activeInfo.tabId,
        windowId: activeInfo.windowId,
        url,
        domain,
        incognito: tab?.incognito === true,
        ...focus,
        _reason: 'tabActivated',
      });
    } catch (err) {
      if (revision !== focusRevision) return;
      onEvent({
        tabId: activeInfo.tabId,
        windowId: activeInfo.windowId,
        isFocused: false,
        error: err?.message || String(err),
        _reason: 'tabActivated',
      });
    }
  });

  // 标签页更新（获取域名）
  chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
    const hasForegroundNavigation =
      Object.prototype.hasOwnProperty.call(changeInfo, 'url') ||
      changeInfo.status === 'loading' ||
      changeInfo.status === 'complete';
    if (hasForegroundNavigation && tab.active && tab.url) {
      const windowId = tab.windowId ?? null;
      const domain = extractDomain(tab.url);
      if (domain) {
        const revision = focusRevision;
        const focus = await getWindowFocusState(windowId);
        const navigationClearsMedia = changeInfo.url || changeInfo.status === 'loading';
        if (revision === focusRevision) onEvent({
          tabId,
          windowId,
          url: tab.url,
          domain,
          incognito: tab?.incognito === true,
          ...(navigationClearsMedia ? { playing: false, isAudible: false, mediaSourceTabId: tabId, mediaSourceDomain: null, isPiP: false, clearMediaFrames: true } : {}),
          ...focus,
          _reason: 'tabUpdated',
        });
      }
    }

    const hasAudibleFact =
      Object.prototype.hasOwnProperty.call(changeInfo, 'audible') ||
      Object.prototype.hasOwnProperty.call(tab || {}, 'audible');
    if (hasAudibleFact) {
      const windowId = tab?.windowId ?? null;
      const url = tab?.url || null;
      const domain = url ? extractDomain(url) : null;
      const focus = await getWindowFocusState(windowId);
      onEvent({
        windowId,
        playing: tab?.audible === true,
        isAudible: tab?.audible === true,
        mediaKind: tab?.audible ? 'audio' : null,
        mediaSourceTabId: tabId,
        mediaFrameId: 'tab',
        mediaSourceDomain: domain,
        incognito: tab?.incognito === true,
        isMuted: tab?.mutedInfo?.muted === true,
        isActiveTab: tab?.active === true,
        isWindowFocused: focus.isFocused === true,
        windowState: focus.windowState ?? null,
        evidenceTier: 'audible_fallback',
        mediaFactSource: 'tabs_api_audible',
        _reason: 'tabAudible',
      });
    }
  });

  // 主 frame 导航提交是网页 URL 事实；只对当前 active tab 进入前台计时链路。
  chrome.webNavigation?.onCommitted?.addListener?.(async (details) => {
    if (!details || details.frameId !== 0 || details.tabId == null) return;
    const revision = focusRevision;
    try {
      const tab = await chrome.tabs.get(details.tabId);
      if (!tab?.active) return;
      const url = details.url || tab.url || null;
      if (!isHttpUrl(url)) return;
      const domain = url ? extractDomain(url) : null;
      if (!domain) return;
      const windowId = tab.windowId ?? null;
      const focus = await getWindowFocusState(windowId);
      if (revision !== focusRevision) return;
      onEvent({
        tabId: details.tabId,
        windowId,
        url,
        domain,
        incognito: tab?.incognito === true,
        ...focus,
        _reason: 'webNavigationCommitted',
      });
    } catch (err) {
      if (revision !== focusRevision) return;
      onEvent({
        tabId: details.tabId,
        isFocused: false,
        error: err?.message || String(err),
        _reason: 'webNavigationCommitted',
      });
    }
  });

  // 标签页替换（prerender / instant / discard restore 可能让可见 tab 换 tabId）
  chrome.tabs.onReplaced?.addListener?.(async (addedTabId, removedTabId) => {
    const revision = focusRevision;
    try {
      const tab = await chrome.tabs.get(addedTabId);
      if (!tab?.active) return;
      const windowId = tab.windowId ?? null;
      const url = tab.url || null;
      const domain = url ? extractDomain(url) : null;
      const focus = await getWindowFocusState(windowId);
      if (revision !== focusRevision) return;
      onEvent({
        tabId: addedTabId,
        replacedTabId: removedTabId ?? null,
        windowId,
        url,
        domain,
        incognito: tab?.incognito === true,
        ...focus,
        _reason: 'tabReplaced',
      });
    } catch (err) {
      if (revision !== focusRevision) return;
      onEvent({
        tabId: addedTabId,
        replacedTabId: removedTabId ?? null,
        isFocused: false,
        error: err?.message || String(err),
        _reason: 'tabReplaced',
      });
    }
  });

  // 窗口焦点变化
  chrome.windows.onFocusChanged.addListener(async (windowId) => {
    const revision = ++focusRevision;
    if (windowId === chrome.windows.WINDOW_ID_NONE) {
      onEvent({ isFocused: false, _reason: 'windowFocusLost' });
    } else {
      await emitFocusedWindowSignal(windowId, 'windowFocusChanged', revision);
    }
  });

  // 空闲状态变化
  chrome.idle.onStateChanged.addListener((state) => {
    onEvent({ idleState: state, isIdle: state !== 'active', _reason: 'idleStateChanged' });
  });

  // 媒体状态（从 content.js 或 tabs API 转发）
  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (msg.type === 'MEDIA_STATE' && sender.tab) {
      (async () => {
        const sourceUrl = sender.url || sender.documentUrl || sender.tab.url || null;
        const domain = sourceUrl ? domainForUrl(sourceUrl) : null;
        const focus = await getWindowFocusState(sender.tab.windowId);
        onEvent({
          windowId: sender.tab.windowId ?? null,
          playing: msg.playing === true,
          isAudible: msg.audible === true,
          isPiP: msg.isPiP === true,
          mediaKind: msg.mediaKind || null,
          visibleMediaCount: Number(msg.visibleMediaCount) || 0,
          documentVisible: msg.documentVisible === true,
          mediaSourceTabId: sender.tab.id,
          mediaFrameId: Number.isInteger(sender.frameId) ? sender.frameId : 0,
          mediaDocumentId: typeof sender.documentId === 'string' ? sender.documentId : null,
          mediaSourceDomain: domain,
          incognito: sender.tab?.incognito === true,
          isMuted: sender.tab.mutedInfo?.muted === true,
          isActiveTab: sender.tab.active === true,
          isWindowFocused: focus.isFocused === true,
          windowState: focus.windowState ?? null,
          evidenceTier: 'content',
          mediaFactSource: msg.source || 'content_media_state',
          _reason: 'mediaState',
        });
      })();
    }
  });

  // 标签页关闭时清理
  chrome.tabs.onRemoved.addListener(async () => {
    const revision = focusRevision;
    try {
      const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      const tab = tabs && tabs[0];
      if (revision !== focusRevision) return;
      if (!tab?.id) {
        onEvent({ tabId: null, windowId: null, url: null, domain: null, isFocused: false, _reason: 'tabClosedNoActiveTab' });
        return;
      }
      const focus = await getWindowFocusState(tab.windowId);
      if (revision !== focusRevision) return;
      const url = tab.url || null;
      onEvent({
        tabId: tab.id,
        windowId: tab.windowId ?? null,
        url,
        domain: url ? extractDomain(url) : null,
        incognito: tab?.incognito === true,
        ...focus,
        _reason: 'tabClosedSuccessor',
      });
    } catch (err) {
      if (revision !== focusRevision) return;
      onEvent({ tabId: null, windowId: null, url: null, domain: null, isFocused: false, error: err?.message || String(err), _reason: 'tabClosedNoActiveTab' });
    }
  });
}

/**
 * 从 URL 提取域名
 * @param {string} url
 * @returns {string|null}
 */
function extractDomain(url) {
  return domainForUrl(url);
}

function isHttpUrl(url) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch (_) {
    return false;
  }
}
