import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const root = resolve(process.argv[2] ?? '.');
const read = (file) => readFile(resolve(root, file), 'utf8');
const core = await import(pathToFileURL(resolve(root, 'extension/core/usage-segments.js')));
const account = await import(pathToFileURL(resolve(root, 'extension/core/device-account-v2.js')));
const cloud = await read('extension/infra/cloud-sync.js');
const extract = name => cloud.match(new RegExp('^(?:export )?(?:async )?function ' + name + '\\([\\s\\S]*?^}', 'm'))[0]
  .replace(/^export /, '');
const repair = new Function('buildDeviceAccountRows', 'validateDeviceAccountRows', 'rebuildFrozenUsageDatePayloads', 'hashDeviceAccountValue', 'verifyLegacyCountBounds',
  extract('sumSegmentSeconds') + '\n' + extract('buildVerifiedDeviceAccountRepair') + '\nreturn buildVerifiedDeviceAccountRepair;')(
  account.buildDeviceAccountRows, account.validateDeviceAccountRows, core.rebuildFrozenUsageDatePayloads, account.hashDeviceAccountValue, account.verifyLegacyCountBounds);

const date = '2026-12-15';
const dayStartMs = Date.parse(date + 'T00:00:00+08:00');
const segment = (id, hour, second, duration, mode = 'rest') => {
  const startMs = dayStartMs + (hour * 3600 + second) * 1000;
  return { id, date, timezone: 'Asia/Shanghai', dayStartMs, dayEndMs: dayStartMs + 86399999,
    startMs, endMs: startMs + duration * 1000, durationSeconds: duration, domain: mode + '.example',
    managedTargetId: mode, targetClassificationAtTime: mode === 'rest' ? 'restricted' : mode,
    quotaBucketAtTime: mode, channel: 'active', mode };
};
const before = [
  segment('study0', 10, 0, 3600, 'study'), segment('study1', 11, 0, 2953, 'study'),
  segment('composite', 12, 0, 903, 'composite'),
  ...[13, 14, 15].map(h => segment('rest' + h, h, 0, 3600)),
  segment('rest23', 23, 0, 1711),
];
const late = [segment('cross180', 23, 1711, 180), segment('newHour', 22, 0, 1588)];
const last = segment('late8', 23, 3139, 8);
const fakeSnapshot = async segments => ({
  date, rawIndexComplete: true, compactedFactCount: 0, priorRawFactCount: before.length,
  capturedAt: dayStartMs + 86400000, segments, segmentIds: segments.map(s => s.id),
  segmentPayloads: (await core.buildUsageSegmentsUploadPayload(segments.map(s => s.id),
    Object.fromEntries(segments.map(s => [s.id, s])))).segments,
});
// 同秒异计数：一条独立零秒、一条跨点切片为零，原始事实和消费必须逐格保留。
const short = { ...segment('short', 9, 0, 0, 'study'), endMs: dayStartMs + 9 * 3600000 + 319 };
const across = { ...segment('across', 9, 3599, 1, 'study'),
  startMs: dayStartMs + 10 * 3600000 - 900, endMs: dayStartMs + 10 * 3600000 + 200 };
const overlapHour = [short, across, segment('positive', 10, 2, 3, 'study')];
const source = { ...await fakeSnapshot(overlapHour), priorRawFactCount: 3 };
const oldRows = await core.rebuildFrozenUsageDatePayloads(source, { legacyZeroCounts: true });
const oldPacket = { ...source, ...oldRows };
const oldAccount = await account.buildDeviceAccountSnapshot(oldPacket);
oldPacket.priorRawFactHash = oldAccount.rawFactHash;
const fixed = await repair(oldPacket);
assert.equal(fixed.zeroCountsRepaired, true);
const fixedAccount = await account.buildDeviceAccountSnapshot(fixed);
assert.equal(fixedAccount.rawFactHash, oldAccount.rawFactHash);
assert.equal(fixedAccount.rawFactCount, 3);
assert.deepEqual(Object.values(fixedAccount.totals), [4,4,4,4]);
assert.deepEqual(fixedAccount.rows.map(r => r.segmentsCount).sort(), [1,1,1,1,2,2]);
assert.equal(await repair(fixed), null);
for (const invalid of [{ rawIndexComplete:false }, { compactedFactCount:1 }, { priorRawFactHash:'wrong' },
  { repairBindingScope:{profileId:'different',deviceId:'different'} },
  { evidenceLoss:{reason:'storage_pressure'} }, { segments:[{...short,suspect:true},across,overlapHour[2]] }]) {
  assert.equal(await repair({ ...oldPacket, ...invalid }), null);
}
for (const changes of [{ segmentsCount:17 }, { quotaBucket:'rest' }, { firstSeenAt:dayStartMs }]) {
  const altered = structuredClone(oldPacket);
  Object.assign(altered.targetPayload.targets[0].rows[0], changes);
  assert.equal(await repair(altered), null);
}
const earlier = await core.rebuildFrozenUsageDatePayloads(await fakeSnapshot(before));
const previous = await account.buildDeviceAccountSnapshot({ ...await fakeSnapshot(before), ...earlier });
const without8 = await core.rebuildFrozenUsageDatePayloads(await fakeSnapshot([...before, ...late]));
const frozen = { ...await fakeSnapshot([...before, ...late, last]), ...earlier,
  priorRawFactHash: previous.rawFactHash,
  capturedAt: dayStartMs + 86400000 + 36 * 60000,
  dailyPayload: without8.dailyPayload, targetPayload: without8.targetPayload };
