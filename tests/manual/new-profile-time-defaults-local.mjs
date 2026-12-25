import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { clock, addDays } from '../../workers/src/services/usagePlanCalendar.mjs';
import { TIME_WINDOW_DAYS } from '../../extension/core/time-windows.js';

const require = createRequire(import.meta.url);
const deps = process.env.USAGE_PLAN_DEPS || resolve('node_modules');
const workerDeps = process.env.USAGE_PLAN_WORKER_DEPS || resolve('app-runtime-management/backend/node_modules');
const { build } = require(resolve(workerDeps, 'esbuild'));
const secret = 'new-profile-fixture-only';
const token = [{ alg: 'HS256', typ: 'JWT' }, { account_id: 'parent' }]
  .map(item => Buffer.from(JSON.stringify(item)).toString('base64url')).join('.');
const auth = 'Bearer ' + token + '.' + createHmac('sha256', secret).update(token).digest('base64url');

const temp = await mkdtemp(resolve(tmpdir(), 'guardian-new-profile-'));
const bundle = resolve(temp, 'worker.mjs');
const sqlite = new DatabaseSync(':memory:');
try {
  await build({
    stdin: {
      contents: "export {default} from './workers/src/index.ts'; export {readSharedAccessPolicyV2ForChild} from './workers/src/routes/profiles.ts'; export {maintainUsagePlanPreview} from './workers/src/routes/usagePlan.ts';",
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true, format: 'esm', outfile: bundle, nodePaths: [deps, workerDeps],
    plugins: [{ name: 'guardian-rpc-test-stub', setup(b) {
      b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'worker', namespace: 'test' }));
      b.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: 'export class WorkerEntrypoint {}' }));
    } }],
  });
  const { default: guardian, readSharedAccessPolicyV2ForChild, maintainUsagePlanPreview } = await import(pathToFileURL(bundle).href);
  const migration = await readFile('workers/migrations/036_usage_plan_preview_v1.sql', 'utf8');
  const accessMigration = await readFile('workers/migrations/020_system_access_config_v1.sql', 'utf8');
  sqlite.exec('CREATE TABLE profiles (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, name TEXT NOT NULL, avatar_color TEXT NOT NULL, config TEXT NOT NULL, version INTEGER DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)');
  sqlite.exec(migration);
  sqlite.exec(accessMigration);

  // 按 D1 batch 的事务约定运行真实 SQL，失败时回滚整批。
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
      bind: (...values) => statement(sql, values),
      first: async column => {
        const [prepared, values] = executeBindings();
        const row = prepared.get(...values);
        return column ? row?.[column] ?? null : row ?? null;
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
  const db = {
    prepare: statement,
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const results = [];
        for (const sql of statements) results.push(await sql.execute());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };

  const custom = {
    timeWindows: { studyWindows: [{ start: '08:00', end: '12:00' }], restWindows: null, compositeWindows: null },
    timeQuota: { weekly: { restMinutes: 600 }, daily: { friday: { restMinutes: 90, compositeMinutes: 70 } } },
  };
  for (const [id, config] of [['old-unset', {}], ['old-custom', custom]]) {
    await db.prepare('INSERT INTO profiles VALUES (?,?,?,?,?,3,1,1)')
      .bind(id, 'parent', id, '#222222', JSON.stringify(config)).run();
  }
  const call = async (path, { body, preview = true, previewIds, method = body ? 'POST' : 'GET' } = {}) => {
    const request = new Request('https://fixture.invalid' + path, {
      method, headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const result = await guardian.fetch(request, {
      DB: db, JWT_SECRET: secret, USAGE_PLAN_PREVIEW_ENABLED: String(preview),
      USAGE_PLAN_PREVIEW_PROFILE_IDS: previewIds,
    }, {});
    return { status: result.status, data: await result.json() };
  };
  const created = await call('/profiles', { body: { name: '测试新档案' } });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const { id, config, created_at } = created.data.profile;
  const week = clock(created_at * 1000).week;
  const weekKeys = [week, addDays(week, 7)];
  const readBack = await call('/profiles/' + id + '/config');
  assert.equal(readBack.status, 200);
  for (const key of ['timeWindows', 'timeQuota', 'downtimeConfig']) {
    if (key === 'timeWindows') {
      for (const day of TIME_WINDOW_DAYS) {
        for (const field of ['studyWindows', 'restWindows', 'compositeWindows']) {
          assert.deepEqual(readBack.data.data[key].daily[day][field], config[key].daily[day][field]);
        }
      }
    } else {
      assert.deepEqual(readBack.data.data[key], config[key]);
    }
  }
  assert.notEqual(config.forcedUsePolicyV1?.enabled, true);
  assert.equal(config.timeQuota.accountingVersion, 1);
  assert.deepEqual(config.downtimeConfig.allowedWebsiteTypes, ['study', 'other']);
  assert.deepEqual(config.downtimeConfig.allowedApplicationTypes, ['study', 'other']);
  assert.equal(config.downtimeConfig.enabled, true);
  assert.equal(config.weeklyRestQuota, 1260);
  assert.equal(config.dailyRestQuota, 180);
  assert.equal(config.dailyUndeterminedQuota, 60);
  const policy = await readSharedAccessPolicyV2ForChild(db, 'parent', id);
  assert.equal(policy.stage, 'legacy');
  assert.equal(policy.autonomy.quotaOverrunConfirmationRequired, false);
  assert.equal(policy.autonomy.timeWindowAdvisoryEnabled, false);
  assert.equal(policy.weeklyRestMinutes, 1260);
  assert.deepEqual(policy.downtimeConfig.allowedApplicationTypes, ['study', 'other']);

  const planPath = child => '/profiles/' + child + '/usage-plan/v1';
  assert.equal((await call(planPath(id), { preview: false })).status, 404);
  const plan = await call(planPath(id));
  assert.equal(plan.status, 200);
  assert.equal((await call(planPath(id), { previewIds: '' })).status, 200);
  const templateRow = child => sqlite.prepare('SELECT * FROM usage_plan_templates_v1 WHERE profile_id=?').get(child);
  const weekRows = child => sqlite.prepare('SELECT * FROM usage_plan_weeks_v1 WHERE profile_id=? ORDER BY week_start').all(child);
  assert.equal(JSON.parse(templateRow(id).data_json).autoEnabledFor, id);
  assert.equal(Object.hasOwn(plan.data, 'autoEnabledFor'), false);
  assert.equal(Object.hasOwn(plan.data.templates, 'autoEnabledFor'), false);
  assert.equal(plan.data.revision, 1);
  assert.equal(plan.data.persisted, true);
  assert.deepEqual(plan.data.weeks.map(row => row.weekStart), weekKeys);
  assert.deepEqual(plan.data.routineTemplate.default.open, ['composite']);
  assert.equal(plan.data.routineTemplate.default.adjustable, false);

  const expectedFree = [
    [['12:25', '13:25'], ['15:30', '19:00'], ['23:00', '24:00']],
    [['12:25', '13:25'], ['17:00', '19:00'], ['21:00', '24:00']],
    [['12:25', '13:25'], ['17:00', '19:00'], ['22:00', '24:00']],
  ];
  for (const [index, day] of TIME_WINDOW_DAYS.entries()) {
    const group = index < 5 ? 0 : index - 4;
    const afternoon = [930, 1020, 1020][group];
    const evening = [1380, 1260, 1320][group];
    assert.deepEqual(config.timeQuota.daily[day], {
      studyMinutes: null, restMinutes: 180, compositeMinutes: 60, onlineMinutes: null,
    });
    assert.deepEqual(policy.dailyMinutes[day], { study: null, composite: 60, rest: 180 });
    assert.deepEqual(config.downtimeConfig.windowsByWeekday[day], [{ start: '00:00', end: '07:00' }]);
    assert.deepEqual(config.timeWindows.daily[day], {
      studyWindows: null,
      compositeWindows: [{ start: '07:00', end: '24:00' }],
      restWindows: expectedFree[group].map(([start, end]) => ({ start, end })),
    });
    const { allow, maxAdded } = plan.data.routineTemplate.days[index];
    assert.deepEqual(allow, [{ start: 420, end: 1440, open: ['composite', 'rest'] }]);
    assert.equal(maxAdded, 60);
    for (const materialized of plan.data.weeks) {
      assert.equal(materialized.weekRest, 1260);
      const { routines, budgets } = materialized.days[index];
      assert.deepEqual(routines.map(({ start, end }) => [start, end]), [
        [0, 420], [420, 745], [745, 805], [805, afternoon],
        [afternoon, 1140], [1140, evening], [evening, 1440],
      ]);
      assert.deepEqual(routines.map(({ name, color }) => [name, color]), [
        ['睡觉时间', '#3978cd'], ['学习时间', '#ce9c42'], ['自由时间', '#229987'],
        ['学习时间', '#ce9c42'], ['自由时间', '#229987'], ['学习时间', '#ce9c42'], ['自由时间', '#229987'],
      ]);
      assert.deepEqual(routines.map(({ open, adjustable }) => [open, adjustable]), [
        [[], false], [['composite'], true], [['composite', 'rest'], true], [['composite'], true],
        [['composite', 'rest'], true], [['composite'], true], [['composite', 'rest'], true],
      ]);
      assert.deepEqual(budgets, {
        composite: { min: 60, standard: 60, max: 60, adjustable: false },
        rest: { min: 120, standard: 180, max: 240, adjustable: true },
      });
    }
  }
  const oldIds = ['old-unset', 'old-custom'];
  for (const oldId of oldIds) {
    assert.equal((await call(planPath(oldId))).status, 404);
    assert.equal((await call(planPath(oldId), { previewIds: id })).status, 404);
    const old = await call(planPath(oldId), { previewIds: oldIds.join(',') });
    assert.equal(old.status, 200);
    assert.equal(old.data.revision, 0);
    assert.equal(old.data.persisted, false);
    assert.equal(old.data.routineTemplate.days[0].maxAdded, 0);
    assert.equal(old.data.week.days[0].routines[0].name, '原时段');
    assert.equal(old.data.week.days[4].budgets.rest.standard, oldId === 'old-custom' ? 90 : 120);
    assert.equal(await db.prepare('SELECT version FROM profiles WHERE id=?').bind(oldId).first('version'), 3);
    assert.equal(await db.prepare('SELECT config FROM profiles WHERE id=?').bind(oldId).first('config'),
      JSON.stringify(oldId === 'old-custom' ? custom : {}));
    assert.deepEqual((await call(planPath(oldId), { previewIds: '*' })).data.week, old.data.week);
    assert.equal(templateRow(oldId), undefined);
    assert.deepEqual(weekRows(oldId), []);
  }

  await db.prepare("CREATE TRIGGER reject_week BEFORE INSERT ON usage_plan_weeks_v1 BEGIN SELECT RAISE(ABORT, 'forced-create-failure'); END").run();
  const failed = await call('/profiles', { body: { name: 'rollback' } });
  assert.equal(failed.status, 500);
  assert.match(failed.data.error, /forced-create-failure/);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM profiles WHERE name='rollback'").first('n'), 0);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM usage_plan_templates_v1').first('n'), 1);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM usage_plan_weeks_v1').first('n'), 2);
  await db.prepare('DROP TRIGGER reject_week').run();

  // 家长只能修改模板内容，不能通过保存请求改变建档资格。
  const edit = { expectedRevision: 1, autoEnabledFor: 'old-custom', operations: [
    { type: 'save-template', kind: 'routine', id: 'working', name: '备选', template: plan.data.routineTemplate },
  ] };
  const previewEdit = await call(planPath(id), { body: edit });
  assert.equal(previewEdit.data.canSave, true, JSON.stringify(previewEdit.data.blockers));
  const saved = await call(planPath(id), { method: 'PUT', body: { ...edit, proof: previewEdit.data.proof } });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.revision, 2);
  assert.equal(Object.hasOwn(saved.data.templates, 'autoEnabledFor'), false);
  assert.equal(JSON.parse(templateRow(id).data_json).autoEnabledFor, id);
  assert.equal((await call(planPath(id))).data.revision, 2);
  assert.equal((await call(planPath('old-custom'))).status, 404);

  const profiles = () => sqlite.prepare('SELECT * FROM profiles ORDER BY id').all();
  const beforeProfiles = profiles();
  const beforeNewTemplate = templateRow(id);
  const beforeNewWeeks = weekRows(id);
  const nextMonday = Date.parse(weekKeys[1] + 'T00:00:00+08:00');
  const laterWeek = addDays(week, 14);
  const maintenanceEnv = { DB: db, USAGE_PLAN_PREVIEW_ENABLED: 'true' };

  await maintainUsagePlanPreview({
    ...maintenanceEnv, USAGE_PLAN_PREVIEW_PROFILE_IDS: '*',
    USAGE_PLAN_EXECUTION_ENABLED: 'false', USAGE_PLAN_EXECUTION_PROFILE_IDS: '*',
  }, nextMonday);
  assert.deepEqual(templateRow(id), beforeNewTemplate);
  assert.deepEqual(weekRows(id).slice(0, 2), beforeNewWeeks);
  assert.deepEqual(weekRows(id).map(row => row.week_start), [...weekKeys, laterWeek]);
  for (const oldId of oldIds) {
    assert.equal(templateRow(oldId), undefined);
    assert.deepEqual(weekRows(oldId), []);
  }

  const executionEnv = { ...maintenanceEnv, USAGE_PLAN_EXECUTION_ENABLED: 'true' };
  await maintainUsagePlanPreview({ ...executionEnv, USAGE_PLAN_EXECUTION_PROFILE_IDS: 'old-custom' }, nextMonday);
  assert.equal(templateRow('old-unset'), undefined);
  const customTemplate = templateRow('old-custom');
  const customWeeks = weekRows('old-custom');
  assert.equal(Object.hasOwn(JSON.parse(customTemplate.data_json), 'autoEnabledFor'), false);
  assert.deepEqual(customWeeks.map(row => row.week_start), [weekKeys[1], laterWeek]);
  for (const row of customWeeks) {
    const stored = JSON.parse(row.data_json);
    assert.equal(stored.weekRest, 600);
    assert.equal(stored.days[4].budgets.rest.standard, 90);
    assert.equal(stored.days[4].budgets.composite.standard, 70);
  }
  assert.equal((await call(planPath('old-custom'))).status, 404);

  const wildcardEnv = { ...executionEnv, USAGE_PLAN_EXECUTION_PROFILE_IDS: '*' };
  await maintainUsagePlanPreview(wildcardEnv, nextMonday);
  assert.deepEqual(templateRow('old-custom'), customTemplate);
  assert.deepEqual(weekRows('old-custom'), customWeeks);
  const unsetTemplate = templateRow('old-unset');
  const unsetWeeks = weekRows('old-unset');
  assert.equal(Object.hasOwn(JSON.parse(unsetTemplate.data_json), 'autoEnabledFor'), false);
  assert.deepEqual(unsetWeeks.map(row => row.week_start), [weekKeys[1], laterWeek]);
  for (const row of unsetWeeks) {
    assert.equal(JSON.parse(row.data_json).days[4].budgets.rest.standard, 120);
  }
  const planState = () => [id, ...oldIds].map(child => [templateRow(child), weekRows(child)]);
  const beforeRepeat = planState();
  await maintainUsagePlanPreview(wildcardEnv, nextMonday + 60000);
  assert.deepEqual(planState(), beforeRepeat);
  for (const child of [id, ...oldIds]) {
    assert.equal((await call(planPath(child), { previewIds: '*' })).status, 200);
  }
  assert.deepEqual(planState(), beforeRepeat);
  assert.deepEqual(profiles(), beforeProfiles);
  // 跨过后台维护的分页边界，停用时即使全选也不能初始化旧档案。
  const batch = Array.from({ length: 17 }, (_, i) => 'legacy-' + i);
  for (const child of batch) {
    await db.prepare('INSERT INTO profiles VALUES (?,?,?,?,?,3,1,1)')
      .bind(child, 'parent', child, '#222222', '{}').run();
  }
  const allProfiles = profiles();
  assert.equal(await maintainUsagePlanPreview({ ...wildcardEnv, USAGE_PLAN_PREVIEW_ENABLED: 'false',
    USAGE_PLAN_EXECUTION_ENABLED: 'false', USAGE_PLAN_MACHINE_EXECUTION_ENABLED: 'false' }, nextMonday), 0);
  for (const child of batch) assert.equal(templateRow(child), undefined);
  assert.equal(await maintainUsagePlanPreview(wildcardEnv, nextMonday), 34);
  for (const child of batch) assert.deepEqual(weekRows(child).map(row => row.week_start), [weekKeys[1], laterWeek]);
  assert.equal(await maintainUsagePlanPreview(wildcardEnv, nextMonday), 0);
  assert.deepEqual(profiles(), allProfiles);
  console.log('new profile defaults: Guardian preview, legacy rollout, weekly maintenance and atomic rollback passed');
} finally {
  sqlite.close();
  await rm(temp, { recursive: true, force: true });
}
