import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildUsageDateSyncSnapshot, dropOldestPendingUsageSegments, pruneUploadedUsageSegments, pruneUploadedUsageAggregates,
  rebuildFrozenUsageDatePayloads, isV2EvidenceWithinRetention, V2_EVIDENCE_LOSS_KEY } from '../../extension/core/usage-segments.js';
import { buildDeviceAccountSnapshot, prepareDeviceAccountV2Upload, markDeviceAccountV2Published }
  from '../../extension/core/device-account-v2.js';
import { createLedgerBindingIsolation } from '../../extension/infra/ledger-binding.js';

const date = '2026-12-20'; // Sunday; the first maintenance pass is Monday.
let now = Date.parse('2026-12-21T00:36:00+08:00');
const midnight = Date.parse(date + 'T00:00:00+08:00');
Date.now = () => now;
const scope = { apiBase: 'http://127.0.0.1', profileId: 'profile', deviceId: 'device' };
const state = { ledger_binding_scope_v1: scope, cloud_profile_id: 'profile', cloud_device_id: 'device',
  cloud_device_token: 'fixture-token', usage_segments_v1: {}, usage_segments_index_v1: { [date]: [] },
  daily_usage_stats_v1: {}, hourly_usage_stats_v1: {} };
globalThis.chrome = { storage: { local: {
  get: async keys => structuredClone(Object.fromEntries((Array.isArray(keys) ? keys : keys ? [keys] : Object.keys(state))
    .map(key => [key, state[key]]))),
  set: async values => Object.assign(state, structuredClone(values)),
  getBytesInUse: async () => 0,
} } };
function add(id, hour, seconds) {
  const startMs = midnight + hour * 3600000;
  state.usage_segments_v1[id] = { id, date, startMs, endMs: startMs + seconds * 1000, durationSeconds: seconds,
    timezone: 'Asia/Shanghai', dayStartMs: midnight, dayEndMs: midnight + 86399999, domain: 'rest.test',
    mode: 'rest', quotaBucketAtTime: 'rest', channel: 'active', uploadedAt: now, profileId: 'profile', deviceId: 'device' };
  state.usage_segments_index_v1[date].push(id);
}
const freeze = async () => {
  const snapshot = await buildUsageDateSyncSnapshot(date);
  const payloads = await rebuildFrozenUsageDatePayloads(snapshot);
  assert.ok(payloads);
  return { ...snapshot, ...payloads };
};
const open = snapshot => prepareDeviceAccountV2Upload(snapshot);
const published = head => markDeviceAccountV2Published(date, head.manifest.revision, head.manifest.manifestHash, now);
add('first', 22, 60);
const before = await freeze();
const r80 = await open(before);
await published(r80);
add('late8', 23, 8);
const hour = date + 'T22';
state.hourly_usage_stats_v1[hour] = { date, uploadedAt: now };
assert.equal(await pruneUploadedUsageSegments(1), 0);
assert.deepEqual(await pruneUploadedUsageAggregates(365, { hourlyRetentionDays: 1 }), { dailyPruned: 0, hourlyPruned: 0 });
assert.deepEqual(state.usage_segments_index_v1[date], ['first', 'late8']);
const next = await freeze();
assert.deepEqual(Object.values((await buildDeviceAccountSnapshot(next)).totals), [68, 68, 68, 68]);
const r81 = await open(next);
assert.equal(r81.manifest.revision, r80.manifest.revision + 1);
assert.equal((await open(next)).manifest.manifestHash, r81.manifest.manifestHash);
assert.equal(await published(r80), false);
assert.equal(await pruneUploadedUsageSegments(1), 0);
const saved = structuredClone(state);
const mismatchAt = now;
await markDeviceAccountV2Published(date, r81.manifest.revision, r81.manifest.manifestHash, now,
  { status: 'mismatch', checkedAt: mismatchAt });
