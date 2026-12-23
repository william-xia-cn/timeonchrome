import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildUsageDateSyncSnapshot, buildUsageSegmentsUploadPayload, rebuildFrozenUsageDatePayloads,
  V2_EVIDENCE_LOSS_KEY } from '../../extension/core/usage-segments.js';
import * as account from '../../extension/core/device-account-v2.js';
import { sameLedgerBinding } from '../../extension/infra/ledger-binding.js';

const source = await readFile(new URL('../../extension/infra/cloud-sync.js', import.meta.url), 'utf8');
const names = ['isEmptyUsageDatePackage', 'readEmptyUsageDay', 'prepareEmptyUsageDay',
  'prepareDeviceAccountWithRepairGuard', 'uploadDeviceAccountV2ForBinding', 'uploadUsageDatePackageParts',
  'makeUsageDateSyncResult', 'makeUploadPartResult'];
const functions = names.map(name => source.match(new RegExp(
  '^(?:async )?function ' + name + '\\([\\s\\S]*?^}', 'm'))[0]).join('\n');
const date = '2026-12-24';
const midnight = Date.parse(date + 'T00:00:00+08:00');
const scope = { apiBase: 'https://isolated.test', profileId: 'profile', deviceId: 'device' };
const keys = ['usageSegments', 'dailyStats', 'targetStats', 'hourlyStats', 'hourlyTargetStats'];
Date.now = () => midnight + 9 * 3600000;

function fixture(options = {}) {
  const state = { ledger_binding_scope_v1: scope, ...options.state };
  const requests = [];
  let remote = options.remote || null;
  let failCommit = options.failCommit;
  globalThis.chrome = { storage: {
    local: {
      get: async keys => {
        const names = Array.isArray(keys) ? keys : [keys];
        if (options.failStrictRead && names.includes('session_v1_persistent')) throw Error('local_read_failed');
        return structuredClone(Object.fromEntries(names.map(key => [key, state[key]])));
      },
      set: async values => Object.assign(state, structuredClone(values)),
      getBytesInUse: async () => 0,
    },
    session: {
      get: async () => {
        if (options.failSessionRead) throw Error('session_read_failed');
        return options.session || {};
      },
    },
  } };
  const injected = {
    ...account, sameLedgerBinding, buildUsageDateSyncSnapshot, rebuildFrozenUsageDatePayloads,
    getDateKey: () => date, runSessionCommit: operation => operation(),
    getRemoteUsageDateIntegrity: async () => ({ ...scope, date,
      ...Object.fromEntries(keys.map(key => [key, { count: 0, seconds: 0 }])),
      ...options.remoteIntegrity,
    }),
    cloudRequest: async (method, path, body) => {
      requests.push({ method, path, body });
      if (method === 'GET') {
        options.duringRead?.(state);
        if (options.failStatus) throw Error('remote_read_failed');
        return remote ? { success: true, date, found: true, ...remote } : { success: true, date, found: false };
      }
      if (path === '/device/accounts/v2/manifests') {
        if (remote?.manifestHash === body.manifestHash) return remote;
        remote = { ...body, manifestId: 'm' + body.revision, status: 'staging', publishedRevision: null };
        return remote;
      }
      if (method === 'PUT') return { success: true };
      remote.status = 'committed';
      remote.publishedRevision = remote.revision;
      if (failCommit) {
        failCommit = false;
        throw Error('commit_ack_lost');
      }
      return { status: 'committed', revision: remote.revision, publishedRevision: remote.revision };
    },
    normalizeUploadErrorCode: error => error.message,
    logCloudFailureIncidentBestEffort: () => {},
  };
  const load = new Function(...Object.keys(injected), 'testScope', `
    let deviceAccountPreparationTail = Promise.resolve();
    ${functions}
    const uploadDeviceAccountV2Shadow = (pkg, options) =>
      uploadDeviceAccountV2ForBinding(pkg, { ...options, scope: testScope });
    return { uploadDeviceAccountV2Shadow, uploadUsageDatePackageParts };
  `);
  const api = load(...Object.values(injected), scope);
  return { state, requests, ...api };
}

function emptyPackage(day = date) {
  return { date: day, segments: [], segmentIds: [], pendingSegmentIds: [], segmentPayloads: [],
    hourKeys: [], summary: Object.fromEntries(keys.map(key => [key, { count: 0, seconds: 0 }])) };
}

const live = fixture({ failCommit: true });
const early = await live.uploadUsageDatePackageParts(emptyPackage(), { enabled: true });
assert.equal(early.deviceAccountV2.error, 'commit_ack_lost');
assert.equal(live.state.device_account_v2_state.byDate[date].status, 'pending');
const retry = await live.uploadDeviceAccountV2Shadow(emptyPackage(), { enabled: true });
assert.equal(retry.published, true);
assert.equal(retry.revision, 1);
const manifests = () => live.requests.filter(request => request.path === '/device/accounts/v2/manifests');
assert.equal(manifests().length, 2);
assert.deepEqual(manifests()[0].body, manifests()[1].body);
assert.equal(manifests()[0].body.rowCount, 0);
assert.equal(manifests()[0].body.rawFactCount, 0);
assert.equal(manifests()[0].body.complete, true);
assert.equal(live.requests.some(request => request.method === 'PUT' || request.path.includes('/v1')), false);
assert.equal((await live.uploadDeviceAccountV2Shadow(emptyPackage(), { enabled: true })).skipped, true);
assert.equal(manifests().length, 2);

