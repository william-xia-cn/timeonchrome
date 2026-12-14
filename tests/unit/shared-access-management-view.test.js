const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const html = fs.readFileSync('pages/index.html', 'utf8');
const start = html.indexOf('// D-114 read-only management projection.');
const end = html.indexOf('\nfunction renderQuotaPage()', start);
assert.ok(start > 0 && end > start);
const code = html.slice(start, end);
function harness() {
  const nodes = new Map(), requests = [], timers = [];
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, {textContent: '', innerHTML: '', disabled: false,
      replaceChildren() { this.innerHTML = ''; }, classList: {contains: () => context.visible}});
    return nodes.get(id);
  };
  const context = {currentProfileId: 'child', remoteConfigVersion: 34, remoteConfig: {sharedAccess: {stage: 'shadow'}},
    date: '2026-10-03', visible: true, cloudRulesManagementActiveTab: 'quota',
    shanghaiWeekDateRange: () => ({from:'2026-09-28',to: context.date}), document: {getElementById: get},
    setTimeout: callback => {timers.push(callback); return timers.length;}, clearTimeout: () => {},
    api: url => new Promise((resolve, reject) => requests.push({url, resolve, reject}))};
  vm.createContext(context); vm.runInContext(code, context);
  return {context, get, requests, timers};
}
const snapshot = overrides => ({schemaVersion:2,durationUnit:'seconds',profileId:'child',policyRevision:'profile-config:34',
  date:'2026-10-03',fromDate:'2026-09-28',toDate:'2026-10-03',stage:'shadow',complete:true,readAtMs:Date.parse('2026-10-03T00:00:00+08:00'),
  day:{date:'2026-10-03',complete:true,usedSeconds:{study:1200,composite:1,rest:0},remainingSeconds:{study:60,composite:null,rest:600}},
  week:{fromDate:'2026-09-28',toDate:'2026-10-03',complete:true,restUsedSeconds:600,restRemainingSeconds:1200,reasonCodes:[]},
  web:{available:true,complete:true,settledThroughMs:null},application:{available:true,complete:true,settledThroughMs:null},
  reasonCodes:[],...overrides});
const pendingWeek = () => snapshot({complete:false, web:{available:true,complete:false,settledThroughMs:null},
  week:{...snapshot().week,complete:false,restUsedSeconds:0,restRemainingSeconds:240,reasonCodes:['WEB_EFFECTIVE_BASE_MISSING']}});
