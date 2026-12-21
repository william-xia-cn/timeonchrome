import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDeviceAccountSnapshot,
  hashDeviceAccountValue,
  prepareDeviceAccountV2Upload,
} from '../../extension/core/device-account-v2.js';
import { buildAuditDeviceAccountFromSegments, compareDeviceAccountAudit } from '../../extension/core/account-reconciliation-v2.js';
import { buildUsageDateSyncSnapshot, rebuildFrozenUsageDatePayloads, settleUsageDuration } from '../../extension/core/usage-segments.js';

const date = '2026-12-22';
const noon = Date.parse(`${date}T12:00:00+08:00`);
const domain = 'bounds.example';
const targetKey = `fallback:domain:${domain}`;
const facts = {};
globalThis.chrome = { storage: { local: {
  get: async keys => structuredClone(Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(key => [key, facts[key]]))),
  set: async values => Object.assign(facts, structuredClone(values)),
  getBytesInUse: async () => 0,
} } };

function settle(startOffset, endOffset, mode = 'rest', bucket = mode, channel = 'active') {
  return settleUsageDuration({
    timezone: 'Asia/Shanghai', domain, mode, quotaBucketAtTime: bucket, channel,
    startMs: noon + startOffset, endMs: noon + endOffset,
  });
}

function withoutCachedBounds(snapshot) {
  const copy = structuredClone(snapshot);
  const entries = [
    ...copy.dailyPayload.domains, ...copy.targetPayload.targets,
    ...copy.hourlyPayloads.flatMap(payload => payload.domains),
    ...copy.hourlyTargetPayloads.flatMap(payload => payload.targets),
  ];
  for (const entry of entries) {
    for (const row of entry.rows) {
      delete row.firstSeenAt;
      delete row.lastSeenAt;
    }
  }
  return copy;
}

const compare = (account, audit) => compareDeviceAccountAudit({ ...account, totalSeconds: account.totals.daily_domain }, audit);
const build = snapshot => buildDeviceAccountSnapshot(snapshot, rebuildFrozenUsageDatePayloads);

