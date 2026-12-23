import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { badgeReading } from '../../extension/product/time-badge.js';

const read = path => readFileSync(new URL('../../extension/' + path, import.meta.url), 'utf8');
const html = read('popup/popup.html');
assert.match(html, /id="time-summary-loading"[^>]*role="status"/);
assert.match(html, /id="classic-controls" hidden>/);
assert.match(html, /id="time-summary" hidden/);
const today = '2026-12-20';
const data = {
  today, minute: 60, weekStart: '2026-12-14', week: { weekRest: 840 },
  days: [{ date: today, routines: [{ start: 0, end: 1440, open: ['rest'] }], budgets: { rest: { standard: 120 } } }],
  occupancy: { days: { [today]: { dailyRemainingSeconds: 800, borrowedSeconds: 480 } }, weekRemainingSeconds: 420 },
  balance: { confirmed: true },
};
for (const scenario of ['success', 'unavailable', 'rejected', 'malformed']) {
  const element = () => ({ hidden: true, open: false, append(child) { this.firstChild ??= child; },
    replaceChildren() { this.firstChild = null; }, setAttribute() {}, addEventListener() {},
    querySelector() { return this.summary ??= element(); } });
  const elements = new Map();
  const get = id => { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); };
  get('time-summary-loading').hidden = false;
  let resolve, reject;
  const first = new Promise((yes, no) => { resolve = yes; reject = no; });
  const chrome = { storage: { onChanged: { addListener() {} } },
    runtime: { sendMessage: ({ weekStart }) => weekStart ? Promise.reject(Error('next week unavailable')) : first } };
  vm.runInNewContext(read('popup/time-summary.js').replace(/^export /gm, ''), { document: { getElementById: get, createElement: element }, chrome });
  await new Promise(setImmediate);
  assert(get('classic-controls').hidden && get('time-summary').hidden && !get('time-summary-loading').hidden);
  if (scenario === 'rejected') reject(Error('read failed'));
  else resolve(scenario === 'success' ? { ok: true, value: data }
    : scenario === 'malformed' ? { ok: true, value: {} } : { ok: false });
  await new Promise(setImmediate);
  assert(get('time-summary-loading').hidden);
  assert.equal(get('time-summary').hidden, scenario !== 'success');
  assert.equal(get('classic-controls').open, scenario !== 'success');
  assert(!get('classic-controls').hidden);
}

const runtime = read('product/usage-plan-runtime.js');
const section = runtime.slice(runtime.indexOf('export function refreshUsagePlanExecution'),
  runtime.indexOf('export async function readBrowserUsagePlanStatusDiagnostic')).replace(/^export /gm, '');
let calls = 0;
const context = vm.createContext({ notify: () => { calls++; } });
vm.runInContext(`
let active, inFlight, update, onPlanSelectionChanged = notify;
async function refresh(){return update();}
${section}
`, context);
assert.match(read('background.js'), /setUsagePlanSelectionListener\(invalidateTabBadge\)/);
assert.match(read('background.js'), /function invalidateTabBadge\(\)\s*\{\s*badgeRefresh\?\.abort\(\);\s*void scheduleCurrentTabBadgeUpdate\(\);/);
for (const [script, expected] of [
  ["active={usable:true,cursor:{revision:1}};return 'adopted'", 1],
  ["return 'unchanged'", 1],
  ["active.cursor={revision:2};return 'adopted'", 2],
  ["active.usable=false;return 'inactive'", 3],
  ["active.usable=true;return 'offline_cache'", 4],
]) {
  await vm.runInContext('update=()=>{' + script + '};refreshUsagePlanExecution()', context);
  assert.equal(calls, expected);
}
const selection = { plan: { restSeconds: 7200, weekRestSeconds: 50400 },
  balance: { dayRemainingSeconds: 800, weekRemainingSeconds: 420 } };
assert.match(badgeReading('study', { studySeconds: 6480 }, selection).title, /学习 ↑ .*108 分钟/);
assert.match(badgeReading('composite', { compositeSeconds: 4080, borrowedSeconds: 480 }, selection).title, /复合 ↑ .*68 分钟/);
assert.match(badgeReading('rest', {}, selection).title, /休息 ↓ .*7 分钟/);
console.log('PASS: Popup pending/success/fallback; adoption/update/revocation; A2 study/composite/rest');
