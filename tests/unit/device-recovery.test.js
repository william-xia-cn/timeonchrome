// device-recovery.test.js
// Run with: node tests/unit/device-recovery.test.js

'use strict';

const fs = require('fs');
const path = require('path');

let passed = 0;
let failed = 0;

function expectTrue(desc, cond) {
  if (cond) passed++;
  else {
    failed++;
    console.error(`  ✗ ${desc}`);
  }
}

function read(rel) {
  return fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');
}

// 直接渲染管理页的本机状态卡，只提供读接口，不接触浏览器档案。
async function renderStatus(storage) {
  const source = read('extension/admin/admin.js').replace(/\r\n/g, '\n');
  const keys = source.match(/const CLOUD_KEYS = \{[\s\S]*?\n\};/)[0];
  const render = source.slice(source.indexOf('async function renderSyncStatus()'), source.indexOf('async function forceSync()'));
  const container = { querySelector: () => null };
  await require('node:vm').runInNewContext(keys + '\n' + render + '\nrenderSyncStatus()', {
    chrome: { storage: { local: { get: (names, cb) => cb(Object.fromEntries(names.map(k => [k, storage[k]]))) } } },
    document: { getElementById: () => container },
    currentEmail: '', isChildView: false, syncFeedbackState: { phase: 'idle' },
    escHtml: String, resolveActivationState: async () => ({ activated: true, activationMode: 'user_consent' }),
  });
  return container.innerHTML;
}

async function checkLocalRecovery() {
  const binding = {cloud_profile_id: 'p', cloud_device_id: 'a', cloud_device_token: 'test-only'};
  const receipt = {status:'recovered',lastRecoveredAt:100};
  const error = {hasDeviceToken:true, profileId:'p', deviceId:'a', lastFailureAt:300,
    lastSuccessAt:200, lastError:{status:401,endpoint:'/device/heartbeat'}};
  const view = (patch = {}, connection = {}, recovery = receipt) => renderStatus({
    ...binding, cloud_device_recovery_state_v1: recovery, cloud_connection_state_v1:connection, ...patch
  });
  const missing = await view({cloud_device_token:null, cloud_device_recovery_request_id:'pending'}, {
    lastEndpoint:'/device/recover/status?requestId=r&pollToken=private-marker',
    lastError:{message:'GET /device/recover/status?pollToken=private-marker'}
  }, {...receipt, lastError:'pollToken=private-marker'});
  expectTrue('receipt alone does not prove local recovery', missing.includes('恢复未完成') && !missing.includes('已恢复') && missing.includes('本机没有保存设备凭据'));
  expectTrue('retain login action and recovery history', missing.includes('cloud-login-btn') && missing.includes('最近恢复') && missing.includes('pending'));
  expectTrue('poll secrets are absent from endpoint and errors', !missing.includes('private-marker') && missing.includes('/device/recover/status'));
  expectTrue('missing profile is incomplete', (await view({cloud_profile_id:null})).includes('恢复未完成'));
  expectTrue('missing device is incomplete', (await view({cloud_device_id:null})).includes('恢复未完成'));
  const saved = await view();
  expectTrue('saved credentials only establish local state', saved.includes('本机已保存凭据') && !saved.includes('已恢复'));
  expectTrue('bound actions preserved', saved.includes('rebind-btn') && saved.includes('force-sync-btn'));
  const rejected = await view({}, error, {});
  expectTrue('ordinary binding with current 401 reports rejection', rejected.includes('最近一次设备验证失败') && !rejected.includes('✓ 已绑定'));
  expectTrue('recovered state cannot mask rejection', (await view({}, error)).includes('最近一次设备验证失败'));
  for (const [name, diff] of Object.entries({
    profile:{profileId:'other'}, device:{deviceId:'other'}, anonymous:{hasDeviceToken:false},
    stale:{lastFailureAt:90,lastSuccessAt:80}, newerSuccess:{lastSuccessAt:400},
    retry:{lastError:{status:503,endpoint:'/device/heartbeat'}},
    poll:{lastError:{status:401,endpoint:'/device/recover/status?requestId=x'}}
  })) expectTrue('no false device rejection: '+name, !(await view({}, {...error,...diff})).includes('验证失败'));
  expectTrue('standard binding remains normal', (await view({}, {}, {})).includes('绑定恢复：<strong>正常'));
  const scope = {source:'bound_windows_heartbeat', deviceId:'a', profileId:'p', recoveryRequestId:'req-test'};
  for (const [status,label] of Object.entries({
    heartbeat_unauthorized:'401', attempting:'正在申请恢复原设备', pending_cloud_confirmation:'等待家长确认',
    credential_claim_unconfirmed:'恢复未完成', credential_saved:'等待心跳验证', credential_auth_rejected:'新凭据验证失败',
    recovery_target_mismatch:'原设备不匹配', credential_save_failed:'凭据保存失败', ignored:'申请已忽略', expired:'申请已过期'
  })) {
    const html = await view({},error,{...scope,status});
    expectTrue('bound recovery '+status,html.includes(label) && !html.includes('✓ 已绑定') && !html.includes('恢复后心跳已通过'));
  }
  const verified = {...scope,status:'recovered',lastRecoveredAt:400};
  expectTrue('verified heartbeat', (await view({},error,verified)).includes('恢复后心跳已通过'));
  for (const patch of [{cloud_profile_id:'other'},{cloud_device_id:'other'},{cloud_device_token:null}]) {
    const html = await view(patch,{},verified);
    expectTrue('stale recovery hidden',!html.includes('req-test') && !html.includes('恢复后心跳已通过'));
  }
  expectTrue('unapproved request remains pending', (await view({cloud_device_token:null}, {}, {status:'pending_cloud_confirmation'})).includes('等待云端确认'));
  expectTrue('unsupported platform keeps previous route', (await view({cloud_device_token:null}, {}, {status:'UNSUPPORTED_PLATFORM'})).includes('需要重新绑定'));
}

