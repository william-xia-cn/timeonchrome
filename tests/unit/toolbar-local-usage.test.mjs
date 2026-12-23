import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import { badgeReading } from '../../extension/product/time-badge.js';
import { LEDGER_BINDING_KEY, sameLedgerBinding } from '../../extension/infra/ledger-binding.js';
import { unknownRest } from '../../extension/product/rest-status.js';

const background = await readFile(new URL('../../extension/background.js', import.meta.url), 'utf8');
const settled = background.slice(background.indexOf('function addPopupModeSeconds('),
  background.indexOf('function pickPopupConfig('));
const toolbar = background.slice(background.indexOf('async function readRestDisplay()'),
  background.indexOf('setUsagePlanSelectionListener(invalidateTabBadge);'));
const date = '2026-12-24';
const scope = { identity: 'same', apiBase: 'scope', childId: 'same', bindingId: 'one' };
const pending = { date, exhausted: false, detail: '休息预算正在同步' };
const study = { url: 'https://study.example' };
const composite = { url: 'https://composite.example' };
const rest = { url: 'https://rest.example' };

function fixture(overrides = {}) {
  const frames = [];
  const storage = {
    config: { enabled: true }, session: { currentMode: 'study' },
    [LEDGER_BINDING_KEY]: { apiBase: scope.apiBase, profileId: scope.childId, deviceId: scope.bindingId },
    daily_usage_stats_v1: { [date]: { targets: {
      lesson: { targetClassificationAtTime: 'study', activeSeconds: 6500 },
      mixed: { targetClassificationAtTime: 'composite', activeSeconds: 4081, activeByQuotaBucket: { rest: 480 } },
    } } },
  };
  const state = {
    badgeUpdateRequested: false, badgeUpdateRunning: false, badgeRefresh: null,
    setTimeout, clearTimeout, AbortController,
    CONFIG_KEY: 'config', SESSION_KEY: 'session', SITE_CLASSIFICATION_REQUESTS_KEY: 'requests',
    LEDGER_BINDING_KEY, sameLedgerBinding, badgeReading, unknownRest, DEFAULT_CONFIG: {},
    chrome: { action: { setBadgeText() {} }, storage: { local: { get: async () => ({ ...storage }) } } },
    isMonitoringEnabled: () => true,
    readTimePlanScope: async () => scope, readPopupPlanSnapshot: async () => null,
    readPendingDisplayContext: async () => pending, getDateKey: () => date,
    normalizeRuntimeSiteAccessConfig: config => ({ config }),
    resolveSiteAccessClassification: (_, __, { url }) => ({ classification: new URL(url).hostname.split('.')[0] }),
    getTabSpecialSiteTargets() {},
    getCurrentActiveDomain: async () => ({ tab: study }),
    paintRestBadge: async (reading, status, guard) => {
      frames.push(!guard || await guard() ? { reading, status } : { reading: null, status: unknownRest });
    },
    ...overrides,
  };
  const context = vm.createContext(state);
  vm.runInContext(settled + toolbar, context);
  return { context, frames, storage };
}

test('短线保留同范围已结算的学习和复合累计，休息待同步或显示已证实的零', async () => {
  const { context } = fixture();
  const display = await context.readRestDisplay();
  assert.equal(display.status.state, 'unknown');
  assert.equal(display.status.detail, pending.detail);
  assert.equal((await context.readTabBadge(study, display)).minutes, '108');
  assert.equal((await context.readTabBadge(composite, display)).minutes, '68');
  assert.equal((await context.readTabBadge(rest, display)).minutes, '—');
  context.readPendingDisplayContext = async () => ({ ...pending, exhausted: true, detail: '今日已核实用量达到预算' });
  const exhausted = await context.readRestDisplay();
  assert.equal(exhausted.status.state, 'exhausted');
  assert.equal((await context.readTabBadge(rest, exhausted)).minutes, '0');
});

