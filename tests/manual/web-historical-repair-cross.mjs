// 从仓库根目录运行 node tests/manual/web-historical-repair-cross.mjs。
// 两端尚未合并时将 WEB_REPAIR_EXTENSION 指向同候选的 extension 目录。
// 使用本地 Guardian Worker 与临时 D1。只替代浏览器存储、时钟、网络传输及外层绑定队列。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createWebHistoricalRepairFixture } from './web-historical-repair-fixture.mjs';
const root = process.env.WEB_REPAIR_EXTENSION
    ? pathToFileURL(resolve(process.env.WEB_REPAIR_EXTENSION) + '/')
    : new URL('../../extension/', import.meta.url);
const modules = ['usage-segments', 'device-account-v2', 'profile-account-v2', 'profile-account-shadow-v2'];
const [u, a, p, shadow] = await Promise.all(modules.map(name => import(new URL('core/' + name + '.js', root))));
const date = '2026-12-15', hour = date + 'T23';
const start = Date.parse(date + 'T00:00:00+08:00'), cut = start + 84118562;
const source = (await readFile(new URL('infra/cloud-sync.js', root), 'utf8')).replaceAll('\r', '');
let now = cut, store = {}, dropped = false, lastCommit, lateManifest, f;
const realNow = Date.now, originalChrome = globalThis.chrome;
const storage = {
    async get(keys) {
        const list = keys == null ? Object.keys(store) : [keys].flat();
        return structuredClone(Object.fromEntries(list.map(k => [k, store[k]])));
    },
    async set(obj) { Object.assign(store, structuredClone(obj)); },
    async getBytesInUse() { return 0; },
    async remove(keys) { for (const k of [keys].flat())
        delete store[k]; }
};
async function create() {
    f = await createWebHistoricalRepairFixture({ seed: false });
    const migration = await readFile(new URL('../../workers/migrations/006_audit_logs.sql', import.meta.url), 'utf8');
    await f.db.prepare(migration.match(/CREATE TABLE IF NOT EXISTS segment_upload_log[^;]+/)[0]).run();
    store = { ledger_binding_scope_v1: { apiBase: 'http://127.0.0.1', profileId: f.proof.profileId, deviceId: f.proof.deviceId },
        device_account_v2_state: { byDate: { [date]: { revision: 79 } } } };
    now = cut;
    dropped = false;
}
async function wire(method, url, body) {
    const res = await f.dispatchDevice({ method, path: url, body });
    const obj = res.data;
    if (res.status !== 200)
        throw Error('HTTP ' + res.status + ' ' + JSON.stringify(obj));
    if (url.endsWith('/commit')) {
        lastCommit = obj;
        if (dropped) {
            dropped = false;
            throw Error('TEST_ACK_LOST_AFTER_COMMIT');
        }
    }
    if (url.endsWith('/manifests'))
        lateManifest = body;
    return obj;
}
async function readback(label, rev, total, rest) {
    const r = await f.readWeek();
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const verified = await shadow.validateProfileAccountSnapshotPages([r.data]);
    assert.equal(verified.snapshotHash, r.data.snapshotHash);
    const items = verified.deviceAccounts.filter(x => x.date === date && x.deviceId === f.proof.deviceId);
    assert.equal(items.length, 1);
    assert.equal(items[0].revision, rev);
    assert.equal(items[0].complete, true);
    const q = items[0].quotaProjection;
    assert.equal(q.activeSeconds, total);
    const buckets = Object.fromEntries(q.byQuotaBucket.map(b => [b.quotaBucket, b.durationSeconds]));
    assert.equal(buckets.rest, rest);
    assert.equal(buckets.study, 6553);
    assert.equal(buckets.composite, 903);
    const src = await f.db.prepare('select payload_json from device_account_chunks_v2 where manifest_id=? order by chunk_index').bind(items[0].manifestId).all();
    const rows = src.results.flatMap(r => JSON.parse(r.payload_json)).filter(x => x.channel === 'active');
    const v = a.validateDeviceAccountRows(rows, date);
    assert.equal(v.ok, true);
    assert.deepEqual(Object.values(v.totals), Array(4).fill(total));
    console.log('Miniflare', label, { rev, refs: items.length, generation: r.data.sourceGeneration, active: v.totals, buckets, complete: items[0].complete });
    return r.data.sourceGeneration;
}
async function runLocal(mode) {
    try {
        await create();
        for (const row of all) {
            row.deviceId = f.proof.deviceId;
            row.profileId = f.proof.profileId;
        }
        now = cut;
        await seed(before);
        await raw(before);
        const client = boot();
        const orig = await client.uploadCurrentWeekDeviceAccountsV2({ enabled: true });
        assert.ok(orig.results[0]?.published, JSON.stringify({ orig, lastCommit }));
        const initManifest = lateManifest;
        const firstGen = await readback('before ' + mode, 80, 19967, 12511);
        now = start + 86400000 + 35 * 60000 + 3000;
        if (mode === 'inflight') {
            now = start + 86399000;
            await seed(all.slice(0, -1));
            await raw(more.slice(0, -1));
            const stale = await client.buildUsageDateUploadPackage(date);
            now = start + 86400000 + 35 * 60000 + 3000;
            await seed(all);
            await raw(more.slice(-1));
            const earlier = await client.uploadDeviceAccountV2ForBinding(stale, { enabled: true });
            assert.equal(earlier.published, true, JSON.stringify(earlier));
            await readback('prior + 1768', 81, 21735, 14279);
            assert.equal(await u.pruneUploadedUsageSegments(1), 0);
            store = structuredClone(store);
            const complete = await boot().uploadCurrentWeekDeviceAccountsV2({ enabled: true });
            assert.equal(complete.results[0]?.revision, 82);
            assert.equal(complete.results[0]?.published, true);
            const gen = await readback('final + 8', 82, 21743, 14287);
            assert.equal(gen, firstGen + 2);
            return;
        }
        await seed(all);
        await raw(more);
        const digest = async () => a.hashDeviceAccountValue((await f.db.prepare('select * from usage_segments_v1 order by id').all()).results);
        const hash = await digest();
        const proof = { ...f.proof, priorManifestHash: initManifest.manifestHash, rawFactHash: (await a.buildDeviceAccountSnapshot(await u.buildUsageDateSyncSnapshot(date))).rawFactHash, cutoffMs: now };
        if (mode === 'repair') {
            const applied = await f.applyRepair(proof);
            assert.equal(applied.status, 200, JSON.stringify(applied));
            assert.equal(applied.data.idempotent, false);
            const retry = await f.applyRepair(proof);
            assert.equal(retry.data.idempotent, true);
            const conflict = await client.uploadCurrentWeekDeviceAccountsV2({ enabled: true });
            assert.match(conflict.results[0].error, /REVISION_CONFLICT/);
        }
        else {
            assert.equal(await u.pruneUploadedUsageSegments(1), 0);
            assert.equal((await u.pruneUploadedUsageAggregates(7, { hourlyRetentionDays: 1 })).hourlyPruned, 0);
            store = structuredClone(store);
            const next = boot();
            dropped = true;
            const lost = await next.uploadCurrentWeekDeviceAccountsV2({ enabled: true });
            assert.equal(lost.failed, 1, JSON.stringify(lost));
            assert.equal(lost.results[0].error, 'TEST_ACK_LOST_AFTER_COMMIT');
            assert.equal(await u.pruneUploadedUsageSegments(1), 0);
            now += 360000;
            const retry = await next.retryPendingDeviceAccountsV2Shadow({ enabled: true });
            assert.equal(retry.results[0].published, true, JSON.stringify(retry));
            const again = await next.uploadCurrentWeekDeviceAccountsV2({ enabled: true });
            assert.equal(again.uploaded, 0);
            assert.equal(store.device_account_v2_state.byDate[date].status, 'published');
            const denied = await f.applyRepair(proof);
            assert.equal(denied.status, 409);
            assert.match(denied.data.code, /SCOPE_CHANGED/);
        }
        const gen = await readback(mode, 81, 21743, 14287);
        assert.equal(gen, firstGen + 1);
        assert.equal(hash, await digest());
    }
    finally {
        await f?.close();
        f = null;
    }
}
function boot() {
    const ctx = vm.createContext({ ...p, ...a, ...u, chrome, Date, console, cloudRequest: wire, getDateKey: () => new Date(now + 28800000).toISOString().slice(0, 10), syncState: { deviceToken: 'synthetic', monitoringEnabled: 1 }, runBindingScopedUpload: fn => fn(), normalizeUploadErrorCode: e => e.message, logCloudFailureIncidentBestEffort: () => { } });
    vm.runInContext('let deviceAccountPreparationTail=Promise.resolve()', ctx);
    for (const fn of ['sumObjectSeconds', 'sumStatsDomainsSeconds', 'sumTargetPayloadSeconds', 'sumSegmentSeconds', 'buildVerifiedDeviceAccountRepair', 'buildUsageDateUploadPackage', 'prepareDeviceAccountWithRepairGuard', 'uploadDeviceAccountV2ForBinding', 'uploadDeviceAccountV2Shadow', 'uploadCurrentWeekDeviceAccountsV2', 'retryPendingDeviceAccountsV2Shadow']) {
        const m = source.match(new RegExp('^(?:export )?(?:async )?function ' + fn + '\\([^]*?^}', 'm'));
        assert.ok(m, fn);
        vm.runInContext(m[0].replace(/^export /, ''), ctx);
    }
    return ctx;
}
// 合成 443 条原段和 21 条后到记录，其中 18 条 ACTIVE、3 条媒体。首条跨 r80 截止，末条 8 秒。
let n = 0;
function samples(h, offset, duration, bucket, count = 1) {
    let rows = [];
    for (let i = 0; i < count; i++) {
        const durationSeconds = Math.floor(duration * (i + 1) / count) - Math.floor(duration * i / count);
        const startMs = start + h * 3600000 + offset * 1000;
        offset += durationSeconds;
        const row = u.buildUsageSegment({ id: 'seg-20261215-' + (++n).toString(16).padStart(16, '0'), profileId: 'profile', deviceId: 'device', date, timezone: 'Asia/Shanghai', dayStartMs: start, dayEndMs: start + 86399999, startMs, endMs: startMs + durationSeconds * 1000, durationSeconds, domain: bucket + '.test', channel: 'active', mode: bucket, managedTargetId: 'host:' + bucket + '.test', managedTargetType: 'domain', managedTargetValue: bucket + '.test', targetClassificationAtTime: bucket === 'rest' ? 'restricted' : bucket, quotaBucketAtTime: bucket, sourceState: 'ACTIVE', settlementReason: 'checkpoint' });
        row.createdAt = row.updatedAt = row.endMs;
        rows.push(row);
    }
    return rows;
}
const before = [...samples(8, 0, 3600, 'study', 80), ...samples(9, 0, 2946, 'study', 65), ...samples(10, 0, 903, 'composite', 20), ...[11, 12, 13].flatMap(h => samples(h, 0, 3600, 'rest', 80)), ...samples(14, 0, 1698, 'rest', 36), ...samples(23, 1266, 7, 'study'), ...samples(23, 1273, 13, 'rest')];
const more = [...samples(23, 1286, 180, 'rest'), ...samples(23, 1466, 1588, 'rest', 16), ...samples(23, 1500, 24, 'rest', 3).map((x, i) => ({ ...x, channel: i === 2 ? 'pip' : 'backgroundMedia', sourceState: i === 2 ? 'PIP_ACTIVE' : 'BACKGROUND_ACTIVE' })), ...samples(23, 3160, 8, 'rest')];
const all = [...before, ...more];
assert.equal(before.length, 443);
assert.equal(all.length, 464);
assert.ok(more[0].startMs < cut && more[0].endMs > cut);
async function seed(rows) {
    await u.appendUsageSegments(rows);
    await u.rebuildDailyUsageStats(date);
    await u.rebuildHourlyUsageStats(date);
    assert.equal((await u.getUsageSegmentsByDate(date)).length, rows.length);
    for (const key of ['hourly_stats_sync_outbox_v1', 'hourly_target_stats_sync_outbox_v1'])
        store[key] = { dirtyHourKeys: [hour] };
    for (const h of Object.values(store.hourly_usage_stats_v1))
        h.uploadedAt = now;
}
async function raw(rows) {
    const pkg = await u.buildUsageSegmentsUploadPayload(rows.map(r => r.id));
    for (let i = 0; i < pkg.segments.length; i += 90) {
        const segments = pkg.segments.slice(i, i + 90);
        const res = await wire('POST', '/device/usage-segments/v1', { batchId: 'test-' + i, segments });
        assert.equal(res.accepted.length, segments.length, JSON.stringify(res.rejected));
        assert.equal(await u.markUsageSegmentsUploadedByContentHash(res.accepted), segments.length);
    }
}
try {
    Date.now = () => now;
    globalThis.chrome = { storage: { local: storage } };
    for (const mode of ['repair', 'natural', 'inflight'])
        await runLocal(mode);
}
finally {
    Date.now = realNow;
    if (originalChrome === undefined)
        delete globalThis.chrome;
    else
        globalThis.chrome = originalChrome;
}