test('device-day row bounds reconcile independently without moving usage', async t => {
  assert.equal(await settle(-20_000, 11_000), 1);
  let frozen = await buildUsageDateSyncSnapshot(date);
  let audit = await buildAuditDeviceAccountFromSegments(date, frozen.segments);

  await t.test('single bucket splits at the hour and keeps its full daily bounds', async () => {
    const account = await buildDeviceAccountSnapshot(frozen, () => assert.fail('new rows need no replay'));
    assert.deepEqual(account.rows, audit.rows);
    for (const kind of ['hourly_domain', 'hourly_target']) {
      const rows = account.rows.filter(row => row.kind === kind).sort((left, right) => left.firstSeenAt - right.firstSeenAt);
      assert.deepEqual(rows.map(row => [row.durationSeconds, row.firstSeenAt, row.lastSeenAt]), [
        [20, noon - 20_000, noon], [11, noon, noon + 11_000],
      ]);
    }
  });

  const firstManifest = await prepareDeviceAccountV2Upload(frozen, rebuildFrozenUsageDatePayloads);
  assert.equal(await settle(30_000, 50_000, 'rest', 'other'), 1);
  assert.equal(await settle(73_000, 77_000, 'study'), 1);
  assert.equal(await settle(60_000, 64_000, 'rest', 'rest', 'backgroundMedia'), 1);
  assert.equal(await settle(16_000, 19_000), 1);
  assert.equal(await settle(16_000, 19_000), 0);
  frozen = await buildUsageDateSyncSnapshot(date);
  audit = await buildAuditDeviceAccountFromSegments(date, frozen.segments);
  const account = await build(frozen);

  await t.test('mixed quota buckets, modes and channels retain their own bounds', () => {
    assert.equal(compare(account, audit).matched, true);
    assert.deepEqual(account.rows, audit.rows);
    assert.deepEqual(Object.values(account.totals), [62, 62, 62, 62]);
    const slice = (kind, channel, mode, bucket) => account.rows.find(row =>
      row.kind === kind && row.channel === channel && row.mode === mode && row.quotaBucket === bucket);
    const values = row => [row.durationSeconds, row.firstSeenAt, row.lastSeenAt];
    assert.deepEqual(values(slice('daily_domain', 'active', 'rest')), [54, noon - 20_000, noon + 50_000]);
    assert.deepEqual(values(slice('daily_target', 'active', 'rest', 'rest')), [34, noon - 20_000, noon + 19_000]);
    assert.deepEqual(values(slice('daily_target', 'active', 'rest', 'other')), [20, noon + 30_000, noon + 50_000]);
    assert.deepEqual(values(slice('daily_target', 'active', 'study', 'study')), [4, noon + 73_000, noon + 77_000]);
    assert.deepEqual(values(slice('daily_target', 'backgroundMedia', 'rest', 'rest')), [4, noon + 60_000, noon + 64_000]);
  });

  await t.test('complete frozen facts restore legacy rows and identical publication reuses revision', async () => {
    const legacy = withoutCachedBounds(frozen);
    const before = structuredClone(legacy);
    const restored = await build(legacy);
    assert.equal(compare(restored, audit).matched, true);
    assert.deepEqual(legacy, before);
    assert.equal(legacy.priorRawFactHash, firstManifest.manifest.rawFactHash);
    const first = await prepareDeviceAccountV2Upload(legacy, rebuildFrozenUsageDatePayloads);
    const replay = await prepareDeviceAccountV2Upload(frozen, rebuildFrozenUsageDatePayloads);
    assert.equal(replay.manifest.revision, firstManifest.manifest.revision + 1);
    assert.deepEqual(replay.manifest, first.manifest);
  });

  await t.test('incomplete evidence or a conflicting previous fact hash retains legacy digest', async () => {
    const legacy = withoutCachedBounds(frozen);
    const original = await buildDeviceAccountSnapshot(legacy);
    for (const overrides of [
      { rawIndexComplete: false }, { compactedFactCount: 1 }, { priorRawFactHash: 'f'.repeat(64) },
    ]) {
      const unverified = await build({ ...legacy, ...overrides });
      assert.equal(unverified.statsHash, original.statsHash);
      assert.equal(compare(unverified, audit).matched, false);
    }
  });

  await t.test('strict audit still rejects known differing row bounds, values and raw facts', async () => {
    const changed = withoutCachedBounds(frozen);
    changed.targetPayload.targets.find(target => target.targetKey === targetKey).rows
      .find(row => row.quotaBucket === 'other').firstSeenAt = noon + 31_000;
    const exactDifference = compare(await build(changed), audit);
    assert.equal(exactDifference.rowDifferenceCount, 0);
    assert.equal(exactDifference.statsHashMatched, false);
    assert.equal(exactDifference.matched, false);

    const changedValues = withoutCachedBounds(frozen);
    for (const payload of [changedValues.targetPayload, ...changedValues.hourlyTargetPayloads]) {
      const rows = payload.targets[0]?.rows;
      if (!rows?.some(row => row.quotaBucket === 'other')) continue;
      rows.find(row => row.quotaBucket === 'other').durationSeconds--;
      rows.find(row => row.quotaBucket === 'rest' && row.channel === 'active').durationSeconds++;
    }
    const valueDifference = compare(await build(changedValues), audit);
    assert.equal(valueDifference.rowDifferenceCount, 4);
    assert.equal(valueDifference.totalSecondsDelta, 0);
    assert.equal(valueDifference.matched, false);

    const rawDifference = compare({ ...account, rawFactHash: await hashDeviceAccountValue([]) }, audit);
    assert.equal(rawDifference.statsHashMatched, true);
    assert.equal(rawDifference.rawFactHashMatched, false);
    assert.equal(rawDifference.matched, false);
  });

  await t.test('append to a positive older cache row does not mark its earlier bounds known', async () => {
    const cached = facts.daily_usage_stats_v1[date].targets[targetKey].rows['active::rest::rest'];
    delete cached.firstSeenAt;
    delete cached.lastSeenAt;
    assert.equal(await settle(80_000, 84_000), 1);
    assert.equal(facts.daily_usage_stats_v1[date].targets[targetKey].rows['active::rest::rest'].firstSeenAt, undefined);
    assert.equal(facts.daily_usage_stats_v1[date].targets[targetKey].rows['active::rest::rest'].lastSeenAt, undefined);
    const next = await buildUsageDateSyncSnapshot(date);
    const nextAudit = await buildAuditDeviceAccountFromSegments(date, next.segments);
    assert.equal(compare(await build(next), nextAudit).matched, true);
  });
});