assert.equal((await open(next)).state.reconciliationStatus, 'mismatch');
assert.equal((await open(next)).state.reconciliationCheckedAt, mismatchAt);
state.usage_segments_v1.malformed = null;
assert.equal(await pruneUploadedUsageSegments(1), 0);
Object.assign(state, structuredClone(saved));
const cloudSource = await readFile(new URL('../../extension/infra/cloud-sync.js', import.meta.url), 'utf8');
const sourceOf = name => cloudSource.match(new RegExp('^async function ' + name + '\\([\\s\\S]*?^}', 'm'))[0];
for (const [publishedRevision, shouldPublish] of [[r81.manifest.revision + 1, false], [r81.manifest.revision, true]]) {
  const transitions = [];
  const upload = new Function('prepareDeviceAccountWithRepairGuard', 'cloudRequest', 'markDeviceAccountV2Manifest',
    'markDeviceAccountV2Published', 'markDeviceAccountV2Committed',
    sourceOf('uploadDeviceAccountV2ForBinding') + '\nreturn uploadDeviceAccountV2ForBinding;')(
    async () => r81, async (_verb, path) => path.endsWith('/commit')
      ? { status: 'committed', revision: r81.manifest.revision, publishedRevision, reconciliationStatus: 'mismatch' }
      : { status: 'committed', manifestId: 'manifest', revision: r81.manifest.revision },
    async () => {}, async (...args) => transitions.push(['published', args[4]?.status]),
    async () => transitions.push(['committed']));
  assert.equal((await upload({ date }, { enabled: true })).published, shouldPublish);
  assert.deepEqual(transitions, shouldPublish ? [['published', 'mismatch']] : [['committed']]);
}
const uploadWeek = new Function('syncState', 'getDateKey', 'getBeijingWeekPeriod', 'getDailyUsageStats',
  'isV2EvidenceWithinRetention', 'buildUsageDateUploadPackage', 'uploadDeviceAccountV2Shadow',
  cloudSource.match(/^async function uploadCurrentWeekDeviceAccountsV2\([\s\S]*?^}/m)[0]
    + '\nreturn uploadCurrentWeekDeviceAccountsV2;')(
  { deviceToken: 'fixture-token', monitoringEnabled: 1 }, () => '2026-12-21',
  () => ({ weekStart: '2026-12-21', weekEnd: '2026-12-27' }),
  async () => ({ [date]: {}, '2026-12-10': {} }), isV2EvidenceWithinRetention, async date => ({ date }),
  async ({ date }) => ({ date, uploaded: 1, failed: 0 }));
assert.deepEqual((await uploadWeek({ enabled: true })).results.map(entry => entry.date), [date]);
await published(r81);
assert.equal(await pruneUploadedUsageSegments(1), 2);
assert.equal((await buildUsageDateSyncSnapshot(date)).evidenceLoss.reason, 'published_reclaimed');
assert.equal(await pruneUploadedUsageAggregates(365, { hourlyRetentionDays: 1 }).then(x => x.hourlyPruned), 1);
await assert.rejects(open(next), /DEVICE_ACCOUNT_REBUILD_EVIDENCE_LOST/);
Object.assign(state, structuredClone(saved), { [V2_EVIDENCE_LOSS_KEY]: {} });
assert.equal(await pruneUploadedUsageSegments(0), 2);
assert.equal((await buildUsageDateSyncSnapshot(date)).evidenceLoss.reason, 'storage_pressure');
await assert.rejects(open(next), /DEVICE_ACCOUNT_REBUILD_EVIDENCE_LOST/);
Object.assign(state, structuredClone(saved), { [V2_EVIDENCE_LOSS_KEY]: {} });
now = midnight + 3 * 86400000;
assert.equal(await pruneUploadedUsageSegments(1), 2);
assert.equal((await buildUsageDateSyncSnapshot(date)).evidenceLoss.reason, 'retention_expired');
const local = chrome.storage.local;
const binding = createLedgerBindingIsolation({ read: local.get, mutate: task => task(local),
  boundary: operation => operation(), apiBase: () => scope.apiBase });
await binding.change({ cloud_profile_id: 'other', cloud_device_id: 'other-device', cloud_device_token: 'fixture-other' });
assert.deepEqual(state[V2_EVIDENCE_LOSS_KEY], {});
await assert.rejects(open(next), /DEVICE_ACCOUNT_EVIDENCE_SCOPE_CHANGED/);
await binding.change({ cloud_profile_id: 'profile', cloud_device_id: 'device', cloud_device_token: 'fixture-token' });
assert.equal((await buildUsageDateSyncSnapshot(date)).evidenceLoss.reason, 'retention_expired');
Object.assign(state, structuredClone(saved), { [V2_EVIDENCE_LOSS_KEY]: {}, segment_sync_outbox_v1: {
  dirtySegmentIds: ['first'],
} });
state.daily_usage_stats_v1[date] = { date };
assert.equal((await dropOldestPendingUsageSegments(1)).dropped, 1);
assert.equal((await buildUsageDateSyncSnapshot(date)).evidenceLoss.reason, 'storage_pressure');
await assert.rejects(open(next), /DEVICE_ACCOUNT_REBUILD_EVIDENCE_LOST/);
console.log('V2 retention: Monday rollover, late 8, lost ACK, publish, expiry, hard pressure and binding archive passed');
