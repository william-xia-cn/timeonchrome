const assert = require('node:assert/strict');
const { test } = require('node:test');
const { scale, adjust, rangeForStandard, adjustStandard } = require('../../pages/budget-linkage.js');

const row = (value, overrides = {}) => ({
  value, min: 0, max: null, used: 0, pinned: false, editable: true, ...overrides,
});
const values = result => result.rows.map(day => day.value);

test('直接修改日标准跨越旧边界，回调恢复，按秒舍入一次', () => {
  const base = { min: 120, standard: 120, max: 240 };
  const lower = rangeForStandard(base, 60);
  assert.deepEqual(lower, { min: 60, max: 120 });
  assert.deepEqual(rangeForStandard({ ...lower, standard: 60 }, 120), { min: 120, max: 240 });
  assert.deepEqual(rangeForStandard(base, 300), { min: 300, max: 600 });
  assert.deepEqual(rangeForStandard(base, 900), { min: 900, max: 1440 });
  assert.deepEqual(rangeForStandard({ min: 1, standard: 8, max: 9 }, 1), { min: 8/60, max: 68/60 });
  assert.deepEqual(rangeForStandard({ min: 1/60, standard: 2/60, max: null }, 1/60),
    { min: 1/60, max: null });
});

test('原标准零或不限只按需扩边，新标准零和不限不混用', () => {
  const zero = { min: 0, standard: 0, max: 20 };
  assert.deepEqual(rangeForStandard(zero, 15), { min: 0, max: 20 });
  assert.deepEqual(rangeForStandard(zero, 30), { min: 0, max: 30 });
  assert.deepEqual(rangeForStandard({ min: 120, standard: null, max: null }, 60), { min: 60, max: null });
  const band = { min: 60, standard: 90, max: 120 };
  assert.deepEqual(rangeForStandard(band, 0), { min: 0, max: 0 });
  assert.deepEqual(rangeForStandard(band, null), { min: 60, max: null });
});

test('快捷调整只缩放直接编辑日，已用时间、固定、跨日联动和只读保护独立', () => {
  const original = [row(120, { min: 120, max: 240, used: 40.5 }),
    row(100, { min: 80, max: 200 }), row(60, { pinned: true }), row(100, { editable: false })];
  const reduced = adjustStandard(original, 0, 10);
  assert.deepEqual(values(reduced), [40.5, 179, 60, 100]);
  assert.deepEqual(reduced.rows.map(r => [r.min,r.max]), [[40.5,81],[80,200],[0,null],[0,null]]);
  assert.deepEqual(values(adjustStandard(original, 0, 300, false)), [300, 100, 60, 100]);
  const limited = adjustStandard(original, 0, 300);
  assert.equal(limited.rows[0].value, 140);
  assert.equal(limited.rows[0].max, 280);
  assert.deepEqual(adjustStandard(original, 3, 0).rows, original);
  assert.deepEqual(original.map(r => r.value), [120,100,60,100]);
});

test('快捷调整可从零返回，不因连续取整或上限截断丢失草稿原比例', () => {
  let rows = [row(120, { min: 43, max: 240 })];
  for (const value of [1, 0, 60, 1200, 120]) rows = adjustStandard(rows, 0, value).rows;
  assert.deepEqual([rows[0].min, rows[0].value, rows[0].max], [43,120,240]);
  const scaled = scale(rows, 200, 300).rows;
  assert.equal(scaled[0].value, 180);
  assert.equal(adjustStandard(scaled, 0, 90).rows[0].max, 120);
});

test('周预算按日独立缩放，跳过图钉、历史和不限日', () => {
  const original = [row(180), row(180, { editable: false }), row(240, { pinned: true }), row(240), row(null)];
  const result = scale(original, 960, 720);
  assert.deepEqual(values(result), [135, 180, 240, 180, null]);
  assert.deepEqual(result.participants, [0, 3]);
  assert.equal(result.rows[2].pinned, true);
  assert.equal(original[0].value, 180);
});