const startMs = midnight + 8 * 3600000;
const first = { id: 'first', date, startMs, endMs: startMs + 9000, durationSeconds: 9,
  timezone: 'Asia/Shanghai', dayStartMs: midnight, dayEndMs: midnight + 86399999,
  domain: 'first.test', mode: 'rest', quotaBucketAtTime: 'rest', channel: 'active', ...scope };
const facts = { first };
const snapshot = { date, capturedAt: Date.now(), rawIndexComplete: true, compactedFactCount: 0,
  segments: [first], segmentIds: ['first'],
  segmentPayloads: (await buildUsageSegmentsUploadPayload(['first'], facts)).segments };
const payloads = await rebuildFrozenUsageDatePayloads(snapshot);
assert.ok(payloads);
const positive = await live.uploadDeviceAccountV2Shadow({ ...emptyPackage(), ...snapshot, ...payloads }, { enabled: true });
assert.equal(positive.revision, 2);
assert.equal(positive.published, true);
assert.equal(manifests().at(-1).body.rowCount, 4);
assert.equal(manifests().at(-1).body.rawFactCount, 1);
assert.equal((await live.uploadDeviceAccountV2Shadow(emptyPackage(), { enabled: true })).skipped, true);
assert.equal(manifests().length, 3);

for (const [label, fixtureOptions] of [
  ['raw fact appeared during remote read', { duringRead: state => { state.usage_segments_v1 = facts; } }],
  ['volatile active timing', { session: { session_v1: { state: 'ACTIVE' } } }],
  ['persisted active timing', { state: { session_v1_persistent: { state: 'ACTIVE' } } }],
  ['pending settlement', { state: { usage_settlement_journal_v1: { entries: { settlement: {} } } } }],
  ['dirty target date', { state: { target_stats_sync_outbox_v1: { dirtyDates: [date] } } }],
  ['missing pending raw', { state: { segment_sync_outbox_v1: { dirtySegmentIds: ['missing'] } } }],
  ['known evidence loss', { state: { [V2_EVIDENCE_LOSS_KEY]: { [date]: { reason: 'storage_pressure' } } } }],
  ['wrong ledger scope', { state: { ledger_binding_scope_v1: { ...scope, profileId: 'different' } } }],
  ['old V1 evidence', { remoteIntegrity: { hourlyTargetStats: { count: 1, seconds: 20 } } }],
  ['old V2 account', { remote: { revision: 7, manifestHash: 'old' } }],
  ['positive daily summary lost in serialization', { state: {
    daily_usage_stats_v1: { [date]: { segmentsCount: 1, domains: { 'old.test': { totalSeconds: 20 } } } },
  } }],
  ['damaged hourly statistics map', { state: { hourly_usage_stats_v1: 'invalid' } }],
  ['damaged segment index entry', { state: { usage_segments_index_v1: { [date]: {} } } }],
  ['stored segment without a date', { state: { usage_segments_v1: { orphan: { durationSeconds: 20 } } } }],
  ['failed V2 status', { failStatus: true }],
  ['failed local read', { failStrictRead: true }],
  ['failed session read', { failSessionRead: true }],
]) {
  const guarded = fixture(fixtureOptions);
  const result = await guarded.uploadDeviceAccountV2Shadow(emptyPackage(), { enabled: true });
  assert.ok(result.skipped || result.failed, label);
  assert.equal(guarded.requests.some(request => request.method === 'POST'), false, label);
}
const historical = fixture();
const oldPackage = emptyPackage('2026-12-23');
assert.equal((await historical.uploadUsageDatePackageParts(oldPackage,
  { enabled: true, fullSegmentRepair: true })).deviceAccountV2, undefined);
assert.equal((await historical.uploadDeviceAccountV2Shadow(oldPackage, { enabled: true })).skipped, true);
assert.equal(historical.requests.length, 0);

const damagedBeforeHourlyRepair = fixture();
assert.equal((await damagedBeforeHourlyRepair.uploadDeviceAccountV2Shadow(
  { ...emptyPackage(), hadMaterializedStats: true }, { enabled: true })).skipped, true);
assert.equal(damagedBeforeHourlyRepair.requests.length, 0);

const pendingDates = ['2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23', date];
const attemptedDates = [];
const builds = [];
const retryPending = new Function(
  'syncState', 'getDateKey', 'getPendingDeviceAccountV2Dates', 'buildUsageDateUploadPackage',
  'uploadDeviceAccountV2Shadow', 'buildDeviceAccountRows',
  source.match(/^function isEmptyUsageDatePackage\([\s\S]*?^}/m)[0] + '\n' +
  source.match(/^async function retryPendingDeviceAccountsV2Shadow\([\s\S]*?^}/m)[0] +
  '\nreturn retryPendingDeviceAccountsV2Shadow;',
)({ deviceToken: 'fixture', monitoringEnabled: 1 }, () => date, async () => pendingDates,
  async day => {
    builds.push(day);
    return day < '2026-12-22' ? emptyPackage(day) :
      { ...emptyPackage(day), segmentPayloads: [{ id: day }] };
  }, async pkg => {
    attemptedDates.push(pkg.date);
    return { date: pkg.date, uploaded: 1, failed: 0 };
  }, account.buildDeviceAccountRows);
const retries = await retryPending({ enabled: true });
assert.deepEqual(builds, pendingDates.slice(0, 4));
assert.deepEqual(attemptedDates, ['2026-12-22', '2026-12-23']);
assert.deepEqual([retries.attempted, retries.uploaded, retries.failed, retries.skipped], [2, 2, 0, false]);
console.log('V2 empty day: retry, first usage, historical queue, malformed storage and fail-closed checks passed');
