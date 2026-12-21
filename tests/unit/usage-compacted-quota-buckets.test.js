'use strict';

const assert = require('node:assert/strict');

function makeStorage() {
  const entries = {};
  return {
    afterRebuildRead: null,
    async get(keys = null) {
      const names = keys === null ? Object.keys(entries) : typeof keys === 'string' ? [keys] : keys;
      const snapshot = structuredClone(Object.fromEntries(names.map(key => [key, entries[key]])));
      if (this.afterRebuildRead && names.includes('usage_segments_v1') && names.includes('usage_compacted_facts_v1')) {
        const afterRead = this.afterRebuildRead;
        this.afterRebuildRead = null;
        await afterRead();
      }
      return snapshot;
    },
    async set(items) { Object.assign(entries, structuredClone(items)); },
    async getBytesInUse() { return 0; },
  };
}

async function main() {
  const local = makeStorage();
  global.chrome = { storage: { local, session: makeStorage() } };
  const ledger = await import('../../extension/core/usage-segments.js');
  const { getQuotaUsageView } = await import('../../extension/stats/managed-statistics.js');
  const { buildLocalQuotaProjectionV2 } = await import('../../extension/core/quota-read-model-v2.js');
  const { prepareDeviceAccountV2Upload } = await import('../../extension/core/device-account-v2.js');
  const compactedKey = ledger.USAGE_COMPACTED_FACTS_KEY;
  const monday = '2026-12-21';
  const tuesday = '2026-12-22';
  const readWeek = async () => buildLocalQuotaProjectionV2(await ledger.getDailyUsageStats(), {
    date: tuesday, weekStart: monday, weekEnd: '2026-12-27',
  });
  const hour = `${tuesday}T00`;
  const startMs = Date.parse(`${monday}T23:59:55+08:00`);
  const binding = { profileId: 'test-profile', deviceId: 'test-device' };
  await local.set({ ledger_binding_scope_v1: binding });

  async function settle(offset, duration, fields = {}) {
    return ledger.settleUsageDuration({
      ...binding,
      timezone: 'Asia/Shanghai',
      channel: 'active',
      mode: 'rest',
      domain: 'limited.example.test',
      managedTargetId: 'limited-test-site',
      targetClassificationAtTime: 'restricted',
      quotaBucketAtTime: 'rest',
      startMs: startMs + offset * 1000,
      endMs: startMs + (offset + duration) * 1000,
      ...fields,
    });
  }

  async function quota(date) {
    const view = await getQuotaUsageView(date);
    return [
      view.totalSeconds,
      view.restSeconds,
      view.weekRestSeconds,
      view.compactedQuotaUnallocatedSeconds,
      view.weekCompactedQuotaUnallocatedSeconds,
    ];
  }

  assert.equal(await settle(0, 11), 2, '结算在北京时间零点拆分原段');
  await settle(11, 13, {
    domain: 'chrome-page.chrome-local',
    managedTargetId: null,
    targetClassificationAtTime: 'other',
    quotaBucketAtTime: 'other',
  });
  await settle(24, 3, { channel: 'pip' });
  await settle(27, 4, { channel: 'backgroundMedia' });
  await settle(31, 8, {
    domain: 'other.example.test',
    managedTargetId: 'other-test-site',
    targetClassificationAtTime: 'other',
    quotaBucketAtTime: 'other',
  });
  await settle(39, 60, {
    domain: 'study.example.test',
    managedTargetId: 'study-test-site',
    targetClassificationAtTime: 'study',
    mode: 'study',
    quotaBucketAtTime: 'study',
  });
  const expected = [90, 17, 11, 0, 0];
  assert.deepEqual(await quota(tuesday), expected);
  const original = await readWeek();
  assert.equal(original.weekRestSeconds, 11);
  assert.equal(original.today.onlineSeconds, 87);
  const rawBefore = (await ledger.getUsageSegmentsByDate(tuesday)).slice(-2);

  let firstBatch;
  local.afterRebuildRead = async () => { firstBatch = await ledger.dropOldestPendingUsageSegments(5); };
  await ledger.rebuildDailyUsageStats(tuesday);
  assert.equal(firstBatch.dropped, 5);
  assert.equal(firstBatch.compactedSeconds, 31);
  assert.deepEqual(await quota(tuesday), expected, '快照读取后发生压缩，重建仍只计一次');
  let facts = (await local.get(compactedKey))[compactedKey];
  assert.deepEqual(facts.hourly[`${hour}|rest|active`].quotaBucketSeconds, { rest: 6, other: 13 });
  assert.doesNotMatch(JSON.stringify(facts), /chrome-page|limited-test-site|test-profile/);

  for (let attempt = 0; attempt < 2; attempt++) {
    await ledger.rebuildDailyUsageStats(monday);
    await ledger.rebuildDailyUsageStats(tuesday);
    await ledger.rebuildHourlyUsageStats(hour);
    assert.deepEqual(await quota(monday), [5, 5, 5, 0, 0]);
    assert.deepEqual(await quota(tuesday), expected);
    const rebuilt = await readWeek();
    assert.equal(rebuilt.complete, true);
    assert.equal(rebuilt.today.onlineSeconds, original.today.onlineSeconds);
    assert.equal(rebuilt.weekRestSeconds, original.weekRestSeconds);
    assert.deepEqual(rebuilt.today.byQuotaBucket, original.today.byQuotaBucket);
  }
  assert.deepEqual(await ledger.getUsageSegmentsByDate(tuesday), rawBefore);
  const hourly = await ledger.getHourlyUsageStats(hour);
  assert.deepEqual(hourly.compactedActiveByQuotaBucket, { rest: 6, other: 13 });
  assert.deepEqual(hourly.compactedPipByQuotaBucket, { rest: 3 });
  assert.deepEqual(hourly.compactedBackgroundMediaByQuotaBucket, { rest: 4 });
  const incomplete = await ledger.buildUsageDateSyncSnapshot(tuesday);
  assert.equal(incomplete.compactedFactCount, 4);
  assert.equal(incomplete.evidenceLoss.reason, 'storage_pressure');
  await assert.rejects(() => prepareDeviceAccountV2Upload(incomplete), /DEVICE_ACCOUNT_REBUILD_EVIDENCE_LOST/);

  // 给同一个统计键放入旧格式的日汇总，再触发实际按小时滚动。
  const mixedKey = `${tuesday}|rest|active`;
  facts.daily[mixedKey] = { date: tuesday, mode: 'rest', channel: 'active', seconds: 20, segmentCount: 1 };
  facts.daily['2000-01-01|rest|active'] = {
    date: '2000-01-01', mode: 'rest', channel: 'active', seconds: 3, quotaBucketSeconds: { other: 3 }, segmentCount: 1,
  };
  facts.historical['rest|active'] = { mode: 'rest', channel: 'active', seconds: 9, segmentCount: 1 };
  for (let i = 0; i < 366 * 2; i++) {
    const date = new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10);
    facts.daily[`${date}|composite|active`] = { date, mode: 'composite', channel: 'active', seconds: 1, segmentCount: 1 };
  }
  for (let i = 0; i < 31 * 24; i++) {
    const at = Date.parse('2027-01-01T00:00:00+08:00') + i * 3600_000;
    const info = ledger.getLocalHourInfo(at, 480);
    facts.hourly[`${info.hourKey}|rest|active`] = {
      date: info.date, hourKey: info.hourKey, mode: 'rest', channel: 'active',
      seconds: 1, quotaBucketSeconds: { rest: 1 }, segmentCount: 1, earliestAt: at, latestAt: at + 1000,
    };
  }
  await local.set({ [compactedKey]: facts });
  await settle(100, 2);
  const raw = await ledger.getUsageSegmentsByDate(tuesday);
  await ledger.markUsageSegmentsUploaded(raw.slice(0, 2).map(segment => segment.id));
  assert.equal((await ledger.dropOldestPendingUsageSegments(1)).dropped, 1);
  assert.equal((await ledger.dropOldestPendingUsageSegments(1)).dropped, 0);
  facts = (await local.get(compactedKey))[compactedKey];
  assert.equal(facts.hourly[`${hour}|rest|active`], undefined);
  assert.equal(facts.daily[mixedKey].seconds, 41);
  assert.deepEqual(facts.daily[mixedKey].quotaBucketSeconds, { rest: 8, other: 13 });
  assert.equal(facts.daily['2000-01-01|rest|active'], undefined);
  assert.equal(facts.historical['rest|active'].seconds, 12);
  assert.deepEqual(facts.historical['rest|active'].quotaBucketSeconds, { other: 3 });

  await local.set({ daily_usage_stats_v1: {}, hourly_usage_stats_v1: {} });
  await ledger.reconcileUsageLedger({ force: true });
  assert.deepEqual(await quota(tuesday), [112, 19, 13, 20, 20]);
  await ledger.rebuildDailyUsageStats(tuesday);
  assert.deepEqual(await quota(tuesday), [112, 19, 13, 20, 20]);
  assert.deepEqual((await ledger.getDailyUsageStats(tuesday)).compactedActiveByQuotaBucket, { rest: 8, other: 13 });
  const mixed = await readWeek();
  assert.equal(mixed.complete, false);
  assert.equal(mixed.today.unallocatedSeconds, 20);
  assert.equal(mixed.today.onlineSeconds, 109);
  assert.equal(mixed.weekRestSeconds, 13);
  assert.equal((await ledger.getDailyUsageStats(tuesday)).targets['managed:limited-test-site'], undefined);
  assert.equal((await ledger.getUsageSegmentsByDate(tuesday)).length, 2);
  console.log('[Usage Compacted Quota] cross-day, repeated compaction and rebuild, rollup and missing original buckets passed');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
