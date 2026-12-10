'use strict';
// 实际 Guardian 投影/Service Binding → 实际 Runtime V2 路由；仅鉴权与持久层使用隔离替身。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const ts = require('typescript');
const root = process.env.TOC_CLOUD_SOURCE_ROOT || path.resolve(__dirname, '../..');
function load(file, dependencies = {}) {
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', code)(id => dependencies[id] || {}, module, module.exports);
  return module.exports;
}
async function run() {
  const contract = await import(pathToFileURL(path.join(root, 'app-runtime-management/contracts/dist/shared-access.js')).href);
  const quota = load('extension/core/quota-config.js');
  const downtime = load('pages/downtime-config.js');
  const profiles = load('workers/src/routes/profiles.ts', {
    '@timeonchrome/app-runtime-contracts/shared-access': contract,
    '../../../extension/core/quota-config.js': quota,
    '../../../pages/downtime-config.js': downtime,
  });
  const config = {
    timeQuota: { daily: { friday: { studyMinutes: 0, compositeMinutes: 25, restMinutes: 50 } }, weekly: { restMinutes: 960 } },
    timeWindows: { daily: { friday: { studyWindows: null, compositeWindows: [{ start: '08:00', end: '20:00' }], restWindows: [{ start: '07:00', end: '24:00' }] } } },
    autonomyConfig: { restrictedEntryConfirmationRequired: false, quotaOverrunConfirmationRequired: true,
      timeWindowAdvisoryEnabled: true, softReminderTimeoutAction: 'continue' },
    forcedUsePolicyV1: { schemaVersion: 1, enabled: false, reminderIntervalMinutes: 30,
      quotaOverrunMinutes: { dailyStudy: null, dailyComposite: 10, dailyRest: 15, dailyOnline: null, weeklyRest: 20, domain: null },
      advisoryWindowDailyMaxMinutes: null },
    downtimeConfig: { schemaVersion: 1, enabled: true, windowsByWeekday: { friday: [{ start: '22:00', end: '07:00' }] },
      allowedWebsiteTypes: ['study', 'other'], allowedApplicationTypes: ['study', 'other'] },
    sharedAccessRolloutV1: { schemaVersion: 1, stage: 'shared' },
  };
  const original = JSON.stringify(config), now = Date.parse('2026-12-11T12:00:00+08:00');
  let guardianReads = 0, revoked = false, rebound = false, malformed = false, offline = false;
  let assignmentVersion = 7, policyVersion = 34;
  const guardianEnv = { SHARED_ACCESS_EXECUTION_ENABLED: 'false', DB: { prepare(sql) {
    assert.equal(sql, 'SELECT config, version, updated_at FROM profiles WHERE id = ? AND account_id = ?');
    return { bind(child, account) { return { async first() {
      guardianReads++;
      return child === 'child-a' && account === 'family-a'
        ? { config: JSON.stringify(config), version: policyVersion, updated_at: now } : null;
    } }; } };
  } } };
  class Entrypoint { constructor(_ctx, env) { this.env = env; } }
  const { ComputerUsageService } = load('workers/src/services/computerUsage.ts', {
    'cloudflare:workers': { WorkerEntrypoint: Entrypoint }, './sourceStatistics': {},
    '../routes/profiles': profiles,
  });
  const guardian = new ComputerUsageService({}, guardianEnv);
  const http = load('app-runtime-management/backend/src/http.ts');
  const user = 'a'.repeat(64);
  const { routeV2 } = load('app-runtime-management/backend/src/v2Routes.ts', {
    './http': http,
    './validation': { isRecord: value => !!value && typeof value === 'object' && !Array.isArray(value) },
    '@timeonchrome/app-runtime-contracts/shared-access': contract,
    './auth': { requireMachine: async request => {
      if (revoked || request.headers.get('authorization') !== 'Bearer synthetic-machine') throw new http.HttpError(401, 'UNAUTHORIZED', 'Synthetic authentication rejected');
      return { machineId: 'machine-a', accountId: 'family-a' };
    } },
  });
  const runtimeEnv = { RUNTIME_DB: { prepare(sql) {
    assert.match(sql, /^SELECT a.child_id FROM runtime_user_assignments_v2/);
    assert.match(sql, /NOT EXISTS/);
    return { bind(machine, localUser, version) { return { async first() {
      return machine === 'machine-a' && localUser === user && version === assignmentVersion ? { child_id: 'child-a' } : null;
    } }; } };
  } }, GUARDIAN_COMPUTER_USAGE: { async fetch(request) {
    if (offline) throw Error('synthetic upstream failure');
    const response = await guardian.fetch(request);
    if (rebound) assignmentVersion++;
    if (malformed) { const body = await response.json(); body.policy.schemaVersion = 1; return Response.json(body); }
    return response;
  } } };
  const request = (schema = '2', version = 7, localUser = user, auth = true) => new Request(
    `https://runtime.invalid/v2/machines/shared-access-policy?localUserId=${localUser}&assignmentVersion=${version}${schema === null ? '' : '&schemaVersion=' + schema}`,
    { headers: auth ? { authorization: 'Bearer synthetic-machine' } : {} });
  const read = async () => {
    const response = await routeV2(request(), runtimeEnv, now);
    assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
    return (await response.json()).policy;
  };
  const direct = await profiles.readSharedAccessPolicyV2ForChild(guardianEnv.DB, 'family-a', 'child-a', false);
  assert.deepEqual(await read(), direct, '整个策略经实际 Guardian Binding 与 Runtime 路由后保持一致');
  assert.equal(direct.stage, 'shadow', '配置声明 shared 不能绕过云端关闭开关');
  assert.deepEqual(direct.dailyMinutes.friday, { study: 0, composite: 25, rest: 50 });
  assert.equal(direct.weeklyRestMinutes, 960);
  assert.deepEqual(direct.timeWindows.friday.rest, [{ start: '07:00', end: '24:00' }]);
  assert.equal(direct.forcedUsePolicyV1.reminderIntervalMinutes, 30);
  assert.deepEqual(direct.downtimeConfig.allowedApplicationTypes, ['study', 'other']);
  assert.deepEqual(await read(), direct, '重复读取不修改版本或设置');
  policyVersion++;
  assert.equal((await read()).revision, 'profile-config:35', '新配置版本不被旧读数覆盖');
  const beforeInvalid = guardianReads;
  for (const schema of [null, '1', '3']) await assert.rejects(() => routeV2(request(schema), runtimeEnv, now), { status: 400, code: 'INVALID_REQUEST' });
  await assert.rejects(() => routeV2(request('2', 7, user, false), runtimeEnv, now), { status: 401 });
  await assert.rejects(() => routeV2(request('2', 6), runtimeEnv, now), { status: 403 });
  await assert.rejects(() => routeV2(request('2', 7, 'b'.repeat(64)), runtimeEnv, now), { status: 403 });
  assert.equal(guardianReads, beforeInvalid, '旧 Mac 无版本请求/错误范围/未鉴权请求不能进入配置读取');
  const foreign = await guardian.fetch(new Request('https://guardian.invalid/readSharedAccessPolicy', {
    method: 'POST', body: JSON.stringify({ accountId: 'family-b', childId: 'child-a', schemaVersion: 2 }) }));
  assert.equal(foreign.status, 404);
  malformed = true;
  await assert.rejects(read, { status: 503, code: 'SHARED_ACCESS_POLICY_UNAVAILABLE' });
  malformed = false; offline = true;
  await assert.rejects(read, { status: 503, code: 'SHARED_ACCESS_POLICY_UNAVAILABLE' });
  offline = false; rebound = true;
  await assert.rejects(read, { status: 409, code: 'SHARED_ACCESS_BINDING_CHANGED' });
  rebound = false; assignmentVersion = 7; revoked = true;
  await assert.rejects(read, { status: 401 });
  assert.equal(JSON.stringify(config), original, '唯一配置输入保持逐字一致，隔离数据库不提供任何写入方法');
  console.log('PASS cloud policy chain: real Guardian projection/binding → Runtime route; complete fields, disabled execution, version refresh, old Mac query rejection, ownership, rebind/revoke, failures and unchanged config');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
