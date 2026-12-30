import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { canonicalHash } from '../../workers/src/services/usagePlanEvidence.mjs';

const require = createRequire(import.meta.url);
const dependencies = resolve(process.env.USAGE_PLAN_DEPS || 'node_modules');
const workerDependencies = resolve(process.env.USAGE_PLAN_WORKER_DEPS || 'app-runtime-management/backend/node_modules');
const { build } = require(resolve(workerDependencies, 'esbuild'));
const saveOnly = process.argv.includes('--save-only');
const dailyPreviewOnly = process.argv.includes('--daily-preview-only');
const budgetLinkageOnly = process.argv.includes('--budget-linkage-only');
const pendingOnly = process.argv.includes('--pending-budget-only');
if (pendingOnly) Date.now = () => Date.parse('2026-12-22T12:00:00+08:00');
const secret = 'local-parent-time-management-fixture';
const scratch = await mkdtemp(resolve(tmpdir(), 'parent-time-management-'));
const out = resolve(process.env.PLAN_PARENT_OUTPUT || 'output/playwright/parent-time-management');
const sqlite = new DatabaseSync(':memory:');
let server;
let browser;

function statement(sql, args = []) {
  function executeBindings() {
    const positional = [];
    const normalized = sql.replace(/\?(\d+)/g, (_, key) => {
      positional.push(args[Number(key) - 1]);
      return '?';
    });
    return [sqlite.prepare(normalized), positional.length ? positional : args];
  }
  return {
    bind: (...params) => statement(sql, params),
    first: async column => {
      const [prepared, values] = executeBindings();
      const row = prepared.get(...values);
      return column ? row?.[column] ?? null : row || null;
    },
    all: async () => {
      const [prepared, values] = executeBindings();
      return { results: prepared.all(...values) };
    },
    run: async () => {
      const [prepared, values] = executeBindings();
      return { meta: prepared.run(...values) };
    },
    execute() {
      const [prepared, values] = executeBindings();
      if (prepared.columns().length) return { results: prepared.all(...values), meta: { changes: 0 } };
      return { results: [], meta: prepared.run(...values) };
    },
  };
}
const DB = { prepare: statement, async batch(statements) {
  sqlite.exec('BEGIN');
  try {
    const result = statements.map(item => item.execute());
    sqlite.exec('COMMIT');
    return result;
  } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
} };
try {
  const bundle = resolve(scratch, 'guardian.mjs');
  if (!saveOnly) await mkdir(out, { recursive: true });
  await build({
    entryPoints: ['workers/src/index.ts'], bundle: true, format: 'esm', outfile: bundle,
    nodePaths: [dependencies, workerDependencies],
    plugins: [{ name: 'local-guardian-worker', setup(b) {
      b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'worker', namespace: 'local' }));
      b.onLoad({ filter: /.*/, namespace: 'local' }, () => ({ contents: 'export class WorkerEntrypoint {}' }));
    } }],
  });
  const { default: guardian } = await import(pathToFileURL(bundle));
  sqlite.exec(await readFile('workers/schema.sql', 'utf8'));
  sqlite.exec("ALTER TABLE profiles ADD COLUMN avatar_color TEXT NOT NULL DEFAULT '#557568'");
  await Promise.all([]); // 所有结构由生产 schema 和所需的生产迁移提供。
  for (const migration of ['031_profile_config_history_v1.sql', '036_usage_plan_preview_v1.sql']) {
    sqlite.exec(await readFile('workers/migrations/' + migration, 'utf8'));
  }
  sqlite.exec("INSERT INTO accounts VALUES ('parent','parent@fixture.invalid','fixture',1)");
  const tokenHead = [{ alg: 'HS256', typ: 'JWT' }, { account_id: 'parent' }]
    .map(value => Buffer.from(JSON.stringify(value)).toString('base64url')).join('.');
  const token = tokenHead + '.' + createHmac('sha256', secret).update(tokenHead).digest('base64url');
  const env = { DB, JWT_SECRET: secret, USAGE_PLAN_PREVIEW_ENABLED: 'true',
    USAGE_PLAN_BUDGET_PREVIEW_ENABLED: 'true' };
  const logs = [];
  const fetchWorker = async (path, method = 'GET', body, headers = {}) => {
    const response = await guardian.fetch(new Request('https://guardian.fixture.invalid' + path, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...headers },
    }), env, {});
    logs.push({ path, method, status: response.status, body });
    if (path.includes('/usage-plan/v1') && response.status >= 500) {
      console.error('isolated plan route failed', method, body?.operations?.map(item => item.type), await response.clone().json());
    }
    return response;
  };
  async function create(name) {
    const result = await fetchWorker('/profiles', 'POST', { name });
    const data = await result.json();
    assert.equal(result.status, 200, JSON.stringify(data));
    return data.profile.id;
  }
  const child = await create('隔离档案甲');
  const second = 'unselected-parent-fixture';
  const legacy = 'older-parent-fixture';
  const insertOldProfile = sqlite.prepare('INSERT INTO profiles (id,account_id,name,config,version,created_at,updated_at) VALUES (?,?,?,?,?,?,?)');
  insertOldProfile.run(second, 'parent', '隔离档案乙', '{}', 1, 1, 1);
  insertOldProfile.run(legacy, 'parent', '旧档案', '{}', 1, 1, 1);
  env.USAGE_PLAN_PREVIEW_PROFILE_IDS = legacy;
  const path = '/profiles/' + child + '/usage-plan/v1';
  const read = async () => (await fetchWorker(path)).json();
  const first = await read();
  const shift = (date, days) => new Date(Date.parse(date + 'T00:00Z') + days * 86400000).toISOString().slice(0, 10);
  let publication = 1, restSeconds = 1800, coverageComplete = !pendingOnly;
  env.USAGE_PLAN_EVIDENCE = { async fetch(request) {
    const { accountId, profileId, weekStart, through } = Object.fromEntries(new URL(request.url).searchParams);
    const days = [];
    const effectiveRevision = 'fixture:' + publication;
    for (let date = weekStart; date <= through; date = shift(date, 1)) {
      const sample = date === first.today;
      const evidenceCutoffMs = Date.parse(date + 'T00:00:00+08:00');
      const rows = sample ? [{ id: 'rest-fixture', category: 'rest', originalCategory: 'rest', quotaBucket: 'rest',
        seconds: restSeconds, endMs: evidenceCutoffMs, duplicateWeb: false }] : [];
      const source = { kind: 'web', source: 'isolated-web', manifestId: 'manifest-' + date,
        revision: 1, rawHash: 'f'.repeat(64), evidenceCutoffMs, factCount: rows.length,
        projectionHash: await canonicalHash({ effectiveRevision, rows }) };
      const manifest = { ...source, accountId, profileId, date, effectiveRevision, rows, published: true, originalVerified: true, complete: true };
      days.push({ date, coverageComplete, emptyKinds: ['application'], expected: [source], manifests: [manifest] });
    }
    return Response.json({ accountId, profileId, weekStart, through, effectiveRevision, days });
  } };
  if (saveOnly) {
    // 只请求隔离 Guardian，不启动浏览器。预览和提交之间独立推进用量依据。
    const initialConfig = sqlite.prepare('SELECT config, version FROM profiles WHERE id=?').get(child);
    const previewEdit = async (operation, pendingScope) => {
      const body = { expectedRevision: (await read()).revision, operations: [operation] };
      const result = await (await fetchWorker(path, 'POST', body)).json();
      assert.equal(result.canSave, true, JSON.stringify(result.blockers || result.code));
      if (pendingScope) {
        assert.ok(result.notifications?.some(notice => notice.code === 'PARENT_BUDGET_PENDING'
          && Object.entries(pendingScope).every(([key, value]) => notice[key] === value)),
        JSON.stringify(result.notifications));
      }
      return { ...body, proof: result.proof };
    };
    const submit = async (body, expected = 200, code) => {
      publication++;
      const response = await fetchWorker(path, 'PUT', body);
      const result = await response.json();
      assert.equal(response.status, expected, result.code);
      assert.equal(result.code, code);
      const saved = await read();
      if (expected === 200) {
        assert.equal(saved.revision, body.expectedRevision + 1);
        assert.deepEqual(saved.templates, result.templates);
        assert.deepEqual(saved.weeks, result.weeks);
      }
      return saved;
    };
    assert.equal((await read()).occupancy.days[first.today].actualRestSeconds, 1800);
    for (const kind of ['routine', 'budget']) {
      const entry = structuredClone(first.templates.library[kind][0]);
      if (kind === 'routine') entry.template.days[0].routines[0].name = '例程草稿';
      else entry.template.weekRest = 901;
      const draft = await previewEdit({ type: 'save-template', kind, ...entry });
      restSeconds++;
      const saved = await submit(draft);
      assert.deepEqual(saved.templates.library[kind][0].template, entry.template);
      assert.deepEqual(saved.weeks, first.weeks);
      await submit(draft, 409, 'PLAN_REVISION_CHANGED');
    }
    const nextMonday = first.weeks[1].days[0];
    const routines = structuredClone(nextMonday.routines);
    routines[0].name = '修改实际例程';
    const routine = await previewEdit({ type: 'actual-routines', date: nextMonday.date, routines });
    restSeconds++;
    assert.equal((await submit(routine)).weeks[1].days[0].routines[0].name, '修改实际例程');
    const dayEdit = { type: 'actual-budget', date: first.today, category: 'rest', patch: { standard: 185 } };
    const { rangeForStandard } = require('../../pages/budget-linkage.js');
    const starting = await read();
    const bandOf = saved => saved.week.days.find(day => day.date === first.today).budgets.rest;
    const baseline = { min: 120, standard: 120, max: 240, adjustable: true };
    let band = baseline;
    for (const standard of [120, 60, 120, 300]) {
      band = { ...band, ...rangeForStandard(band, standard), standard };
      const saved = await submit(await previewEdit({ ...dayEdit, patch: band }));
      assert.deepEqual(bandOf(saved), { min: standard, standard, max: standard * 2, adjustable: true });
      assert.equal(saved.week.weekRest, starting.week.weekRest);
      assert.deepEqual(saved.week.days.filter(day => day.date !== first.today),
        starting.week.days.filter(day => day.date !== first.today));
      assert.deepEqual(saved.templates, starting.templates);
    }
    await submit(await previewEdit({ ...dayEdit, patch: bandOf(starting) }));
    const today = await submit(await previewEdit(dayEdit));
    assert.equal(today.week.days.find(day => day.date === first.today).budgets.rest.standard, 185);
    const weekEdit = { type: 'actual-week', weekStart: first.weekStart, weekRest: 1301 };
    const stale = await previewEdit(weekEdit);
    restSeconds++;
    assert.equal((await submit(stale, 409, 'PLAN_PREVIEW_CHANGED')).revision, today.revision);
    assert.equal((await submit(await previewEdit(weekEdit))).week.weekRest, 1301);
    const future = await previewEdit({ ...dayEdit, date: nextMonday.date });
    restSeconds++;
    assert.equal((await submit(future)).weeks[1].days[0].budgets.rest.standard, 185);
    env.USAGE_PLAN_BUDGET_PREVIEW_ENABLED = 'false';
    const denied = { expectedRevision: (await read()).revision, operations: [{ ...weekEdit, weekRest: 900 }] };
    const blocked = await (await fetchWorker(path, 'POST', denied)).json();
    assert.equal(blocked.canSave, false);
    assert.equal(blocked.blockers[0].code, 'OCCUPANCY_UNKNOWN');
    assert.equal((await submit({ ...denied, proof: blocked.proof }, 422, 'PLAN_NOT_SAVABLE')).week.weekRest, 1301);
    env.USAGE_PLAN_BUDGET_PREVIEW_ENABLED = 'true';
    coverageComplete = false;
    publication++;
    const pendingDay = { ...dayEdit, patch: { standard: 180 } };
    const pendingWeek = { ...weekEdit, weekRest: 1300 };
    const dailyRest = saved => saved.week.days.find(day => day.date === first.today).budgets.rest.standard;
    assert.equal(dailyRest(await submit(await previewEdit(pendingDay, { date: first.today }))), 180);
    const pendingSaved = await submit(await previewEdit(pendingWeek, { weekStart: first.weekStart }));
    assert.equal(pendingSaved.week.weekRest, 1300);

    coverageComplete = true;
    restSeconds = 1300 * 60;
    publication++;
    for (const [operation, scope] of [
      [{ ...dayEdit, patch: { standard: 179 } }, { date: first.today }],
      [{ ...weekEdit, weekRest: 1299 }, { weekStart: first.weekStart }],
    ]) {
      const body = { expectedRevision: pendingSaved.revision, operations: [operation] };
      const overspent = await (await fetchWorker(path, 'POST', body)).json();
      assert.equal(overspent.canSave, false);
      assert.ok(overspent.blockers.some(blocker => blocker.code === 'BUDGET_EXCESS_WORSENED'
        && Object.entries(scope).every(([key, value]) => blocker[key] === value)),
      JSON.stringify(overspent.blockers));
      const unchanged = await submit({ ...body, proof: overspent.proof }, 422, 'PLAN_NOT_SAVABLE');
      assert.equal(unchanged.revision, pendingSaved.revision);
      assert.equal(dailyRest(unchanged), 180);
      assert.equal(unchanged.week.weekRest, 1300);
    }
    assert.deepEqual(sqlite.prepare('SELECT config, version FROM profiles WHERE id=?').get(child), initialConfig);
    console.log('PASS parent save: template library, actual routine, daily/weekly budget, stale guards, pending occupancy, recovered overspend');
  } else {
  const { chromium } = require(resolve(dependencies, 'playwright'));
  const historicalWeek = { ...first.week, weekStart: shift(first.weekStart, -7),
    days: first.week.days.map(day => ({ ...day, date: shift(day.date, -7) })) };
  sqlite.prepare('INSERT INTO usage_plan_weeks_v1 (profile_id,week_start,revision,data_json,updated_at) VALUES (?,?,?,?,?)')
    .run(child, historicalWeek.weekStart, first.revision, JSON.stringify(historicalWeek), 1);
  const beforeConfig = JSON.parse(sqlite.prepare('SELECT config FROM profiles WHERE id=?').get(child).config);
  const before = () => sqlite.prepare('SELECT count(*) AS count FROM usage_plan_weeks_v1').get().count;
  const initialWeekCount = before();
  const localPages = resolve('pages');
  server = createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    const candidate = resolve(localPages, '.' + (pathname === '/' ? '/index.html' : pathname));
    if (!candidate.startsWith(localPages + sep)) return res.writeHead(404).end();
    try {
      const types = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml' };
      res.writeHead(200, { 'content-type': types[extname(candidate)] || 'application/octet-stream' });
      res.end(await readFile(candidate));
    } catch { res.end(); }
  });
  await new Promise((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done));
  const origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server'] });
  const context = await browser.newContext({ viewport: { width: 1380, height: 960 } });
  await context.addInitScript(({ token, child }) => {
    localStorage.setItem('toc_session', JSON.stringify({ token, email: 'parent@fixture.invalid' }));
    localStorage.setItem('toc_currentProfileId', JSON.stringify(child));
  }, { token, child });
  let delay = false;
  let release;
  let intercepted;
  let holdDailyPreview;
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const workerOrigin = url.hostname === 'guardian-api.william-xia-cn.workers.dev';
    if (!workerOrigin && url.origin !== origin) return route.abort();
    if (!workerOrigin && !url.pathname.startsWith('/profiles/')) return route.continue();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: {
      'access-control-allow-origin': origin, 'access-control-allow-methods': 'GET,POST,PUT,OPTIONS',
      'access-control-allow-headers': 'authorization,content-type,if-match' } });
    const response = await fetchWorker(url.pathname + url.search, request.method(),
      request.postData() ? JSON.parse(request.postData()) : undefined,
      { Authorization: request.headers().authorization || '' });
    if (delay && request.method() === 'GET' && url.pathname === path) {
      delay = false;
      intercepted();
      await new Promise(resolve => { release = resolve; });
    }
    if (holdDailyPreview && request.method() === 'POST' && url.pathname === path) {
      const hold = holdDailyPreview;
      holdDailyPreview = null;
      hold.arrived();
      await hold.release;
    }
    await route.fulfill({ status: response.status, headers: { 'content-type': 'application/json',
      'access-control-allow-origin': origin }, body: await response.text() }).catch(error => {
      if (!context.pages().some(page => !page.isClosed())) return;
      throw error;
    });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => {
    errors.push(error.message);
    console.error(error);
  });
  const clickPage = name => page.locator('.nav-item[data-page="' + name + '"]').click();
  const status = page.locator('#time-management-status');
  const editor = page.locator('#time-management-editor');
  const confirm = editor.getByRole('button', { name: '确认保存' });
  const preview = async () => {
    await editor.getByRole('button', { name: '预览变更' }).click();
    await confirm.waitFor();
    assert.equal(await editor.getByRole('button', { name: '预览变更' }).count(), 0);
    assert.equal(await editor.getByRole('button', { name: '已预览' }).isDisabled(), true);
    assert.ok(await confirm.evaluate(button => {
      const rect = button.getBoundingClientRect();
      const dialog = button.closest('dialog').getBoundingClientRect();
      return rect.top >= dialog.top && rect.bottom <= dialog.bottom && rect.right <= dialog.right;
    }), '确认保存应在弹窗可见区域内');
  };
  const save = async () => {
    await confirm.click();
    await editor.waitFor({ state: 'hidden' });
    await status.getByText(/计划已保存/).waitFor();
  };
  const drag = async (surface, delta) => {
    await surface.scrollIntoViewIfNeeded();
    const [x,y] = await surface.evaluate((target, direction) => {
      const box = target.getBoundingClientRect();
      for (let y = box.top + 4; y < box.bottom - 3; y += 4) {
        for (let x = box.left + 105; x < box.right - 105; x += 10) {
          const node = document.elementFromPoint(x,y);
          if (target.contains(node) && !node.closest('button, input, select, summary, label, a')) return [x,y];
        }
      }
      throw new Error('No draggable point: ' + target.className + ' / ' + direction);
    }, delta);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + (delta > 0 ? -90 : 90), y + 2, { steps: 7 });
    await page.mouse.up();
  };
  const openPlan = async () => {
    await clickPage('time-management');
    await status.getByText(/计划修订/).waitFor();
  };
  await page.goto(origin + '/?usagePlanPreview=1');
  await page.locator('#current-profile-name').getByText('隔离档案甲').waitFor();
  await openPlan();
  assert.equal(before(), initialWeekCount, 'GET must not create or replace plan storage');
  assert.equal(logs.filter(item => item.path.startsWith(path) && item.method !== 'GET').length, 0);

  const budgetWorkbench = kind => page.locator('.tm-budget-workbench[data-budget-scope="' + kind + '"]');
  const disableBudgetLinkage = async kind => {
    await budgetWorkbench(kind).locator('.tm-link-toggle').uncheck();
  };
  if (pendingOnly) {
    await page.getByRole('tab', { name: '时间预算管理' }).click();
    const actual = budgetWorkbench('actual');
    const input = actual.getByLabel('整周休息预算（分钟）');
    assert.equal(await input.inputValue(), '1260');
    await input.fill('1140');
    await actual.getByRole('button', { name: '预览保存', exact: true }).click();
    await confirm.waitFor();
    await editor.getByText(/待核用量补齐后/).waitFor();
    await editor.getByText(/2026-12-21 起的整周.*1260 分钟 → 1140 分钟/).waitFor();
    await editor.getByText(/2026-12-22.*部分用量待核.*180 分钟 → 163 分钟/).waitFor();
    assert.equal(logs.filter(row => row.method === 'PUT').length, 0);
    await page.screenshot({ path: resolve(out, 'pending-budget.png') });
    await save();
    const current = await read();
    assert.equal(current.week.weekRest, 1140);
    assert.deepEqual(current.week.days.map(d => d.budgets.rest.standard), [180,163,163,163,163,163,163]);
    assert.equal(current.occupancy.weekRemainingSeconds, null);
    assert.equal(logs.filter(row => row.method === 'PUT').length, 1);
    assert.deepEqual(errors, []);
    console.log('PASS pending budget: linked preview, explicit save once, daily/weekly readback');
  } else if (budgetLinkageOnly) {
    const budgetPanel = page.locator('#time-panel-budget');
    const actual = budgetWorkbench('actual');
    const template = budgetWorkbench('template');
    const toggle = bench => bench.locator('.tm-link-toggle');
    const weekInput = bench => bench.locator('.tm-week-budget').getByLabel('整周休息预算（分钟）');
    const cell = (bench, index) => bench.locator('.tm-budget-cell[data-day="' + index + '"]');
    const values = bench => bench.locator('.tm-budget-cell input[type=range]').evaluateAll(inputs =>
      inputs.map(input => Number(input.value)));
    const sum = numbers => numbers.reduce((total, value) => total + value, 0);
    const planWrites = method => logs.filter(item => item.path.startsWith(path) && item.method === method);
    const guardedSave = async bench => {
      const beforePosts = planWrites('POST').length;
      const beforePuts = planWrites('PUT').length;
      await bench.locator('.tm-week-budget').getByRole('button', { name: '预览保存', exact: true }).click();
      await confirm.waitFor();
      assert.equal(planWrites('POST').length, beforePosts + 1);
      assert.equal(planWrites('PUT').length, beforePuts, 'preview must not save the draft');
      await save();
      assert.equal(planWrites('PUT').length, beforePuts + 1, 'the complete draft is written once');
      assert.equal(planWrites('PUT').at(-1).status, 200);
      return planWrites('PUT').at(-1).body.operations;
    };

    await page.getByRole('tab', { name: '时间预算管理' }).click();
    await budgetPanel.getByRole('button', { name: '上一周' }).click();
    await budgetPanel.getByText(historicalWeek.weekStart + ' 至', { exact: false }).waitFor();
    const historicalCard = budgetPanel.locator('.tm-card').filter({
      has: page.getByRole('heading', { name: '实际周预算', exact: true }),
    });
    assert.equal(await historicalCard.locator('.tm-week-budget,.tm-link-toggle,.tm-pin,input[type=range],.tm-minus,.tm-plus').count(), 0);
    assert.equal(await historicalCard.getByRole('button', { name: '编辑', exact: true }).count(), 0);
    await budgetPanel.getByRole('button', { name: '本周', exact: true }).click();
    await budgetPanel.getByText(first.weekStart + ' 至', { exact: false }).waitFor();
    const elapsed = first.week.days.filter(day => day.date < first.today);
    await weekInput(actual).fill(String(Math.round(first.week.weekRest * 0.9)));
    for (const [index] of elapsed.entries()) {
      assert.equal(await cell(actual, index).locator('button,input').count(), 0);
      assert.match(await cell(actual, index).innerText(), /历史只读/);
    }
    assert.equal(await actual.locator('.tm-budget-cell.tm-connected').count(), 7 - elapsed.length);
    await actual.locator('.tm-week-budget').getByRole('button', { name: '取消', exact: true }).click();
    await budgetPanel.getByRole('button', { name: '下一周' }).click();
    const originalWeek = first.weeks[1];
    await budgetPanel.getByText(originalWeek.weekStart + ' 至', { exact: false }).waitFor();
    assert.equal(await toggle(actual).isChecked(), true);

    const originalActual = await values(actual);
    assert.deepEqual(originalActual, originalWeek.days.map(day => day.budgets.rest.standard));
    assert.ok(await actual.locator('.tm-scroll').evaluate(el => el.scrollWidth <= el.clientWidth),
      'desktop must show all seven dates together');
    const writesBeforeDrag = planWrites('PUT').length + planWrites('POST').length;
    const slider = cell(actual, 1).locator('input[type=range]');
    await slider.scrollIntoViewIfNeeded();
    const rect = await slider.boundingBox();
    await page.mouse.move(rect.x + rect.width * .75, rect.y + rect.height / 2);
    await page.mouse.down();
    await page.mouse.move(rect.x + rect.width * .60, rect.y + rect.height / 2, { steps: 6 });
    await page.mouse.up();
    const dragged = await values(actual);
    assert.ok(dragged[1] < originalActual[1]);
    assert.equal(sum(dragged), sum(originalActual));
    await actual.locator('.tm-week-budget').getByRole('button', { name: '取消', exact: true }).click();
    assert.deepEqual(await values(actual), originalActual);
    assert.equal(planWrites('PUT').length + planWrites('POST').length, writesBeforeDrag);
    await cell(actual, 5).locator('.tm-pin').click();
    const updatedWeek = Math.round(originalWeek.weekRest * 0.9);
    await weekInput(actual).fill(String(updatedWeek));
    const scaled = await values(actual);
    assert.deepEqual(scaled, originalWeek.days.map(({ budgets }, i) => i === 5 ? budgets.rest.standard :
      Math.min(budgets.rest.max ?? 1440, Math.max(budgets.rest.min, Math.round(budgets.rest.standard * updatedWeek / originalWeek.weekRest)))));
    assert.ok(scaled.some((value, i) => value !== originalActual[i]), 'at least one unpinned day visibly scales');

    await cell(actual, 1).locator('.tm-plus').click();
    const moved = await values(actual);
    assert.equal(moved[0], scaled[0], 'earlier dates do not receive reverse adjustments');
    assert.equal(moved[1], scaled[1] + 5);
    assert.equal(moved[5], scaled[5], 'the fixed day does not participate');
    assert.ok(moved.slice(2).some((number, i) => number < scaled[i + 2]));
    assert.equal(sum(moved), sum(scaled), 'raising one day takes the same amount from subsequent dates');
    assert.equal(Number(await weekInput(actual).inputValue()), updatedWeek);
    await page.screenshot({ path: resolve(out, 'budget-linkage-connected.png'), fullPage: true });
    await cell(actual, 5).locator('.tm-minus').click();
    const manuallyFixed = await values(actual);
    assert.deepEqual(manuallyFixed, moved.map((value, i) => i === 5 ? value - 5 : value));
    await disableBudgetLinkage('actual');
    await cell(actual, 2).locator('.tm-plus').click();
    const finalActual = await values(actual);
    assert.deepEqual(finalActual, manuallyFixed.map((value, i) => i === 2 ? value + 5 : value));

    await page.screenshot({ path: resolve(out, 'budget-linkage-desktop.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 850 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true,
      'only the budget workbench may scroll horizontally');
    await actual.evaluate(el => window.scrollBy(0, el.getBoundingClientRect().top - 75));
    await page.screenshot({ path: resolve(out, 'budget-linkage-mobile.png') });
    const actualOps = await guardedSave(actual);
    assert.equal(actualOps.filter(op => op.type === 'actual-week').length, 1);
    assert.equal(actualOps.filter(op => op.type === 'actual-budget').length,
      finalActual.filter((value, i) => value !== originalActual[i]).length);
    const afterActual = await read();
    assert.equal(afterActual.weeks[1].weekRest, updatedWeek);
    assert.deepEqual(afterActual.weeks[1].days.map(day => day.budgets.rest.standard), finalActual);
    assert.deepEqual(afterActual.weeks[1].days.map(day => day.budgets.rest.adjustable),
      originalWeek.days.map(day => day.budgets.rest.adjustable));
    assert.deepEqual(afterActual.week, first.week);
    assert.deepEqual(afterActual.templates, first.templates);
    await page.reload();
    await openPlan();
    await page.getByRole('tab', { name: '时间预算管理' }).click();
    await budgetPanel.getByRole('button', { name: '下一周' }).click();
    await budgetPanel.getByText(originalWeek.weekStart + ' 至', { exact: false }).waitFor();
    assert.deepEqual(await values(actual), finalActual);
    assert.equal(Number(await weekInput(actual).inputValue()), updatedWeek);

    await page.setViewportSize({ width: 1380, height: 960 });
    await budgetPanel.getByText('预算模板', { exact: true }).click();
    assert.equal(await toggle(template).isChecked(), true);
    const originalTemplate = afterActual.templates.library.budget[0];
    const templateStandards = await values(template);
    await cell(template, 5).locator('.tm-pin').click();
    const templateWeek = Math.round(originalTemplate.template.weekRest * 0.9);
    await weekInput(template).fill(String(templateWeek));
    const templateScaled = await values(template);
    assert.equal(templateScaled[5], templateStandards[5]);
    assert.ok(templateScaled.some((value, i) => value !== templateStandards[i]));
    await page.screenshot({ path: resolve(out, 'budget-linkage-template.png'), fullPage: true });
    const templatePosts = planWrites('POST').length;
    const templatePuts = planWrites('PUT').length;
    await cell(template, 1).getByRole('button', { name: '编辑', exact: true }).click();
    await editor.getByLabel('标准预算（分钟）').fill(String(templateScaled[1] + 5));
    await preview();
    assert.equal(planWrites('POST').length, templatePosts + 1);
    assert.equal(planWrites('PUT').length, templatePuts);
    await save();
    assert.equal(planWrites('PUT').length, templatePuts + 1);
    assert.deepEqual(planWrites('PUT').at(-1).body.operations.map(op => [op.type, op.kind]),
      [['save-template', 'budget']]);
    const afterTemplate = await read();
    const templateSaved = afterTemplate.templates.library.budget.find(entry => entry.id === originalTemplate.id);
    assert.equal(templateSaved.template.weekRest, templateWeek);
    assert.equal(templateSaved.template.days[1].rest.standard, templateScaled[1] + 5);
    assert.equal(templateSaved.template.days[5].rest.standard, templateScaled[5]);
    assert.deepEqual(afterTemplate.weeks, afterActual.weeks, 'saving a template never applies it to actual weeks');
    await page.reload();
    await openPlan();
    await page.getByRole('tab', { name: '时间预算管理' }).click();
    await budgetPanel.getByText('预算模板', { exact: true }).click();
    assert.deepEqual(await values(template), templateSaved.template.days.map(day => day.rest.standard));
    assert.equal(Number(await weekInput(template).inputValue()), templateWeek);
    assert.deepEqual(errors, []);
    console.log('PASS actual and template budget linkage: scale, pins, reverse adjustment, one save, readback, desktop and mobile');
  } else if (dailyPreviewOnly) {
    await page.setViewportSize({ width: 390, height: 680 });
    const openActualDay = async () => {
      await page.getByRole('tab', { name: '时间预算管理' }).click();
      const actual = page.locator('.tm-card').filter({
        has: page.getByRole('heading', { name: '实际周预算', exact: true }),
      });
      await disableBudgetLinkage('actual');
      await actual.getByRole('button', { name: '编辑', exact: true }).first().click();
      await editor.getByRole('heading', { name: new RegExp(first.today) }).waitFor();
    };
    await openActualDay();
    const standard = editor.getByLabel('标准预算（分钟）');
    const previewButton = editor.getByRole('button', { name: '预览变更' });
    const messages = editor.getByRole('alert');
    const previewCalls = () => logs.filter(item => item.path.startsWith(path) && item.method === 'POST');
    const countBefore = previewCalls().length;
    await standard.fill('1441');
    await previewButton.click();
    assert.equal(await standard.evaluate(input => input.validity.rangeOverflow), true);
    assert.equal(previewCalls().length, countBefore);
    assert.equal(await confirm.isVisible(), false);
    assert.match(await messages.textContent(), /0–1440 分钟/);
    assert.equal(await standard.inputValue(), '1441');
    await page.screenshot({ path: resolve(out, 'daily-range.png') });

    const startHeldPreview = async () => {
      let arrived, release;
      const arrival = new Promise(resolve => { arrived = resolve; });
      holdDailyPreview = { arrived, release: new Promise(resolve => { release = resolve; }) };
      await previewButton.click();
      await arrival;
      return release;
    };
    await standard.fill('189');
    let finishPreview = await startHeldPreview();
    await standard.fill('189.0');
    finishPreview();
    await editor.getByRole('button', { name: '正在预览…' }).waitFor({ state: 'hidden' });
    assert.equal(await confirm.isVisible(), true, 'formatting alone preserves the preview response');
    await standard.fill('189.00');
    assert.equal(await confirm.isVisible(), true, 'formatting alone also preserves a completed preview');
    await standard.fill('188');
    finishPreview = await startHeldPreview();
    await standard.fill('187');
    finishPreview();
    await editor.getByRole('button', { name: '正在预览…' }).waitFor({ state: 'hidden' });
    assert.equal(await confirm.isVisible(), false, 'a stale response must not restore confirmation');
    assert.equal(await messages.textContent(), '预算已修改，请重新预览后确认。');
    assert.equal(await standard.inputValue(), '187');
    await standard.fill('');
    await standard.pressSequentially('187');
    assert.equal(await messages.textContent(), '预算已修改，请重新预览后确认。',
      'the re-preview instruction survives subsequent keystrokes after the old request completes');
    assert.equal(logs.filter(item => item.path.startsWith(path) && item.method === 'PUT').length, 0);
    await page.screenshot({ path: resolve(out, 'daily-repreview.png') });
    const max = editor.getByLabel('调整上限（分钟）');
    const previousMax = await max.inputValue();
    await max.fill('186');
    await previewButton.click();
    await editor.getByRole('button', { name: '正在预览…' }).waitFor({ state: 'hidden' });
    assert.equal(previewCalls().at(-1).status, 422);
    assert.equal(await messages.textContent(), '请检查下限、标准预算和上限。');
    await max.fill(previousMax);

    await standard.fill('190');
    await preview();
    assert.equal(previewCalls().length, countBefore + 4);
    assert.equal(previewCalls().at(-1).status, 200);
    assert.equal(previewCalls().at(-1).body.operations[0].date, first.today);
    assert.equal(previewCalls().at(-1).body.operations[0].category, 'rest');
    assert.equal(previewCalls().at(-1).body.operations[0].type, 'actual-budget');
    assert.equal(previewCalls().at(-1).body.operations[0].patch.standard, 190);
    await page.screenshot({ path: resolve(out, 'daily-confirm.png') });
    await save();
    const after = await read();
    assert.equal(after.week.days.find(day => day.date === first.today).budgets.rest.standard, 190);
    assert.deepEqual(after.week.days.filter(day => day.date !== first.today),
      first.week.days.filter(day => day.date !== first.today));
    assert.deepEqual(after.templates, first.templates);
    await page.reload();
    await openPlan();
    await openActualDay();
    assert.equal(await standard.inputValue(), '190');
    await standard.fill('170');
    await preview();
    await editor.getByText(first.today + ' 日余额 · 160 分钟 → 140 分钟', { exact: true }).waitFor();
    await editor.getByText(first.weekStart + ' 当周余额 · 1230 分钟 → 1230 分钟', { exact: true }).waitFor();
    await page.screenshot({ path: resolve(out, 'daily-decrease-confirm.png') });
    await save();
    const decreased = await read();
    assert.equal(decreased.week.days.find(day => day.date === first.today).budgets.rest.standard, 170);
    assert.equal(decreased.week.weekRest, after.week.weekRest);
    assert.equal(decreased.occupancy.days[first.today].dailyRemainingSeconds, 140 * 60);
    assert.equal(decreased.occupancy.weekRemainingSeconds, after.occupancy.weekRemainingSeconds);
    assert.deepEqual(decreased.templates, after.templates);
    await page.reload();
    await openPlan();
    await openActualDay();
    assert.equal(await standard.inputValue(), '170');
    assert.deepEqual(errors, []);
    console.log('PASS actual daily preview, confirm, Guardian readback and page reload');
  } else {
  const routine = page.locator('#time-panel-routine');
  await routine.locator('.tm-summary-label').getByText('当前例程模板', { exact: true }).click();
  await page.screenshot({ path: resolve(out, 'routine-desktop.png'), fullPage: true });
  await routine.getByRole('heading', { name: '实际周例程', exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: resolve(out, 'routine-actual-desktop.png') });
  await routine.getByText('操作', { exact: true }).click();
  await routine.getByRole('button', { name: '复制为新模板' }).click();
  await editor.getByLabel('模板名称').fill('课外安排');
  await preview();
  assert.equal((await read()).revision, first.revision);
  await editor.getByLabel('模板名称').fill('课外例程');
  assert.equal(await confirm.isVisible(), false, 'editing invalidates proof');
  await preview();
  await save();
  const created = await read();
  assert.equal(created.templates.library.routine.length, 2);
  assert.equal(created.templates.library.routine[1].name, '课外例程');
  assert.deepEqual(created.week, first.week, 'template library changes do not update active weekly snapshots');

  const routineToolbar = routine.locator('.tm-toolbar');
  await routineToolbar.getByText('课外例程', { exact: true }).waitFor();
  await routineToolbar.getByText('未生效', { exact: true }).waitFor();
  assert.equal(await routine.locator('.tm-summary-label').getByText('当前生效', { exact: true }).count(), 1);
  assert.equal(await routineToolbar.getByRole('button', { name: /默认例程/ }).count(), 1);
  await drag(routineToolbar, 1);
  await routineToolbar.getByText('当前生效', { exact: true }).waitFor();
  await drag(routineToolbar, 1);
  await routineToolbar.getByText('课外例程', { exact: true }).waitFor();
  await routine.getByText('操作', { exact: true }).click();
  await routine.getByRole('button', { name: '应用模板' }).click();
  const nextWeek = created.weeks[1].weekStart;
  await editor.getByLabel('生效日期（北京时间）').fill(nextWeek);
  await preview();
  await save();
  assert.equal((await read()).templates.routines.find(row => row.start === nextWeek).templateName, '课外例程');

  await drag(routine.locator('.tm-period-bar'), 1);
  await routine.getByText(nextWeek + ' 至', { exact: false }).waitFor();
  const actualDay = routine.locator('.tm-card').last().locator('.tm-day').first();
  await actualDay.getByRole('button', { name: /睡觉时间/ }).click();
  await editor.getByLabel('名称', { exact: true }).fill('家长实际例程');
  const openCategories = editor.getByRole('group', { name: '时段开放归类（始终开放学习）' });
  await openCategories.getByLabel('复合').check();
  await editor.getByLabel('允许孩子自主调整', { exact: true }).check();
  const flexibleCategories = editor.getByRole('group', { name: '允许孩子调整的归类' });
  assert.equal(await flexibleCategories.getByLabel('复合').isChecked(), true, 'first enable copies currently selected categories');
  await openCategories.getByLabel('复合').uncheck();
  assert.equal(await flexibleCategories.getByLabel('复合').isChecked(), true, 'subsequent opening edits leave the grant independent');
  await flexibleCategories.getByLabel('复合').uncheck();
  await flexibleCategories.getByLabel('休息').check();
  await preview();
  await save();
  const actual = (await read()).weeks[1].days[0];
  assert.equal(actual.routines[0].name, '家长实际例程');
  assert.deepEqual(actual.routines[0].open, []);
  assert.deepEqual(actual.allow.find(row => row.start === 0).open, ['rest']);
  const editedRow = actualDay.getByRole('button', { name: /家长实际例程/ });
  await editedRow.click();
  await editor.getByLabel('结束时间', { exact: true }).fill('08:00');
  await editor.getByRole('button', { name: '预览变更' }).click();
  await editor.getByRole('alert').getByText(/与已有例程重叠/).waitFor();
  await editor.getByRole('button', { name: '取消' }).click();
  await editedRow.click();
  await editor.getByLabel('结束时间', { exact: true }).fill('06:30');
  await preview();
  await save();
  assert.equal((await read()).weeks[1].days[0].routines[0].end, 390);

  await page.getByRole('tab', { name: '时间预算管理' }).click();
  const budget = page.locator('#time-panel-budget');
  await budget.getByRole('heading', { name: '预算管理-休息时间', exact: true }).waitFor();
  assert.equal(await budget.getByText('设置休息的日预算和周预算。特别说明，当复合时间不够时会自动借用休息时间的预算。', { exact: true }).count(), 1);
  await budget.getByText('预算模板', { exact: true }).click();
  await page.screenshot({ path: resolve(out, 'budget-desktop.png'), fullPage: true });
  const actualBudget = budget.locator('.tm-card').filter({ has: page.getByRole('heading', { name: '实际周预算', exact: true }) });
  const weekBudget = actualBudget.locator('.tm-week-budget');
  const previewWeekBudget = async value => {
    await disableBudgetLinkage('actual');
    await weekBudget.getByLabel('整周休息预算（分钟）').fill(value);
    assert.equal(await editor.isVisible(), false, 'actual amount input stays inline');
    await weekBudget.getByRole('button', { name: '预览保存' }).click();
    await confirm.waitFor();
    await editor.getByText('余额变化', { exact: true }).waitFor();
  };
  await previewWeekBudget('1300');
  const current = await read();
  const reply = await fetchWorker(path, 'POST', { expectedRevision: current.revision,
    operations: [{ type: 'save-template', kind: 'budget', id: 'competing', name: '并发预算', template: current.budgetTemplate }] });
  assert.equal(reply.status, 200);
  const concurrent = await reply.json();
  assert.equal((await fetchWorker(path, 'PUT', { expectedRevision: current.revision,
    operations: [{ type: 'save-template', kind: 'budget', id: 'competing', name: '并发预算', template: current.budgetTemplate }],
    proof: concurrent.proof })).status, 200);
  await confirm.click();
  await editor.getByRole('alert').getByText(/修订已变化/).waitFor();
  await editor.getByRole('button', { name: '取消' }).click();
  page.once('dialog', dialog => dialog.accept());
  await budget.getByRole('button', { name: '本周' }).click();
  await status.getByText(/计划修订/).waitFor();
  await drag(budget.locator('.tm-period-bar'), 1);
  await budget.getByText(nextWeek + ' 至', { exact: false }).waitFor();
  await previewWeekBudget('1300');
  await save();
  assert.equal((await read()).weeks[1].weekRest, 1300);
  await actualBudget.getByRole('button', { name: '编辑', exact: true }).first().click();
  await editor.getByRole('heading', { name: new RegExp(nextWeek) }).waitFor();
  await editor.getByRole('button', { name: '取消' }).click();
  const budgetToolbar = budget.locator('.tm-toolbar');
  await drag(budgetToolbar, 1);
  await budgetToolbar.getByText('并发预算', { exact: true }).waitFor();
  await budgetToolbar.getByText('未生效', { exact: true }).waitFor();
  const templateBudget = budget.locator('.tm-card').first().locator('.tm-week-budget');
  await disableBudgetLinkage('template');
  await templateBudget.getByLabel('整周休息预算（分钟）').fill('1430');
  await templateBudget.getByRole('button', { name: '预览保存' }).click();
  await confirm.waitFor();
  await save();
  assert.equal((await read()).templates.library.budget.find(entry => entry.id === 'competing').template.weekRest, 1430);
  assert.equal((await read()).weeks[1].weekRest, 1300, 'inline template budget save does not replace effective plan');
  await disableBudgetLinkage('template');
  await budget.locator('.tm-card').first().getByRole('button', { name: '编辑', exact: true }).first().click();
  await editor.getByLabel('标准预算（分钟）').fill('195');
  await preview();
  await save();
  await budgetToolbar.getByText('操作', { exact: true }).click();
  await budgetToolbar.getByRole('button', { name: '应用模板', exact: true }).click();
  assert.equal(await editor.getByLabel('生效日期（北京时间）').inputValue(), nextWeek);
  await preview();
  await editor.getByText(nextWeek + ' 日余额 · 待核 → 待核', { exact: true }).waitFor();
  await editor.getByText(nextWeek + ' 当周余额 · 待核 → 待核', { exact: true }).waitFor();
  await save();
  const appliedBudget = (await read()).weeks[1];
  assert.equal(appliedBudget.weekRest, 1430);
  assert.equal(appliedBudget.days[0].budgets.rest.standard, 195);
  await budget.getByRole('button', { name: '本周', exact: true }).click();
  await budget.getByText(first.weekStart + ' 至', { exact: false }).waitFor();
  await disableBudgetLinkage('actual');
  await actualBudget.getByRole('button', { name: '编辑', exact: true }).first().click();
  await editor.getByRole('heading', { name: new RegExp(first.today) }).waitFor();
  await editor.getByLabel('标准预算（分钟）').fill('190');
  await preview();
  await editor.getByText(first.today + ' 日余额 · 150 分钟 → 160 分钟', { exact: true }).waitFor();
  await editor.getByText(first.weekStart + ' 当周余额 · 1230 分钟 → 1230 分钟', { exact: true }).waitFor();
  await page.screenshot({ path: resolve(out, 'budget-balances-preview.png') });
  await editor.getByRole('button', { name: '取消' }).click();
  assert.equal(await budget.getByText('复合时间预算', { exact: true }).count(), 1);
  await budget.getByText('在线总额', { exact: true }).click();
  await budget.getByLabel('周一（分钟）', { exact: true }).fill('550');
  await budget.getByRole('button', { name: '保存在线总额' }).click();
  await budget.getByText('配置已保存并读回核对。').waitFor();
  const withOnline = JSON.parse(sqlite.prepare('SELECT config FROM profiles WHERE id=?').get(child).config);
  assert.equal(withOnline.timeQuota.daily.monday.onlineMinutes, 550);
  assert.deepEqual(withOnline.timeQuota.daily.monday.restMinutes, beforeConfig.timeQuota.daily.monday.restMinutes);
  assert.deepEqual(withOnline.timeQuota.weekly, beforeConfig.timeQuota.weekly);

  await page.getByRole('tab', { name: '其他配置' }).click();
  const settings = page.locator('#time-panel-settings');
  await settings.getByText('强行使用管理 · 只读', { exact: true }).waitFor().catch(async error => {
    console.error(await settings.innerText(), logs.filter(item => item.path.endsWith('/config')));
    throw error;
  });
  assert.equal(await settings.locator('#save-autonomy-btn').count(), 0);
  await settings.getByLabel('正常进入休息前确认').uncheck();
  await settings.getByRole('button', { name: '保存进入提醒' }).click();
  await settings.getByText('配置已保存并读回核对。').waitFor();
  const afterConfig = JSON.parse(sqlite.prepare('SELECT config FROM profiles WHERE id=?').get(child).config);
  assert.equal(afterConfig.autonomyConfig.restrictedEntryConfirmationRequired, false);
  for (const key of ['timeQuota', 'downtimeConfig', 'forcedUsePolicyV1', 'timeWindows']) {
    assert.deepEqual(afterConfig[key], withOnline[key], key);
  }
  await settings.locator('#daily-rest-enabled + .toggle-track').click();
  assert.equal(await settings.locator('#daily-rest-enabled').isChecked(), true);
  await settings.locator('#daily-rest-first').fill('105');
  await settings.getByRole('button', { name: '保存累计提醒' }).click();
  await page.getByText('累计提醒已保存并核对', { exact: true }).waitFor();
  const withReminder = JSON.parse(sqlite.prepare('SELECT config FROM profiles WHERE id=?').get(child).config);
  assert.equal(withReminder.restConfig.firstReminderMinutes, 105);
  assert.equal(withReminder.restConfig.weeklyFirstReminderMinutes, beforeConfig.restConfig.weeklyFirstReminderMinutes);
  await settings.locator('#downtime-enabled + .toggle-track').click();
  assert.equal(await settings.locator('#downtime-enabled').isChecked(), false);
  await settings.getByRole('button', { name: '保存停用时间' }).click();
  await page.getByText('停用时间配置已保存，网站执行需新控件支持', { exact: true }).waitFor();
  const withDowntime = JSON.parse(sqlite.prepare('SELECT config FROM profiles WHERE id=?').get(child).config);
  assert.deepEqual(withDowntime.downtimeConfig, { ...beforeConfig.downtimeConfig, enabled: false });
  assert.deepEqual(withDowntime.forcedUsePolicyV1, beforeConfig.forcedUsePolicyV1);
  await page.screenshot({ path: resolve(out, 'settings-desktop.png'), fullPage: true });
  await settings.getByRole('heading', { name: '强行使用管理 · 只读', exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: resolve(out, 'settings-forced-desktop.png') });
  await clickPage('rules');
  await page.locator('#usage-plan-preview-entry').waitFor();
  assert.equal(await page.locator('#page-rules').locator('#daily-rest-settings').count(), 1);
  assert.equal(await page.locator('#page-rules').locator('#downtime-fields').count(), 1);

  await page.setViewportSize({ width: 390, height: 850 });
  await openPlan();
  await page.getByRole('tab', { name: '时间例程管理' }).click();
  await routine.getByRole('button', { name: '上一周' }).click();
  await routine.getByText(historicalWeek.weekStart + ' 至', { exact: false }).waitFor();
  const historical = routine.locator('.tm-card').last();
  assert.equal(await historical.getByText('历史只读', { exact: true }).count(), 7);
  assert.equal(await historical.locator('.tm-day button').count(), 0);
  await page.getByRole('tab', { name: '时间预算管理' }).click();
  assert.equal(await budget.locator('.tm-week-budget').count(), 1, 'only the template is editable while viewing history');
  await page.getByRole('tab', { name: '时间例程管理' }).click();
  await routine.getByRole('button', { name: '本周' }).click();
  await routine.getByText(first.weekStart + ' 至', { exact: false }).waitFor();
  await page.screenshot({ path: resolve(out, 'routine-mobile.png'), fullPage: true });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'only week calendar scrolls');
  const observed = new Promise(resolve => { intercepted = resolve; });
  delay = true;
  await routine.getByRole('button', { name: '本周' }).click();
  await observed;
  await page.locator('#profile-selector-btn').click();
  await page.locator('.profile-option[data-id="' + second + '"]').click();
  await status.getByText('当前档案的时间计划暂未开放。').waitFor();
  const stale = page.waitForResponse(response => response.url().includes(path));
  release();
  await stale;
  assert.equal(await routine.getByText('家长实际例程', { exact: false }).count(), 0);
  await page.locator('#profile-selector-btn').click();
  await page.locator('.profile-option[data-id="' + legacy + '"]').click();
  await status.getByText(/计划修订 0/).waitFor();
  assert.equal(sqlite.prepare('SELECT count(*) n FROM usage_plan_weeks_v1 WHERE profile_id=?').get(legacy).n, 0);
  if (!(await routine.locator('.tm-toolbar').isVisible())) {
    await routine.locator('.tm-summary-label').click();
  }
  await routine.getByText('操作', { exact: true }).click();
  await routine.getByRole('button', { name: '复制为新模板' }).click();
  await editor.getByLabel('模板名称').fill('首个旧档案模板');
  await preview();
  await editor.getByText(/首次保存会同时初始化本周和下周的基线周表/).waitFor();
  assert.equal(sqlite.prepare('SELECT count(*) n FROM usage_plan_weeks_v1 WHERE profile_id=?').get(legacy).n, 0);
  await page.screenshot({ path: resolve(out, 'routine-initialization-mobile.png') });
  await save();
  assert.equal(sqlite.prepare('SELECT count(*) n FROM usage_plan_weeks_v1 WHERE profile_id=?').get(legacy).n, 2);
  assert.deepEqual(errors, []);
  console.log('PASS actual Guardian / real Chrome: read, save/apply library, preserved effective plan, day permission, stale proof, budget, isolated config, legacy access, mobile, profile swap');
  }
  }
} finally {
  await browser?.close();
  if (server) await new Promise(done => server.close(done));
  sqlite.close();
  await rm(scratch, { recursive: true, force: true });
}
