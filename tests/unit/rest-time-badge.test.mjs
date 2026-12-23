import assert from 'node:assert/strict';
import { badgeReading, paintRestBadge, paintPendingBadge } from '../../extension/product/time-badge.js';
import { readFile } from 'node:fs/promises';

const frames = [];
const loaded = [];
globalThis.chrome = {
  action: Object.fromEntries([
    'setIcon', 'setBadgeText', 'setTitle',
  ].map(name => [name, async value => {
    frames.at(-1)[name] = value;
  }])),
  runtime: { getURL: path => 'chrome-extension://test/' + path },
};
globalThis.fetch = async url => {
  loaded.push(url);
  return { ok: true, blob: async () => ({}) };
};
globalThis.createImageBitmap = async () => ({ close() {} });
globalThis.OffscreenCanvas = class {
  getContext() {
    const operations = [];
    let base = [0, 184, 148, 255, 255, 255, 255, 255, 0, 0, 0, 0];
    let path = [];
    return {
      drawImage() {},
      putImageData(image) { base = [...image.data]; },
      beginPath() { path = []; },
      roundRect(...args) { path.push(['rectangle', ...args]); },
      moveTo(...args) { path.push(args); },
      lineTo(...args) { path.push(args); },
      closePath() {},
      fill() { operations.push([this.fillStyle, path]); },
      fillRect(...args) { operations.push([this.fillStyle, ['pixel', ...args]]); },
      fillText(...args) { operations.push([this.fillStyle, ['text', ...args]]); },
      getImageData() {
        return { data: new Uint8ClampedArray(base), operations };
      },
    };
  }
};

const brandPixels = {
  open: [0, 184, 148, 255, 255, 255, 255, 255, 0, 0, 0, 0],
  closed: [114, 155, 241, 255, 255, 255, 255, 255, 0, 0, 0, 0],
  unknown: [224, 230, 235, 255, 48, 61, 74, 255, 0, 0, 0, 0],
};

async function verify(reading, state, text, background, ink) {
  frames.push({});
  await paintRestBadge(reading, { state, label: '状态', detail: '详情' });
  const frame = frames.at(-1);
  assert.equal(frame.setBadgeText.text, '');
  const title = state === 'unknown' ? 'TimeOnChrome' : 'TimeOnChrome · 当前页面无分类读数';
  assert.equal(frame.setTitle.title, (reading?.title ?? title) + '\n状态\n详情');
  assert.deepEqual(Object.keys(frame.setIcon.imageData), ['16', '20', '24', '32', '48']);
  for (const [size, image] of Object.entries(frame.setIcon.imageData)) {
    assert.deepEqual([...image.data], brandPixels[state === 'exhausted' ? 'closed' : state]);
    const [[boardColor, [rectangle]], ...marks] = image.operations;
    assert.equal(boardColor, background);
    assert.equal(rectangle[0], 'rectangle');
    assert.equal(rectangle[1] + rectangle[3], Number(size));
    assert.equal(rectangle[2] + rectangle[4], Number(size));
    if (reading && Number(size) <= 24) {
      const [[, [, tipX, tipY, tipWidth]], [, [, baseX, baseY, baseWidth]]] = marks.splice(0, 2);
      assert.equal(tipX, baseX + (baseWidth - tipWidth) / 2);
      assert.equal(tipY > baseY, reading.rest);
      assert.equal(Math.max(tipY, baseY), Number(size) - 7);
      assert.ok(marks.every(([, [, , y]]) => y >= Number(size) - 5));
    } else if (reading) {
      const [, [tip, baseLeft, baseRight]] = marks.shift();
      assert.equal(tip[0], (baseLeft[0] + baseRight[0]) / 2);
      assert.equal(tip[1] > baseLeft[1], reading.rest);
      assert.equal(baseLeft[1], baseRight[1]);
    }
    assert.ok(marks.every(([color]) => color === ink));
    if (Number(size) <= 24) {
      assert.ok(marks.length >= text.length);
      assert.ok(marks.every(([, [shape, x, y]]) => shape === 'pixel' &&
        x >= rectangle[1] && x < Number(size) && y >= rectangle[2] && y < Number(size)));
    } else {
      assert.deepEqual(marks[0][1].slice(0, 2), ['text', text]);
    }
  }
}

