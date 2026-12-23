// Run with: node tests/unit/profile-account-v2-worker-contract.test.js
'use strict';

const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..', '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

let passed = 0;
function check(label, condition) { if (!condition) throw new Error(label); passed++; }

(() => {
  const migrationE = read('workers', 'migrations', '024_profile_accounts_v2.sql');
  const migrationF = read('workers', 'migrations', '025_account_reconciliation_v2.sql');
  const migrationG = read('workers', 'migrations', '026_profile_account_snapshots_v2.sql');
  const migrationH = read('workers', 'migrations', '027_device_account_capabilities_v2.sql');
  check('E migration has separate device/day/week heads', ['device_account_heads_v2', 'profile_account_day_heads_v2', 'profile_account_week_heads_v2'].every((name) => migrationE.includes(name)));
  check('E migration does not alter V1 tables', !/(?:ALTER|DROP)\s+TABLE/i.test(migrationE));
  check('F migration separates results and incidents', migrationF.includes('device_account_reconciliations_v2') && migrationF.includes('device_account_reconciliation_incidents_v2'));
  check('G migration binds immutable pages to snapshots', migrationG.includes('profile_account_read_snapshots_v2') && migrationG.includes('profile_account_read_snapshot_pages_v2'));
  check('H migration records V2 capability without content', migrationH.includes('device_account_capabilities_v2') && migrationH.includes('extension_version') && !/\n\s*(domain|url|title)\s+TEXT/i.test(migrationH));

  const publisher = read('workers', 'src', 'services', 'profileAccountsV2.ts');
  check('publisher atomically batches device day and week heads', publisher.includes('await env.DB.batch([') && publisher.includes('device_account_heads_v2') && publisher.includes('profile_account_day_heads_v2') && publisher.includes('profile_account_week_heads_v2'));
  check('publisher reads committed immutable manifests', publisher.includes("manifest.status !== 'committed'"));
  // 只允许零快照防覆盖所需的存在性检查，不允许读出原段或从原段计算消费。
  const zeroGuard = [
    'function zeroPublicationConflict(profile:string,date:string,device:string) {',
    'return `EXISTS (SELECT 1 FROM usage_segments_v1',
    'WHERE profile_id=${profile} AND date=${date} AND device_id=${device})',
  ].join(' ');
  const onlyScopedExistence = source => {
    const sql = source.replace(/\s+/g, ' ');
    return sql.includes(zeroGuard) && !/usage_segments_v1/i.test(sql.replace(zeroGuard, ''));
  };
  check('publisher does not read raw usage facts', onlyScopedExistence(publisher));
  check('zero guard is scoped to the precheck and atomic publication',
    (publisher.match(/\bzeroPublicationConflict\s*\(/g) || []).length === 3
    && publisher.includes("zeroPublicationConflict('?1','?2','?3')")
    && publisher.includes("zeroPublicationConflict('?2','?3','?17')"));
  check('reject raw reads, incomplete scope and ledger writes',
    !onlyScopedExistence(publisher.replace('SELECT 1 FROM usage_segments_v1', 'SELECT * FROM usage_segments_v1'))
    && !onlyScopedExistence(publisher.replace(' AND device_id=${device}', ''))
    && !onlyScopedExistence(publisher + ' SELECT SUM(seconds) FROM usage_segments_v1')
    && !onlyScopedExistence(publisher + ' DELETE FROM usage_segments_v1'));

  const reconciliation = read('workers', 'src', 'services', 'accountReconciliationV2.ts');
  check('reconciliation reads fixed raw cutoff', reconciliation.includes('created_at <= ?') && reconciliation.includes('rawCutoff'));
  check('reconciliation statuses are explicit', ['pending_raw', 'insufficient_evidence', 'manual_review_required', 'matched', 'mismatch'].every((status) => reconciliation.includes(`'${status}'`)));
  check('reconciliation does not mutate source ledgers', !/UPDATE\s+(usage_segments_v1|device_account_manifests_v2|device_account_heads_v2|profile_account_)/i.test(reconciliation));

  const snapshot = read('workers', 'src', 'services', 'profileAccountSnapshotsV2.ts');
  check('snapshot pages are immutable and hashed', snapshot.includes('snapshot_hash') && snapshot.includes('page_hash'));
  const route = read('workers', 'src', 'routes', 'profileAccountsV2.ts');
  check('profile read route verifies parent ownership', route.includes('verifyAccountToken') && route.includes('account_id = ?'));
  const index = read('workers', 'src', 'index.ts');
  check('both device and parent V2 routes are registered', index.includes("path.startsWith('/device/accounts/v2/')") && index.includes('profileAccountsV2Router'));

  const pagesUi = read('pages', 'index.html');
  const quota = read('extension', 'product', 'quota.js');
  const cloudSync = read('extension', 'infra', 'cloud-sync.js');
  check('Pages and local quota now consume V2 accounts without cloud locks', pagesUi.includes('/accounts/v2/snapshot') && quota.includes('readQuotaReadModelV2') && quota.includes('async function evaluateQuotaStateV2') && quota.includes('cloudState: null'));
  check('V2 sync removes the legacy cloud quota fact instead of fetching a lock', cloudSync.includes('if (usesQuotaAccountingV2(currentConfig))') && cloudSync.includes('chrome.storage.local.remove(CLOUD_QUOTA_STATE_FACT_KEY)'));
  check('current-week uploads use the isolated V2 stage runner', cloudSync.includes("await runV2Stage('deviceAccountV2CurrentWeek', () => uploadCurrentWeekDeviceAccountsV2({ enabled }))")
    && cloudSync.includes('try { part = await task(); }') && cloudSync.includes('result[stage] = part;'));
  const publicSyncEntry = cloudSync.slice(cloudSync.indexOf('export async function syncUsageStatsByDateWatermarkV1('),
    cloudSync.indexOf('async function syncUsageStatsForBinding('));
  check('public sync retains the binding isolation wrapper and delegates the current upload/snapshot flow',
    publicSyncEntry.includes('return runBindingScopedUpload(() => syncUsageStatsForBinding(options));'));
  const syncEntry = cloudSync.slice(cloudSync.indexOf('async function syncUsageStatsForBinding('),
    cloudSync.indexOf('async function syncUsageUploadsByDateWatermarkV1('));
  const snapshotRead = 'const snapshot = await syncProfileAccountV2ShadowSnapshot({ enabled });';
  const beforeSnapshot = syncEntry.slice(0, syncEntry.indexOf(snapshotRead));
  const guardedUpload = /\btry\s*\{\s*result\s*=\s*await\s+runExclusiveSegmentUpload\(\s*'usage',\s*\(\)\s*=>\s*syncUsageUploadsByDateWatermarkV1\(\{ enabled \}\),\s*makeUsageDateSyncResult\s*\);\s*\}\s*catch\s*\(error\)\s*\{/;
  const uploadMatch = guardedUpload.exec(beforeSnapshot);
  check('confirmed snapshot reading remains independent of upload failure',
    syncEntry.includes(snapshotRead)
    && uploadMatch
    && /\r?\n  \}[ \t]*\r?\n(?:[ \t]*\/\/[^\r\n]*\r?\n)*\s*$/.test(
      beforeSnapshot.slice(uploadMatch.index + uploadMatch[0].length))
    && !/\breturn\b|\bif\s*\(/.test(beforeSnapshot));
  const stats = read('workers', 'src', 'routes', 'stats.ts');
  check('V1 stats route remains isolated from V2 profile heads', !stats.includes('profile_account_day_heads_v2') && !stats.includes('device_account_heads_v2'));

  console.log(`[Profile Account V2 Worker Contract] ${passed}/${passed} passed`);
})();