const untouched = JSON.stringify(frozen);
await assert.rejects(account.buildDeviceAccountSnapshot(frozen), { code: 'DEVICE_ACCOUNT_NOT_CONSERVED' });
const repaired = await repair(frozen);
assert.ok(repaired);
assert.equal(JSON.stringify(frozen), untouched);
assert.ok(repaired.hourKeys.includes(date + 'T22'));
const built = await account.buildDeviceAccountSnapshot(repaired);
assert.deepEqual(Object.values(built.totals), [21743, 21743, 21743, 21743]);
assert.equal(built.rows.filter(r => r.kind === 'daily_target' && r.quotaBucket === 'rest')
  .reduce((sum, r) => sum + r.durationSeconds, 0), 14287);
const retry = await account.buildDeviceAccountSnapshot(await repair({ ...frozen, capturedAt: frozen.capturedAt + 5000 }));
assert.equal(built.statsHash, retry.statsHash);
assert.equal(built.rawFactHash, retry.rawFactHash);
for (const invalid of [{ rawIndexComplete: false }, { compactedFactCount: 1 }, { priorRawFactCount: 99 }, { priorRawFactHash: 'wrong' },
  { segmentPayloads: frozen.segmentPayloads.slice(1) }]) assert.equal(await repair({ ...frozen, ...invalid }), null);
assert.equal(await repair(repaired), null);
const wrongBucket = { ...frozen, targetPayload: { ...frozen.targetPayload, targets: frozen.targetPayload.targets.map(entry =>
  ({ ...entry, rows: entry.rows.map(row => ({ ...row, quotaBucket: 'other' })) })) } };
assert.equal(await repair(wrongBucket), null);
const memory = {};
globalThis.chrome = { storage: { local: {
  get: async keys => Object.fromEntries([keys].flat().map(key => [key, structuredClone(memory[key])])),
  set: async values => Object.assign(memory, structuredClone(values)),
  getBytesInUse: async () => 0,
} } };
const binding = { apiBase: 'https://fixture.invalid', profileId: 'p', deviceId: 'a' };
memory.ledger_binding_scope_v1 = binding;
// 旧缓存只有对象级时间。正秒、零秒同域，另一个对象有两种模式和不同的首末时间。
{
  const facts = [
    short, segment('s', 10, 1, 3, 'study'),
    { ...segment('m1', 16, 10, 90, 'study'), domain:'multi.invalid', managedTargetId:'multi',
      targetClassificationAtTime:'other', quotaBucketAtTime:'other' },
    { ...segment('m2', 16, 200, 1091, 'composite'), domain:'multi.invalid', managedTargetId:'multi',
      targetClassificationAtTime:'other', quotaBucketAtTime:'other' },
  ].map(s => ({ ...s, profileId:binding.profileId, deviceId:binding.deviceId }));
  const frozen = { ...await fakeSnapshot(facts), priorRawFactCount:0, repairBindingScope:binding };
  const cache = { ...frozen, ...await core.rebuildFrozenUsageDatePayloads(frozen, { legacyZeroCounts:true }) };
  for (const entry of [...cache.dailyPayload.domains, ...cache.targetPayload.targets,
    ...cache.hourlyPayloads.flatMap(h => h.domains), ...cache.hourlyTargetPayloads.flatMap(h => h.targets)]) {
    for (const row of entry.rows) {
      delete row.firstSeenAt;
      delete row.lastSeenAt;
    }
  }
  const prior = await account.prepareDeviceAccountV2Upload(cache,
    s => core.rebuildFrozenUsageDatePayloads(s, { legacyZeroCounts:true }));
  const withHead = head => ({ ...cache, priorAccount:head, priorRawFactCount:head.rawFactCount,
    priorRawFactHash:head.rawFactHash, priorAccountRevision:head.revision, priorAccountManifestHash:head.manifestHash });
  const candidate = withHead({ ...prior.state, status:'published', reconciliationStatus:'mismatch' });
  const untouched = structuredClone(candidate);
  const fixed = await repair(candidate);
  assert.equal(fixed?.zeroCountsRepaired, true);
  assert.deepEqual(candidate, untouched);
  const after = await account.prepareDeviceAccountV2Upload(fixed);
  assert.equal(after.manifest.revision, prior.manifest.revision + 1);
  assert.equal(after.account.rawFactHash, prior.account.rawFactHash);
  assert.deepEqual(Object.values(after.account.totals), [1184,1184,1184,1184]);
  const changes = prior.account.rows.filter((r,i) => r.segmentsCount !== after.account.rows[i].segmentsCount);
  assert.deepEqual(changes.map(r => r.kind).sort(), ['daily_domain','daily_target']);
  const withoutCount = ({segmentsCount, ...row}) => row;
  assert.deepEqual(after.account.rows.map(withoutCount), prior.account.rows.map(withoutCount));
  assert.equal((await account.prepareDeviceAccountV2Upload(await repair(withHead(after.state)))).manifest.manifestHash,
    after.manifest.manifestHash);
  const target = c => c.targetPayload.targets.find(t => t.managedTargetId === 'multi');
  const sameCounts = structuredClone(candidate);
  for (const entry of [...sameCounts.dailyPayload.domains, ...sameCounts.targetPayload.targets]) {
    for (const row of entry.rows) if (row.durationSeconds === 3) row.segmentsCount = 1;
  }
  const blocked = {};
  assert.equal(await repair(sameCounts, blocked), null);
  assert.equal(blocked.legacyCountConflict, true);
  const unchanged = {};
  assert.equal(await repair({ ...withHead(after.state), dailyPayload:sameCounts.dailyPayload,
    targetPayload:sameCounts.targetPayload }, unchanged), null);
  assert.equal(unchanged.legacyCountConflict, false);
  for (const change of [
    c => { c.priorAccount = null; },
    c => { c.repairBindingScope = null; }, c => { c.segments[0].profileId = 'foreign'; },
    c => { c.segments[0].deviceId = 'foreign'; }, c => { c.priorAccount.statsHash = 'bad'; },
    c => { c.priorAccount.generatedAt++; }, c => { c.priorAccountRevision++; },
    c => { c.priorAccountManifestHash = c.priorAccount.manifestHash = 'bad'; },
    c => { c.segmentPayloads[0].contentHash = '0'.repeat(64); },
    c => { target(c).rows[0].firstSeenAt = dayStartMs; },
    c => { target(c).rows[0].lastSeenAt = 'invalid'; },
    c => { target(c).rows[0].quotaBucket = 'rest'; }, c => { target(c).rows[0].mode = 'rest'; },
    c => { target(c).targetClassificationAtTime = 'restricted'; },
    c => { target(c).managedTargetId = 'wrong'; }, c => { target(c).rows[0].segmentsCount++; },
    c => { target(c).rows[0].durationSeconds++; target(c).rows[1].durationSeconds--; },
    c => { c.rawIndexComplete = false; }, c => { c.compactedFactCount = 1; },
  ]) {
    const bad = structuredClone(candidate), guard = {};
    change(bad);
    assert.equal(await repair(bad, guard), null, String(change));
    assert.equal(guard.legacyCountConflict, true, String(change));
  }
  delete memory.device_account_v2_state;
}
const guardedPrepare = new Function('chrome', 'prepareDeviceAccountV2Upload', 'buildDeviceAccountSnapshot',
  'let deviceAccountPreparationTail = Promise.resolve();\n' + extract('prepareDeviceAccountWithRepairGuard')
    + '\nreturn prepareDeviceAccountWithRepairGuard;')(
  chrome, account.prepareDeviceAccountV2Upload, account.buildDeviceAccountSnapshot);
