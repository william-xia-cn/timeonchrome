'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { DatabaseSync } = require('node:sqlite');

const root = path.join(__dirname, '..', '..');
const profiles = fs.readFileSync(path.join(root, 'workers', 'src', 'routes', 'profiles.ts'), 'utf8');
const restore = fs.readFileSync(path.join(root, 'workers', 'src', 'routes', 'restore.ts'), 'utf8');
const mutation = fs.readFileSync(path.join(root, 'workers', 'src', 'services', 'profileConfigMutation.ts'), 'utf8');
const classification = fs.readFileSync(path.join(root, 'workers', 'src', 'routes', 'siteClassificationRequests.ts'), 'utf8');
const composite = fs.readFileSync(path.join(root, 'workers', 'src', 'routes', 'compositeSessions.ts'), 'utf8');
const pages = fs.readFileSync(path.join(root, 'pages', 'index.html'), 'utf8');
const migration = fs.readFileSync(path.join(root, 'workers', 'migrations', '031_profile_config_history_v1.sql'), 'utf8');

assert(migration.includes('CREATE TABLE IF NOT EXISTS profile_config_history_v1'));
assert(migration.includes('UNIQUE (profile_id, version)'));
assert(migration.includes('CREATE TRIGGER IF NOT EXISTS trg_profiles_config_version_guard_v1'));
assert(migration.includes('PROFILE_CONFIG_VERSION_INCREMENT_REQUIRED'));
assert(migration.includes('CREATE TRIGGER IF NOT EXISTS trg_profiles_config_history_v1'));
assert(migration.includes('AFTER UPDATE OF config ON profiles'));
assert(migration.includes("'$.adminPasswordHash'"));
assert(!migration.includes('managedDeviceToken\"'));

