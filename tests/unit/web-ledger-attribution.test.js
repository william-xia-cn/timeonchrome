'use strict';

// 使用正式实现，替换浏览器存储、时钟、消息端口和设备，不读取现有档案。
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

async function main() {
  process.env.TZ = 'Asia/Shanghai';
  const managedTargets = await import('../../extension/core/managed-targets.js');
  const ack = await import('../../extension/core/shared-forced-use-runtime-v2.js');
  function load(file, deps = {}, extra = []) {
    const src = fs.readFileSync(path.join(__dirname, '../../extension', file + '.js'), 'utf8')
      .replace(/^import\s+[\s\S]*?;\r?$/gm, '');
    const keys = Array.from(src.matchAll(/^export (?:async )?(?:function|const|class) (\w+)/gm), m => m[1]);
    const body = src.replace(/^export /gm, '') + '\nreturn {' + [...extra, ...keys].join(',') + '}';
    return Function('managedTargets', ...Object.keys(deps), '"use strict";\n' + body)(managedTargets, ...Object.values(deps));
  }

  const dom = 'lesson.example.com';
  const url = 'https://' + dom + '/';
  const start = Date.parse('2026-12-13T09:59:30+08:00');
  const rows = [], diag = [];
  const noop = () => {};
  let now = start;
  Date.now = () => now;
  const config = {
    enabled: true,
    restrictedEntertainmentList: [dom],
    siteClassificationRulesV1: ['math', 'science'].map(name => ({
      targetType: 'url', normalizedValue: url + name, decision: 'study',
    })),
  };
  const mem = { cloud_device_id: 'test', cloud_profile_id: 'test', guardian_session: { currentMode: 'study' } };
  const set = async values => { Object.assign(mem, structuredClone(values)); return { ok: true }; };
  globalThis.chrome = { storage: { local: { get: async () => structuredClone(mem), set }, session: { get: async () => ({}) } } };
  const engine = load('core/usage-segments');
  const q = load('core/quota-read-model-v2');
  const deps = {
    isCountedState: s => s === 'ACTIVE', emitTrace: noop, normalizeRuntimeSiteAccessConfig: () => ({ config }),
    emitTimingInbound: noop, logClientEventBestEffort: noop, logFallbackEventBestEffort: noop,
    persistUsageSettlementJournal: async () => ({ id: 'test' }), clearUsageSettlementJournal: noop,
    settleUsageDuration: async v => { rows.push(v); return 1; }, EVENT_TYPE: { START: 'start', END: 'end' },
    appendEvent: noop, budgetedLocalSet: set, budgetedSessionSet: async () => ({ ok: true }),
  };
  const ses = load('runtime/session', deps);
  const fg = load('core/foreground-timing', {
    ...load('core/context'), ...load('core/state'),
    getTimingSession: ses.getSession, transitionStateAt: ses.transitionStateAt,
    applyModeEffectiveBoundary: ses.applyModeEffectiveBoundary, emitTrace: noop,
  }, ['handleForegroundBoundary']);
  const intents = load('core/mode-boundary-intents');
  const scope = { tabId: 1, windowId: 1 };
  async function navigate(ms, name, tabId = 1) {
    now = start + ms;
    await fg.handleForegroundBoundary('ACTIVE', dom, ms === 0 ? 'tabActivated' : 'tabUpdated', now,
      { ...scope, url: url + name, tabId });
    return ses.getSession();
  }
  await ses.saveSession({ state: null, domain: null, startTime: null });
  const first = await navigate(0, 'math');
  assert.equal(first.targetClassificationAtTime, 'study');
  await navigate(5000, 'math');
  assert.equal(rows.length, 0);
  // 全局先变，另一窗口和过期边界都不得改写旧分段。
  mem.guardian_session.currentMode = 'composite';
  ses.setCachedEffectiveMode('composite');
  for (const [ms, webScope] of [[6000, { ...scope, windowId: 2 }], [7000, { ...scope, tabId: 2 }],
    [8000, { ...scope, targetId: 'other' }], [9000, { ...scope, startTime: start - 1 }],
    [10000, null], [0, scope], [-1, scope]]) {
    const { intent } = await intents.enqueueModeBoundaryIntent({
      boundaryAtMs: start + ms, fromMode: 'study', toMode: 'composite', webScope,
    });
    assert.equal((await fg.processForegroundModeBoundary(intent)).applied, false);
    assert.deepEqual(await ses.getSession(), first);
  }
  await navigate(18500, 'science');
  await navigate(32700, 'watch');
  await navigate(35000, 'watch?query=2');
  await navigate(48000, 'watch', 2);
  assert.deepEqual(rows.map(r => r.managedTargetValue), [url + 'math', url + 'science', dom]);
  assert.deepEqual(rows.map(r => r.quotaBucketAtTime), ['study', 'study', 'rest']);
  assert.equal(rows[0].mode, 'study');
  for (const row of rows) {
    assert.equal(await engine.settleUsageDuration(row), 1);
    assert.equal(await engine.settleUsageDuration(row), 0);
  }
  assert.equal(Object.keys(mem.usage_segments_v1).length, 3);
  const segments = Object.values(mem.usage_segments_v1);
  assert.deepEqual(segments.map(r => r.durationSeconds), [18, 14, 16]);
  const daily = mem.daily_usage_stats_v1[segments[0].date], hourly = mem.hourly_usage_stats_v1;
  const date = segments[0].date;
  const quota = q.buildLocalQuotaProjectionV2({ [date]: daily }, { date, weekStart: date, weekEnd: date });
  assert.equal(quota.today.byQuotaBucket.study, 32);
  assert.equal(quota.today.byQuotaBucket.rest, 16);
  assert.equal(quota.weekRestSeconds, 16);
  assert.equal(Object.keys(hourly).length, 2);
  assert.equal(Object.values(hourly).flatMap(h => Object.values(h.targets))
    .reduce((sum, t) => sum + (t.activeByQuotaBucket.rest || 0), 0), 16);
  const midnight = Date.parse('2026-12-14T00:00:00+08:00');
  const split = engine.splitSegmentByLocalDate({ ...rows[2], channel: 'active',
    startMs: midnight - 500, endMs: midnight + 900 });
  assert.deepEqual(split.map(s => s.durationSeconds), [1, 0]);
  console.log('PASS 跨窗、过期、同域对象去重、跨小时和跨日取整、日周配额');

  const rec = load('runtime/recovery', { ...deps, ...ses });
  for (const [type, bucket] of [['restricted', 'rest'], ['rejected', 'rest'], ['study', 'study'],
    ['other', 'other'], ['pending_composite', 'composite'], ['composite', 'composite']]) {
    rows.length = 0;
    now = start;
    await ses.saveSession({ state: null });
    await ses.transitionStateAt('ACTIVE', dom, start, 'tabActivated', {
      ...scope, managedTargetId: 'id', targetClassificationAtTime: type,
    });
    assert.equal((await ses.getSession()).quotaBucketAtTime, bucket);
    now = start + 125000;
    ses.setCachedEffectiveMode('unknown');
    assert.equal((await rec.recover()).recovered, true);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].quotaBucketAtTime, bucket);
  }
  now = start + 180000;
  rows.length = 0;
  await ses.saveSession(first);
  ses.setCachedEffectiveMode('rest');
  const checkpoint = await ses.runPeriodicCheckpoint(now, {
    confirmForegroundPage: async () => ({ ...scope, ok: true, observedUrl: url + 'math' }),
  });
  assert.equal(checkpoint.checkpointed, true);
  assert.equal(rows[0].quotaBucketAtTime, 'study');
  assert.equal((await ses.getSession()).quotaBucketAtTime, 'study');
  assert.equal((await ses.getSession()).modeAtOpen, 'study');
  // 缺失导航信号时，只能在下一次前台核实后换对象，不能反写前 180 秒。
  now += 180000;
  const switched = await ses.runPeriodicCheckpoint(now, {
    confirmForegroundPage: async () => ({ ...scope, ok: true, observedDomain: dom, observedUrl: url + 'watch' }),
  });
  assert.equal(switched.checkpointed, true);
  assert.equal(rows.at(-1).quotaBucketAtTime, 'study');
  assert.equal((await ses.getSession()).quotaBucketAtTime, 'rest');
  now += 180000;
  await ses.runPeriodicCheckpoint(now, {
    confirmForegroundPage: async () => ({ ...scope, ok: true, observedDomain: dom, observedUrl: url + 'math',
      foregroundMediaActive: true }),
  });
  assert.equal((await ses.getSession()).quotaBucketAtTime, 'rest');
  const composite = { ...scope, targetId: 'id' };
  now += 20000;
  await ses.saveSession({ state: 'ACTIVE', ...scope, startTime: now, domain: dom, managedTargetId: 'id',
    targetClassificationAtTime: 'composite', modeAtOpen: 'rest', quotaBucketAtTime: 'composite' });
  ses.recordCompositeRoute(composite, now + 1000, true);
  await ses.runSessionCommit(noop);
  assert.equal((await ses.getSession()).quotaBucketAtTime, 'rest');
  ses.recordCompositeRoute(composite, now + 2000, false);
  await ses.runSessionCommit(noop);
  assert.equal((await ses.getSession()).quotaBucketAtTime, 'composite');
  const valid = await fg.processForegroundModeBoundary({ id: 'valid', webScope: composite,
    reason: 'composite_exhausted_to_rest', boundaryAtMs: now + 3000, fromMode: 'composite', toMode: 'rest' });
  assert.equal(valid.applied, true);
  assert.equal((await ses.getSession()).quotaBucketAtTime, 'rest');
  console.log('PASS 六种分类开段与恢复、同模式借用和解除、合法切换');

  // 先得到借用判定，后打开页面。相同对象的另一窗口仍用复合。
  await ses.saveSession({ state: null });
  now += 10000;
  ses.recordCompositeRoute(composite, now, true);
  ses.recordCompositeRoute({ ...composite, tabId: 99 }, now, false);
  await ses.runSessionCommit(noop);
  const openComposite = async windowId => ses.transitionStateAt('ACTIVE', dom, ++now, 'tabActivated', {
    ...scope, windowId, managedTargetId: 'id', targetClassificationAtTime: 'composite',
  });
  await openComposite(2);
  assert.equal((await ses.getSession()).quotaBucketAtTime, 'composite');
  await openComposite(1);
  assert.equal((await ses.getSession()).quotaBucketAtTime, 'rest');

  // 真实上下文与状态机并发到达，不能跨事件拼 URL、tab 或窗口。
  await ses.saveSession({ state: null });
  now += 1000;
  const emit = (tabId, name) => fg.processForegroundSignal({
    tabId, windowId: tabId, domain: dom, url: url + name, isFocused: true, isIdle: false,
    _reason: 'tabActivated',
  });
  const [left, right] = await Promise.all([emit(3, 'science'), emit(4, 'watch')]);
  assert.equal(left.context.tabId, 3);
  assert.equal(right.context.tabId, 4);
  assert.equal((await ses.getSession()).quotaBucketAtTime, 'rest');
  assert.equal((await ses.getSession()).tabId, 4);
  console.log('PASS checkpoint、路由先到、并发窗口上下文');

  const effects = load('product/mode-effects', {
    getSession: async () => mem.guardian_session, getConfig: async () => config,
    normalizeMode: v => v, recordAccessDiagnostic: (k, v) => diag.push(v), redirectToReminder: async () => {},
    recordCompositeRoute: ses.recordCompositeRoute, clearTabModeNotice: noop, sendNoticeForDecision: async () => ({ ok: true }),
  });
  const before = await ses.getSession();
  assert.equal(before.targetClassificationAtTime, 'restricted');
  for (const failed of ['accounting', 'grant', 'retire']) {
    const result = await effects.executeModeDecision({
      access: 'allow', domain: dom, accountingUnavailable: failed === 'accounting',
      forcedAdmission: failed === 'accounting' ? null : { reasons: failed === 'grant' ? ['restrictedEntry'] : [] },
    }, { tabId: 4, ensureForcedUseGrant: async () => ({ ok: false }), retireForcedUseGrants: async () => ({ ok: false }) });
    assert.equal(result.blocked, false);
    assert.deepEqual(await ses.getSession(), before);
  }
  // 走正式 mode-service 提交和持久化队列，确认 webScope 没有被中途裁掉。
  const mode = load('product/mode-service', {
    setCachedEffectiveMode: ses.setCachedEffectiveMode, getSession: async () => mem.guardian_session,
    saveSession: async v => { mem.guardian_session = v; }, enqueueModeBoundaryIntent: intents.enqueueModeBoundaryIntent,
    getConfig: async () => config, logClientEventBestEffort: noop, logFallbackEventBestEffort: noop,
    createTimingAuditId: () => 'test',
  });
  const classification = await import('../../extension/core/site-classification.js');
  const failOpen = load('product/mode-service', {
    getConfig: async () => ({ ...config, timeQuota: { accountingVersion: 2 } }),
    getSiteClassificationRequestRecords: async () => [], ...classification,
    resolveManagedTargetAttribution: managedTargets.resolveManagedTargetAttribution,
    isSpecialUrl: () => false, isInternalPseudoDomain: () => false, readDowntimeConfig: () => ({ ok: false }),
    hasTimeWindowsDaily: () => false, scheduleConfirmationContext: () => null,
    evaluateQuotaState: async () => { throw new Error('isolated-read-failure'); },
  });
  const failedRead = await failOpen.handleModeEvent({ type: 'ACCESS_OBSERVED', tabId: 4, windowId: 4,
    domain: dom, url: url + 'watch', foreground: true });
  assert.equal(failedRead.access, 'allow');
  assert.equal(failedRead.accountingUnavailable, true);
  assert.equal(failedRead.webScope.targetId, before.managedTargetId);
  assert.equal((await effects.executeModeDecision(failedRead, { tabId: 4 })).blocked, false);
  assert.equal((await ses.getSession()).quotaBucketAtTime, 'rest');
  for (const [status, type, bucket] of [['rejected', 'rejected', 'rest'], ['pending', 'pending_composite', 'composite']]) {
    const host = 'request.example.com';
    mem.site_classification_requests_v1 = [{ requestedTargetType: 'host', requestedNormalizedValue: host, status }];
    await ses.saveSession({ state: null });
    await ses.transitionStateAt('ACTIVE', host, now, 'tabActivated', { ...scope, url: 'https://' + host });
    const opened = await ses.getSession();
    assert.equal(opened.targetClassificationAtTime, type);
    assert.equal(opened.quotaBucketAtTime, bucket);
  }
  await ses.saveSession(before);
  const foreign = { tabId: 5, windowId: 5, targetId: before.managedTargetId, url: url + 'private' };
  const change = await mode.commitModeChange({ webScope: foreign, toMode: 'study', effectiveAtMs: now + 2000 });
  assert.equal(change.changed, true);
  const list = Object.values(await intents.getModeBoundaryIntents());
  const pending = list.find(i => i.webScope?.tabId === 5);
  assert.equal(pending.webScope.url, undefined);
  assert.equal(pending.webScope.windowId, 5);
  assert.equal((await fg.processForegroundModeBoundary(pending)).applied, false);
  assert.deepEqual(await ses.getSession(), before);
  // 借用通知无需再次切换全局模式，异步交接后原对象按休息扣。
  await ses.saveSession({ state: 'ACTIVE', ...scope, startTime: now, domain: dom, managedTargetId: 'id',
    targetClassificationAtTime: 'pending_composite', modeAtOpen: 'rest', quotaBucketAtTime: 'composite' });
  const route = mode.evaluateModeRoute({ currentMode: 'rest', foreground: true, isCompositeDomain: true,
    remainingCompositeSeconds: 0, legacyScheduleAllowed: true, compositeWindowAllowed: true });
  assert.equal(route.kind, 'notice_only');
  await effects.executeModeDecision({ access: 'allow', webScope: composite,
    observedAtMs: now + 1200, classification: 'pending_composite', notice: { kind: route.notice } },
    { tabId: 1, event: { foreground: true } });
  await ses.runSessionCommit(noop);
  assert.equal((await ses.getSession()).quotaBucketAtTime, 'rest');
  console.log('PASS 异常放行、正式模式队列、复合借用通知');
  const activity = load('product/shared-browser-activity', { checkSharedActivityAckV2: ack.checkSharedActivityAckV2 });
  const shared = load('product/shared-forced-use-v2', {
    createSharedBrowserActivityV2: activity.createSharedBrowserActivityV2, browserExecutionFence: { invalidate: noop },
  });
  const tab = { id: 1, windowId: 1, url, active: true };
  const policyIdentity = { policyHash: 'test' };
  const admission = { ok: true, action: 'confirm', sharedRuntimeV2: true, quotaBucket: 'rest',
    reasons: ['restrictedEntry'], dateKey: date, ruleKey: 'rule', policyIdentity };
  const decision = { access: 'forced_confirmation', domain: dom, forcedAdmission: admission };
  for (const status of ['skipped', 'failed', 'empty', 'stale', 'offered', 'visible', 'unconfirmed', 'resolved', 'delivery_failed']) {
    const lease = status === 'skipped' ? null : 'lease-test';
    let polls = 0;
    const co = shared.createSharedForcedUseCoordinatorV2({
      enabled: true, tabs: { query: async () => [tab] }, windows: { get: async () => ({ state: 'normal', focused: true }) },
      readDecision: async () => decision, readModel: async () => ({ ok: true, policyIdentity }),
      sample: async () => ({ active: true, quotaBucket: 'rest', key: 'a' }), readLease: () => lease,
      readRound: async () => ({ ok: true, roundId: null }),
      retireRound: async () => ({ ok: true, retiredIndependentRoundId: null }), resumeIndependent: noop,
      sendActivity: async p => status === 'failed' ? { ok: false } : { ok: true, receipt: {
        schemaVersion: 2, leaseId: lease, acceptedSequence: p.sequence, duplicate: false,
        stale: false, ownership: 'accepted', retiredIndependentRoundId: null,
      } },
      request: noop, createBridge: () => ({
        invalidate: noop, inspect: () => ({ displayed: status === 'visible' || status === 'stale' }), poll: async () => {
          polls++;
          return { ok: true, state: status === 'empty' ? null : {
            status: ['stale', 'unconfirmed'].includes(status) ? 'visible' : status,
            policyIdentity, date, presenter: 'browser', reasonCodes: admission.reasons,
            ruleScopeKey: status === 'stale' ? 'old' : admission.ruleKey,
          } };
        },
      }),
    });
    const result = await effects.executeModeDecision(decision, {
      tabId: 1, requestForcedUsePrompt: input => co.request(input),
    });
    assert.equal(polls, ['failed', 'skipped'].includes(status) ? 0 : 1, status);
    assert.equal(result.blocked, true);
    assert.equal(result.confirmationStatus, status);
    assert.equal(result.confirmationPending, ['offered', 'visible'].includes(status));
    assert.equal(diag.at(-1).visible, status === 'visible');
  }
  const independent = await effects.executeModeDecision({
    ...decision, forcedAdmission: { ...admission, sharedRuntimeV2: false },
  }, { tabId: 1, requestForcedUsePrompt: async () => ({ ok: true }) });
  assert.equal(independent.confirmationPending, true);
  console.log('PASS 共享确认九种状态、独立确认兼容');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
