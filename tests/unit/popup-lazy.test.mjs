import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../../extension/popup/popup.js', import.meta.url), 'utf8');
const summaryMessage = 'GET_SUSPECT_SEGMENT_SUMMARY';

function createPopup({ snapshot, snapshotError = false, storage = {}, summary = { ok: true, markedCount: 2 } } = {}) {
  const document = new EventTarget();
  const classic = new EventTarget();
  Object.assign(classic, { hidden: true, open: false });
  const row = { style: { display: 'none' } };
  const value = { textContent: '' };
  document.getElementById = (id) => ({
    'classic-controls': classic,
    'suspect-segments-row': row,
    'suspect-segments-value': value,
  }[id] ?? { style: {} });

  const messages = [];
  let reads = 0;
  const chrome = {
    runtime: {
      onMessage: { addListener() {} },
      sendMessage(message, callback) {
        messages.push(message.type);
        if (message.type === summaryMessage) {
          callback(summary);
          return;
        }
        assert.equal(message.type, 'GET_POPUP_LOCAL_SNAPSHOT');
        assert.equal(message.siteOnly, messages.filter(m=>m===message.type).length===1);
        if (snapshotError) this.lastError = { message: 'background unavailable' };
        callback(snapshot);
        delete this.lastError;
      },
    },
    tabs: { query: async () => [{ id: 4, windowId: 1, url: 'https://study.example/page' }] },
    storage: { local: { get(_keys, callback) { reads++; callback(storage); } } },
  };
  const renders = [];
  const context = vm.createContext({ document, chrome, URL, setTimeout, clearTimeout, renders });
  vm.runInContext(source, context);
  vm.runInContext(`
    bindPopupEvents = () => {};
    renderModeButtons = () => renders.push('mode');
    renderRuntimeStatus = () => renders.push('runtime');
    showStudyRequestEntry = () => renders.push('request');
    hydrateSiteRequestInputFromSnapshot = () => renders.push('hydrate');
    renderCloudBindingNotice = () => {};
    renderPopupLoadError = (error) => renders.push(error.message);
  `, context);
  return {
    document, classic, row, value, messages, renders, context,
    storageReads: () => reads,
    getSnapshot: () => vm.runInContext('lastPopupSnapshot', context),
  };
}

test('正常快照只渲染一次，关闭旧视图时不读备用配置或扫描异常分段', async () => {
  const request = {
    status: 'pending', requestedClassification: 'study', requestedNormalizedValue: 'study.example',
  };
  const popup = createPopup({ snapshot: {
    config: { studyList: ['study.example'], siteClassificationRequestsV1: [request] },
  } });
  popup.document.dispatchEvent(new Event('DOMContentLoaded'));
  popup.classic.hidden = false;
  popup.classic.dispatchEvent(new Event('toggle'));
  await setImmediate();
  assert.deepEqual(popup.messages, ['GET_POPUP_LOCAL_SNAPSHOT']);
  assert.equal(popup.storageReads(), 0);
  assert.deepEqual(popup.renders, ['mode', 'runtime', 'request', 'hydrate']);
  assert.equal(popup.getSnapshot().url, 'https://study.example/page');
  assert.equal(vm.runInContext("requestedScopes.has('study.example')", popup.context), true);

  for (const open of [true, false, true]) {
    popup.classic.open = open;
    popup.classic.dispatchEvent(new Event('toggle'));
  }
  await setImmediate();
  assert.equal(popup.messages.filter((message) => message === summaryMessage).length, 1);
  assert.equal(popup.messages.filter(m=>m==='GET_POPUP_LOCAL_SNAPSHOT').length,2);
  assert.deepEqual(popup.renders, ['mode','runtime','request','hydrate']);
  assert.equal(popup.row.style.display, 'block');
  assert.match(popup.value.textContent, /^2段/);
});

test('自动打开旧视图时读取异常摘要，返回失败时隐藏原有状态行', async () => {
  const popup = createPopup({ snapshot: { config: { studyList: ['study.example'] } }, summary: { ok: false } });
  popup.classic.open = true;
  popup.classic.hidden = false;
  popup.document.dispatchEvent(new Event('DOMContentLoaded'));
  popup.classic.dispatchEvent(new Event('toggle'));
  await setImmediate();
  assert.equal(popup.messages.filter((message) => message === summaryMessage).length, 1);
  assert.equal(popup.row.style.display, 'none');
});

test('快照缺少归类时仅读取一次备用配置，仍保留快照其他字段', async () => {
  const popup = createPopup({ snapshot: { config: {}, childName: 'snapshot' }, storage: {
    guardian_config: { studyList: ['study.example'] },
  } });
  popup.document.dispatchEvent(new Event('DOMContentLoaded'));
  await setImmediate();
  assert.equal(popup.storageReads(), 1);
  assert.equal(popup.getSnapshot().config.studyList[0], 'study.example');
  assert.equal(popup.getSnapshot().childName, 'snapshot');
});

test('快照请求失败时仍用一次备用读取恢复网站及云绑定状态', async () => {
  const popup = createPopup({ snapshotError: true, storage: {
    guardian_config: { studyList: ['study.example'] },
    cloud_device_token: 'test-device-token',
    cloud_profile_name: 'cached',
  } });
  popup.document.dispatchEvent(new Event('DOMContentLoaded'));
  await setImmediate();
  assert.equal(popup.storageReads(), 1);
  assert.equal(popup.getSnapshot().currentDomain, 'study.example');
  assert.equal(popup.getSnapshot().cloudStatus.isBound, true);
  assert.equal(popup.getSnapshot().childName, 'cached');
});
