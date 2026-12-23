import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  createRestStatusReader,
  nextRestStatusCheckDelay,
  normalizeRestStatus
} from '../../extension/popup/rest-status.js';

const open = { state: 'open', label: '现在可以休息', detail: '本次还剩 35 分钟' };
const closed = { state: 'closed', label: '现在不能休息', detail: '' };
const exhausted = { state: 'exhausted', label: '休息预算已用完', detail: '' };
const unknown = { state: 'unknown', label: '暂时无法确认能否休息', detail: '' };

test('accepts only the direct local status contract', () => {
  for (const status of [open, closed, exhausted, unknown]) {
    assert.deepEqual(normalizeRestStatus(status), status);
  }
  for (const invalid of [null, { ok: true, value: open }, { ...open, detail: 35 }, { ...open, label: ' ' }]) {
    assert.deepEqual(normalizeRestStatus(invalid), unknown);
  }
});

test('refresh uses the dedicated message and clears the previous state after a failed read', async () => {
  const rendered = [];
  let reply = open;
  const refresh = createRestStatusReader(message => {
    assert.deepEqual(message, { type: 'GET_POPUP_REST_STATUS' });
    if (!reply) return Promise.reject(new Error('connection closed'));
    return Promise.resolve(reply);
  }, status => rendered.push(status));
  await refresh();
  reply = exhausted;
  await refresh();
  reply = null;
  await refresh();
  assert.deepEqual(rendered, [open, exhausted, unknown]);
});

test('a pre-revocation response cannot overwrite a newer read', async () => {
  let resolveOld;
  const oldResponse = new Promise(resolve => { resolveOld = resolve; });
  const responses = [oldResponse, Promise.resolve(closed)];
  const rendered = [];
  const refresh = createRestStatusReader(() => responses.shift(), status => rendered.push(status));
  const oldRefresh = refresh();
  await refresh();
  resolveOld(open);
  await oldRefresh;
  assert.deepEqual(rendered, [closed]);
});

test('rechecks at the next minute and at most every four seconds while visible', () => {
  assert.equal(nextRestStatusCheckDelay(60000), 4000);
  assert.equal(nextRestStatusCheckDelay(59975), 25);
});

test('popup starts unknown with status markup independent of the existing summary', async () => {
  const html = await readFile(new URL('../../extension/popup/popup.html', import.meta.url), 'utf8');
  assert.match(html, /<html[^>]*data-rest-state="unknown"/);
  assert.match(html, /id="popup-rest-status" role="status"[^]*id="popup-rest-label"[^]*id="popup-rest-detail"/);
  assert.match(html, /<script type="module" src="rest-status.js"><\/script>/);
  assert.match(html, /<script type="module" src="time-summary.js"><\/script>/);
});

test('Popup 四态配色分别独立，顶部与当前例程使用同一色系', async () => {
  const css = await readFile(new URL('../../extension/popup/time-summary.css', import.meta.url), 'utf8');
  assert.match(css, /\.header-icon\s*\{[^}]*background:\s*var\(--rest-ink\)/);
  const html = await readFile(new URL('../../extension/popup/popup.html', import.meta.url), 'utf8');
  assert.match(html, /class="header-icon"><img src="\.\.\/icons\/app-icon\.png" alt="TimeOnChrome">/);
  for (const [selector, header, slot, ink] of [
    ['html[data-rest-state="closed"]','dce6fc','ebf1fd','173878'],
    ['html[data-rest-state="open"]','dbf5f0','e8f9f5','09584c'],
    ['html[data-rest-state="exhausted"]','fbead9','fdf0e3','71481f'],
    ['html','eef0f2','f2f3f5','414b55']
  ]) {
    const parts=css.split(selector+' {').slice(1).map(part=>part.split('}')[0]);
    assert(parts.some(block=>block.includes('--rest-header:#'+header+';') && block.includes('--rest-slot:#'+slot+';') && block.includes('--rest-ink:#'+ink+';')));
  }
});
