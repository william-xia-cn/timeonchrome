const UNKNOWN = Object.freeze({
  state: 'unknown',
  label: '暂时无法确认能否休息',
  detail: ''
});
const VALID_STATES = new Set(['open', 'closed', 'exhausted', 'unknown']);
const READ_TIMEOUT_MS = 2500;
const RECHECK_MS = 4000;

export function normalizeRestStatus(value) {
  if (!VALID_STATES.has(value?.state) ||
      typeof value.label !== 'string' || !value.label.trim() ||
      typeof value.detail !== 'string') {
    return UNKNOWN;
  }
  return { state: value.state, label: value.label.trim(), detail: value.detail.trim() };
}

export function createRestStatusReader(sendMessage, render) {
  let latestRequest = 0;
  return async function refresh() {
    const requestId = ++latestRequest;
    let timeout;
    let status = UNKNOWN;
    try {
      const deadline = new Promise(resolve => {
        timeout = setTimeout(() => resolve(UNKNOWN), READ_TIMEOUT_MS);
      });
      const reply = await Promise.race([sendMessage({ type: 'GET_POPUP_REST_STATUS' }), deadline]);
      status = normalizeRestStatus(reply);
    } catch {
      // The popup may outlive the message connection.
    } finally {
      clearTimeout(timeout);
    }
    if (requestId === latestRequest) render(status);
  };
}

export function nextRestStatusCheckDelay(nowMs) {
  return Math.min(RECHECK_MS, 60000 - nowMs % 60000);
}

if (typeof document !== 'undefined') {
  const root = document.documentElement;
  const label = document.getElementById('popup-rest-label');
  const detail = document.getElementById('popup-rest-detail');
  const refresh = createRestStatusReader(
    message => chrome.runtime.sendMessage(message),
    status => {
      root.dataset.restState = status.state;
      if (label.textContent !== status.label) label.textContent = status.label;
      if (detail.textContent !== status.detail) detail.textContent = status.detail;
    }
  );

  let timer;
  function checkWhileVisible() {
    clearTimeout(timer);
    if (document.hidden) return;
    void refresh();
    timer = setTimeout(checkWhileVisible, nextRestStatusCheckDelay(Date.now()));
  }

  document.addEventListener('visibilitychange', checkWhileVisible);
  window.addEventListener('focus', checkWhileVisible);
  checkWhileVisible();
}
