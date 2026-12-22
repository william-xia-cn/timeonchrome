'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const source = fs.readFileSync(path.resolve(__dirname, '../../pages/index.html'), 'utf8');
const displayCode = source.slice(source.indexOf('function renderRecordHistoryDetails('), source.indexOf('function renderReviewUsedUnclassifiedSites('));
const code = source.slice(source.indexOf('function renderUnclassifiedLoadStatus('), source.indexOf('function renderUsedUnclassifiedIntro(')) + displayCode;
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const period = { from: '2026-09-14', to: '2026-09-15' };
const context = vm.createContext({
  currentProfileId: 'test-profile', profileSelectionGeneration: 1, accountSessionGeneration: 2, window: {},
  rulesSitePolicyState: { usedUnclassifiedLoadedForProfileId: 'test-profile' },
  normalizeSiteAccessInput: value => String(value).toLowerCase(),
  shanghaiWeekDateRange: () => period,
  escHtml: escape, htmlEscape: escape, fmtSecs: seconds => `${seconds}秒`,
  explicitUnclassifiedRequestEntries: requests => requests.map((request, idx) => ({ request, idx })),
  isProcessedSiteRequest: request => request.status !== 'pending',
  formatSiteRequestTimestamp: String, sitePolicyLabel: String,
  siteRequestRecordLabel: () => '未归类网站访问记录',
  siteRequestTargetTypeLabel: () => '域名/子域名',
  siteRequestObservationText: request => `首次 ${request.firstObservedAt} · 最近 ${request.lastObservedAt} · 顶层导航 ${request.observationCount} 次`,
  siteRequestStatusLabel: request => request,
  classificationPolicyDefs: () => [{ key: 'study', label: '学习' }],
  unknownUsageIdentifier: () => null, renderRestrictedCorrectionRetry: () => '',
});
vm.runInContext(code, context);
const input = [
  { date: '2026-09-15', label: 'www.a.example', channel: 'active', duration: 60 },
  { date: '2026-09-15', label: 'a.example', channel: 'active', duration: 60, deviceId: 'second' },
  { date: '2026-09-14', label: 'a.example', channel: 'active', duration: 180 },
  { date: '2026-09-13', label: 'a.example', channel: 'active', duration: 600 },
  { date: '2026-08-16', label: 'a.example', channel: 'active', duration: 10000 },
  { date: '2026-09-16', label: 'a.example', channel: 'active', duration: 10000 },
  { date: '2026-09-15', label: 'a.example', channel: 'backgroundMedia', duration: 10000 },
  { date: '2026-09-15', label: 'a.example', channel: 'pip', duration: 10000 },
  { date: '2026-09-15', label: 'b.example', channel: 'active', duration: 120 },
  { date: '2026-09-14', label: 'b.example', channel: 'active', duration: 600 },
  { date: '2026-09-15', label: 'c.example', channel: 'active', duration: 180 },
  { date: '2026-09-15', label: 'd.example', channel: 'active', duration: 120 },
  { date: '2026-09-14', label: 'd.example', channel: 'active', duration: 180 },
  { date: '2026-09-13', label: 'd.example', channel: 'active', duration: 1200 },
];
const before = JSON.stringify(input);
context.input = input;
vm.runInContext('unclassifiedUsageDisplay = { ...buildUnclassifiedUsageDisplay(input, shanghaiWeekDateRange()), profileId: currentProfileId };', context);
const row = { type: 'used', key: 'a.example', entry: { title: 'a.example' } };
assert.equal(JSON.stringify(context.unclassifiedReviewUsage(row)), JSON.stringify({ todaySeconds: 120, weekSeconds: 300, totalSeconds: 900 }));
assert.equal(before, JSON.stringify(input));
const entries = ['a', 'b', 'c', 'd'].map(domain => ({ value: `${domain}.example`, title: `${domain}.example`, site: {} }));
const entriesBefore = JSON.stringify(entries);
const rows = context.buildUnclassifiedReviewRows([], entries);
assert.equal(rows.map(row => row.key).join(','), 'c.example,b.example,d.example,a.example');
assert.equal(entriesBefore, JSON.stringify(entries));
assert.equal(context.unclassifiedReviewUsage({ type: 'used', key: 'no-usage.example' }).todaySeconds, 0);
assert.equal(context.unclassifiedReviewUsage({ type: 'request', key: 'a.example', request: { requestedTargetType: 'url' } }).todaySeconds, null);
context.currentProfileId = 'another-profile';
assert.equal(context.unclassifiedReviewUsage(row).todaySeconds, null);
context.currentProfileId = 'test-profile';
period.to = '2026-09-16';
assert.equal(context.unclassifiedReviewUsage(row).todaySeconds, null);
period.to = '2026-09-15';
const request = { displayValue: 'a.example', requestedNormalizedValue: 'a.example', requestedTargetType: 'host', status: 'pending', deviceId: '<device>', firstObservedAt: 1, lastObservedAt: 2, observationCount: 3 };
const merged = context.buildUnclassifiedReviewRows([request], entries);
assert.equal(merged.length, 4);
assert.equal(merged.find(row => row.key === 'a.example').requestIndex, 0);
assert.equal(merged.find(row => row.key === 'a.example').usedIndex, 0);
const html = context.renderUnclassifiedUsageRecords([request], entries);
assert(html.includes('默认先按今日、再按本周、最后按近30天累计使用时长降序排列'));
assert(html.includes('<span>累计时长</span>'));
assert(html.includes('累计范围：近30天（含今日）'));
assert(html.includes('<details class="unclassified-visit-details"><summary>访问详情</summary>'));
assert(!html.includes('unclassified-visit-details" open'));
assert(html.includes('<strong>归类记录</strong>'));
assert(html.includes('&lt;device&gt;'));
assert(html.includes("classifyUnclassifiedReviewRow(this, 'study')"));
assert(context.unclassifiedReviewStatsText({ visitCount: 3 }).includes('统计分段 3 条'));
vm.runInContext('unclassifiedUsageDisplay = null', context);
assert.equal(context.unclassifiedReviewUsage(row).totalSeconds, null);
assert.equal((context.unclassifiedReviewMetricsHtml(row).match(/未知/g) || []).length, 3);
console.log('Unclassified usage display: aggregation, sorting, missing data, identity, folding and action mapping passed');