const original = await account.prepareDeviceAccountV2Upload({ ...await fakeSnapshot(before), ...earlier });
const fromHead = (snapshot, head, scope = binding) => ({ deviceAccountSnapshot: {
  ...snapshot, priorAccountRevision: head.revision, priorAccountManifestHash: head.manifestHash, repairBindingScope: scope,
} });
const early = { ...await fakeSnapshot([...before, ...late]), ...without8 };
const stalePkg = fromHead(early, original.manifest);
const preLate = await guardedPrepare(stalePkg);
assert.equal(preLate.manifest.revision, original.manifest.revision + 1);
assert.equal((await guardedPrepare(stalePkg)).manifest.manifestHash, preLate.manifest.manifestHash);
const latestPkg = fromHead(repaired, preLate.manifest);
const [next, delayed] = await Promise.all([guardedPrepare(latestPkg), guardedPrepare(stalePkg)]);
assert.equal(delayed, null);
assert.equal(next.manifest.revision, preLate.manifest.revision + 1);
assert.equal(await account.markDeviceAccountV2Published(date, original.manifest.revision, original.manifest.manifestHash), false);
const same = await guardedPrepare(fromHead({ ...repaired, capturedAt: repaired.capturedAt + 60000 }, preLate.manifest));
assert.equal(same.manifest.manifestHash, next.manifest.manifestHash);
assert.equal(await account.markDeviceAccountV2Published(date, next.manifest.revision, next.manifest.manifestHash), true);
assert.equal((await guardedPrepare(latestPkg)).skipped, true);
assert.equal(await guardedPrepare(stalePkg), null);
memory.ledger_binding_scope_v1 = { ...binding, deviceId: 'b' };
assert.equal(await guardedPrepare(latestPkg), null);
assert.equal(memory.device_account_v2_state.byDate[date].revision, next.manifest.revision);
export { frozen, repaired, built, next };
console.log(JSON.stringify({ totals: built.totals, rest: 14287, rawFactCount: built.rawFactCount, statsHash: built.statsHash,
  cases: ['missing hour', 'stale hour', 'late 8', '180 retained as full fact', 'retry hash stable', 'incomplete evidence rejected'] }));
