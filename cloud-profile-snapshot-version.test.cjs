'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require('node:path').join(__dirname, '../../extension/infra/cloud-sync.js'), 'utf8');
function readFunction(name) {
  const pattern = new RegExp('^(?:export )?(?:async )?function ' + name + '\\([\\s\\S]*?^}', 'm');
  const match = source.match(pattern);
  assert.ok(match, name);
  return match[0].replace(/^export /, '');
}

async function main() {
  const apiBase = 'https://fixture.invalid';
  const scope = { apiBase, deviceToken: 'fixture' };
  const requests = [];
  let manifestVersion = '1.7.68';
  let failPage = true;
  const { snapshot, read } = vm.runInNewContext(
    ['getCloudClientVersion', 'readCapturedSharedDeviceJson', 'readCloudQuotaProfileAccount'].map(readFunction).join('\n')
    + '\n({ snapshot: readCloudQuotaProfileAccount, read: readCapturedSharedDeviceJson })',
    { AbortController, TextDecoder, setTimeout, clearTimeout, CLOUD_CONFIG: { REQUEST_TIMEOUT_MS: 5000 },
      getCloudApiBase: () => apiBase, chrome: { runtime: { getManifest: () => ({ version: manifestVersion }) } },
      validateProfileAccountSnapshotPages: pages => pages,
      fetch: async (url, options) => {
        const request = { url: new URL(url), ...options };
        requests.push(request);
        if (request.url.searchParams.get('page') === '1' && failPage) {
          failPage = false;
          return new Response(null, { status: 503 });
        }
        return Response.json({ found: true, pageCount: 2, snapshotId: 'fixture/one' });
      } });

  assert.equal(await snapshot(scope, '2026-12-14'), null);
  assert.equal((await snapshot(scope, '2026-12-14')).length, 2);
  assert.deepEqual(requests.map(r => r.url.searchParams.get('page')), ['0', '1', '0', '1']);
  for (const r of requests) {
    assert.equal(r.headers['X-TimeOnChrome-Version'], '1.7.68');
    assert.equal(r.headers['X-Effective-Consumer'], undefined);
    assert.equal(r.headers.Authorization, 'Bearer fixture');
    assert.equal(r.redirect, 'error');
    assert.equal(r.cache, 'no-store');
    assert.equal(r.url.searchParams.get('weekStart'), '2026-12-14');
  }
  assert.equal(requests[3].url.searchParams.get('snapshotId'), 'fixture/one');
  manifestVersion = '1.7.99';
  await read(scope, '/device/effective-usage/v1?weekStart=2026-12-14');
  assert.equal(requests.at(-1).headers['X-Effective-Consumer'], 'effective-usage-1.60.1');
  assert.equal(requests.at(-1).headers['X-TimeOnChrome-Version'], '1.7.99');
  await read(scope, '/device/source-statistics', {});
  assert.equal(requests.at(-1).headers['X-TimeOnChrome-Version'], undefined);
  manifestVersion = undefined;
  await snapshot(scope, '2026-12-14');
  for (const r of requests.slice(-2)) assert.equal(r.headers['X-TimeOnChrome-Version'], undefined);
  const count = requests.length;
  assert.equal(await snapshot({ ...scope, apiBase: 'https://other.invalid' }, '2026-12-14'), null);
  assert.equal(requests.length, count);
  console.log('snapshot version: first page, pagination, retry, effective, adjacent path, missing manifest, scope PASS');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