async function run() {
  const manifest = JSON.parse(read('extension/manifest.json'));
  const cloudSync = read('extension/infra/cloud-sync.js');
  const bind = read('extension/bind.js');
  const admin = read('extension/admin/admin.js');
  const device = read('workers/src/routes/device.ts');
  const profiles = read('workers/src/routes/profiles.ts');
  const audit = read('workers/src/routes/deviceAccessAudit.ts');
  const migration = read('workers/migrations/018_device_identity_recovery.sql');
  const pages = read('pages/index.html');
  const privacy = read('extension/privacy.html');

  const permissions = manifest.permissions || [];
  expectTrue('manifest requests identity permissions for profile user info', permissions.includes('identity') && permissions.includes('identity.email'));
  expectTrue('manifest must not define OAuth client/scopes', !Object.prototype.hasOwnProperty.call(manifest, 'oauth2'));
  expectTrue('extension must not call getAuthToken', ![cloudSync, bind, admin].join('\n').includes('getAuthToken'));
  expectTrue('extension reads profile user info only', cloudSync.includes("getProfileUserInfo({ accountStatus: 'ANY' })") && bind.includes("getProfileUserInfo({ accountStatus: 'ANY' })") && admin.includes("getProfileUserInfo({ accountStatus: 'ANY' })"));

  expectTrue('migration adds hashed identity fields to devices', migration.includes('ADD COLUMN chrome_identity_hash') && migration.includes('ADD COLUMN identity_linked_at') && migration.includes('ADD COLUMN last_recovered_at') && migration.includes('ADD COLUMN recovery_status'));
  expectTrue('migration creates recovery request table', migration.includes('CREATE TABLE IF NOT EXISTS device_recovery_requests_v1') && migration.includes('poll_token_hash') && migration.includes('candidate_device_id'));
  expectTrue('migration stores no raw Chrome identity id/email', !migration.includes('chrome_identity_id') && !migration.includes('chrome_identity_email') && !migration.includes('raw_identity'));

  expectTrue('worker hashes chrome identity before storage', device.includes('function chromeIdentityHash') && device.includes('chrome-identity:') && device.includes('hmacHex'));
  expectTrue('worker exposes identity link endpoint', device.includes("path === '/device/identity-link'") && device.includes('IDENTITY_UNAVAILABLE') && device.includes('updateDeviceIdentityMetadata'));
  expectTrue('worker exposes recovery bootstrap/status endpoints', device.includes("path === '/device/recover/bootstrap'") && device.includes("path === '/device/recover/status'"));
  expectTrue('worker allows macOS and Windows recovery platforms', device.includes('function isSupportedRecoveryPlatform') && device.includes("platform === 'macos' || platform === 'windows'"));
  expectTrue('worker still rejects unsupported recovery platforms', device.includes('!isSupportedRecoveryPlatform(platform)') && device.includes('UNSUPPORTED_PLATFORM'));
  expectTrue('worker recovery candidates are platform-scoped', device.includes('AND d.platform = ?') && device.includes('chromeIdentityHash(env, chromeIdentityId)'));
  expectTrue('worker does not block unique candidates only because they are recently active', !device.includes('recentlyActive') && !device.includes('Candidate device is recently active'));
  expectTrue('worker marks matching pending recovery requests recovered after auto recovery', device.includes('markPendingRecoveryRequestsRecovered') && device.includes("status = 'recovered'") && device.includes("status = 'pending'") && device.includes('candidate_device_id = ?'));
  expectTrue('worker returns recovery states', device.includes("status: 'RECOVERED'") && device.includes('PENDING_CLOUD_CONFIRMATION') && device.includes('NO_CANDIDATE'));
  expectTrue('device config returns account and profile display metadata', device.includes('p.name AS profile_name') && device.includes('a.email AS account_email') && device.includes('profile_name:       row?.profile_name') && device.includes('account_email:      row?.account_email'));
  expectTrue('worker keeps unbound devices unrecoverable', device.includes("COALESCE(d.status, 'bound') = 'bound'") && device.includes('deviceUnboundResponse'));
  expectTrue('worker stores only poll token hash for pending requests', device.includes('pollTokenHash') && device.includes('poll_token_hash') && !device.includes('recoveryPollToken,'));
  expectTrue('worker records auto recovery as recovery history', device.includes('recordRecoveredDeviceRequest') && device.includes("status, result_device_id") && device.includes('Auto recovered unique device candidate'));
  expectTrue('worker retains recovery history with cleanup', device.includes('cleanupDeviceRecoveryRequests') && device.includes("status != 'pending'") && device.includes('LIMIT 100'));

  expectTrue('profiles route lists recovery requests', profiles.includes('/device-recovery-requests/v1') && profiles.includes('device_recovery_requests_v1 r') && profiles.includes('recoveryRequests'));
  expectTrue('profiles route supports approve/create_new/ignore', profiles.includes("action === 'approve'") && profiles.includes("action === 'create_new'") && profiles.includes("action === 'ignore'"));
  expectTrue('profiles route returns candidate and result device names', profiles.includes('candidate_device_name') && profiles.includes('result_device_name'));
  expectTrue('device audit classifies recovery endpoints', audit.includes("return 'identity_link'") && audit.includes("return 'device_recovery'"));

  expectTrue('cloud sync persists recovery binding on RECOVERED', cloudSync.includes('persistRecoveredBinding') && cloudSync.includes('/device/recover/bootstrap') && cloudSync.includes('/device/recover/status'));
  expectTrue('managed token adoption persists account and profile display metadata', cloudSync.includes('account_email: result?.account_email') && cloudSync.includes('updates[CLOUD_CONFIG.KEYS.ACCOUNT_EMAIL]') && cloudSync.includes('syncMetadata.cloud_profile_name'));
  expectTrue('cloud sync saves pending recovery state', cloudSync.includes('cloud_device_recovery_request_id') && cloudSync.includes('cloud_device_recovery_poll_token') && cloudSync.includes('pending_cloud_confirmation'));
  const pendingAt = cloudSync.indexOf('if (hasPendingRecoveryRequest)');
  const bootstrapAt = cloudSync.indexOf("'/device/recover/bootstrap'");
  const pendingBranch = cloudSync.slice(pendingAt, bootstrapAt);
  expectTrue('cloud sync polls pending recovery instead of bootstrapping a duplicate request', pendingAt >= 0 && bootstrapAt > pendingAt &&
    pendingBranch.includes('await pollPendingDeviceRecovery(') && pendingBranch.includes('return pending;'));
  expectTrue('cloud sync keeps pending recovery on poll failure', cloudSync.includes("pending: true, reason: 'recovery_poll_failed'") && cloudSync.includes('status: \'pending_cloud_confirmation\''));
  expectTrue('cloud sync clears terminal pending recovery requests with retry backoff', cloudSync.includes('isTerminalDeviceRecoveryStatus') && cloudSync.includes('clearPendingDeviceRecoveryState') && cloudSync.includes('RECOVERY_REQUEST_NOT_FOUND') && cloudSync.includes('lastAttemptAt: Date.now()'));
  expectTrue('cloud sync links identity after binding', cloudSync.includes('/device/identity-link') && cloudSync.includes('cloud_chrome_identity_status_v1'));
  expectTrue('cloud sync does not block existing token sync on identity unavailable', cloudSync.includes('if (!syncState.deviceToken) return') && cloudSync.includes('chrome_identity_unavailable'));
  expectTrue('cloud sync logs recovery lifecycle events', cloudSync.includes('device_recovery_attempt_started') && cloudSync.includes('device_recovery_bootstrap_result') && cloudSync.includes('device_recovery_poll_result') && cloudSync.includes('device_recovery_failed'));

  expectTrue('bind/admin include identity metadata in device bind', bind.includes('chromeIdentityId') && bind.includes('platform: getClientPlatform()') && admin.includes('chromeIdentityId') && admin.includes('platform: getClientPlatform()'));
  expectTrue('local admin displays Chrome identity and recovery status', admin.includes('Chrome 身份与绑定恢复') && admin.includes('cloud_chrome_identity_status_v1') && admin.includes('cloud_device_recovery_state_v1') && admin.includes('Device Token') && admin.includes('最近轮询') && admin.includes('恢复请求'));
  expectTrue('local admin recovery copy includes macOS and Windows', admin.includes('macOS / Windows') && !admin.includes('当前 Windows 终端暂不支持自动恢复'));
  expectTrue('cloud Pages display recovery requests and history', pages.includes('device-recovery-requests') && pages.includes('renderDeviceRecoveryRequests') && pages.includes('恢复到此设备') && pages.includes('作为新设备') && pages.includes('待处理恢复请求') && pages.includes('最近恢复历史'));
  expectTrue('privacy policy explains identity.email and no OAuth token use', privacy.includes('identity / identity.email') && privacy.includes('does not call <code>chrome.identity.getAuthToken()</code>') && privacy.includes('non-reversible hash') && privacy.includes('macOS or Windows'));

  await checkLocalRecovery();
  console.log(`\n[Device Recovery] ${passed}/${passed + failed} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed) process.exit(1);
}

if (require.main === module) run().catch(error => {console.error(error); process.exitCode = 1;});
module.exports = {renderStatus};
