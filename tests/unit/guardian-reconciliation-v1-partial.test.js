'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const ts = require('typescript');

const root = path.join(__dirname, '../..');
function load(relativePath, resolveImport) {
  const source = fs.readFileSync(path.join(root, relativePath), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', code)(resolveImport, mod, mod.exports);
  return mod.exports;
}

const corrections = load('workers/src/services/usageAccountingCorrections.ts', () => ({}));
const { statsRouter } = load('workers/src/routes/stats.ts', (name) => {
  if (name === '../services/usageAccountingCorrections') return corrections;
  if (name === '../db/middleware') {
    return { json: Response.json.bind(Response), verifyAccountToken: async () => 'parent' };
  }
  if (name.endsWith('.js')) return require(path.resolve(root, 'workers/src/routes', name));
  return {};
});

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(`
  CREATE TABLE profiles(id, account_id);
  INSERT INTO profiles VALUES('child', 'parent');
  CREATE TABLE stats_v1(profile_id, device_id, date, domain, channel, mode, duration_seconds);
  CREATE TABLE usage_segments_v1(id PRIMARY KEY, profile_id, device_id, date, domain, channel, mode, duration_seconds, managed_target_id);
  CREATE TABLE profile_account_read_snapshots_v2(id);
`);
sqlite.exec(fs.readFileSync(path.join(root, 'workers/migrations/029_usage_accounting_corrections_v1.sql'), 'utf8'));

let sequence = 0;
function seed({ date, domain, seconds, device = 'device-a', channel = 'active', mode = 'composite', effective = null, statsSeconds = seconds }) {
  const id = String(++sequence);
  sqlite.prepare("INSERT INTO stats_v1 VALUES('child', ?, ?, ?, ?, ?, ?)").run(device, date, domain, channel, mode, statsSeconds);
  sqlite.prepare("INSERT INTO usage_segments_v1 VALUES(?, 'child', ?, ?, ?, ?, ?, ?, NULL)")
    .run(id, device, date, domain, channel, mode, seconds);
  if (effective) {
    sqlite.prepare(`INSERT INTO usage_accounting_correction_batches_v1 VALUES
      (?, 'child', ?, ?, ?, 1, ?, 'fixture', NULL, 'parent', 1)`).run(id, device, date, domain, seconds);
    sqlite.prepare(`INSERT INTO usage_segment_corrections_v1 VALUES
      (?, ?, ?, 'child', ?, ?, ?, 1, 2, ?, ?, ?, NULL, NULL, ?, 'restricted', 'rest', 'fixture', 'parent', 1)`)
      .run(id, id, id, device, date, domain, seconds, channel, mode, effective);
  }
}

let duplicate = null;
const env = { DB: { prepare(sql) {
  const statement = sqlite.prepare(sql);
  return { bind(...args) {
    return {
      first: async () => statement.get(...args),
      all: async () => {
        const results = statement.all(...args);
        if (duplicate && sql.includes('SELECT c.*, s.managed_target_id') && results.length) {
          results.push({ ...results[0], ...(duplicate === 'conflict' && { duration_seconds: 1 }) });
        }
        return { results, success: true };
      },
    };
  } };
} } };

const first = '2026-12-21';
const second = '2026-12-22';
const moe = 'moegirl.uk';
const geng = 'gengtu.net';
async function request(domain = null) {
  const url = new URL('https://fixture/profiles/child/stats-reconciliation/v1');
  url.searchParams.set('from', first);
  url.searchParams.set('to', second);
  if (domain) url.searchParams.set('domain', domain);
  const response = await statsRouter.handle(new Request(url), env);
  assert.equal(response.status, 200);
  return response.json();
}
const totals = ({ summary }) => [summary.statsSeconds, summary.segmentSeconds, summary.deltaSeconds];
const find = ({ rows }, { date = second, domain = moe, channel = 'active', mode = 'rest' } = {}) =>
  rows.find((row) => row.date === date && row.domain === domain && row.channel === channel && row.mode === mode);

async function main() {
  seed({ date: first, domain: moe, seconds: 2173, effective: 'rest' });
  seed({ date: second, domain: moe, seconds: 641, effective: 'rest' });
  seed({ date: second, domain: geng, seconds: 6202, effective: 'rest' });
  seed({ date: second, domain: moe, seconds: 15, mode: 'rest', device: 'device-b', statsSeconds: 14 });
  seed({ date: second, domain: moe, seconds: 8, mode: 'study' });
  seed({ date: second, domain: moe, seconds: 3, channel: 'backgroundMedia', mode: 'study' });
  seed({ date: second, domain: moe, seconds: 0, mode: 'study', effective: 'composite' });
  seed({ date: second, domain: 'gengtu_net', seconds: 1, effective: 'rest' });

  const complete = await request();
  assert.equal(complete.partial, false);
  assert.deepEqual(complete.issues, []);
  assert.equal(find(complete).segmentSeconds, 656);
  assert.deepEqual(totals(complete), [9042, 9043, 1]);

  sqlite.prepare("UPDATE stats_v1 SET duration_seconds = 640 WHERE date = ? AND domain = ? AND duration_seconds = 641")
    .run(second, moe);
  const partial = await request();
  assert.equal(partial.partial, true);
  assert.deepEqual(partial.issues.sort((a, b) => a.mode.localeCompare(b.mode)), ['composite', 'rest'].map((mode) => ({
    date: second, domain: moe, channel: 'active', mode, code: 'CORRECTION_SOURCE_INSUFFICIENT',
  })));
  assert.equal(find(partial, { mode: 'composite' }), undefined);
  assert.deepEqual([find(partial).statsSeconds, find(partial).segmentSeconds, find(partial).deltaSeconds], [14, 15, 1]);
  assert.equal(find(partial, { date: first }).statsSeconds, 2173);
  assert.equal(find(partial, { domain: geng }).statsSeconds, 6202);
  assert.equal(find(partial, { mode: 'study' }).statsSeconds, 8);
  assert.equal(find(partial, { channel: 'backgroundMedia', mode: 'study' }).statsSeconds, 3);
  assert.deepEqual(totals(partial), [8401, 8402, 1]);

  assert.deepEqual(totals(await request('HTTPS://GENGTU.NET/path')), [6202, 6202, 0]);
  assert.equal((await request(geng)).partial, false);
  const wildcard = await request('gengtu_net');
  assert.equal(wildcard.partial, false);
  assert.deepEqual(totals(wildcard), [1, 1, 0]);
  assert.equal((await request(moe)).partial, true);

  const clean = await request(geng);
  duplicate = 'same';
  assert.deepEqual(await request(geng), clean);
  duplicate = 'conflict';
  await assert.rejects(request(geng), /CORRECTION_CONFLICT/);
  console.log('旧对账路由专项通过：正常、少 1 秒、同名多设备、关联及无关模式、通道、筛选、重复与冲突');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