test('周额可降为零，日下限和已用秒数保护保留', () => {
  const result = scale([row(25), row(60, { min: 15 }), row(60, { used: 719 / 60 }), row(20, { used: null })], 180, 0);
  assert.deepEqual(values(result), [0, 15, 719 / 60, 0]);
  assert.equal(result.rows[3].used, null);
  assert.match(result.reason, /已用时间/);
  assert.match(result.reason, /用量待核/);
});

test('比例计算最后取整，停在限值，等值和关闭联动保留秒精度', () => {
  const original = [row(89 / 60), row(90 / 60), row(180, { max: 181.5 })];
  assert.deepEqual(values(scale(original, 300, 300)), [89 / 60, 90 / 60, 180]);
  assert.deepEqual(values(scale(original, 300, 330, false)), [89 / 60, 90 / 60, 180]);
  assert.deepEqual(values(scale(original, 300, 600)), [3, 3, 181.5]);
  assert.deepEqual(values(scale(original.slice(0, 2), 300, 299)), [1, 1]);
});

test('旧周额为零或不限、新周额不限时不计算比例', () => {
  for (const [oldWeek, newWeek] of [[0, 10], [null, 10], [10, null]]) {
    const result = scale([row(10)], oldWeek, newWeek);
    assert.deepEqual(values(result), [10]);
    assert.match(result.reason, /无法按比例联动/);
  }
});

test('日调高仅从后续可调日按原标准权重分摊，在边界后重新分配', () => {
  const original = [row(31), row(60), row(120, { min: 115 }), row(240), row(50, { pinned: true }), row(null)];
  const result = adjust(original, 1, 90);
  assert.deepEqual(values(result), [31, 90, 115, 215, 50, null]);
  assert.deepEqual(result.participants, [2, 3]);
  assert.deepEqual(values(adjust([row(60), row(90), row(90)], 0, 61)), [61, 89, 90]);
});

test('后续容量不足，调高受限而调低允许，已用与上限保留', () => {
  const raise = adjust([row(20), row(10, { used: 9.5 }), row(15, { used: 10 })], 0, 35);
  assert.deepEqual(values(raise), [25, 10, 10]);
  assert.match(raise.reason, /可调减/);
  const lower = adjust([row(20, { used: 11.5 }), row(10, { max: 12 }), row(15, { editable: false })], 0, 5);
  assert.deepEqual(values(lower), [11.5, 12, 15]);
  assert.match(lower.reason, /已用时间/);
  assert.match(lower.reason, /只接收了部分/);
});

test('取消联动、编辑固定日或周日只调当天，历史不可直接改', () => {
  const original = [row(20, { pinned: true }), row(40, { editable: false }), row(50)];
  assert.deepEqual(values(adjust(original, 0, 25)), [25, 40, 50]);
  assert.deepEqual(values(adjust(original, 1, 30)), [20, 40, 50]);
  assert.deepEqual(values(adjust(original, 2, 55.5)), [20, 40, 55.5]);
  assert.deepEqual(values(adjust([row(20), row(40)], 0, 25, false)), [25, 40]);
});

test('按整分钟搬移并保留原秒值，不限切换与待核占用有提示', () => {
  const original = [row(30.5), row(60.25, { used: null })];
  assert.deepEqual(values(adjust(original, 0, 30.5)), [30.5, 60.25]);
  const result = adjust(original, 0, 35.5);
  assert.deepEqual(values(result), [35.5, 55.25]);
  assert.equal(result.rows[1].used, null);
  assert.match(result.reason, /用量待核/);
  assert.deepEqual(values(adjust([row(60), row(120)], 0, null)), [null, 120]);
  assert.deepEqual(values(adjust([row(60, { max: 90 }), row(120)], 0, null, false)), [90, 120]);
});