test('错范围、缺确认证据、跨日和读取中失效均不显示旧数字', async () => {
  const { context, frames, storage } = fixture();
  const display = await context.readRestDisplay();
  storage[LEDGER_BINDING_KEY] = { ...storage[LEDGER_BINDING_KEY], profileId: 'other' };
  assert.equal((await context.readTabBadge(study, display)).minutes, '—');
  delete storage[LEDGER_BINDING_KEY];
  assert.equal((await context.readTabBadge(study, display)).minutes, '—');
  storage[LEDGER_BINDING_KEY] = { apiBase: scope.apiBase, profileId: scope.childId, deviceId: scope.bindingId };
  context.getDateKey = () => '2026-12-25';
  assert.equal((await context.readTabBadge(study, display)).minutes, '—');
  context.getDateKey = () => date;
  storage.daily_usage_stats_v1[date] = { targets: {} };
  assert.equal((await context.readTabBadge(study, display)).minutes, '—');
  storage.daily_usage_stats_v1[date] = { domains: { example: { activeByMode: { study: 120 } } } };
  assert.equal((await context.readTabBadge(study, display)).minutes, '2');
  let reads = 0;
  context.readPendingDisplayContext = async () => ++reads === 1 ? pending : null;
  await context.updateCurrentTabBadge();
  assert.equal(frames[0].reading, null);
  assert.equal((await context.readRestDisplay()).status, unknownRest);
  context.readPendingDisplayContext = async () => pending;
  storage.session.currentMode = 'paused';
  assert.equal((await context.readRestDisplay()).status, unknownRest);
});

test('已采用快照优先，刷新积压仅补一次最新读取', async () => {
  const selection = { date };
  const { context } = fixture({
    readPopupPlanSnapshot: async () => ({ selection }),
    readPendingDisplayContext: async () => assert.fail('快照可用时不应探查待同步'),
    restStatus: () => ({ state: 'open' }),
  });
  assert.equal((await context.readRestDisplay()).selection, selection);
  let release;
  const first = new Promise(resolve => { release = resolve; });
  let refreshes = 0;
  context.updateCurrentTabBadge = async () => {
    if (++refreshes === 1) await first;
  };
  const scheduled = context.scheduleCurrentTabBadgeUpdate();
  for (let i = 0; i < 20; i++) await context.scheduleCurrentTabBadgeUpdate();
  release();
  await scheduled;
  assert.equal(refreshes, 2);
});

test('内部页和没有分类读数的页面保留状态，切页缺网址或读错显示待核', async () => {
  const { context, frames } = fixture({
    readPopupPlanSnapshot: async () => ({ selection: { date } }),
    restStatus: () => ({ state: 'open' }),
  });
  for (const url of ['chrome://extensions/', 'chrome://newtab/', 'https://other.example', 'https://blocked.example']) {
    context.getCurrentActiveDomain = async () => ({ tab: { url } });
    await context.scheduleCurrentTabBadgeUpdate();
    assert.equal(frames.at(-1).reading, null);
    assert.equal(frames.at(-1).status.state, 'open');
  }
  for (const tab of [undefined, {}, { ...study, pendingUrl: rest.url }]) {
    context.getCurrentActiveDomain = async () => ({ tab });
    await context.scheduleCurrentTabBadgeUpdate();
    assert.equal(frames.at(-1).status.state, 'unknown');
  }
  context.getCurrentActiveDomain = async () => ({ tab: study });
  context.resolveSiteAccessClassification = () => { throw Error('classification unavailable'); };
  await context.scheduleCurrentTabBadgeUpdate();
  assert.equal(frames.at(-1).status.state, 'unknown');
});

test('切页和超时都能跳过挂起的读取，迟到结果不覆盖新页面', async () => {
  for (const reason of ['tab', 'timeout']) {
    let release, deadline;
    const slow = new Promise(resolve => { release = resolve; });
    const { context, frames } = fixture({
      getCurrentActiveDomain: () => slow,
      setTimeout: (callback, ms) => { assert.equal(ms, 2500); deadline = callback; },
      clearTimeout() {},
      paintPendingBadge: async () => { frames.push({ placeholder: true }); },
    });
    const scheduled = context.scheduleCurrentTabBadgeUpdate();
    context.getCurrentActiveDomain = async () => ({ tab: composite });
    if (reason === 'timeout') {
      deadline();
      await context.scheduleCurrentTabBadgeUpdate();
    } else context.invalidateTabBadge();
    await scheduled;
    release({ tab: study });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(frames.length, reason === 'tab' ? 1 : 2);
    if (reason === 'timeout') assert.equal(frames[0].placeholder, true);
    assert.equal(frames.at(-1).reading.minutes, '68');
  }
});

test('绘制失败改用打包占位，下一轮能主动恢复', async () => {
  const { context, frames } = fixture();
  const paint = context.paintRestBadge;
  context.paintPendingBadge = async () => { frames.push({ placeholder: true }); };
  context.paintRestBadge = async () => { throw new Error('decode failed'); };
  await context.scheduleCurrentTabBadgeUpdate();
  assert.equal(frames[0].placeholder, true);
  context.paintRestBadge = paint;
  await context.scheduleCurrentTabBadgeUpdate();
  assert.equal(frames.at(-1).reading.minutes, '108');
});
