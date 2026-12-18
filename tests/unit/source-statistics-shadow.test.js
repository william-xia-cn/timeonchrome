'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const root = path.resolve(__dirname, '../..');
const load = source => import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
async function contract() {
  const file = process.env.TIMEONCHROME_SOURCE_STATISTICS_CONTRACT_PATH;
  if (!file) return load(read('extension/core/shared-contracts/1.58.0/source-statistics.js'));
  const source = fs.readFileSync(file, 'utf8');
  return load(file.endsWith('.ts') ? require('typescript').transpileModule(source, {
    compilerOptions: { module: require('typescript').ModuleKind.ESNext, target: require('typescript').ScriptTarget.ES2022 },
  }).outputText : source);
}
async function run() {
  globalThis.__quotaBucketsContract = await contract();
  globalThis.__profileShadow = await load(read('extension/core/profile-account-shadow-v2.js').replace(/^import .*;\r?\n/gm, ''));
  assert.equal(typeof globalThis.__quotaBucketsContract.validateQuotaBucketsSnapshot, 'function', 'requires the approved V2 contract');
  const mod = await load('const sourceStatisticsContract=globalThis.__quotaBucketsContract;\n'
    + 'const {PROFILE_ACCOUNT_V2_SHADOW_CACHE_KEY,isProfileAccountShadowScopeCurrent}=globalThis.__profileShadow;\n'
    + read('extension/infra/source-statistics-shadow.js').replace(/^import .*;\r?\n/gm, ''));
  const ts = require('typescript');
  const tree = ts.createSourceFile('cloud-sync.js', read('extension/infra/cloud-sync.js'), ts.ScriptTarget.Latest, true);
  const cloudFunction = tree.statements.find(node => ts.isFunctionDeclaration(node)
    && node.name?.text === 'readCloudSourceStatistics').getText(tree);
  const cloudRequests = [];
  globalThis.__quotaCloudRequests = cloudRequests;
  const cloudClient = await load('const sourceStatisticsContract=globalThis.__quotaBucketsContract;'
    + 'const readCapturedSharedDeviceJson=async(_options,route,body)=>{globalThis.__quotaCloudRequests.push({route,body});return {ok:true,value:globalThis.__quotaCloudValue??null};};\n'
    + cloudFunction);
  const query = { schemaVersion: 2, source: 'application', fromDate: '2026-10-12', toDate: '2026-10-12', scope: 'all' };
  assert.equal((await cloudClient.readCloudSourceStatistics({}, query)).ok, false, 'empty body is not a valid aggregate');
  assert.deepEqual(cloudRequests[0], { route: '/device/source-statistics', body: query });
  assert.equal((await cloudClient.readCloudSourceStatistics({}, { ...query, childId: 'forbidden' })).ok, false);
  const { schemaVersion, ...oldQuery } = query;
  assert.equal((await cloudClient.readCloudSourceStatistics({}, oldQuery)).ok, false,
    'current bucket request requires an explicit schemaVersion2');
  assert.equal((await cloudClient.readCloudSourceStatistics({}, { ...query, schemaVersion: 1 })).ok, false,
    'explicit old source schema never downgrades the bucket reader');
  const transportSnapshot = { schemaVersion: 2, durationUnit: 'seconds', source: 'application', childId: 'synthetic-child',
    fromDate: query.fromDate, toDate: query.toDate, readAtMs: 1, days: [{ date: query.fromDate,
      bucketsSeconds: { study: 0, composite: 0, rest: 900 }, settledThroughMs: null, complete: true, reasonCodes: [] }] };
  const transportOptions = { childId: 'synthetic-child' };
  globalThis.__quotaCloudValue = { snapshot: transportSnapshot, applicationSources: { synthetic: 'invalid-sidecar' } };
  const badDetails = await cloudClient.readCloudSourceStatistics(transportOptions, { ...query, includeSources: true });
  assert.deepEqual(badDetails.snapshot, transportSnapshot);
  assert.equal(badDetails.applicationSources, null);
  assert.equal(badDetails.diagnostic.stage, 'details_invalid');
  globalThis.__quotaCloudValue = transportSnapshot;
  assert.equal((await cloudClient.readCloudSourceStatistics(transportOptions, { ...query, includeSources: true })).snapshot.days[0].bucketsSeconds.rest, 900,
    'direct old response remains compatible with opt-in new caller');
  globalThis.__quotaCloudValue = { ...transportSnapshot, childId: 'different-child' };
  assert.equal((await cloudClient.readCloudSourceStatistics(transportOptions, { ...query, includeSources: true })).ok, false);
  globalThis.__quotaCloudValue = { ...transportSnapshot, toDate: '2026-10-13' };
  assert.equal((await cloudClient.readCloudSourceStatistics(transportOptions, { ...query, includeSources: true })).ok, false);
  assert.equal((await cloudClient.readCloudSourceStatistics({}, { ...query, includeSources: true, source: 'web' })).ok, false);
  assert.equal((await cloudClient.readCloudSourceStatistics({}, { ...query, sourceProof: {} })).ok, false);
  globalThis.__quotaCloudValue = null;
  const child = 'synthetic-child', day = '2026-10-12';
  let time = Date.parse(day + 'T10:00:00+08:00'), scope = 'synthetic-scope', currentChild = child;
  const splitModel = { ok: true, date: day, weekStart: day, weekEnd: '2026-10-18',
    local: { complete: false, today: { complete: true, byQuotaBucket: { study: 7, composite: 11, rest: 13 } } },
    otherDevices: { deviceIds: ['synthetic-other'], snapshotId: 'synthetic-snapshot', asOf: time,
      today: { byQuotaBucket: { study: 0, composite: 17, rest: 0 } } },
    completeness: { complete: false, otherDevicesUnknown: true } };
  const scopeContext = { apiBase: 'https://example.invalid', deviceId: 'synthetic-device', childId: child };
  const inventoryCache = { scope: { ...scopeContext }, current: { schemaVersion: 2, snapshotId: 'synthetic-snapshot',
    snapshotHash: 'a'.repeat(64), totalHash: 'b'.repeat(64), verifiedAt: time, expiresAt: time + 1800000,
    period: { weekStart: day, weekEnd: '2026-10-18' },
    deviceAccounts: [{ deviceId: 'synthetic-other', date: day, complete: true, quotaProjection: {} }],
    completeness: { inventoryAvailable: true, expectedDevices: ['synthetic-device', 'synthetic-other'],
      missingDevices: [], incompatibleDevices: [], staleDevices: [], incompleteDevices: [] } } };
  const split = (model, cache = inventoryCache) => mod.buildWebSourceBreakdown({ fromDate: day, toDate: day,
    quotaModels: [model], context: scopeContext, profileAccountCache: cache, readAtMs: time });
  const explainedWeb = split(splitModel);
  assert.equal(explainedWeb.local.days[0].complete, true, 'today uses its own completeness, not the whole week or combined flag');
  assert.equal(explainedWeb.otherState, 'available');
  assert.deepEqual(explainedWeb.other.days[0].bucketsSeconds, { study: 0, composite: 17, rest: 0 });
  assert.equal(explainedWeb.local.days[0].settledThroughMs, null);
  assert.equal(explainedWeb.other.days[0].settledThroughMs, null, 'asOf/readAt are never settlement cutoffs');
  const empty = structuredClone(splitModel);
  empty.local.today = { complete: true, byQuotaBucket: {} };
  empty.otherDevices.today.byQuotaBucket = { study: 0, composite: 0, rest: 0 };
  assert.deepEqual(split(empty).local.days[0].bucketsSeconds, { study: 0, composite: 0, rest: 0 });
  assert.deepEqual(split(empty).other.days[0].bucketsSeconds, { study: 0, composite: 0, rest: 0 });
  delete empty.local.today.complete;
  assert.equal(split(empty).local.days[0].complete, null);
  assert.deepEqual(split(empty).local.days[0].bucketsSeconds, { study: null, composite: null, rest: null });
  empty.otherDevices.deviceIds = [];
  empty.completeness = { deviceInventoryAvailable: true, expectedDevices: [], otherDevicesUnknown: false };
  const legacy = structuredClone(inventoryCache); delete legacy.scope;
  assert.equal(split(empty, legacy).otherState, 'unknown', 'empty unscoped inventory does not prove current-child absence');
  assert.equal(split(empty, legacy).other.days[0].bucketsSeconds, null);
  const none = structuredClone(inventoryCache);
  none.current.deviceAccounts = [];
  none.current.completeness.expectedDevices = ['synthetic-device'];
  none.current.completeness.incompleteDevices = ['synthetic-device'];
  const localPartial = structuredClone(empty); localPartial.local.today.complete = false;
  assert.equal(split(localPartial, none).otherState, 'none', 'local partial does not contaminate authoritative no-other inventory');
  assert.equal(split({ ...localPartial, otherDevices: { ...localPartial.otherDevices, snapshotId: 'older-snapshot' } }, none).otherState,
    'unknown', 'older daily model plus newly empty inventory cannot prove absence');
  assert.equal(split(localPartial, none).local.days[0].complete, false);
  for (const bad of ['missing_inventory', 'wrong_child', 'expired', 'wrong_period', 'missing_expected', 'unreported', 'missing_projection']) {
    const cache = structuredClone(none);
    if (bad === 'missing_inventory') delete cache.current.completeness.inventoryAvailable;
    if (bad === 'wrong_child') cache.scope.childId = 'another-child';
    if (bad === 'expired') cache.current.expiresAt = time;
    if (bad === 'wrong_period') cache.current.period.weekStart = '2026-10-05';
    if (bad === 'missing_expected') delete cache.current.completeness.expectedDevices;
    if (bad === 'unreported' || bad === 'missing_projection') cache.current.completeness.expectedDevices.push('not-uploaded');
    if (bad === 'missing_projection') cache.current.deviceAccounts.push({ deviceId: 'not-uploaded', date: day });
    const expectedState = ['wrong_child', 'wrong_period'].includes(bad) ? 'unknown'
      : bad === 'expired' ? 'none' : 'available';
    assert.equal(split(empty, cache).otherState, expectedState, bad);
    assert.equal(split(empty, cache).local.days[0].complete, null, 'other failure cannot alter local state');
  }
  const retained = structuredClone(inventoryCache);
  retained.current.expiresAt = time - 1;
  retained.current.completeness.missingDevices = ['not-uploaded'];
  delete retained.current.completeness.inventoryAvailable;
  const retainedSplit = split(splitModel, retained);
  assert.deepEqual(retainedSplit.other.days[0].bucketsSeconds, { study: 0, composite: 17, rest: 0 },
    'expired transfer and missing inventory cannot erase previously confirmed contributions');
  assert.equal(retainedSplit.local.days[0].complete, true);
  empty.local.today = { complete: false, byQuotaBucket: { rest: 19 } };
  assert.deepEqual(split(empty).local.days[0].bucketsSeconds, { study: null, composite: null, rest: 19 });
  assert.equal(split({ ...splitModel, date: '2026-10-13' }).local.days[0].bucketsSeconds, null);
  const snapshot = (query, rest, readAtMs = time) => ({ schemaVersion: 2, durationUnit: 'seconds',
    source: query.source, childId: currentChild, fromDate: query.fromDate, toDate: query.toDate, readAtMs,
    days: mod.sourceStatisticsWeekRange(time).dates.map(date => ({ date, bucketsSeconds: { study: 0, composite: 0, rest },
      settledThroughMs: null, complete: true, reasonCodes: [] })) });
  let detailsFault = null, totalFault = null, detailHook = null, commitHook = null, proof = { signature: 'private-proof' };
  let applicationSeconds = 900;
  const requests = [], stored = {};
  const reader = mod.createSourceStatisticsShadow({
    isEnabled: () => true, now: () => time,
    readContext: async () => ({ apiBase: 'https://example.invalid', deviceToken: 'private-token', childId: currentChild, scopeHash: scope }),
    readSourceProof: async () => proof,
    write: async (values, guard) => {
      await commitHook?.();
      if (await guard()) Object.assign(stored, structuredClone(values));
    },
    cloudRead: async (_context, query) => {
      requests.push(query);
      if (query.includeSources) {
        await detailHook?.();
        if (detailsFault === 'timeout') return { ok: false, diagnostic: { source: 'application', details: true, stage: 'timeout' } };
        const local = snapshot(query, 300);
        if (detailsFault === 'foreign') local.childId = 'foreign-child';
        return { ok: true, snapshot: snapshot(query, detailsFault === 'different' ? 901 : 900, time + 20),
          applicationSources: { local, other: null, otherState: 'unknown' } };
      }
      if (query.source === 'application' && totalFault === 'http') {
        return { ok: false, diagnostic: { source: 'application', stage: 'http', httpStatus: 503, publicCode: 'APPLICATION_SOURCE_UNAVAILABLE' } };
      }
      const result = snapshot(query, query.source === 'application' ? applicationSeconds : 600,
        query.source === 'application' && totalFault === 'stale' ? time - 120001 : time);
      if (query.source === 'application' && totalFault === 'incomplete') {
        Object.assign(result.days[0], { complete: false, reasonCodes: ['SOURCE_PARTIAL'] });
      }
      return { ok: true, snapshot: result };
    },
  });
  const cache = () => stored.source_statistics_shadow_cache_v1;
  const report = () => stored.source_statistics_shadow_v1;
  detailHook = () => assert.equal(cache().application.days[0].bucketsSeconds.rest, 900, 'combined data is committed before requesting details');
  assert.equal((await reader.refresh({ force: true })).ok, true);
  detailHook = null;
  assert.deepEqual(requests.map(query => [query.source, !!query.includeSources, !!query.sourceProof]),
    [['web', false, false], ['application', false, false], ['application', true, true]]);
  assert.equal(cache().applicationSources.local.days[0].bucketsSeconds.rest, 300);
  assert.equal(report().cloudAttempts.length, 3);
  assert(!JSON.stringify(stored).includes('private-'));
  let releaseDetails, detailsStarted;
  const pendingDetails = new Promise(resolve => { releaseDetails = resolve; });
  const started = new Promise(resolve => { detailsStarted = resolve; });
  detailHook = () => { detailsStarted(); return pendingDetails; };
  const slowDetailsRefresh = reader.refresh({ force: true });
  await started;
  try {
    assert.equal(cache().application.days[0].bucketsSeconds.rest, 900);
    assert.equal((await reader.readSources(day)).sourceStatistics.application.days[0].bucketsSeconds.rest, 900,
      'runtime aggregate consumption does not await an in-flight diagnostics detail request');
  } finally { releaseDetails(); }
  await slowDetailsRefresh;
  detailHook = null;
  for (const [fault, stage] of [['timeout', 'timeout'], ['different', 'details_unpaired'], ['foreign', 'details_invalid']]) {
    detailsFault = fault;
    assert.equal((await reader.refresh({ force: true })).ok, true);
    assert.equal(report().cloudAttempts[2].stage, stage);
    assert.equal(cache().application.days[0].bucketsSeconds.rest, 900);
    assert.equal(cache().applicationSources, null);
  }
  detailsFault = null;
  detailHook = () => { proof = null; };
  await reader.refresh({ force: true });
  assert.equal(report().cloudAttempts[2].stage, 'details_revoked');
  assert.equal(cache().application.days[0].bucketsSeconds.rest, 900);
  assert.equal(cache().applicationSources, null);
  detailHook = null;
  proof = { signature: 'private-proof' };
  for (const fault of ['http', 'stale']) {
    const before = requests.length;
    totalFault = fault;
    await reader.refresh({ force: true });
    assert.equal(cache().application, null, 'details cannot substitute for a failed aggregate');
    assert.equal(cache().applicationSources, null);
    assert.equal(report().cloudAttempts[1].stage, fault);
    assert.equal(cache().web.days[0].bucketsSeconds.rest, 600);
    assert.equal(requests.length - before, 2, 'failed aggregate never triggers application details');
  }
  totalFault = null;
  proof = null;
  requests.length = 0;
  await reader.refresh({ force: true });
  assert.equal(requests.length, 2, 'no proof means no optional details request');
  assert.equal(cache().application.days[0].bucketsSeconds.rest, 900);
  applicationSeconds = 100;
  totalFault = 'incomplete';
  await reader.refresh({ force: true });
  assert.equal(cache().application.days[0].bucketsSeconds.rest, 100, 'new lower totals replace old data without accumulating');
  assert.equal(cache().application.days[0].complete, false, 'validated partial statistics stay partial');
  applicationSeconds = 900;
  totalFault = null;
  proof = { signature: 'private-proof' };
  requests.length = 0;
  const execution = await reader.readSources(day);
  assert.equal(execution.sourceStatistics.application.days[0].bucketsSeconds.rest, 900);
  assert.equal(requests.length, 2);
  assert(requests.every(query => !query.includeSources));
  commitHook = () => { scope = 'other-scope'; };
  const saved = structuredClone(stored);
  assert.equal((await reader.refresh({ force: true })).errorCode, 'source_statistics_context_changed');
  assert.deepEqual(stored, saved);
  commitHook = null;
  detailHook = () => reader.invalidate();
  assert.equal((await reader.refresh({ force: true })).errorCode, 'source_statistics_context_changed');
  assert.equal(report().cloudAttempts.length, 2, 'aborted generation cannot append detail diagnostics');
  assert.equal(cache().applicationSources, null);
  detailHook = () => { time = Date.parse('2026-10-19T10:00:00+08:00'); };
  assert.equal((await reader.refresh({ force: true })).errorCode, 'source_statistics_context_changed');
  assert.equal(report().toDate, day);
  reader.configure(false);
  assert.equal((await reader.readSources('2026-10-19')).errorCode, 'source_statistics_disabled');
}
run().then(() => console.log('source-statistics-shadow: aggregate / details / identity / generation PASS'))
  .catch(error => { console.error(error); process.exitCode = 1; });
