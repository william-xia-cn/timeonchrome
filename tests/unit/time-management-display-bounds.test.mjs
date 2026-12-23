import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { availableBudget } from '../../extension/popup/time-summary.js';

const today = '2026-12-24';
const day = { date: today, budgets: { rest: { standard: 60 } } };
const dayBounds = { usedSecondsLowerBound: 3420, remainingSecondsUpperBound: 180 };
const displayBounds = {
  days: { [today]: dayBounds }, weekUsedSecondsLowerBound: 3600,
  weekRemainingSecondsUpperBound: 600, todayAvailableSecondsUpperBound: 180,
};
const snapshot = {
  today, minute: 600, days: [day], week: { weekRest: 70 }, balance: { date: today, confirmed: false },
  occupancy: { days: { [today]: {} }, displayBounds },
};

const section = {};
const context = { document: { getElementById: () => section }, time: () => '10:00' };
for (const file of ['usage.js', 'today.js']) {
  runInNewContext(readFileSync(new URL(`../../extension/time-management/${file}`, import.meta.url), 'utf8'), context);
}
const render = () => {
  context.renderToday(snapshot);
  return section.innerHTML;
};

assert.equal(availableBudget(snapshot), null);
assert.match(render(), /今日休息余额上限 <strong>最多 3<small> 分钟<\/small> · 待核/);
assert.match(render(), /已消费<\/dt><dd>至少 57<small> 分钟<\/small> · 待核/);
assert.match(render(), /余额<\/dt><dd>最多 10<small> 分钟<\/small> · 待核/);
assert.doesNotMatch(render(), /<progress/);

displayBounds.todayAvailableSecondsUpperBound = 0;
dayBounds.usedSecondsLowerBound = 0;
assert.equal(availableBudget(snapshot), null);
assert.match(render(), /最多 0<small> 分钟<\/small> · 待核/);
assert.match(render(), /至少 0<small> 分钟<\/small> · 待核/);

snapshot.balance = { date: today, confirmed: true, dayRemainingSeconds: 120, weekRemainingSeconds: 540, weekUsedRestSeconds: 3660 };
day.budgetUsedSeconds = 3480;
snapshot.occupancy.days[today].dailyRemainingSeconds = 120;
snapshot.occupancy.weekRemainingSeconds = 540;
assert.equal(availableBudget(snapshot), 120);
assert.match(render(), /今天还可支配的休息预算 <strong>2<small> 分钟/);
assert.doesNotMatch(render(), /至少|最多|待核/);

snapshot.balance = { date: today, confirmed: false };
delete day.budgetUsedSeconds;
delete snapshot.occupancy.displayBounds;
assert.match(render(), /今天还可支配的休息预算 <strong>待同步/);
assert.doesNotMatch(render(), /至少|最多/);
console.log('PASS 部分待核下限与上限、零值、补齐和旧回包');
