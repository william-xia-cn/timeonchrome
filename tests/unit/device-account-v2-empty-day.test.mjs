import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildUsageDateSyncSnapshot, buildUsageSegmentsUploadPayload, rebuildFrozenUsageDatePayloads,
  markUsageSegmentsUploadedByContentHash, settleUsageDuration, V2_EVIDENCE_LOSS_KEY } from '../../extension/core/usage-segments.js';
import * as account from '../../extension/core/device-account-v2.js';
import { sameLedgerBinding } from '../../extension/infra/ledger-binding.js';

const source = await readFile(new URL('../../extension/infra/cloud-sync.js', import.meta.url), 'utf8');
const names = ['isEmptyUsageDatePackage', 'readEmptyUsageDay', 'prepareEmptyUsageDay',
  'prepareDeviceAccountWithRepairGuard', 'proveDeviceAccountEmptyDayConflict', 'buildVerifiedDeviceAccountRepair',
  'uploadDeviceAccountV2ForBinding', 'uploadUsageDatePackageParts', 'makeUsageDateSyncResult',
  'makeUploadPartResult', 'sumSegmentSeconds', 'metricComplete', 'isCloudIntegrityCompleteForPackage'];
const functions = names.map(name => source.match(new RegExp(
  '^(?:export )?((?:async )?function ' + name + '\\([\\s\\S]*?^})', 'm'))[1]).join('\n');
const date = '2026-12-24';
const midnight = Date.parse(date + 'T00:00:00+08:00');
const scope = { apiBase: 'https://isolated.test', profileId: 'profile', deviceId: 'device', deviceToken: 'fixture' };
const keys = ['usageSegments', 'dailyStats', 'targetStats', 'hourlyStats', 'hourlyTargetStats'];
Date.now = () => midnight + 9 * 3600000;