const db = new DatabaseSync(':memory:');
db.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE accounts (id TEXT PRIMARY KEY);
  CREATE TABLE profiles (
    id TEXT PRIMARY KEY,
    account_id TEXT,
    config TEXT,
    version INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  INSERT INTO accounts (id) VALUES ('account-1');
  INSERT INTO profiles (id, account_id, config, version, updated_at)
  VALUES ('profile-1', 'account-1', '{"weeklyRestLimit":840,"adminPasswordHash":"redact-me","managedDeviceToken":"redact-me"}', 1, 1000);
`);
db.exec(migration);
const seededAudit = db.prepare(
  `SELECT config_json, source_action FROM profile_config_history_v1 WHERE profile_id = ? AND version = ?`
).get('profile-1', 1);
assert.strictEqual(seededAudit.source_action, 'migration_seed');
assert(!seededAudit.config_json.includes('redact-me'));
assert.throws(
  () => db.exec(`UPDATE profiles SET config = '{"weeklyRestLimit":1440}', updated_at = 1500 WHERE id = 'profile-1'`),
  /PROFILE_CONFIG_VERSION_INCREMENT_REQUIRED/,
);
db.exec(`UPDATE profiles SET config = '{"weeklyRestLimit":1440}', version = 2, updated_at = 2000 WHERE id = 'profile-1'`);
const triggeredAudit = db.prepare(
  `SELECT previous_version, config_json, source_action FROM profile_config_history_v1 WHERE profile_id = ? AND version = ?`
).get('profile-1', 2);
assert.strictEqual(triggeredAudit.previous_version, 1);
assert.strictEqual(triggeredAudit.config_json, '{"weeklyRestLimit":1440}');
assert.strictEqual(triggeredAudit.source_action, 'unattributed_update');
db.close();

assert(profiles.includes('SELECT config, version, updated_at FROM profiles WHERE id = ?'));
assert(profiles.includes('/config-history\\/v1'));
assert(profiles.includes('FROM profile_config_history_v1'));
assert(profiles.includes('ORDER BY version DESC'));
assert(profiles.includes("code: 'PROFILE_CONFIG_EXPECTED_VERSION_REQUIRED'"));
assert(profiles.includes("typeof expectedVersion !== 'number'"));
assert(profiles.includes("code: 'PROFILE_CONFIG_VERSION_CONFLICT'"));
assert(profiles.includes('WHERE id = ? AND version = ?'));
assert(profiles.includes('INSERT INTO profile_config_history_v1'));
assert(profiles.includes('updated_by_account_id = excluded.updated_by_account_id'));
assert(profiles.includes('if (configStr === existing.config)'));
assert(profiles.includes('noChange: true'));

assert(pages.includes('let remoteConfigVersion = null'));
assert(pages.includes('function applyProfileConfigResponse(result)'));
assert(pages.includes('async function saveProfileConfig(data, sourceAction)'));
assert(pages.includes('expectedVersion,'));
assert(pages.includes("error?.code === 'PROFILE_CONFIG_VERSION_CONFLICT'"));
assert(pages.includes('配置已被其他页面更新，已刷新最新内容。请检查后重新保存。'));

const directProfileConfigPuts = [...pages.matchAll(/api\(\s*`\/profiles\/\$\{[^}]+\}\/config`\s*,\s*'PUT'/g)];
assert.strictEqual(directProfileConfigPuts.length, 1, 'Pages profile config PUT must be centralized in saveProfileConfig');

for (const sourceAction of [
  'promote_system_site_remove_custom',
  'access_config_import',
  'profile_config_import',
  'site_access_save',
  'autonomy_config_save',
  'time_quota_save',
  'time_windows_save',
  'client_logging_policy_save',
  'quota_audit_request',
]) {
  assert(pages.includes(`'${sourceAction}'`), `missing source action ${sourceAction}`);
}

assert(restore.includes('profileVersion: Number(profile.version || 0)'));
assert(restore.includes("code: 'PROFILE_CONFIG_VERSION_CONFLICT'"));
assert(restore.includes('cloud_restore_${restoreMode}'));

assert(mutation.includes('WHERE id = ? AND version = ?'));
assert(mutation.includes('ProfileConfigVersionConflictError'));
assert(mutation.includes('for (let attempt = 0; attempt < maxAttempts; attempt += 1)'));
// 审核写入需与配置在同一批次，不能只检查旧的单表帮助函数名。
assert.match(classification,/UPDATE profiles SET config=\?,version=version\+1,updated_at=\? WHERE id=\? AND version=\?/);
assert.match(classification,/env\.DB\.batch\(\[\s*env\.DB\.prepare\(\x60UPDATE profiles[\s\S]*?\breview,[\s\S]*?source_action='site_classification_decision'/);
assert.match(classification,/source_action='used_unclassified_site_classify'[\s\S]*?AND changes\(\)=1[\s\S]*?effective_web_decisions_v1/);
assert(composite.includes('mutateProfileConfig'));
assert(composite.includes("sourceAction: 'composite_keyword_classify'"));
assert(composite.includes("sourceAction: 'composite_domain_classify'"));
assert(composite.includes("sourceAction: 'composite_classification_rule_add'"));

for (const workerSource of [profiles, restore, mutation]) {
  for (const match of workerSource.matchAll(/UPDATE profiles SET config\s*=\s*\?/g)) {
    const statement = workerSource.slice(match.index, match.index + 180);
    assert(statement.includes('version = ?'), `unguarded profile config update: ${statement}`);
  }
}

console.log('[Profile Config Concurrency] passed');

// 执行真实 Profile 路由和目标规范化；内存 SQLite 保留条件写入/审计，只有外部鉴权与系统默认库用夹具。
const vm = require('node:vm');
const ts = require('typescript');
const { webcrypto } = require('node:crypto');
function loadCore(file) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText, { exports, URL, Set, require: relative => loadCore(path.resolve(path.dirname(file), relative)) });
  return exports;
}
const siteCore = loadCore(path.join(root, 'extension/core/site-classification.js'));
// 仅替换外部依赖，名单合并、派生字段剥离与主机变更计算使用实际实现。
function loadSiteModule(file) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(root, 'workers/src', file), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText, { exports, URL, require: () => ({}) });
  return exports;
}
const systemAccess = loadSiteModule('config/system-access-config.ts');
const webUsage = loadSiteModule('services/effectiveWebUsage.ts');
const defaults = { defaultStudySites: [], defaultCompositeSites: [], defaultUserCompositeSites: [],
  defaultRestrictedEntertainmentSites: [], defaultBlockedSites: [] };
const workerExports = {};
vm.runInNewContext(ts.transpileModule(profiles, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText, {
  exports: workerExports, URL, Set, Request, Response, TextEncoder, crypto: webcrypto,
  require: name => {
    if (name.endsWith('/middleware')) return {
      json: (body, status = 200) => Response.json(body, { status }),
      verifyAccountToken: async request => request.headers.get('x-test-account'),
    };
    if (name === '../services/effectiveWebUsage') return webUsage;
    if (name === '../services/effectiveGate') return { webWrites: async () => true };
    if (name.endsWith('/site-classification.js')) return siteCore;
    if (name.endsWith('/downtime-config.js')) return loadCore(path.join(root, 'pages/downtime-config.js'));
    if (name.endsWith('/system-access-config')) return {
      ...systemAccess, getSystemAccessConfig: async () => defaults,
    };
    return {};
  },
});
async function verifyOtherUsageRoute() {
  const store = new DatabaseSync(':memory:');
  store.exec('CREATE TABLE accounts(id TEXT PRIMARY KEY); CREATE TABLE profiles(id TEXT PRIMARY KEY, account_id TEXT, config TEXT, version INTEGER, updated_at INTEGER);');
  store.exec("INSERT INTO accounts VALUES('family-a'),('family-b');");
  const old = { id: 'server-rule', requestId: 'owned-request', classification: 'other', targetType: 'host', normalizedValue: 'tool.test', targetValue: 'tool.test', createdAt: 100, updatedAt: 100 };
  const original = { siteUsageClassificationRulesV1: [old], studyList: [], compositeList: [], unsafeList: [], restrictedEntertainmentList: [], timeQuota: { daily: {}, weekly: { restMinutes: null } }, timeWindows: { daily: {} } };
  store.prepare('INSERT INTO profiles VALUES(?,?,?,?,?)').run('child-a', 'family-a', JSON.stringify(original), 1, 1000);
  store.exec(migration);
  let beforeBatch = null;
  const env = { JWT_SECRET: 'fixture-only', DB: {
    prepare(sql) { return { bind(...args) { return {
      sql, args,
      async first() { return store.prepare(sql).get(...args) || null; },
      async all() { return { results: store.prepare(sql).all(...args) }; },
    }; } }; },
    async batch(statements) {
      if (beforeBatch) { const hook = beforeBatch; beforeBatch = null; hook(); }
      store.exec('BEGIN');
      try {
        const results = statements.map(({ sql, args }) => {
          const before = store.prepare('SELECT total_changes() AS count').get().count;
          // D1 接受位置绑定，node:sqlite 的 ?1 等编号占位符需要按名称绑定。
          const bindings = sql.includes('?1')
            ? [Object.fromEntries(args.map((value, index) => ['?' + (index + 1), value]))] : args;
          store.prepare(sql).run(...bindings);
          return { meta: { changes: store.prepare('SELECT total_changes() AS count').get().count - before } };
        });
        store.exec('COMMIT'); return results;
      }
      catch (error) { store.exec('ROLLBACK'); throw error; }
    },
  } };
  const current = () => store.prepare('SELECT config,version FROM profiles WHERE id=?').get('child-a');
  const put = async (data, options = {}) => workerExports.profilesRouter.handle(new Request('https://fixture.test/profiles/child-a/config', {
    method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-test-account': options.account || 'family-a' },
    body: JSON.stringify({ data, expectedVersion: options.version ?? current().version, sourceAction: options.action || 'access_config_import' }),
  }), env);
  let response = await workerExports.profilesRouter.handle(new Request('https://fixture.test/profiles/child-a/config', { method: 'PUT' }), env);
  assert.equal(response.status, 401); assert.equal(current().version, 1);
  response = await put({ siteUsageClassificationRulesV1: [] }, { account: 'family-b' });
  assert.equal(response.status, 404); assert.equal(current().version, 1);
  response = await put({ siteUsageClassificationRulesV1: [] }, { version: 0 });
  assert.equal(response.status, 409); assert.equal(current().version, 1);
  for (const bad of [null, {}, [{ classification: 'study', targetType: 'host', normalizedValue: 'tool.test' }],
    [{ classification: 'other', targetType: 'host', normalizedValue: 'https://tool.test/' }],
    [{ classification: 'other', targetType: 'host', normalizedValue: 'tool.test', requestId: 'foreign-request' }],
    [{ classification: 'other', targetType: 'host', normalizedValue: 'TOOL.TEST' }, { classification: 'other', targetType: 'host', normalizedValue: 'tool.test' }]]) {
    response = await put({ siteUsageClassificationRulesV1: bad });
    assert.equal(response.status, 400, JSON.stringify(bad));
    assert.equal((await response.json()).code, 'INVALID_OTHER_USAGE_RULES'); assert.equal(current().version, 1);
  }
  response = await put({ domainQuotas: { 'example.test': 20 } });
  assert.equal(response.status, 200);
  assert.deepStrictEqual(JSON.parse(current().config).siteUsageClassificationRulesV1, [old], 'omitted field preserves server rules');
  response = await put({ siteUsageClassificationRulesV1: [
    { classification: 'other', targetType: 'host', normalizedValue: 'TOOL.TEST' },
    { classification: 'other', targetType: 'url', normalizedValue: 'https://other.test/settings#section' },
  ] });
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  const saved = JSON.parse(current().config);
  assert.deepStrictEqual(saved.siteUsageClassificationRulesV1[0], old);
  assert.equal(saved.siteUsageClassificationRulesV1[1].normalizedValue, 'https://other.test/settings');
  assert.equal(saved.siteUsageClassificationRulesV1[1].requestId, undefined);
  assert.match(saved.siteUsageClassificationRulesV1[1].id, /^usage_rule_/);
  assert.deepStrictEqual(saved.timeQuota, original.timeQuota);
  assert.equal(saved.studyList, undefined, '真实写入不持久化派生名单');
  assert.deepStrictEqual(saved.customStudyList, original.studyList);
  assert.deepStrictEqual(Array.from(systemAccess.mergeWithDefaults(saved.customStudyList, defaults.defaultStudySites)), original.studyList);
  const stableVersion = current().version;
  response = await put({ siteUsageClassificationRulesV1: saved.siteUsageClassificationRulesV1.map(({ classification, targetType, normalizedValue }) => ({ classification, targetType, normalizedValue })) });
  assert.equal(response.status, 200); assert.equal((await response.json()).noChange, true); assert.equal(current().version, stableVersion);
  response = await put({ siteUsageClassificationRulesV1: [] });
  assert.equal(response.status, 200); assert.deepStrictEqual(JSON.parse(current().config).siteUsageClassificationRulesV1, []);
  const audit = store.prepare('SELECT source_action,changed_keys_json FROM profile_config_history_v1 WHERE profile_id=? AND version=?').get('child-a', current().version);
  assert.equal(audit.source_action, 'access_config_import'); assert(JSON.parse(audit.changed_keys_json).includes('siteUsageClassificationRulesV1'));
  const beforeShadow = JSON.parse(current().config);
  response = await put({ sharedAccessRolloutV1: { schemaVersion: 1, stage: 'shadow' } });
  assert.equal(response.status, 200, 'successful CAS plus history trigger must not return a false conflict');
  const afterShadow = JSON.parse(current().config);
  assert.deepStrictEqual(afterShadow.timeQuota, beforeShadow.timeQuota);
  assert.deepStrictEqual(afterShadow.timeWindows, beforeShadow.timeWindows);
  assert.deepStrictEqual(afterShadow.siteUsageClassificationRulesV1, beforeShadow.siteUsageClassificationRulesV1);
  assert.deepStrictEqual(afterShadow.sharedAccessRolloutV1, { schemaVersion: 1, stage: 'shadow' });
  const downtime = { schemaVersion: 1, enabled: true,
    windowsByWeekday: { monday: [{ start: '22:00', end: '07:00' }] },
    allowedWebsiteTypes: ['study'], allowedApplicationTypes: ['study'] };
  const beforeDowntime = JSON.parse(current().config);
  response = await put({ downtimeConfig: downtime }, { account: 'family-b' });
  assert.equal(response.status, 404);
  response = await put({ downtimeConfig: downtime }, { version: 0 });
  assert.equal(response.status, 409);
  for (const invalid of [null, { ...downtime, enabled: 'true' }, { ...downtime, allowedWebsiteTypes: ['blocked'] },
    { ...downtime, allowedApplicationTypes: ['unclassified'] },
    { ...downtime, windowsByWeekday: { monday: [{ start: '24:00', end: '07:00' }] } }]) {
    response = await put({ downtimeConfig: invalid });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'INVALID_DOWNTIME_CONFIG');
    assert.deepStrictEqual(JSON.parse(current().config), beforeDowntime);
  }
  response = await put({ downtimeConfig: downtime });
  assert.equal(response.status, 200);
  const savedDowntime = JSON.parse(current().config).downtimeConfig;
  assert.equal(savedDowntime.enabled, true);
  assert.deepStrictEqual(savedDowntime.windowsByWeekday.monday, downtime.windowsByWeekday.monday);
  assert.deepStrictEqual(savedDowntime.windowsByWeekday.tuesday, []);
  assert.deepStrictEqual(JSON.parse(current().config).timeQuota, beforeDowntime.timeQuota);
  const downtimeAudit = store.prepare('SELECT changed_keys_json FROM profile_config_history_v1 WHERE profile_id=? AND version=?').get('child-a', current().version);
  assert(JSON.parse(downtimeAudit.changed_keys_json).includes('downtimeConfig'));
  const unchangedVersion = current().version;
  response = await put({ downtimeConfig: downtime });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).noChange, true);
  assert.equal(current().version, unchangedVersion);
  response = await put({ domainQuotas: JSON.parse(current().config).domainQuotas });
  assert.equal(response.status, 200);
  assert.deepStrictEqual(JSON.parse(current().config).downtimeConfig, savedDowntime);
  response = await put({ downtimeConfig: { ...downtime, enabled: false, allowedWebsiteTypes: [], allowedApplicationTypes: [] } });
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(current().config).downtimeConfig.enabled, false);
  assert.deepStrictEqual(JSON.parse(current().config).downtimeConfig.allowedWebsiteTypes, []);
  console.log('[Downtime Profile Route] owner/version/validation/preserve/replace/audit passed');
  response = await put({ timeQuota: { accountingVersion: 1 } });
  assert.equal(response.status, 200);
  const forcedPolicy = { schemaVersion: 1, enabled: true, reminderIntervalMinutes: 30,
    quotaOverrunMinutes: { dailyStudy: 0, dailyComposite: 30, dailyRest: null,
      dailyOnline: 0, weeklyRest: null, domain: 0 }, advisoryWindowDailyMaxMinutes: null };
  const beforeForced = current();
  const beforeConfig = JSON.parse(beforeForced.config);
  response = await put({ forcedUsePolicyV1: forcedPolicy });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, 'FORCED_USE_REQUIRES_V2_ACCOUNTING');
  assert.equal(current().version, beforeForced.version, 'rejected combination must not publish a version');
  response = await put({ forcedUsePolicyV1: forcedPolicy, timeQuota: { accountingVersion: 2 } });
  assert.equal(response.status, 200);
  const migrated = JSON.parse(current().config);
  assert.deepStrictEqual(migrated.forcedUsePolicyV1, forcedPolicy);
  assert.equal(migrated.timeQuota.accountingVersion, 2);
  assert.deepStrictEqual(migrated.timeQuota.daily, beforeConfig.timeQuota.daily);
  assert.deepStrictEqual(migrated.timeQuota.weekly, beforeConfig.timeQuota.weekly);
  assert.deepStrictEqual(migrated.restConfig, beforeConfig.restConfig);
  assert.deepStrictEqual(migrated.domainQuotas, beforeConfig.domainQuotas);
  const migratedVersion = current().version;
  response = await put({ timeQuota: { accountingVersion: 1 } });
  assert.equal(response.status, 400, 'V1 cannot be saved while the unified strategy remains enabled');
  assert.equal(current().version, migratedVersion);
  response = await put({ forcedUsePolicyV1: { ...forcedPolicy, enabled: false }, timeQuota: { accountingVersion: 1 } });
  assert.equal(response.status, 200, 'explicit legacy rollback remains available');
  console.log('[Unified Forced Use Profile Route] prerequisite/reject-no-write/atomic-preserve/rollback passed');
  beforeBatch = () => {
    const latest = current();
    const concurrent = { ...JSON.parse(latest.config), concurrentFixture: true };
    store.prepare('UPDATE profiles SET config=?,version=?,updated_at=? WHERE id=? AND version=?')
      .run(JSON.stringify(concurrent), latest.version + 1, Date.now(), 'child-a', latest.version);
  };
  response = await put({ domainQuotas: { 'should-not-apply.test': 1 } });
  assert.equal(response.status, 409, 'zero CAS writes must still reject a concurrent version change');
  assert.equal((await response.json()).code, 'PROFILE_CONFIG_VERSION_CONFLICT');
  assert.equal(JSON.parse(current().config).domainQuotas['should-not-apply.test'], undefined);
  await verifySiteSave(store, current, put);
  store.close(); console.log('[Other Usage Profile Route] owner/version/validation/preserve/replace/delete/audit passed');
}

async function verifySiteSave(store, current, put) {
  const target = 'msn.yidianzixun.com';
  const rule = (normalizedValue, decision, targetType = 'host') => ({ targetType, normalizedValue, decision });
  const keep = [rule('games.test', 'reject'), rule('sibling.yidianzixun.com', 'study'),
    rule('https://' + target + '/article', 'study', 'url')];
  const original = { customStudyList: [target, 'legacy.test'], customCompositeList: [],
    customRestrictedEntertainmentList: ['games.test'], customBlockedSites: [],
    siteClassificationRulesV1: [rule(target, 'study'), ...keep] };
  defaults.defaultUserCompositeSites = ['legacy.test', 'other.test'];
  store.exec('CREATE TABLE effective_web_decisions_v1(profile_id TEXT, host TEXT, decision TEXT, at_ms INTEGER, profile_version INTEGER)');
  store.prepare('UPDATE profiles SET config=?,version=version+1 WHERE id=?').run(JSON.stringify(original), 'child-a');
  const before = current();
  const action = 'site_access_save';
  const proposed = { ...original, customStudyList: ['legacy.test'], siteClassificationRulesV1: keep,
    customRestrictedEntertainmentList: ['games.test', target] };
  const save = (data, options = {}) => put(data, { action, ...options });
  assert.equal((await save(proposed, { account: 'family-b' })).status, 404);
  assert.equal((await save(proposed, { version: before.version - 1 })).status, 409);
  assert.equal((await put(proposed)).status, 400, '导入不豁免旧冲突');
  for (const [delta, key] of [
    [{ customStudyList: ['legacy.test', target] }, 'host:' + target],
    [{ customStudyList: ['other.test'] }, 'host:other.test'],
    [{ customStudyList: [], customBlockedSites: ['legacy.test'] }, 'host:legacy.test'],
    [{ customBlockedSites: ['legacy.test'] }, 'host:legacy.test'],
    [{ customStudyList: ['legacy.test', 'games.test'] }, 'host:games.test'],
    [{ siteClassificationRulesV1: [...keep, rule('https://' + target + '/article', 'composite', 'url')] },
      'url:https://' + target + '/article'],
  ]) {
    const rejected = await save({ ...proposed, ...delta });
    assert.equal(rejected.status, 400);
    const body = await rejected.json();
    assert.equal(body.error, 'SITE_ACCESS_CONFLICT');
    assert.deepEqual([...new Set(body.conflicts.map(c => c.key))], [key]);
    assert.deepEqual(current(), before);
  }
  const accepted = await save(proposed);
  assert.equal(accepted.status, 200, JSON.stringify(await accepted.clone().json()));
  assert.equal(current().version, before.version + 1);
  const stored = JSON.parse(current().config);
  for (const key of Object.keys(proposed)) assert.deepEqual(stored[key], proposed[key], key);
  const rows = store.prepare('SELECT host,decision FROM effective_web_decisions_v1').all();
  assert.deepEqual(rows.map(r => [r.host, r.decision]), [[target, 'restricted']]);
  assert.equal((await save(original, { version: before.version })).status, 409);
  // 独立证明等价审批本身无需旧冲突豁免，包括新录入的等价组合。
  const equivalent = { ...proposed, customStudyList: [], customRestrictedEntertainmentList: [...proposed.customRestrictedEntertainmentList, 'new.test'],
    siteClassificationRulesV1: [...keep, rule('new.test', 'rejected')] };
  assert.equal((await save(equivalent)).status, 200);
  assert.equal((await save(proposed)).status, 400, '清除旧冲突后不能再引入');
  console.log('[Site Save Profile Route] equivalent/legacy/replacement/expansion/URL/owner/409/isolated decision passed');
}
verifyOtherUsageRoute().catch(error => { console.error(error); process.exitCode = 1; });