context.unknownUsageIdentifier = ({ label }) => label === 'unknown';
const history = Array.from({ length: 10 }, (_, i) => ({
  value: `processed-${i}.example`, title: `processed-${i}.example`,
  site: { historicalPending: true, actionable: false, currentClassification: 'other' },
}));
history.push({ value: 'unknown', title: 'unknown', site: {} });
context.reviewUsedUnclassifiedEntries = () => history;
const groups = context.unclassifiedReviewGroups([], history);
assert.equal(groups.pending.length, 0);
assert.equal(groups.processed.length, 10);
assert.equal(groups.inapplicable.length, 1);
const stale = { ...request, displayValue: history[0].title, requestedNormalizedValue: history[0].value };
assert.equal(context.unclassifiedReviewGroups([stale], history).pending.length, 0);
const live = { value: 'new.example', title: 'new.example', site: {} };
assert.equal(context.unclassifiedReviewGroups([], [...history, live]).pending.length, 1);
context.rulesSitePolicyState = { usedUnclassifiedLoadedForProfileId: 'test-profile' };
vm.runInContext(source.slice(source.indexOf('function renderUsedUnclassifiedIntro('), source.indexOf('function reviewUsedUnclassifiedEntries(')), context);
const intro = context.renderUsedUnclassifiedIntro(history);
assert(intro.includes('未处理 0 个 · 已处理 10 个 · 不适用归类 1 个'));
const rendered = context.renderUnclassifiedUsageRecords([], history);
assert(rendered.includes('未处理 0 条 · 已处理 10 条 · 不适用归类 1 条'));
assert(!rendered.includes('onclick="classifyUnclassifiedReviewRow'));
context.document = { getElementById: () => context.nav };
context.nav = {};
context.getRulesPolicyModel = () => [{ isUsedUnclassified: true, usedUnclassified: history, label: '已使用未归类网站' }];
vm.runInContext(source.slice(source.indexOf('function renderRulesPolicyNav('), source.indexOf('\nfunction ', source.indexOf('function renderRulesPolicyNav(') + 10)), context);
context.renderRulesPolicyNav();
assert(context.nav.innerHTML.includes('待处理 0'));
if (process.env.REVIEW_PREVIEW) {
  vm.runInContext(source.slice(source.indexOf('const RULES_POLICY_DEFS = ['),source.indexOf('];',source.indexOf('const RULES_POLICY_DEFS = ['))+2)
    + 'function classificationPolicyDefs(){return RULES_POLICY_DEFS.filter(d=>d.customKey)}',context);
  const styles = [...source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map(match => match[0]).join('');
  const available = context.renderUsedUnclassifiedIntro([...history, live])
    + context.renderUnclassifiedUsageRecords([], [...history, live]);
  context.rulesSitePolicyState.usedUnclassifiedError = true;
  context.renderRulesPolicyNav();
  const unavailable = context.renderUsedUnclassifiedIntro([live])
    + context.renderUnclassifiedUsageRecords([], [live]);
  context.rulesSitePolicyState.usedUnclassifiedError = false;
  fs.writeFileSync(process.env.REVIEW_PREVIEW, `<!doctype html><meta charset="utf-8">${styles}<main style="padding:24px">${available}${context.nav.innerHTML}${unavailable}</main>`);
}
console.log('Pending counts: nav, intro, list, stale request, inapplicable and actionable cases PASS');


async function verifyRestrictedSave() {
  const between = (start, end) => source.slice(source.indexOf(start), source.indexOf(end));
  const run = code => vm.runInContext(code, context);
  const profileId = 'test-profile';
  const first = { value: 'first.example', title: 'first.example', site: {} };
  const second = { value: 'second.example', title: 'second.example', site: {} };
  const pending = {
    id: 'first-request', profileId, status: 'pending',
    requestedTargetType: 'host', requestedNormalizedValue: first.value,
  };
  const receipt = {
    success: true,
    request: { ...pending, status: 'rejected', decision: 'reject',
      decisionTargetType: 'host', decisionNormalizedValue: first.value },
    accountingReattributions: [{ requestId: pending.id, applicable: true, complete: false }],
  };
  const calls = [];
  const notices = [];
  const renderedPage = { innerHTML: '' };
  const snapshot = { customStudyList: ['original.example'], siteClassificationRulesV1: [{
    requestId: pending.id, decision: 'reject', targetType: 'host', normalizedValue: first.value,
  }] };
  const draft = { customStudyList: ['unsaved.example'] };
  let reply;
  Object.assign(context, {
    document: { getElementById: () => renderedPage },
    reviewUsedUnclassifiedEntries: () => [first, second],
    renderRulesSiteDirectory() {}, renderRulesPolicyNav() {}, renderReviewUsedUnclassifiedSites() {},
    updateReviewBadge() {}, renderSiteRequestSections: () => '',
    normalizeSiteAccessHostname: value => value,
    siteRequestDecisionDefault: record => record.requestedNormalizedValue,
    normalizeCloudTargetRows: stats => stats,
    remoteConfigVersion: 7,
    savedProfileConfigSnapshot: JSON.stringify(snapshot),
    remoteConfig: draft,
    downtimeDraft: null,
    applyProfileConfigResponse: () => assert.fail('unsaved draft was overwritten'),
    toast: (...args) => notices.push(args),
    api: async (route, method = 'GET', body) => {
      calls.push({ route, method, body });
      return reply(route, method);
    },
  });
  run(between('function decisionForUnclassifiedPolicy(', 'window.classifyRulesSiteEntry'));
  run(between('let usedUnclassifiedRead', 'function addSiteToCurrentPolicy'));
  run(between('let siteClassificationRequestRead', 'function fmtSecs'));
  const identity = context.unclassifiedReviewIdentity({ type: 'used', entry: first });
  const button = { isConnected: true, closest: () => ({ dataset: { reviewIdentity: identity } }) };
  context.renderUnclassifiedUsageRecords([], [first, second]);
  context.renderUnclassifiedUsageRecords([], [second]);
  for (const request of [undefined, { ...pending, requestedNormalizedValue: second.value },
    { ...pending, profileId: 'other-child' }]) {
    reply = async () => ({ request });
    await context.window.classifyUnclassifiedReviewRow(button, 'restricted');
    assert.equal(calls.at(-1).body.targetValue, first.value);
    assert.equal(calls.filter(call => call.route.endsWith('/decision')).length, 0);
  }
  reply = async route => {
    if (route.endsWith('/ensure')) {
      context.profileSelectionGeneration++;
      return { request: pending };
    }
    assert.fail('old response submitted a decision');
  };
  await context.window.classifyUnclassifiedReviewRow(button, 'restricted');
  await context.window.classifyUnclassifiedReviewRow(button, 'restricted');
  assert.equal(calls.length, 4);

  const selectedIdentity = context.unclassifiedReviewIdentity({ type: 'used', entry: first });
  button.closest = () => ({ dataset: { reviewIdentity: selectedIdentity } });
  reply = async route => {
    if (route.endsWith('/ensure')) return { request: pending };
    if (route.endsWith('/decision')) throw new Error('response lost');
    assert.fail('unexpected read');
  };
  await context.window.classifyUnclassifiedReviewRow(button, 'restricted');
  assert(notices.at(-1)[0].includes('保存结果未确认'));
  assert(calls.at(-1).route.endsWith('/first-request/decision'));
  assert.equal(calls.at(-1).body.targetValue, first.value);
  reply = async route => {
    if (route.endsWith('/decision')) return receipt;
    if (route.endsWith('/config')) return { data: snapshot, version: 8 };
    if (route.includes('/site-classification-requests/')) return { requests: [receipt.request] };
    if (route.includes('/used-unclassified-sites/')) return { sites: [second.site] };
    if (route.includes('/target-stats/')) throw new Error('metrics unavailable');
    assert.fail('retry must not ensure another request');
  };
  const beforeRetry = calls.length;
  await context.window.classifyUnclassifiedReviewRow(button, 'restricted');
  assert(calls[beforeRetry].route.endsWith('/first-request/decision'));
  assert(notices.at(-1)[0].includes('已归为受限娱乐。历史更正待完成'));
  assert.equal(context.remoteConfig, draft);
  assert.equal(context.remoteConfigVersion, 7);
  assert.equal(context.rulesSitePolicyState.usedUnclassified.length, 1);
  assert.equal(context.rulesSitePolicyState.usedUnclassifiedError, false);
  reply = async () => { throw new Error('list unavailable'); };
  await context.loadUsedUnclassifiedSitesForRules(true);
  assert.equal(context.rulesSitePolicyState.usedUnclassified.length, 1);
  assert(context.renderUsedUnclassifiedIntro([second]).includes('上次读取结果'));
  assert(!context.renderUnclassifiedUsageRecords([], []).includes('未处理 0 条'));
  assert(context.renderUsedUnclassifiedIntro([second]).includes('重试读取'));

  let resolveOld;
  reply = route => {
    assert(route.includes('/used-unclassified-sites/'));
    return new Promise(resolve => { resolveOld = resolve; });
  };
  const oldRead = context.loadUsedUnclassifiedSitesForRules(true);
  reply = async route => route.includes('/used-unclassified-sites/') ? { sites: [first.site] } : { stats: [] };
  await context.loadUsedUnclassifiedSitesForRules(true);
  resolveOld({ sites: [] });
  await oldRead;
  assert.equal(context.rulesSitePolicyState.usedUnclassified[0], first.site);
  assert.equal(context.rulesSitePolicyState.usedUnclassifiedError, false);
  assert.equal(context.rulesSitePolicyState.usedUnclassifiedLoading, false);

  reply = async route => {
    assert(route.endsWith('/decision'));
    return { ...receipt, request: { ...receipt.request, decisionNormalizedValue: second.value } };
  };
  const count = notices.length;
  await assert.rejects(context.decideSiteClassificationRequestRecord(pending, 'reject', { exactReview: true }),
    /受限娱乐保存回执无法确认/);
  assert.equal(notices.length, count);
  const retryIdentity = context.unclassifiedReviewIdentity({ type: 'request', request: receipt.request });
  button.closest = () => ({ dataset: { reviewIdentity: retryIdentity } });
  assert(context.renderRestrictedCorrectionRetry(receipt.request).includes('重试历史更正'));
  context.window._siteClassificationRequests = [{ ...receipt.request, decisionNormalizedValue: second.value }];
  const beforeChangedRetry = calls.length;
  await context.retryRestrictedCorrection(button);
  assert.equal(calls.length, beforeChangedRetry, 'changed decision target cannot be retried');

  context.window._siteClassificationRequests = [receipt.request];
  const completed = { ...receipt,
    accountingReattributions: [{ requestId: pending.id, applicable: true, complete: true }] };
  reply = async route => {
    if (route.endsWith('/decision')) return completed;
    if (route.endsWith('/config')) return { data: { ...snapshot, siteClassificationRulesV1: [] }, version: 7 };
    if (route.includes('/site-classification-requests/')) return { requests: [receipt.request] };
    if (route.includes('/used-unclassified-sites/')) return { sites: [] };
    if (route.includes('/target-stats/')) return { stats: [] };
    assert.fail('unexpected read');
  };
  await context.retryRestrictedCorrection(button);
  assert.equal(calls[beforeChangedRetry].body.targetValue, first.value);
  assert.equal(calls[beforeChangedRetry].body.decision, 'reject');
  assert(notices.at(-1)[0].includes('本周更正记录已处理，余额以用量核对结果为准'));
  assert(notices.at(-1)[0].includes('尚未从配置回读确认此申请的受限娱乐规则'));
  assert(!notices.at(-1)[0].includes('已归为受限娱乐'));
  assert.equal(context.renderRestrictedCorrectionRetry(receipt.request), '');
  await assert.rejects(context.refreshRestrictedDecisionConfig(profileId, () => true, receipt.request),
    /配置回读未确认此申请/);

  console.log('Restricted save: independent renders, exact ensure, stale selection, safe retry, draft and failed reads PASS');
}

verifyRestrictedSave().catch(error => { console.error(error); process.exitCode = 1; });