const content = h => [...harnessIds.map(id => h.get(id).textContent), h.get('shared-access-summary-values').innerHTML].join(' ');
const harnessIds = ['shared-access-summary-status', 'shared-access-summary-coverage', 'shared-access-summary-reasons'];
(async () => {
  const h = harness(), pending = h.context.refreshSharedAccessManagementState();
  assert.match(h.requests[0].url, /^\/profiles\/child\/shared-access-state\/v1\?date=2026-10-03$/);
  h.requests[0].resolve(snapshot()); await pending;
  assert.match(content(h), /20分0秒/); assert.match(content(h), /0分1秒/); assert.doesNotMatch(content(h), /毫秒/);
  assert.match(content(h), /无限制/); assert.match(content(h), /尚未启用共享限制/);
  assert.doesNotMatch(content(h), /PRIVATE-ID/);
  assert.equal(h.get('shared-access-summary-refresh').disabled, false);
  // 同一份真实渲染函数。昨日缺发布时，今日仍完整，周余额待核；补传后恢复 1 / 3 分钟。
  const split=harness();
  const render=state=>{
    split.context.renderSharedAccessManagementState(state);
    return split.get('shared-access-summary-values').innerHTML.split('<strong>娱乐 · 本周</strong>');
  };
  let [today,weekly]=render(pendingWeek());
  assert.match(content(split),/今日来源完整 · 本周来源不完整，余额待核/);
  assert.match(content(split),/WEB_EFFECTIVE_BASE_MISSING/);
  assert.match(today,/剩余 1分0秒/);assert.match(today,/剩余 无限制/);
  assert.match(weekly,/已知用量 0分0秒<br>余额待核/);assert.doesNotMatch(weekly,/剩余|4分0秒|无限制/);
  [,weekly]=render(snapshot({week:{...snapshot().week,restUsedSeconds:60,restRemainingSeconds:180}}));
  assert.match(weekly,/已用 1分0秒<br>剩余 3分0秒/);
  assert.doesNotMatch(content(split),/待核|WEB_EFFECTIVE_BASE_MISSING/);
  [today,weekly]=render(snapshot({complete:false,day:{...snapshot().day,complete:false,reasonCodes:['WEB_BASE_INCOMPLETE']}}));
  assert.match(content(split),/今日来源不完整，余额待核 · 本周来源完整/);
  assert.match(content(split),/WEB_BASE_INCOMPLETE/);
  assert.equal(today.match(/余额待核/g).length,3);
  assert.match(today,/已知用量 20分0秒/);assert.doesNotMatch(today,/剩余|无限制/);
  assert.match(weekly,/剩余 20分0秒/);
  [,weekly]=render(snapshot({week:{...snapshot().week,complete:false,restRemainingSeconds:null}}));
  assert.match(weekly,/已知用量 10分0秒<br>余额待核/);assert.doesNotMatch(weekly,/剩余|无限制/);
  const shared = harness(), sharedRead = shared.context.refreshSharedAccessManagementState();
  shared.requests[0].resolve(snapshot({stage: 'shared', usableForEnforcement: false})); await sharedRead;
  assert.match(content(shared), /已配置共享阶段/); assert.doesNotMatch(content(shared), /尚未启用共享限制/);
  const missing = h.context.refreshSharedAccessManagementState();
  h.requests[1].resolve(snapshot({complete: false,
    day:{date:'2026-10-03',complete:false,usedSeconds:{study:1200,composite:1,rest:0},remainingSeconds:{study:60,composite:null,rest:600}},
    application:{available:false,complete:false,settledThroughMs:null},
    week: {fromDate:'2026-09-28',toDate:'2026-10-03',complete: false, restUsedSeconds: 0, restRemainingSeconds: 0,
    reasonCodes: ['WEB_COVERAGE_MISSING', '<script>private</script>']}, reasonCodes: ['APPLICATION_COVERAGE_MISSING']}));
  await missing;
  assert.match(content(h), /来源不完整/); assert.match(content(h), /APPLICATION_COVERAGE_MISSING/);
  assert.match(h.get('shared-access-summary-values').innerHTML, /20分0秒/);
  assert.doesNotMatch(content(h), /<script>|private|暂按0|估算余额|无限制|剩余/);
  assert.equal(h.get('shared-access-summary-values').innerHTML.match(/余额待核/g).length,4);
  const failed = h.context.refreshSharedAccessManagementState(); h.requests[2].reject(Error('SECRET-ERROR')); await failed;
  assert.match(content(h), /SHARED_ACCESS_STATE_UNAVAILABLE/); assert.doesNotMatch(content(h), /SECRET/);
  assert.match(h.get('shared-access-summary-values').innerHTML, /20分0秒/);
  assert.match(content(h), /保留同孩子/);
  // Same-child refresh must not allow an older response or finally to overwrite the new read.
  const race = harness(), old = race.context.refreshSharedAccessManagementState(), latest = race.context.refreshSharedAccessManagementState();
  race.requests[1].resolve(snapshot()); await latest;
  race.requests[0].resolve(snapshot({complete: false})); await old;
  assert.match(content(race), /今日来源完整/);
  for (const mutate of [c => c.currentProfileId = 'another', c => c.remoteConfigVersion++,
    c => c.remoteConfig.sharedAccess.stage = 'shared', c => c.date = '2026-10-04',
    c => c.cloudRulesManagementActiveTab = 'schedule', c => c.visible = false]) {
    const isolated = harness(), read = isolated.context.refreshSharedAccessManagementState();
    mutate(isolated.context); isolated.requests[0].resolve(snapshot()); await read;
    assert.equal(isolated.get('shared-access-summary-values').innerHTML, '');
    assert.doesNotMatch(content(isolated), /今日来源完整/);
  }
  const mismatch = harness(), mismatched = mismatch.context.refreshSharedAccessManagementState();
  mismatch.requests[0].resolve(snapshot({policyRevision: 'profile-config:33'})); await mismatched;
  assert.match(content(mismatch), /SHARED_ACCESS_VERSION_MISMATCH/);
  const timeout = harness(), timed = timeout.context.refreshSharedAccessManagementState(); timeout.timers[0](); await timed;
  assert.match(content(timeout), /SHARED_ACCESS_READ_TIMEOUT/);
  timeout.requests[0].resolve(snapshot()); await Promise.resolve();
  assert.equal(timeout.get('shared-access-summary-values').innerHTML, '');
  const hidden = harness(); hidden.context.visible = false; await hidden.context.refreshSharedAccessManagementState();
  assert.equal(hidden.requests.length, 0);
  const zero = harness(), zeroRead = zero.context.refreshSharedAccessManagementState();
  zero.requests[0].resolve(snapshot({day: {date:'2026-10-03',complete: true, usedSeconds: {study: 0, composite: 0, rest: 0}, remainingSeconds: {study: 0, composite: 0, rest: 0}}}));
  await zeroRead; assert.match(zero.get('shared-access-summary-values').innerHTML, /0分0秒/);
  const changed=h.context.refreshSharedAccessManagementState();h.context.currentProfileId='other';
  h.requests.at(-1).reject(Error('failed'));await changed;
  const nextScope=h.context.refreshSharedAccessManagementState();h.requests.at(-1).reject(Error('failed'));await nextScope;
  assert.equal(h.get('shared-access-summary-values').innerHTML,'','cache cannot cross children');
    assert.ok(html.includes('void refreshSharedAccessManagementState();'));
  for (const inline of html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)) {
    if (!inline[1].includes('import ')) new vm.Script(inline[1]);
  }
  console.log('PASS shared access management view: real read, precision, coverage, stage, isolation, timeout, privacy and script syntax');
})();

// Generate an isolated static rendering from the real CSS, markup and renderer, not family data.
if (process.argv.includes('--visual-fixture')) {
  const os = require('node:os'), path = require('node:path');
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'd114-shared-access-view-'));
  const style = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  const markupStart = html.indexOf('<div class="card" id="shared-access-summary"');
  const markupEnd = html.indexOf('\n        <div class="card">', markupStart);
  const renderer = code.slice(code.indexOf('function sharedAccessSummaryDuration'), code.indexOf('async function refreshSharedAccessManagementState'));
  const fixture = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${style}body{display:block;padding:20px;background:#f4faf8}main{max-width:1180px;margin:auto}</style><main><h1>D-114 共享配额 · 隔离 mock 验证</h1>${html.slice(markupStart, markupEnd)}</main><script>${renderer}\nrenderSharedAccessManagementState(${JSON.stringify(process.argv.includes('--week-pending') ? pendingWeek() : snapshot())});</script></html>`;
  const file = path.join(fixtureRoot, 'index.html'); fs.writeFileSync(file, fixture);
  console.log('VISUAL_FIXTURE=' + file);
}
