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
const repair = new Function('buildDeviceAccountRows', 'validateDeviceAccountRows', 'rebuildFrozenUsageDatePayloads', 'hashDeviceAccountValue',
  extract('sumSegmentSeconds') + '\n' + extract('buildVerifiedDeviceAccountRepair') + '\nreturn buildVerifiedDeviceAccountRepair;')(
  account.buildDeviceAccountRows, account.validateDeviceAccountRows, core.rebuildFrozenUsageDatePayloads, account.hashDeviceAccountValue);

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