const plan = { restSeconds: 7200, weekRestSeconds: 14400 };
const balance = { dayRemainingSeconds: 4201, weekRemainingSeconds: 6000 };
const selection = { plan, balance };
const local = { studySeconds: 6500, compositeSeconds: 4081 };

const study = badgeReading('study', local, selection);
assert.match(study.title, /今日网页累计 108 分钟$/);
await verify(study, 'open', '108', '#DCEAFF', '#173878');
const studyIcon = frames.at(-1).setIcon.imageData;
await verify({ ...study, title: study.title + '（当前页）' }, 'open', '108', '#DCEAFF', '#173878');
assert.equal(frames.at(-1).setIcon.imageData, studyIcon);
await verify(badgeReading('composite', local, selection), 'closed', '68', '#FFF0C8', '#714200');
const rest = badgeReading('rest', local, selection);
assert.match(rest.title, /今日可支配休息预算 71 分钟$/);
await verify(rest, 'open', '71', '#D4F4ED', '#09584C');
await verify(badgeReading('rest', local, {
  plan, balance: { ...balance, weekRemainingSeconds: 0 },
}), 'exhausted', '0', '#FFE2E2', '#8A1C26');
await verify(null, 'unknown', '?', '#E8EDF1', '#334155');
await verify(study, 'unknown', '108', '#DCEAFF', '#173878');
for (const [proof, expected] of [
  [{ dayRestFloorSeconds: 7199, weekRestFloorSeconds: 14399 }, '—'],
  [{ dayRestFloorSeconds: 7200 }, '0'],
  [{ weekRestFloorSeconds: 14400 }, '0'],
]) {
  const partial = { plan: { ...plan, rest: [[0, 1440]] }, minute: 720, balance: null, proof };
  assert.equal(badgeReading('rest', null, partial).minutes, expected);
}
frames.push({});
await paintRestBadge(study, {state:'unknown'}, async () => false);
assert.doesNotMatch(frames.at(-1).setTitle.title, /108/);
assert.match(frames.at(-1).setTitle.title, /暂时无法确认/);
for (const state of ['open','closed','exhausted']) {
  await verify(null, state, '—', '#E8EDF1', '#334155');
}
await verify(badgeReading('study', { studySeconds: 63000 }, selection), 'open', '1k', '#DCEAFF', '#173878');
assert.match(frames.at(-1).setTitle.title, /1050 分钟/);
await verify(badgeReading('study', {}, selection), 'unknown', '—', '#DCEAFF', '#173878');
await verify(badgeReading('rest', local, {
  plan: { restSeconds: null, weekRestSeconds: null }, balance: {},
}), 'open', '∞', '#D4F4ED', '#09584C');
assert.equal(loaded.length, 3);
assert.ok(loaded.every(url => url.startsWith('chrome-extension://test/icons/')));
const root = new URL('../../extension/', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('manifest.json', root)));
chrome.runtime.getManifest = () => manifest;
for (const [size, path] of Object.entries(manifest.action.default_icon)) {
  const png = await readFile(new URL(path, root));
  assert.equal(png.readUInt32BE(16), Number(size));
  assert.equal(png.readUInt32BE(20), Number(size));
  assert.notEqual(path, manifest.icons[size]);
}
frames.push({});
await paintPendingBadge();
assert.deepEqual(frames.at(-1).setIcon.path, manifest.action.default_icon);
const controller = new AbortController();
frames.push({});
await paintRestBadge(study, { state: 'open' }, async () => {
  controller.abort();
  return true;
}, controller.signal);
assert.deepEqual(frames.at(-1), {});
await verify(study, 'open', '108', '#DCEAFF', '#173878');
console.log('Toolbar rest badge checks passed');
