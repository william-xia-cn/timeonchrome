'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const html = fs.readFileSync(path.resolve(__dirname, '../../pages/index.html'), 'utf8');
const sections = html.slice(html.indexOf('function setupReconciliation()'), html.indexOf('// ── Cloud settlements'));
const zero = { rowCount: 0, statsSeconds: 0, segmentSeconds: 0, deltaSeconds: 0, mismatchCount: 0 };
const issue = { date: '2026-12-24', domain: 'pending.example', channel: 'active', mode: 'study', code: 'CORRECTION_SOURCE_INSUFFICIENT' };
const mismatch = { date: '2026-12-25', domain: 'verified.example', channel: 'active', mode: 'study', statsSeconds: 12, segmentSeconds: 16, deltaSeconds: 4, status: 'mismatch' };
const match = { ...mismatch, domain: 'matching.example', segmentSeconds: 12, deltaSeconds: 0, status: 'match' };
const partial = {
  rows: [mismatch, match],
  summary: { rowCount: 2, statsSeconds: 24, segmentSeconds: 28, deltaSeconds: 4, mismatchCount: 1 },
  partial: true,
  issues: [issue],
};

class Element {
  children = [];
  content = '';
  hidden = true;
  style = {};

  set textContent(value) {
    this.content = value;
    this.children = [];
  }

  get textContent() {
    return [this.content, ...this.children.map(child => child.textContent)].join(' ');
  }

  set innerHTML(value) { this.textContent = value; }
  get innerHTML() { return this.content; }
  append(child) { this.children.push(child); }
}

function createPage() {
  const requests = [];
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, new Element());
    return nodes.get(id);
  };
  const context = vm.createContext({
    document: { getElementById: node, querySelector: () => null, createElement: () => new Element() },
    URLSearchParams,
    api: url => new Promise((resolve, reject) => requests.push({ url, resolve, reject })),
    fmtDate: date => date.toISOString().slice(0, 10),
    fmtSecs: seconds => seconds + '秒',
    escHtml: value => String(value).replaceAll('<', '&lt;'),
    currentProfileId: 'first',
    profileSelectionGeneration: 1,
    accountSessionGeneration: 1,
  });
  vm.runInContext("let cloudReconciliationState = { range: 'today', result: null };\n" + sections, context);
  return {
    requests, context,
    domain: node('reconciliation-domain-input'),
    summary: node('reconciliation-summary'),
    issues: node('reconciliation-issues'),
    table: node('reconciliation-table'),
    showAll: node('reconciliation-show-all'),
    render: () => context.renderReconciliationPage(),
    async show(payload) {
      const pending = this.render();
      requests.at(-1).resolve(payload);
      await pending;
    },
  };
}

test('局部异常列出影响范围，保留真实差异与可选的一致行', async () => {
  const page = createPage();
  await page.show(partial);
  assert.match(page.summary.innerHTML, /汇总仅含可核对部分/);
  assert.match(page.summary.innerHTML, /差异：\+4秒/);
  assert.equal(page.issues.hidden, false);
  assert.match(page.summary.innerHTML, /差异行：1/);
  assert.match(page.summary.innerHTML, /可核对行：2/);
  assert.match(page.issues.textContent, /待核对（1 组）/);
  assert.equal(page.issues.children[1].style.paddingInlineStart, '1.5em');
  assert.match(page.issues.textContent, /2026-12-24 · pending\.example · 前台网页 · 学习 · 原统计秒数不足以核对历史更正/);
  assert.match(page.table.innerHTML, /verified\.example/);
  assert.match(page.table.innerHTML, /不一致/);
  assert.doesNotMatch(page.table.innerHTML, /matching\.example/);
  page.showAll.checked = true;
  page.context.renderReconciliationTable();
  assert.match(page.table.innerHTML, /matching\.example/);
  assert.equal(page.issues.hidden, false);
});

test('全部异常隐藏零汇总；局部可核实且无差异仍提示异常', async () => {
  const page = createPage();
  await page.show({ rows: [], summary: zero, partial: true, issues: [{ ...issue, mode: 'constructor', code: 'NEW_UNKNOWN' }] });
  assert.equal(page.summary.textContent, '当前查询暂无可核对汇总');
  assert.doesNotMatch(page.table.innerHTML, /一致|没有差异|0秒/);
  assert.match(page.issues.textContent, /2026-12-24.*未知模式 · 该组数据暂无法核对/);
  assert.doesNotMatch(page.issues.textContent, /NEW_UNKNOWN/);
  await page.show({ ...partial, rows: [match], summary: { ...zero, rowCount: 1, statsSeconds: 12, segmentSeconds: 12 } });
  assert.match(page.table.innerHTML, /可核对部分无差异行/);
  assert.match(page.summary.innerHTML, /差异行：0/);
  assert.doesNotMatch(page.summary.innerHTML, /异常行/);
  assert.equal(page.issues.hidden, false);
});

test('后续查询立即清理旧结果；旧请求不能覆盖新结果，兼容旧完整响应', async () => {
  const page = createPage();
  await page.show(partial);
  const stale = page.render();
  page.domain.value = 'new.example';
  const latest = page.render();
  assert.match(page.requests.at(-1).url, /domain=new\.example/);
  assert.equal(page.issues.hidden, true);
  assert.equal(page.issues.textContent, '');
  page.context.renderReconciliationTable();
  assert.match(page.table.innerHTML, /加载中/);
  page.requests.at(-1).resolve({ rows: [], summary: zero });
  await latest;
  page.requests.at(-2).resolve(partial);
  await stale;
  assert.match(page.table.innerHTML, /当前筛选下没有差异/);
  assert.doesNotMatch(page.summary.innerHTML, /可核对部分/);
  assert.match(page.summary.innerHTML, /异常行：0/);
  assert.equal(page.issues.hidden, true);
});

test('旧档案响应失效，查询失败也不恢复上一批明细或异常', async () => {
  const page = createPage();
  await page.show(partial);
  const old = page.render();
  page.context.currentProfileId = 'second';
  page.context.profileSelectionGeneration++;
  page.context.resetReconciliationDisplay();
  page.requests.at(-1).resolve(partial);
  await old;
  assert.equal(page.issues.hidden, true);
  assert.match(page.table.innerHTML, /加载中/);

  const failed = page.render();
  page.requests.at(-1).reject(Error('隔离查询失败'));
  await failed;
  page.context.renderReconciliationTable();
  assert.equal(page.summary.textContent, '加载失败');
  assert.match(page.table.innerHTML, /隔离查询失败/);
  assert.equal(page.issues.textContent, '');
});