function fixture(options = {}) {
  const state = { ledger_binding_scope_v1: scope, cloud_device_token: scope.deviceToken,
    cloud_device_id: scope.deviceId, cloud_profile_id: scope.profileId, ...options.state };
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
    getRemoteUsageDateIntegrity: async () => ({ profileId: scope.profileId, deviceId: scope.deviceId, date,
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
        if (options.conflict && (remote?.revision >= body.revision || options.conflictAt === body.revision)) {
          throw Object.assign(new Error('manifest_conflict'), {
            status: options.conflictStatus ?? 409, code: options.conflictCode ?? 'DEVICE_ACCOUNT_REVISION_CONFLICT',
          });
        }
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
    return { uploadDeviceAccountV2Shadow, uploadUsageDatePackageParts, isCloudIntegrityCompleteForPackage };
  `);
  const api = load(...Object.values(injected), scope);
  return { state, requests, ...api };
}

function emptyPackage(day = date) {
  return { date: day, segments: [], segmentIds: [], pendingSegmentIds: [], segmentPayloads: [],
    hourKeys: [], summary: Object.fromEntries(keys.map(key => [key, { count: 0, seconds: 0 }])) };
}

// 旧日统计仍在待传队列时，校验失败不能走普通 V1 聚合或 V2 上传。
const guarded = fixture({});
const unverified = { ...emptyPackage(), legacyCountConflict:true, deviceAccountRepairBlocked:true };
unverified.summary.dailyStats = { count:1, seconds:3 };
const held = await guarded.uploadUsageDatePackageParts(unverified, { enabled:true, fullSegmentRepair:true });
assert.equal(held.failed, 1);
assert.match(held.errors[0], /FROZEN_REPAIR_UNVERIFIED/);
assert.equal((await guarded.uploadDeviceAccountV2Shadow(unverified, { enabled:true })).failed, 1);
assert.equal(guarded.requests.length, 0);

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

async function conflictFixture(overrides = {}) {
  const emptyHash = await account.hashDeviceAccountValue([]);
  const options = {
    conflict: true,
    remoteIntegrity: { complete: true, ...Object.fromEntries(keys.map(key => [key, { count: 2, seconds: 9 }])) },
    remote: {
      revision: 1, manifestId: 'remote-1', manifestHash: 'a'.repeat(64), status: 'committed',
      publishedRevision: 1, publishedManifestId: 'remote-1',
      publishStatus: 'published', complete: true, lossCount: 0, rawFactCount: 0, rowCount: 0,
      rawFactHash: emptyHash, statsHash: emptyHash,
    },
    ...overrides,
  };
  const harness = fixture(options);
  for (const [mode, from, duration] of [['study', startMs, 4000], ['rest', startMs + 4000, 5000]]) {
    assert.equal(await settleUsageDuration({ ...scope, domain: first.domain, timezone: first.timezone, channel: 'active',
      mode, quotaBucketAtTime: mode, startMs: from, endMs: from + duration }), 1);
  }
  const captured = await buildUsageDateSyncSnapshot(date);
  assert.equal(captured.dailyPayload.domains.length, 1);
  assert.equal(captured.pendingSegmentIds.length, 2);
  options.remote.currentRawFactCount = 2;
  options.remote.currentRawFactHash = (await account.buildDeviceAccountSnapshot(captured)).rawFactHash;
  if (!overrides.rawUnconfirmed) assert.equal(await markUsageSegmentsUploadedByContentHash(captured.segmentPayloads), 2);
  const pkg = { ...captured, summary: options.remoteIntegrity };
  return { ...harness, options, pkg, manifestRequests: () => harness.requests.filter(r => r.path === '/device/accounts/v2/manifests') };
}

async function zeroConflict(overrides = {}) {
  const empty = await account.hashDeviceAccountValue([]);
  const options = {
    conflict: true,
    remoteIntegrity: { ...emptyPackage().summary, complete: true, usageSegments: { count: 1, seconds: 0 } },
    remote: { revision: 1, manifestId: 'empty', manifestHash: 'a'.repeat(64), status: 'committed',
      publishedRevision: 1, publishedManifestId: 'empty', publishStatus: 'published', complete: true,
      lossCount: 0, rawFactCount: 0, rowCount: 0, rawFactHash: empty, statsHash: empty },
    ...overrides,
  };
  const h = fixture(options);
  assert.equal(await settleUsageDuration({ ...scope, domain: first.domain, timezone: first.timezone, channel: 'active',
    mode: 'study', quotaBucketAtTime: 'study', startMs, endMs: startMs + 319 }), 1);
  const raw = await buildUsageDateSyncSnapshot(date);
  assert.equal(raw.segments[0].durationSeconds, 0);
  options.remote.currentRawFactCount = 1;
  options.remote.currentRawFactHash = (await account.buildDeviceAccountSnapshot(raw)).rawFactHash;
  if (!overrides.pending) assert.equal(await markUsageSegmentsUploadedByContentHash(raw.segmentPayloads), 1);
  return { ...h, options, pkg: { ...await buildUsageDateSyncSnapshot(date), summary: options.remoteIntegrity } };
}
const zeroCase = await zeroConflict({ failCommit: true });
const rawBefore = structuredClone(zeroCase.state.usage_segments_v1);
const confirmedZero = zeroCase.options.remoteIntegrity;
assert.equal(zeroCase.isCloudIntegrityCompleteForPackage(confirmedZero,zeroCase.pkg),true);
for(const missing of [{ complete:false }, { usageSegments:{count:0,seconds:0} },
  { dailyStats:undefined }, { hourlyTargetStats:{count:1,seconds:0} }]) {
  assert.equal(zeroCase.isCloudIntegrityCompleteForPackage({...confirmedZero,...missing},zeroCase.pkg),false);
}
const lost = await zeroCase.uploadUsageDatePackageParts(zeroCase.pkg, { enabled: true });
assert.equal(lost.deviceAccountV2.error, 'commit_ack_lost');
const recovered = await zeroCase.uploadDeviceAccountV2Shadow(zeroCase.pkg, { enabled: true });
assert.deepEqual([recovered.revision, recovered.published], [2, true]);
assert.deepEqual(zeroCase.requests.filter(r => r.path.endsWith('/manifests')).map(r =>
  [r.body.revision, r.body.rawFactCount, r.body.rowCount]), [[1,1,0],[2,1,0],[2,1,0]]);
assert.equal(zeroCase.requests.some(r => r.method === 'PUT'), false);
assert.deepEqual(zeroCase.state.usage_segments_v1, rawBefore);
for (const failure of ['pending', 'digest', 'rows', 'device', 'rawCount']) {
  const z = await zeroConflict({ pending: failure === 'pending' });
  if (failure === 'digest') z.options.remote.currentRawFactHash = 'b'.repeat(64);
  if (failure === 'rows') z.options.remoteIntegrity.dailyStats.count = 1;
  if (failure === 'device') z.options.remoteIntegrity.deviceId = 'foreign';
  if (failure === 'rawCount') z.options.remoteIntegrity.usageSegments.count = 2;
  const round = { enabled: true, conflicts: new Set() };
  assert.equal((await z.uploadDeviceAccountV2Shadow(z.pkg, round)).error, 'manifest_conflict', failure);
  assert.equal((await z.uploadDeviceAccountV2Shadow(z.pkg, round)).reason, 'revision_conflict_already_checked');
  assert.equal(z.requests.filter(r => r.path.endsWith('/manifests')).length, 1);
  assert.equal(z.state.device_account_v2_state.byDate[date].revision, 1);
}

const occupied = await conflictFixture({ failStatus: true });
const savedRaw = structuredClone(occupied.state.usage_segments_v1);
const savedOutbox = structuredClone(occupied.state.segment_sync_outbox_v1);
assert.equal((await occupied.uploadDeviceAccountV2Shadow(occupied.pkg, { enabled: true })).error, 'manifest_conflict');
assert.equal(occupied.state.device_account_v2_state.byDate[date].revision, 1);
occupied.options.failStatus = false;
Date.now = () => midnight + 10 * 3600000;
const replaced = await occupied.uploadDeviceAccountV2Shadow(occupied.pkg, { enabled: true });
assert.deepEqual([replaced.revision, replaced.published], [2, true]);
const posted = occupied.manifestRequests().map(request => request.body);
assert.deepEqual(posted.map(body => body.revision), [1, 1, 2]);
const stableContent = ({ revision, manifestHash, ...content }) => content;
assert.deepEqual(stableContent(posted[2]), stableContent(posted[0]));
assert.deepEqual(occupied.state.usage_segments_v1, savedRaw);
assert.deepEqual(occupied.state.segment_sync_outbox_v1, savedOutbox);
assert.equal((await occupied.uploadDeviceAccountV2Shadow(occupied.pkg, { enabled: true })).skipped, true);
assert.equal(occupied.manifestRequests().length, 3);

for (const [label, modify] of [
  ['other HTTP status', ({ options }) => { options.conflictStatus = 400; }],
  ['other 409', ({ options }) => { options.conflictCode = 'DEVICE_ACCOUNT_STALE_REVISION'; }],
  ['higher revision', ({ options }) => { options.remote.revision = 2; }],
  ['wrong date', ({ options }) => { options.remote.date = '2026-12-25'; }],
  ['wrong published head', ({ options }) => { options.remote.publishedManifestId = 'different'; }],
  ['no publication', ({ options }) => { options.remote.publishStatus = 'received_not_published'; }],
  ['manifest still staging', ({ options }) => { options.remote.status = 'staging'; }],
  ['incomplete empty record', ({ options }) => { options.remote.complete = false; }],
  ['lossy empty record', ({ options }) => { options.remote.lossCount = 1; }],
  ['nonempty row count', ({ options }) => { options.remote.rowCount = 1; }],
  ['missing original raw count', ({ options }) => { delete options.remote.rawFactCount; }],
  ['wrong empty checksum', ({ options }) => { options.remote.rawFactHash = 'different'; }],
  ['raw membership changed', ({ options }) => { options.remote.currentRawFactHash = 'different'; }],
  ['raw membership overcount', ({ options }) => { options.remote.currentRawFactCount = 3; }],
  ['same seconds with wrong persisted row count', ({ options }) => { options.remoteIntegrity.targetStats.count = 1; }],
  ['same counts with wrong persisted seconds', ({ options }) => { options.remoteIntegrity.hourlyTargetStats.seconds = 8; }],
  ['integrity for another device', ({ options }) => { options.remoteIntegrity.deviceId = 'different'; }],
  ['binding changes during verification', ({ options }) => {
    options.duringRead = state => { state.cloud_device_token = 'replacement'; };
  }],
  ['stored device changes during verification', ({ options }) => {
    options.duringRead = state => { state.cloud_device_id = 'replacement'; };
  }],
  ['raw content changes during verification', ({ options }) => {
    options.duringRead = state => { Object.values(state.usage_segments_v1)[0].settlementReason = 'changed'; };
  }],
]) {
  const harness = await conflictFixture();
  modify(harness);
  const result = await harness.uploadDeviceAccountV2Shadow(harness.pkg, { enabled: true });
  assert.equal(result.error, 'manifest_conflict', label);
  assert.deepEqual(harness.manifestRequests().map(request => request.body.revision), [1], label);
  assert.equal(harness.state.device_account_v2_state.byDate[date].revision, 1, label);
}

const pendingRaw = await conflictFixture({ rawUnconfirmed: true });
assert.equal((await pendingRaw.uploadDeviceAccountV2Shadow(pendingRaw.pkg, { enabled: true })).error, 'manifest_conflict');
assert.deepEqual(pendingRaw.manifestRequests().map(request => request.body.revision), [1]);

const concurrentRevision = await conflictFixture({ duringRead: state => {
  state.device_account_v2_state.byDate[date].manifestHash = 'new-reservation';
} });
assert.equal((await concurrentRevision.uploadDeviceAccountV2Shadow(concurrentRevision.pkg, { enabled: true })).error, 'manifest_conflict');
assert.deepEqual(concurrentRevision.manifestRequests().map(request => request.body.revision), [1]);
assert.equal(concurrentRevision.state.device_account_v2_state.byDate[date].manifestHash, 'new-reservation');

const remoteRaces = await conflictFixture({ conflictAt: 2 });
assert.equal((await remoteRaces.uploadDeviceAccountV2Shadow(remoteRaces.pkg, { enabled: true })).error, 'manifest_conflict');
assert.deepEqual(remoteRaces.manifestRequests().map(request => request.body.revision), [1, 2]);
assert.equal(remoteRaces.requests.filter(request => request.method === 'GET').length, 1);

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
console.log('V2 empty day: positive occupied revision, multi-round recovery, historical queue and fail-closed checks passed');
