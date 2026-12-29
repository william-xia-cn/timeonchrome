import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
const dependencies = process.env.USAGE_PLAN_WORKER_DEPS || resolve('app-runtime-management/backend/node_modules');
const { build } = require(resolve(dependencies, 'esbuild'));
const { Miniflare, convertV4MiniflareOptions } = require(resolve(dependencies, 'miniflare'));
const bundle = await build({
  stdin: {
    contents: `export { deviceRouter } from './workers/src/routes/device.ts';
               export { profilesRouter } from './workers/src/routes/profiles.ts';
               export { generateToken } from './workers/src/db/middleware.ts';`,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  nodePaths: [process.env.USAGE_PLAN_DEPS || resolve('node_modules'), dependencies],
});
const { deviceRouter, profilesRouter, generateToken } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`);
const mf = new Miniflare({ ...convertV4MiniflareOptions({ workers: [{
  name: 'windows-recovery-local', modules: true,
  script: 'export default {fetch(){return new Response("fixture")}}',
  compatibilityDate: '2026-05-29', d1Databases: { DB: 'windows-recovery-local' },
}] }), resourcePersistencePath: process.env.WINDOWS_RECOVERY_FIXTURE_PERSISTENCE });

try {
  const DB = await mf.getD1Database('DB', 'windows-recovery-local');
  const env = { DB, JWT_SECRET: 'windows-recovery-fixture' };
  const parent = await generateToken({ account_id: 'parent' }, env.JWT_SECRET);
  const wrongParent = await generateToken({ account_id: 'wrong-parent' }, env.JWT_SECRET);
  const hash = value => createHmac('sha256', env.JWT_SECRET).update(value).digest('hex');
  const run = (sql, ...args) => DB.prepare(sql).bind(...args).run();
  const first = (sql, ...args) => DB.prepare(sql).bind(...args).first();
  await DB.batch([
    DB.prepare('CREATE TABLE profiles (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, name TEXT NOT NULL)'),
    DB.prepare('CREATE TABLE devices (id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, device_token TEXT UNIQUE NOT NULL, device_name TEXT, last_seen INTEGER, created_at INTEGER)'),
  ]);
  for (const file of ['016_device_unbound_status.sql', '018_device_identity_recovery.sql', '019_managed_device_mappings_v1.sql']) {
    const sql = await readFile(resolve('workers/migrations', file), 'utf8');
    await DB.batch(sql.replace(/^--.*$/gm, '').split(';').filter(statement => statement.trim()).map(statement => DB.prepare(statement)));
  }
  await run("INSERT INTO profiles VALUES ('child', 'parent', 'Child'), ('other-child', 'wrong-parent', 'Other child')");
  const insertDevice = (id, identity, platform = 'windows', profileId = 'child') => run(
    `INSERT INTO devices (id, profile_id, device_token, device_name, last_seen, created_at, platform, chrome_identity_hash)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?)`, id, profileId, `${id}-token`, id, id === 'second' ? 100 : 1, platform, hash(`chrome-identity:${identity}`)
  );
  await insertDevice('first', 'shared-browser');
  await insertDevice('different', 'different-browser');
  await insertDevice('same-mac', 'shared-browser', 'macos');
  const call = async (path, options = {}) => {
    const { method = 'GET', body, token } = options;
    const request = new Request('https://fixture.invalid' + path, {
      method, headers: { ...(token && { Authorization: `Bearer ${token}` }), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const router = path.startsWith('/profiles/') ? profilesRouter : deviceRouter;
    const response = await router.handle(request, env);
    return { code: response.status, data: await response.json() };
  };
  const propose = (route, fields = {}) => call(`/device/recover/${route}`, {
    method: 'POST', body: { platform: 'windows', browser: 'chrome', chromeIdentityId: 'shared-browser', ...fields },
  });
  const target = (deviceId = 'first', profileId = 'child', fields = {}) => propose('targeted', {
    recoveryDeviceId: deviceId, recoveryProfileId: profileId, ...fields,
  });
  const requestUrl = '/profiles/child/device-recovery-requests/v1';
  const decide = ({ recoveryRequestId }, body) => call(`${requestUrl}/${recoveryRequestId}`, { method: 'PATCH', body, token: parent });
  const poll = ({ recoveryRequestId, recoveryPollToken }) => call(`/device/recover/status?${new URLSearchParams({ requestId: recoveryRequestId, pollToken: recoveryPollToken })}`);
  const heartbeat = token => call('/device/heartbeat', { method: 'POST', token });
  const list = async request => (await call(requestUrl, { token: parent })).data.recoveryRequests.find(row => row.id === request.recoveryRequestId);

  const unique = await propose('bootstrap');
  assert.equal(unique.code, 202);
  assert.equal(unique.data.device_token, undefined);
  assert.equal((await heartbeat('first-token')).code, 200);
  assert.deepEqual((await list(unique.data)).candidates, [{ id: 'first', device_name: 'first' }]);
  assert.equal((await decide(unique.data, { action: 'approve', deviceId: 'first' })).data.code, 'RECOVERY_DEVICE_SELECTION_REQUIRED');
  assert.equal((await call(requestUrl, { token: wrongParent })).code, 404);

  await insertDevice('second', 'shared-browser');
  await insertDevice('unbound', 'shared-browser');
  await run("UPDATE devices SET status = 'unbound' WHERE id = 'unbound'");
  const ordinary = (await propose('bootstrap')).data;
  assert.deepEqual((await list(ordinary)).candidates.map(row => row.id).sort(), ['first', 'second']);
  await insertDevice('other-profile', 'shared-browser', 'windows', 'other-child');
  assert.equal((await propose('bootstrap')).data.status, 'MULTIPLE_CANDIDATES');
  assert.equal((await target('first', 'other-child')).data.status, 'NO_CANDIDATE');
  assert.equal((await target('different')).data.status, 'NO_CANDIDATE');
  assert.equal((await target('same-mac')).data.status, 'NO_CANDIDATE');
  assert.equal((await target('unbound')).data.status, 'NO_CANDIDATE');
  assert.equal((await propose('targeted', { recoveryDeviceId: 'first' })).data.status, 'NO_CANDIDATE');
  assert.equal((await propose('bootstrap', { recoveryDeviceId: 'first', recoveryProfileId: 'child' })).data.status, 'NO_CANDIDATE');

  const locked = (await target()).data;
  const parallel = (await target()).data;
  const initial = await list(locked);
  assert.equal(initial.targetLocked, true);
  assert.deepEqual(initial.candidates, [{ id: 'first', device_name: 'first' }]);
  assert.equal(initial.expiresAt - initial.created_at, 86400000);
  assert.equal(initial.message, null);
  assert.equal((await decide(locked, { action: 'create_new' })).data.code, 'RECOVERY_TARGET_LOCKED');
  assert.equal((await decide(locked, { action: 'approve', deviceId: 'second' })).data.code, 'RECOVERY_TARGET_LOCKED');
  assert.equal((await poll({ ...locked, recoveryPollToken: 'wrong-poll' })).code, 404);
  const approvals = await Promise.all([locked, parallel].map(request => decide(request, { action: 'approve', deviceId: 'first', message: 'parent note' })));
  assert.deepEqual(approvals.map(response => response.code).sort(), [200, 409]);
  const [winner, loser] = approvals[0].code === 200 ? [locked, parallel] : [parallel, locked];
  assert.equal((await list(winner)).message, 'parent note');
  assert.equal((await heartbeat('first-token')).code, 200);
  const claims = await Promise.all([poll(winner), poll(winner), poll(winner)]);
  assert.equal(claims.filter(({ data }) => data.status === 'RECOVERED').length, 1);
  const issued = claims.find(({ data }) => data.status === 'RECOVERED').data;
  assert.equal(issued.device_id, 'first');
  assert.equal(issued.profile_id, 'child');
  assert.equal((await poll(winner)).data.status, 'recovered');
  assert.equal((await poll(winner)).data.device_token, undefined);
  assert.equal((await heartbeat('first-token')).code, 401);
  assert.equal((await heartbeat(issued.device_token)).code, 200);
  assert.equal((await heartbeat('second-token')).code, 200);
  assert.equal((await decide(loser, { action: 'approve', deviceId: 'first' })).data.code, 'RECOVERY_TARGET_CHANGED');
  assert.equal((await decide(ordinary, { action: 'approve', deviceId: 'first', confirmedDeviceId: 'first' })).data.code, 'RECOVERY_TARGET_CHANGED');

  const revoked = (await target('second')).data;
  assert.equal((await decide(revoked, { action: 'approve', deviceId: 'second' })).code, 200);
  assert.equal((await call('/profiles/child/devices/second', { method: 'DELETE', token: parent })).code, 200);
  assert.equal((await poll(revoked)).data.code, 'RECOVERY_TARGET_CHANGED');
  assert.equal((await heartbeat('second-token')).data.code, 'DEVICE_UNBOUND');
  const moved = (await target()).data;
  assert.equal((await decide(moved, { action: 'approve', deviceId: 'first' })).code, 200);
  await run("UPDATE devices SET profile_id = 'other-child' WHERE id = 'first'");
  assert.equal((await poll(moved)).data.code, 'RECOVERY_TARGET_CHANGED');
  assert.equal((await first("SELECT device_token FROM devices WHERE id = 'first'")).device_token, issued.device_token);
  await run("UPDATE devices SET profile_id = 'child' WHERE id = 'first'");

  const stale = (await target()).data;
  await run('UPDATE device_recovery_requests_v1 SET created_at = ? WHERE id = ?', Date.now() - 86400000, stale.recoveryRequestId);
  assert.equal((await list(stale)).status, 'expired');
  assert.equal((await decide(stale, { action: 'approve', deviceId: 'first' })).data.code, 'RECOVERY_REQUEST_EXPIRED');
  assert.equal((await poll(stale)).data.code, 'RECOVERY_REQUEST_EXPIRED');
  const legacy = (await target()).data;
  await run(`UPDATE device_recovery_requests_v1 SET status = 'approved', result_device_id = 'first',
             result_profile_id = 'child', message = 'windows-recovery-v1:unsigned' WHERE id = ?`, legacy.recoveryRequestId);
  assert.equal((await poll(legacy)).data.code, 'RECOVERY_REQUEST_EXPIRED');
  assert.equal((await first('SELECT status FROM device_recovery_requests_v1 WHERE id = ?', legacy.recoveryRequestId)).status, 'approved');

  assert.equal((await decide(ordinary, { action: 'create_new' })).code, 200);
  const newClaims = await Promise.all([poll(ordinary), poll(ordinary)]);
  assert.equal(newClaims.filter(({ data }) => data.status === 'RECOVERED').length, 1);
  const created = newClaims.find(({ data }) => data.status === 'RECOVERED').data;
  assert.equal((await heartbeat(created.device_token)).code, 200);
  assert.equal((await first("SELECT count(*) AS n FROM devices WHERE recovery_status = 'cloud_approved_new'")).n, 1);

  const mac = await propose('bootstrap', { platform: 'macos' });
  assert.equal(mac.data.status, 'RECOVERED');
  assert.equal(mac.data.device_id, 'same-mac');
  await run("INSERT INTO managed_device_mappings_v1 VALUES ('mapping', 'tenant', 'anchor', 'child', 'different', 'active', 1, 1, NULL)");
  const managed = await call('/device/managed-recover/bootstrap', { method: 'POST', body: { tenantId: 'tenant', devicePolicyId: 'anchor', platform: 'windows' } });
  assert.equal(managed.data.recoverySource, 'managed_policy');
  assert.equal(managed.data.device_id, 'different');
  assert.equal((await heartbeat(managed.data.device_token)).code, 200);
  console.log('PASS: Guardian Windows weak identity, locked target, approvals, single claims, expiry, revocation, rebinding, and legacy paths (isolated D1)');
} finally {
  await mf.dispose();
}
