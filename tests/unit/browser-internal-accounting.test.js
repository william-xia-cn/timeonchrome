'use strict';

const assert = require('node:assert/strict');

function storageArea() {
  const entries = {};
  return {
    async get(keys = null) {
      const names = keys === null ? Object.keys(entries) : typeof keys === 'string' ? [keys] : keys;
      return structuredClone(Object.fromEntries(names.map(key => [key, entries[key]])));
    },
    async set(items) { Object.assign(entries, structuredClone(items)); },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete entries[key];
    },
    async getBytesInUse() { return 0; },
  };
}

async function run() {
  const local = storageArea();
  const sessionStorage = storageArea();
  const ownExtension = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const otherExtension = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const sameTab = 41;
  let activeTab = null;
  global.chrome = {
    runtime: { id: ownExtension }, storage: { local, session: sessionStorage },
    tabs: {
      get: async id => activeTab?.id === id ? activeTab : null,
      query: async () => activeTab ? [activeTab] : [],
    },
    windows: { get: async () => ({ focused: true, state: 'normal' }) },
    idle: { queryState: (_seconds, callback) => callback('active') },
  };
  const { resolveManagedTargetAttribution } = await import('../../extension/core/managed-targets.js');
  const { confirmForegroundPageCheckpoint, processForegroundSignal } = await import('../../extension/core/foreground-timing.js');
  const session = await import('../../extension/runtime/session.js');
  const ledger = await import('../../extension/core/usage-segments.js');
  const { buildDeviceAccountSnapshot } = await import('../../extension/core/device-account-v2.js');
  const { buildAuditDeviceAccountFromSegments, compareDeviceAccountAudit } = await import('../../extension/core/account-reconciliation-v2.js');
  const { buildLocalQuotaProjectionV2 } = await import('../../extension/core/quota-read-model-v2.js');
  const { getQuotaUsageView } = await import('../../extension/stats/managed-statistics.js');
  const historyDomain = 'chrome-page.chrome-local';
  const aboutDomain = 'about-page.chrome-local';
  const extensionDomain = 'extension-page.chrome-local';
  const fileDomain = 'local-file.chrome-local';
  const unknownDomain = 'unknown-page.chrome-local';
  const restDomain = 'rest.example.test';
  const otherWebDomain = 'other.example.test';
  const config = {
    managedTargetsV1: [historyDomain, extensionDomain, aboutDomain, fileDomain, unknownDomain, 'chrome-local', 'chrome', 'about']
      .map(normalizedValue => ({ targetType: 'domain', normalizedValue, classification: 'study' }))
      .concat({ targetType: 'domain', normalizedValue: restDomain, classification: 'restricted' },
        { targetType: 'domain', normalizedValue: otherWebDomain, classification: 'other' }),
  };
  const requests = [{ requestedTargetType: 'host', requestedNormalizedValue: 'chrome', status: 'pending' }];
  await local.set({ guardian_config: config, site_classification_requests_v1: requests,
    guardian_session: { currentMode: 'rest' }, cloud_profile_id: 'synthetic-profile', cloud_device_id: 'synthetic-device' });

  for (const input of ['chrome://history/', `chrome-extension://${otherExtension}/private.html`, 'about:blank']) {
    const target = resolveManagedTargetAttribution(config, requests, input);
    assert.equal(target.managedTargetId, null, input);
    assert.equal(target.targetClassificationAtTime, 'other', input);
    assert.equal(target.quotaBucketAtTime, 'other', input);
  }
  for (const input of [historyDomain, unknownDomain, '__unknown__', fileDomain, 'file:///C:/private.html',
    'chrome://settings/', 'chrome://extensions/', `chrome-extension://${ownExtension}/admin.html`,
    'blob:https://chrome/synthetic', 'ftp://chrome/', 'about:']) {
    const target = resolveManagedTargetAttribution(config, requests, input);
    assert.equal(target.managedTargetId, null, input);
    assert.equal(target.targetClassificationAtTime, null, input);
  }
  assert.equal(resolveManagedTargetAttribution(config, requests, 'http://chrome/').targetClassificationAtTime, 'study');
  assert.equal(resolveManagedTargetAttribution(config, requests, `https://${restDomain}/`).targetClassificationAtTime, 'restricted');

  const realNow = Date.now;
  let now = new Date(2026, 11, 22, 12, 2, 0).getTime();
  Date.now = () => now;
  function visit(seconds, url, expectedDomain, expectedBucket, incognito = false) {
    now += seconds * 1000;
    activeTab = { id: sameTab, windowId: 7, active: true, url };
    return processForegroundSignal({ _reason: 'tabUpdated', tabId: sameTab, windowId: 7, url, isFocused: true, incognito })
      .then(async () => {
        const open = await session.getSession();
        if (expectedDomain) {
          assert.equal(open.state, 'ACTIVE', String(url));
          assert.equal(open.domain, expectedDomain, String(url));
          assert.equal(open.quotaBucketAtTime, expectedBucket, String(url));
        } else {
          assert.notEqual(open.state, 'ACTIVE', String(url));
        }
      });
  }

  try {
    await session.saveSession({ state: 'ACTIVE', domain: historyDomain, modeAtOpen: 'rest',
      startTime: now - 31_000, lastHeartbeat: now - 31_000, tabId: sameTab, windowId: 7 });
    await visit(0, 'chrome://history/', historyDomain, 'other');
    await sessionStorage.remove('session_v1');
    const recovered = await session.getSessionWithPersistenceSource();
    assert.equal(recovered.source, 'persistent');
    assert.equal(recovered.session.quotaBucketAtTime, 'other');
    await visit(13, `chrome-extension://${otherExtension}/private.html`, extensionDomain, 'other');
    await visit(17, 'about:blank', aboutDomain, 'other');
    await visit(19, undefined, unknownDomain, 'rest');
    await visit(23, 'file:///C:/private.html', fileDomain, 'rest');
    await visit(29, `https://${restDomain}/private`, restDomain, 'rest');
    await visit(11, 'chrome://history/', historyDomain, 'other');
    await visit(7, 'chrome://settings/', null);
    await visit(2, 'chrome://extensions/', null);
    await visit(2, `chrome-extension://${ownExtension}/admin.html`, null);

    const date = ledger.getLocalDateInfo(now).date;
    const snapshot = await ledger.buildUsageDateSyncSnapshot(date);
    assert.equal(snapshot.rawIndexComplete, true);
    const raw = [...snapshot.segmentPayloads].sort((a, b) => a.startMs - b.startMs);
    assert.deepEqual(raw.map(s => [s.domain, s.durationSeconds, s.quotaBucketAtTime]), [
      [historyDomain, 31, 'rest'], [historyDomain, 13, 'other'], [extensionDomain, 17, 'other'],
      [aboutDomain, 19, 'other'], [unknownDomain, 23, 'rest'], [fileDomain, 29, 'rest'],
      [restDomain, 11, 'rest'], [historyDomain, 7, 'other'],
    ]);
    for (const row of raw.filter(s => s.quotaBucketAtTime === 'other')) {
      assert.equal(row.managedTargetId, null);
      assert.equal(row.targetClassificationAtTime, 'other');
      assert.equal(row.mode, 'rest');
    }
    assert.equal(raw[0].targetClassificationAtTime, null);
    assert.doesNotMatch(JSON.stringify(raw), /private\.html|chrome:\/\/history|about:blank/);

    const account = await buildDeviceAccountSnapshot(snapshot);
    const audit = await buildAuditDeviceAccountFromSegments(date, snapshot.segments);
    const comparison = compareDeviceAccountAudit({ ...account, totalSeconds: account.totals.daily_domain }, audit);
    assert.equal(account.complete, true);
    assert.equal(comparison.rawFactCountDelta, 0);
    assert.equal(comparison.totalSecondsDelta, 0);
    assert.deepEqual(comparison.rowDifferences, []);
    assert.equal(account.rawFactHash, audit.rawFactHash);
    assert.deepEqual(account.rows, audit.rows);
    assert.equal(comparison.statsHashMatched, true);
    assert.equal(comparison.matched, true);
    const day = await ledger.getDailyUsageStats(date);
    const projection = buildLocalQuotaProjectionV2({ [date]: day }, { date, weekStart: date, weekEnd: date });
    assert.deepEqual(projection.days[0].byQuotaBucket, { rest: 94, other: 56 });
    assert.equal(projection.days[0].onlineSeconds, 150);
    assert.equal(projection.weekRestSeconds, 94);
    assert.equal(projection.complete, true);
    const legacy = await getQuotaUsageView(date, { config });
    assert.deepEqual([legacy.totalSeconds, legacy.restSeconds, legacy.weekRestSeconds], [150, 94, 94]);
    for (const kind of ['daily_target', 'hourly_target']) {
      const rows = account.rows.filter(row => row.kind === kind && row.channel === 'active');
      assert.equal(rows.reduce((sum, row) => sum + row.durationSeconds, 0), 150, kind);
      assert.equal(rows.filter(row => row.quotaBucket === 'other').reduce((sum, row) => sum + row.durationSeconds, 0), 56, kind);
    }
    now = new Date(2026, 11, 23, 12, 2, 0).getTime();
    activeTab = { id: sameTab, windowId: 7, active: true, url: 'chrome://history/' };
    await processForegroundSignal({ _reason: 'tabUpdated', tabId: sameTab, windowId: 7, domain: '__unknown__', isFocused: true });
    assert.equal((await session.getSession()).domain, historyDomain);
    assert.equal((await session.getSession()).quotaBucketAtTime, 'other');
    now += 180_000;
    const checkpoint = await session.runPeriodicCheckpoint(now, { confirmForegroundPage: confirmForegroundPageCheckpoint });
    assert.equal(checkpoint.flushedSeconds, 180);
    const reopened = await session.getSession();
    assert.equal(reopened.startTime, now);
    assert.equal(reopened.quotaBucketAtTime, 'other');
    const checkpointDate = ledger.getLocalDateInfo(now).date;
    const checkpointRows = await ledger.getUsageSegmentsByDate(checkpointDate);
    assert.deepEqual(checkpointRows.map(row => [row.durationSeconds, row.quotaBucketAtTime]), [[180, 'other']]);

    now = new Date(2026, 11, 24, 12, 2, 0).getTime();
    await session.saveSession({ state: null, domain: null, startTime: null, lastHeartbeat: now });
    await session.closeCurrentSession('tab_close', { observedDomain: unknownDomain, tabId: sameTab, windowId: 7 });
    const zeroSnapshot = await ledger.buildUsageDateSyncSnapshot(ledger.getLocalDateInfo(now).date);
    assert.deepEqual(zeroSnapshot.segments.map(row => [row.durationSeconds, row.managedTargetId]), [[0, null]]);
    assert.deepEqual((await buildDeviceAccountSnapshot(zeroSnapshot)).rows, []);

    await visit(0, 'about:blank', aboutDomain, 'other', true);
    await visit(7, `https://${otherWebDomain}/`, otherWebDomain, 'other');
    await visit(11, 'chrome://settings/', null);
    const privateDay = await ledger.getDailyUsageStats(zeroSnapshot.date);
    assert.equal(privateDay.targets['fallback:domain:anonymous.private'].activeByQuotaBucket.other, 7);
    const legacyPrivacy = await getQuotaUsageView(zeroSnapshot.date, { config });
    assert.deepEqual([legacyPrivacy.totalSeconds, legacyPrivacy.restSeconds, legacyPrivacy.weekRestSeconds], [18, 11, 94]);

    await local.set({
      ledger_binding_scope_v1: { profileId: 'synthetic-profile', deviceId: 'synthetic-device' },
      device_account_v2_state: { byDate: { [date]: { status: 'published', complete: true,
        rawFactCount: account.rawFactCount, rawFactHash: account.rawFactHash } } },
    });
    assert.equal(await ledger.markUsageSegmentsUploadedByContentHash(snapshot.segmentPayloads), raw.length);
    await ledger.markDailyStatsUploaded([date]);
    await ledger.markTargetStatsUploaded([date]);
    await ledger.markHourlyStatsUploaded(snapshot.hourKeys);
    await ledger.markHourlyTargetStatsUploaded(snapshot.hourKeys);
    assert.equal(await ledger.pruneUploadedUsageSegments(1), raw.length);
    assert.deepEqual(await ledger.getUsageSegmentsByDate(date), []);
    assert.deepEqual((await ledger.getHourlyUsageStats(snapshot.hourKeys[0])).targets[`fallback:domain:${historyDomain}`].activeByQuotaBucket,
      { rest: 31, other: 20 });
    assert.deepEqual(await ledger.pruneUploadedUsageAggregates(7, { hourlyRetentionDays: 1 }), { dailyPruned: 0, hourlyPruned: 1 });
    const retained = await getQuotaUsageView(date, { config });
    assert.deepEqual([retained.totalSeconds, retained.restSeconds, retained.weekRestSeconds], [150, 94, 94]);
    if (process.argv.includes('--print-sample')) {
      console.log(JSON.stringify({ date, raw: snapshot.segmentPayloads, rows: account.rows, quota: projection.days[0] }));
    } else {
      console.log('[Browser Internal Accounting] production timing, raw facts, day/hour targets and quota passed');
    }
  } finally {
    Date.now = realNow;
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
