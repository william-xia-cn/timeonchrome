// Run with: node tests/unit/usage-history-post-upload-integrity.test.js

'use strict';

const fs = require('fs');
const path = require('path');

const source = fs.readFileSync(path.join(__dirname, '..', '..', 'extension', 'infra', 'cloud-sync.js'), 'utf8');

function extractFunctionSource(code, name) {
  const marker = new RegExp('(?:export )?(?:async )?function ' + name + '\\(');
  const match = code.match(marker);
  if (!match) throw new Error(`${name} not found`);
  return code.slice(match.index, code.indexOf('\n}', match.index) + 2).replace(/^export /, '');
}

function check(label, condition, details = '') {
  if (!condition) throw new Error(`${label}${details ? `: ${details}` : ''}`);
}

function addDays(dateKey, delta) {
  const date = new Date(`${dateKey}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

function scenario({ today = '2026-12-23', waterline, earliest = '2026-12-20', repairDates = [] } = {}) {
  const writes = [];
  const integrityReads = [];
  const uploadCalls = [];
  const diagnostics = [];
  const storage = waterline ? { waterline } : {};
  const dirty = new Set(repairDates);
  const faults = new Map();
  const seconds = { '2026-12-21': 20483, '2026-12-22': 23821 };
  const write = async (value) => {
    writes.push(structuredClone(value));
    Object.assign(storage, value);
  };
  const injected = {
    syncState: { deviceToken: 'fixture-token', monitoringEnabled: 1 },
    getDateKey: () => today,
    addDaysToDateKey: addDays,
    isDateKeyString: value => /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')),
    getEarliestLocalUsageDate: async () => {
      if (earliest instanceof Error) throw earliest;
      return earliest;
    },
    getHistoricalUsageRepairDates: async () => [...dirty].sort(),
    CLOUD_CONFIG: {
      MAX_HISTORY_USAGE_DATES_PER_SYNC: 7,
      KEYS: {
        USAGE_STATS_HISTORY_SCHEDULE: 'schedule',
        USAGE_STATS_HISTORY_SYNCED_THROUGH_DATE: 'waterline',
        USAGE_STATS_HISTORY_LAST_UPLOAD_AT: 'last_upload',
        USAGE_STATS_HISTORY_LAST_ERROR: 'last_error',
      },
    },
    buildUsageDateUploadPackage: async (date) => {
      if (faults.get(date) === 'package') throw Error('fixture private contents');
      return { date, seconds: seconds[date] || 0 };
    },
    getRemoteUsageDateIntegrity: async (date) => {
      integrityReads.push(date);
      check('upload precedes integrity', uploadCalls.at(-1).date === date);
      if (faults.get(date) === 'http_429') throw Error('HTTP 429: fixture private contents');
      return { seconds: faults.get(date) === 'integrity' ? -1 : seconds[date] || 0 };
    },
    isCloudIntegrityCompleteForPackage: (integrity, pkg) => integrity.seconds === pkg.seconds,
    uploadUsageDatePackageParts: async (value, options) => {
      uploadCalls.push(value);
      const part = { uploaded: 0, failed: 0, errors: [], pendingCount: 0 };
      const result = Object.fromEntries(['segments', 'stats', 'targetStats', 'hourlyStats', 'hourlyTargetStats']
        .map(name => [name, { ...part }]));
      if (faults.get(value.date) === 'conflict' || faults.get(value.date) === 'old_ack') {
        result.segments.failed = 1;
        result.segments.retryError = faults.get(value.date) === 'old_ack' ? 'upload_missing_content_ack' : 'http_409';
        return { ...result, ...part, failed: 1, errors: [result.segments.retryError] };
      }
      if (faults.get(value.date) === 'http_401' || faults.get(value.date) === 'fetch_failed') {
        result.stats.failed = 1;
        throw Error(faults.get(value.date));
      }
      check('historical repair mode preserved', options.enabled && options.fullSegmentRepair);
      if (faults.get(value.date) !== 'revision') dirty.delete(value.date);
      return { ...result, ...part, uploaded: 5 };
    },
    chrome: { storage: { local: { get: async () => structuredClone(storage) } } },
    cloudStorageSet: write,
    runStorageMutation: async task => task({ set: write }),
    logCloudFailureIncidentBestEffort: evidence => diagnostics.push(evidence),
  };
  const normalizerSource = fs.readFileSync(path.join(__dirname, '../../extension/core/usage-segments.js'), 'utf8');
  const names = Object.keys(injected);
  const helpers = ['makeUploadPartResult', 'makeUsageDateSyncResult', 'mergeUsageDatePartResults',
    'historyUploadErrorCode', 'historyGlobalUploadError', 'uploadHistoricalUsageStatsByWatermarkV1'];
  const fn = new Function('__injected',
    `const { ${names.join(', ')} } = __injected;\n${extractFunctionSource(normalizerSource, 'normalizeUploadErrorCode')}\n`
    + helpers.map(name => extractFunctionSource(source, name)).join('\n')
    + '\nreturn uploadHistoricalUsageStatsByWatermarkV1;')(injected);
  return { run: () => fn({ enabled: true }), storage, faults, dirty, writes, diagnostics, integrityReads, uploadCalls };
}

async function runRepairDateScan() {
  const injected = {
    getPendingUsageSegments: async () => ({ segments: [{ date: '2026-08-27' }, { date: '2026-08-31' }] }),
    getPendingDailyStats: async () => ({ dirtyDates: ['2026-08-28'] }),
    getPendingTargetStats: async () => ({ dirtyDates: ['2026-08-28'] }),
    getPendingHourlyStats: async () => ({ dirtyHourKeys: ['2026-08-29T03'] }),
    getPendingHourlyTargetStats: async () => ({ dirtyHourKeys: ['2026-08-30T22'] }),
    isDateKeyString: (value) => /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')),
    compareDateKeys: (a, b) => a === b ? 0 : (a < b ? -1 : 1),
  };
  const names = Object.keys(injected);
  const fn = new Function('__injected',
    `const { ${names.join(', ')} } = __injected;\n${extractFunctionSource(source, 'getHistoricalUsageRepairDates')}\nreturn getHistoricalUsageRepairDates;`)(injected);
  return fn('2026-08-31');
}

(async () => {
  check('history integrity cannot bulk-ACK a date package', !source.includes('markUsageDatePackageUploaded'), 'bulk ACK helper still exists');
  const repairDates = await runRepairDateScan();
  check('pending and dirty dates are scanned independently of watermark',
    JSON.stringify(repairDates) === JSON.stringify(['2026-08-27', '2026-08-28', '2026-08-29', '2026-08-30']),
    JSON.stringify(repairDates));

  const gap = scenario({ repairDates: ['2026-12-20', '2026-12-21', '2026-12-22'] });
  gap.faults.set('2026-12-20', 'integrity');
  const blocked = await gap.run();
  check('later dates upload their frozen original totals',
    JSON.stringify(gap.uploadCalls.slice(1).map(item => item.seconds)) === JSON.stringify([20483, 23821]));
  check('successful later dates cannot create a watermark over the gap',
    gap.storage.waterline === undefined && gap.storage.schedule.anchor === '2026-12-19'
    && blocked.waterlineAfter === '2026-12-19');
  check('integrity failure records only diagnostic stage and date',
    gap.diagnostics[0].evidence.date === '2026-12-20' && gap.diagnostics[0].evidence.stage === 'integrity'
    && gap.diagnostics[0].scope.endsWith('_2026-12-20')
    && !JSON.stringify(gap.diagnostics).includes('fixture'));
  await gap.run();
  check('confirmed dates are not retransmitted', gap.uploadCalls.length === 4 && gap.uploadCalls[3].date === '2026-12-20');
  gap.faults.delete('2026-12-20');
  await gap.run();
  check('late gap repair joins only the verified contiguous prefix', gap.storage.waterline === '2026-12-22');

  const lateDirty = scenario({ waterline: '2026-12-19' });
  lateDirty.faults.set('2026-12-20', 'integrity');
  await lateDirty.run();
  lateDirty.dirty.add('2026-12-21');
  lateDirty.faults.delete('2026-12-20');
  lateDirty.faults.set('2026-12-21', 'revision');
  await lateDirty.run();
  check('later dirty revision invalidates earlier confirmed date',
    lateDirty.storage.waterline === '2026-12-20'
    && !lateDirty.storage.schedule.confirmed.includes('2026-12-21')
    && lateDirty.storage.schedule.confirmed.includes('2026-12-22'));
  lateDirty.faults.delete('2026-12-21');
  await lateDirty.run();
  check('corrected later revision can rejoin the continuous watermark', lateDirty.storage.waterline === '2026-12-22');

  const unavailable = scenario({ earliest: Error('storage read failed') });
  await require('node:assert/strict').rejects(unavailable.run(), /storage read failed/);
  check('failed first read cannot initialize the watermark or anchor',
    unavailable.writes.length === 0 && unavailable.uploadCalls.length === 0);

  const behind = scenario({ waterline: '2026-12-22', repairDates: ['2026-12-20'] });
  behind.faults.set('2026-12-20', 'integrity');
  await behind.run();
  check('failed integrity behind old watermark remains scheduled when outbox clears',
    behind.dirty.size === 0 && behind.storage.schedule.retryDates.includes('2026-12-20'));
  behind.faults.delete('2026-12-20');
  await behind.run();
  check('successful repair behind watermark clears retry without rolling it backward',
    behind.uploadCalls.length === 2 && behind.storage.waterline === '2026-12-22'
    && behind.storage.schedule.retryDates.length === 0);

  const capped = scenario({ waterline: '2026-12-12' });
  capped.faults.set('2026-12-13', 'package');
  const first = await capped.run();
  const second = await capped.run();
  check('limit preserved and older gap cannot starve days past that limit',
    first.dates.length === 7 && second.dates.length <= 7 && second.dates.includes('2026-12-22')
    && capped.storage.waterline === '2026-12-12');

  for (const fault of ['conflict', 'old_ack', 'revision']) {
    const dates = scenario({ waterline: '2026-12-19', repairDates: ['2026-12-20'] });
    dates.faults.set('2026-12-20', fault);
    const result = await dates.run();
    check(`${fault} cannot advance across its date while later dates proceed`,
      result.failed > 0 && result.waterlineAfter === '2026-12-19' && dates.dirty.has('2026-12-20')
      && dates.storage.schedule.confirmed.length === 2);
  }

  for (const fault of ['http_429', 'http_401', 'fetch_failed']) {
    const dates = scenario({ waterline: '2026-12-19' });
    dates.faults.set('2026-12-20', fault);
    const result = await dates.run();
    check(`${fault} stops the date loop`,
      result.globalError === fault && result.dates.length === 1 && dates.storage.waterline === '2026-12-19');
  }

  console.log('[Usage History Post-upload Integrity] all checks passed');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
