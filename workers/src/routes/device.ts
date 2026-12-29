import {webOffer,webAck,webPending} from '../services/effectiveGate';
// Device 路由 - 设备绑定、配置拉取
import {effectiveIntervalPage,effectiveStatsRows,projectWeb,webResponse} from '../services/effectiveWebUsage';
import { json, Env, verifyAccountToken } from '../db/middleware';
import { applySystemAccessDefaultsToProfileConfig, composeDeviceConfigVersion, getSystemAccessConfigRecord } from '../config/system-access-config';
import { applyCorrectionsToV1StatsRows, compactUsageAccountingCorrectionDeltas, getBeijingWeekForTimestamp, listDeviceCorrectionEvidencePage, listDeviceIntervalEvidencePage, listUsageAccountingCorrections } from '../services/usageAccountingCorrections';
import { buildEffectiveTimeQuota, getEffectiveQuotaForDate } from '../../../extension/core/quota-config.js';
import { deviceUnboundResponse, verifyDeviceToken, verifyDeviceTokenFromRequest } from './deviceIdentity';
import { sourceStatisticsRequestId } from './deviceAccessAudit';
import { readSharedAccessPolicyV2ForChild } from './profiles';
import { readSharedWebJson } from '../services/sharedWebContributions';
import { issueSharedWebSourceBindingV2, readApplicationSourceForDevice, type SharedWebSourceBindingDiagnostic } from '../services/sharedWebSourceBinding';
import { createSharedAccessPolicyIdentityV2 } from '@timeonchrome/app-runtime-contracts/shared-access';
import {validateQuotaBucketsQuery,validateQuotaBucketsSnapshot,readQuotaBucketsCloudRequest,readQuotaBucketsCloudResponse} from '@timeonchrome/app-runtime-contracts/source-statistics';
import {readWebQuotaBuckets,readSourceStatisticsResponse} from '../services/sourceStatistics';
import { hmacHex, isOpenWindowsRecovery, readWindowsRecovery, readWindowsRecoveryTarget, recoveryTargetStamp, signWindowsRecovery, WINDOWS_RECOVERY_TTL_MS } from './deviceRecoveryPolicy';

const sourceStatisticsLogCodes=new Set([
  'SOURCE_STATISTICS_INVALID','SOURCE_STATISTICS_UNAVAILABLE','SOURCE_STATISTICS_CONTEXT_CHANGED','SOURCE_STATISTICS_RESPONSE_LIMIT',
  'CHILD_NOT_FOUND','APPLICATION_SOURCE_UNAVAILABLE','APPLICATION_DATABASE_MEMORY_LIMIT','APPLICATION_SCHEMA_UNAVAILABLE',
  'APPLICATION_SCOPE_UNAVAILABLE','APPLICATION_STATISTICS_SOURCE_UNAVAILABLE','APPLICATION_STATISTICS_SOURCE_LIMIT',
  'APPLICATION_STATISTICS_ROW_LIMIT','APPLICATION_STATISTICS_DURATION_OVERFLOW','APPLICATION_ACCOUNT_CHILD_SCOPE_MISMATCH',
  'APPLICATION_STATISTICS_INVALID_PUBLICATION','APPLICATION_STATISTICS_CHUNKS_MISSING','APPLICATION_STATISTICS_HASH_MISMATCH',
]);

type DeviceIdentityLinkBody = {
  chromeIdentityId?: string;
  platform?: string;
  browser?: string;
  extensionVersion?: string;
};

type DeviceRecoveryBootstrapBody = DeviceIdentityLinkBody & {
  deviceNameHint?: string;
  recoveryDeviceId?: string;
  recoveryProfileId?: string;
};

type RecoveryPollRow = {
  id: string;
  status: string;
  profile_id: string | null;
  candidate_device_id: string | null;
  result_device_id: string | null;
  result_profile_id: string | null;
  message: string | null;
  created_at: number;
  platform: string | null;
  browser: string | null;
  device_name_hint: string | null;
  chrome_identity_hash: string | null;
  device_profile_id: string | null;
  profile_name: string | null;
  device_status: string | null;
};

type ManagedRecoveryBootstrapBody = {
  tenantId?: string;
  devicePolicyId?: string;
  platform?: string;
  browser?: string;
  extensionVersion?: string;
  deviceNameHint?: string;
};

// 生成 64 字符随机 device_token
function generateDeviceToken(): string {
  const array = new Uint8Array(32);
  crypto.getRandomValues(array);
  return Array.from(array, b => b.toString(16).padStart(2, '0')).join('');
}

function normalizePlatform(value: unknown): string {
  const raw = String(value || '').trim().toLowerCase();
  if (/mac|darwin|os x/.test(raw)) return 'macos';
  if (/win/.test(raw)) return 'windows';
  if (/cros|chromeos/.test(raw)) return 'chromeos';
  if (/linux/.test(raw)) return 'linux';
  return raw || 'unknown';
}

function isSupportedRecoveryPlatform(platform: string): boolean {
  return platform === 'macos' || platform === 'windows';
}

function trimString(value: unknown, max = 128): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function normalizeManagedPolicyId(value: unknown, max = 128): string | null {
  const text = trimString(value, max);
  if (!text || !/^[A-Za-z0-9._:-]+$/.test(text)) return null;
  return text;
}

async function chromeIdentityHash(env: Env, value: unknown): Promise<string | null> {
  const id = trimString(value, 256);
  if (!id) return null;
  return hmacHex(env.DEVICE_TOKEN_SECRET || env.JWT_SECRET, `chrome-identity:${id}`);
}

async function pollTokenHash(env: Env, value: string): Promise<string> {
  return hmacHex(env.DEVICE_TOKEN_SECRET || env.JWT_SECRET, `device-recovery-poll:${value}`);
}

async function pollWindowsDeviceRecovery(env: Env, row: RecoveryPollRow, pollHash: string): Promise<Response> {
  const now = Date.now();
  const cutoff = now - WINDOWS_RECOVERY_TTL_MS;
  const recovery = await readWindowsRecovery(env, row.id, row.message);
  const expired = (code = 'RECOVERY_REQUEST_EXPIRED') => json({ success: false, status: 'expired', code });
  if (isOpenWindowsRecovery(row.status) && (!recovery || row.created_at <= cutoff)) return expired();
  if (row.status !== 'approved' && row.status !== 'approved_new') {
    return json({ success: false, status: row.status, message: recovery?.note || null });
  }
  const profileId = row.profile_id;
  const identityHash = row.chrome_identity_hash;
  if (!recovery || !profileId || !identityHash || profileId !== row.result_profile_id) return expired('RECOVERY_TARGET_CHANGED');

  const newToken = generateDeviceToken();
  let deviceId: string;
  let issueCredential: D1PreparedStatement;
  if (row.status === 'approved') {
    if (!row.result_device_id || (recovery.targetLocked && row.result_device_id !== row.candidate_device_id)) {
      return expired('RECOVERY_TARGET_CHANGED');
    }
    deviceId = row.result_device_id;
    const current = await readWindowsRecoveryTarget(env, deviceId, profileId, identityHash);
    if (!current) return expired('RECOVERY_TARGET_CHANGED');
    const currentStamp = await recoveryTargetStamp(env, deviceId, current.device_token);
    if (currentStamp !== recovery.targetStamp) return expired('RECOVERY_TARGET_CHANGED');
    issueCredential = env.DB.prepare(
      `UPDATE devices AS d
       SET device_token = ?, last_seen = ?, last_recovered_at = ?, recovery_status = 'cloud_approved_recovered'
       WHERE d.id = ? AND d.device_token = ? AND COALESCE(d.status, 'bound') = 'bound'
         AND EXISTS (
           SELECT 1 FROM device_recovery_requests_v1 r JOIN profiles p ON p.id = r.profile_id
           WHERE r.id = ? AND r.poll_token_hash = ? AND r.message = ? AND r.status = 'approved' AND r.created_at > ?
             AND r.result_device_id = d.id AND r.result_profile_id = r.profile_id AND r.profile_id = d.profile_id
             AND r.chrome_identity_hash = d.chrome_identity_hash AND r.platform = d.platform
         )`
    ).bind(newToken, now, now, deviceId, current.device_token, row.id, pollHash, row.message, cutoff);
  } else {
    if (recovery.targetLocked) return expired('RECOVERY_TARGET_CHANGED');
    deviceId = crypto.randomUUID();
    const deviceName = (row.device_name_hint || 'Recovered Chrome Extension').slice(0, 64);
    issueCredential = env.DB.prepare(
      `INSERT INTO devices (
         id, profile_id, device_token, device_name, last_seen, created_at,
         platform, browser, chrome_identity_hash, identity_linked_at, last_recovered_at, recovery_status
       )
       SELECT ?, r.profile_id, ?, ?, ?, ?, r.platform, r.browser, r.chrome_identity_hash, ?, ?, 'cloud_approved_new'
       FROM device_recovery_requests_v1 r JOIN profiles p ON p.id = r.profile_id
       WHERE r.id = ? AND r.poll_token_hash = ? AND r.message = ? AND r.status = 'approved_new' AND r.created_at > ?
         AND r.result_profile_id = r.profile_id`
    ).bind(deviceId, newToken, deviceName, now, now, now, now, row.id, pollHash, row.message, cutoff);
  }

  // D1 batch keeps the credential mutation and receipt consumption in one transaction.
  const [issued] = await env.DB.batch([
    issueCredential,
    env.DB.prepare(
      `UPDATE device_recovery_requests_v1 AS r SET status = 'recovered', result_device_id = ?, updated_at = ?
       WHERE r.id = ? AND r.poll_token_hash = ? AND r.status = ? AND r.message = ?
         AND EXISTS (SELECT 1 FROM devices d WHERE d.id = ? AND d.device_token = ? AND d.profile_id = r.profile_id)`
    ).bind(deviceId, now, row.id, pollHash, row.status, row.message, deviceId, newToken),
  ]);
  if (issued.meta.changes !== 1) {
    const latest = await env.DB.prepare('SELECT status FROM device_recovery_requests_v1 WHERE id = ? AND poll_token_hash = ?')
      .bind(row.id, pollHash).first<{ status: string }>();
    if (latest?.status === 'recovered') return json({ success: false, status: 'recovered', message: recovery.note });
    return expired('RECOVERY_TARGET_CHANGED');
  }
  return json({ success: true, status: 'RECOVERED', device_token: newToken, device_id: deviceId, profile_id: profileId, profile_name: row.profile_name });
}

async function updateDeviceIdentityMetadata(
  env: Env,
  deviceId: string,
  patch: { chromeIdentityHash?: string | null; platform?: string; browser?: string | null; extensionVersion?: string | null }
): Promise<void> {
  const identityHash = patch.chromeIdentityHash || null;
  const platform = patch.platform ? normalizePlatform(patch.platform) : null;
  const browser = patch.browser ? trimString(patch.browser, 64) : null;
  if (!identityHash && !platform && !browser) return;
  const now = Date.now();
  await env.DB.prepare(
    `UPDATE devices
     SET chrome_identity_hash = COALESCE(?, chrome_identity_hash),
         identity_linked_at = CASE WHEN ? IS NOT NULL THEN ? ELSE identity_linked_at END,
         platform = COALESCE(?, platform),
         browser = COALESCE(?, browser),
         recovery_status = ?
     WHERE id = ?`
  ).bind(
    identityHash,
    identityHash,
    now,
    platform,
    browser,
    'identity_linked',
    deviceId
  ).run();
}

async function cleanupDeviceRecoveryRequests(env: Env, profileId: string | null, now: number): Promise<void> {
  if (!profileId) return;
  const cutoff = now - 30 * 24 * 60 * 60 * 1000;
  await env.DB.prepare(
    `DELETE FROM device_recovery_requests_v1
     WHERE profile_id = ? AND status != 'pending' AND updated_at < ?`
  ).bind(profileId, cutoff).run().catch(() => {});
  await env.DB.prepare(
    `DELETE FROM device_recovery_requests_v1
     WHERE profile_id = ? AND status != 'pending' AND id NOT IN (
       SELECT id FROM device_recovery_requests_v1
       WHERE profile_id = ? AND status != 'pending'
       ORDER BY updated_at DESC
       LIMIT 100
     )`
  ).bind(profileId, profileId).run().catch(() => {});
}

async function recordRecoveredDeviceRequest(
  env: Env,
  input: {
    profileId: string;
    identityHash: string;
    platform: string;
    browser?: string | null;
    extensionVersion?: string | null;
    deviceNameHint?: string | null;
    deviceId: string;
    message: string;
    now: number;
  }
): Promise<void> {
  const pollHash = await pollTokenHash(env, generateDeviceToken());
  await env.DB.prepare(
    `INSERT INTO device_recovery_requests_v1 (
      id, profile_id, chrome_identity_hash, platform, browser, extension_version, device_name_hint,
      candidate_device_id, candidate_count, poll_token_hash, status, result_device_id,
      result_profile_id, message, created_at, updated_at, decided_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'recovered', ?, ?, ?, ?, ?, ?)`
  ).bind(
    crypto.randomUUID(),
    input.profileId,
    input.identityHash,
    input.platform,
    trimString(input.browser, 64),
    trimString(input.extensionVersion, 32),
    trimString(input.deviceNameHint, 128),
    input.deviceId,
    pollHash,
    input.deviceId,
    input.profileId,
    input.message,
    input.now,
    input.now,
    input.now
  ).run();
  await cleanupDeviceRecoveryRequests(env, input.profileId, input.now);
}

async function recordManagedRecoveredDeviceRequest(
  env: Env,
  input: {
    profileId: string;
    platform: string;
    browser?: string | null;
    extensionVersion?: string | null;
    deviceNameHint?: string | null;
    deviceId: string;
    message: string;
    now: number;
  }
): Promise<void> {
  const pollHash = await pollTokenHash(env, generateDeviceToken());
  await env.DB.prepare(
    `INSERT INTO device_recovery_requests_v1 (
      id, profile_id, chrome_identity_hash, platform, browser, extension_version, device_name_hint,
      candidate_device_id, candidate_count, poll_token_hash, status, result_device_id,
      result_profile_id, message, created_at, updated_at, decided_at
    ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 1, ?, 'recovered', ?, ?, ?, ?, ?, ?)`
  ).bind(
    crypto.randomUUID(),
    input.profileId,
    input.platform,
    trimString(input.browser, 64),
    trimString(input.extensionVersion, 32),
    trimString(input.deviceNameHint, 128),
    input.deviceId,
    pollHash,
    input.deviceId,
    input.profileId,
    input.message,
    input.now,
    input.now,
    input.now
  ).run();
  await cleanupDeviceRecoveryRequests(env, input.profileId, input.now);
}
async function markPendingRecoveryRequestsRecovered(
  env: Env,
  input: {
    profileId: string;
    identityHash: string;
    platform: string;
    deviceId: string;
    now: number;
  }
): Promise<void> {
  await env.DB.prepare(
    `UPDATE device_recovery_requests_v1
     SET status = 'recovered',
         result_device_id = ?,
         result_profile_id = ?,
         updated_at = ?,
         decided_at = COALESCE(decided_at, ?)
     WHERE profile_id = ?
       AND chrome_identity_hash = ?
       AND platform = ?
       AND candidate_device_id = ?
       AND status = 'pending'`
  ).bind(
    input.deviceId,
    input.profileId,
    input.now,
    input.now,
    input.profileId,
    input.identityHash,
    input.platform,
    input.deviceId
  ).run();
}

export const deviceRouter = {
  async handle(request: Request, env: Env): Promise<Response> {
    const url  = new URL(request.url);
    const path = url.pathname;

    if(path==='/device/source-statistics'){
      if(request.method!=='POST')return json({code:'METHOD_NOT_ALLOWED'},405);
      const identity=await verifyDeviceTokenFromRequest(request,env);
      if(!identity)return json({code:'UNAUTHORIZED'},401);
      if(identity.unbound)return deviceUnboundResponse(identity.deviceId);
      const requestId=sourceStatisticsRequestId(request),started=performance.now();
      let stage='request',source:'application'|'web'|null=null,hasProof=false;
      const observe=(phase:string,status:number,code:string,from=started)=>{
        if(requestId){
          try {console.info({event:'source_statistics_guardian',requestId,stage:phase,source,hasProof,
            httpStatus:status,code,durationMs:Math.round(performance.now()-from)});}
          catch { /* 诊断异常不影响接口结果。 */ }
        }
      };
      const reject=(code:string,status:number)=>{
        observe(stage,status,sourceStatisticsLogCodes.has(code)?code:'SOURCE_STATISTICS_UNAVAILABLE');
        return json({code},status);
      };
      try{
        const reader=request.body?.getReader();if(!reader)return reject('SOURCE_STATISTICS_INVALID',400);
        const chunks:Uint8Array[]=[];let size=0;while(true){const c=await reader.read();if(c.done)break;size+=c.value.byteLength;
          if(size>2048){await reader.cancel();return reject('SOURCE_STATISTICS_INVALID',400);}chunks.push(c.value);}
        const bytes=new Uint8Array(size);let offset=0;for(const c of chunks){bytes.set(c,offset);offset+=c.byteLength;}
        const body=JSON.parse(new TextDecoder().decode(bytes));
        const transport=readQuotaBucketsCloudRequest(body);
        const query=transport.query;
        source=query.source;hasProof=transport.sourceProof!=null;
        if(query.source==='application'&&query.scope!=='all')return reject('SOURCE_STATISTICS_INVALID',400);
        stage='authorization';
        const owner=await env.DB.prepare('SELECT account_id FROM profiles WHERE id=?').bind(identity.profileId).first<{account_id:string}>();
        if(!owner)return reject('CHILD_NOT_FOUND',404);
        if(await webPending(env,identity.profileId))return reject('SOURCE_STATISTICS_UNAVAILABLE',409);
        const binding=env as import('../services/computerUsage').ComputerUsageEnv;
        let applicationScope:Awaited<ReturnType<typeof readApplicationSourceForDevice>>=null;
        if(transport.includeSources&&identity.deviceId&&hasProof){
          const proofStarted=performance.now(),cancel=new AbortController();
          const signal=AbortSignal.any([cancel.signal,request.signal]);
          let timer:ReturnType<typeof setTimeout>|undefined;
          const limit=new Promise<null>(resolve=>{timer=setTimeout(()=>{cancel.abort();resolve(null);},500);});
          try {
            const verify=readApplicationSourceForDevice(env,{accountId:owner.account_id,childId:identity.profileId,deviceId:identity.deviceId,
              deviceToken:request.headers.get('Authorization')!.slice(7)},transport.sourceProof,Date.now(),signal);
            applicationScope=await Promise.race([limit,verify.catch(()=>null)]);
          }finally {clearTimeout(timer);}
          observe('proof',200,applicationScope?'OK':cancel.signal.aborted?'OPTIONAL_TIMEOUT':'OPTIONAL_PROOF_UNAVAILABLE',proofStarted);
        }
        stage='aggregate';
        const aggregateStarted=performance.now();
        const value=query.source==='web'?await readWebQuotaBuckets(env,identity.profileId,query,identity.deviceId)
          :binding.RUNTIME_COMPUTER_USAGE?.fetch?await readSourceStatisticsResponse(await binding.RUNTIME_COMPUTER_USAGE.fetch(new Request(
            'https://runtime-capability/getApplicationSourceStatistics',{method:'POST',headers:{'content-type':'application/json',
              ...(requestId?{'X-TimeOnChrome-Request-Id':requestId}:{})},body:JSON.stringify({accountId:owner.account_id,childId:identity.profileId,query,
              ...(transport?.includeSources?{includeSources:true,...(applicationScope?{applicationScope}:{})}:{})})})))
          :null;
        if(!value)throw new Error('SOURCE_STATISTICS_UNAVAILABLE');
        observe(stage,200,'OK',aggregateStarted);
        stage='response';
        const current=await verifyDeviceTokenFromRequest(request,env);
        if(!current||current.unbound||current.profileId!==identity.profileId||current.deviceId!==identity.deviceId)return reject('SOURCE_STATISTICS_CONTEXT_CHANGED',409);
        const expected={source:query.source,childId:identity.profileId,fromDate:query.fromDate,toDate:query.toDate};
        const response=json(transport.includeSources?readQuotaBucketsCloudResponse(value,expected):validateQuotaBucketsSnapshot(value,expected));
        observe(stage,response.status,'OK');
        return response;
      }catch(error){
        const failure=error as {code?:unknown;status?:number;message?:string};
        const candidate=failure?.code??failure?.message;
        const code=typeof candidate==='string'&&/^(APPLICATION_[A-Z0-9_]{1,80}|SOURCE_STATISTICS_[A-Z0-9_]{1,70}|CHILD_NOT_FOUND)$/.test(candidate)
          ?candidate:'SOURCE_STATISTICS_UNAVAILABLE';
        return reject(code,code==='SOURCE_STATISTICS_INVALID'?400:[400,404,409,413,429,503].includes(failure?.status??0)?failure.status:503);
      }
    }

    // POST /device/bind - 绑定设备（需要 account_token）
    if (request.method === 'POST' && path === '/device/bind') {
      try {
        const accountId = await verifyAccountToken(request, env.JWT_SECRET);
        if (!accountId) return json({ error: 'Unauthorized' }, 401);

        const { profile_id, device_name, device_token: tokenFromBody, chromeIdentityId, platform, browser } =
          await request.json<{ profile_id: string; device_name?: string; device_token?: string; chromeIdentityId?: string; platform?: string; browser?: string }>();

        if (!profile_id) {
          return json({ error: 'profile_id required' }, 400);
        }

        // 验证 profile 属于该账户
        const profile = await env.DB.prepare(
          `SELECT id FROM profiles WHERE id = ? AND account_id = ?`
        ).bind(profile_id, accountId).first<{ id: string }>();

        if (!profile) {
          return json({ error: 'Profile not found' }, 404);
        }

        // 复用传入的 token，或生成新 token
        const deviceToken = tokenFromBody || generateDeviceToken();
        const isNew       = !tokenFromBody;

        let deviceId: string | null = null;
        if (isNew) {
          deviceId = crypto.randomUUID();
          const now      = Date.now();
          const devName  = (device_name || 'Chrome Extension').slice(0, 64);

          const identityHash = await chromeIdentityHash(env, chromeIdentityId);
          await env.DB.prepare(
            `INSERT INTO devices (id, profile_id, device_token, device_name, last_seen, created_at, platform, browser, chrome_identity_hash, identity_linked_at, recovery_status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            deviceId,
            profile_id,
            deviceToken,
            devName,
            now,
            now,
            platform ? normalizePlatform(platform) : null,
            trimString(browser, 64),
            identityHash,
            identityHash ? now : null,
            identityHash ? 'identity_linked' : null
          ).run();
        } else {
          const existing = await verifyDeviceToken(env, deviceToken);
          if (!existing || existing.profileId !== profile_id) {
            return json({ error: 'Device token not found', code: 'DEVICE_TOKEN_NOT_FOUND' }, 404);
          }
          if (existing.unbound) return deviceUnboundResponse(existing.deviceId);
          deviceId = existing.deviceId || null;
          const identityHash = await chromeIdentityHash(env, chromeIdentityId);
          if (deviceId && (identityHash || platform || browser)) {
            await updateDeviceIdentityMetadata(env, deviceId, {
              chromeIdentityHash: identityHash,
              platform,
              browser,
            }).catch(() => {});
          }
        }

        return json({ success: true, device_token: deviceToken, profile_id, device_id: deviceId });
      } catch (e: any) {
        return json({ error: 'Failed to bind device: ' + e.message }, 500);
      }
    }

    // POST /device/heartbeat
    if (request.method === 'POST' && path === '/device/heartbeat') {
      const deviceIdentity = await verifyDeviceTokenFromRequest(request, env, { updateLastSeen: true });
      if (!deviceIdentity) return json({ error: 'Invalid device token' }, 401);
      if (deviceIdentity.unbound) return deviceUnboundResponse(deviceIdentity.deviceId);
      return json({ ok: true, ts: Date.now() });
    }

    if(path==='/device/effective-usage-ack/v1' && request.method==='POST'){
      if(url.search)return json({code:'INVALID_SCOPE'},400);
      const identity=await verifyDeviceTokenFromRequest(request,env);
      if(!identity?.deviceId||identity.unbound)return json({code:'UNAUTHORIZED'},401);
      let body;try{body=await readSharedWebJson(request,1024);}catch{return json({code:'INVALID_RECEIPT'},400);}
      const current=await verifyDeviceTokenFromRequest(request,env);
      if(current?.profileId!==identity.profileId||current.deviceId!==identity.deviceId||current.unbound)return json({code:'SCOPE_CHANGED'},409);
      const receipt=await webAck(env,identity.profileId,identity.deviceId,body,Date.now());
      return receipt?json(receipt):json({code:'STALE_RECEIPT'},409);
    }
    if (path === '/device/effective-usage/v1' && request.method === 'GET') {
      const identity = await verifyDeviceTokenFromRequest(request, env);
      if (!identity) return json({ error: 'Invalid device token' }, 401);
      if (identity.unbound) return deviceUnboundResponse(identity.deviceId);
      if(!identity.deviceId)return json({error:'Device identity missing'},403);
      const {weekStart,weekEnd}=getBeijingWeekForTimestamp(Date.now());
      if (url.searchParams.get('weekStart')!==weekStart || [...url.searchParams].length!==1)
        return json({error:'INVALID_EFFECTIVE_WEEK'},400);
      const {profileId,deviceId}=identity;
      const result=await projectWeb(env,profileId,weekStart,weekEnd,deviceId);
      const owner=await verifyDeviceTokenFromRequest(request,env);
      if(!owner||owner.unbound||owner.profileId!==profileId||owner.deviceId!==deviceId)
        return json({error:'EFFECTIVE_SCOPE_CHANGED'},409);
      if(result.missing.length)return json({error:'WEB_EFFECTIVE_BASE_MISSING'},409);
      const response=json(webResponse(profileId,deviceId,weekStart,result));
      const offer=result.days.every(d=>d.complete)
        ?await webOffer(env,profileId,deviceId,weekStart,result.revision,request,Date.now()):'pending';
      response.headers.set('X-Effective-Offer',offer);
      response.headers.set('Access-Control-Expose-Headers','X-Effective-Offer');
      response.headers.set('cache-control','no-store');
      return response;
    }

    // GET /device/usage-accounting-corrections/v2
    if (request.method === 'GET' && path === '/device/usage-accounting-corrections/v2') {
      const identity = await verifyDeviceTokenFromRequest(request, env);
      if (!identity) return json({ error: 'Invalid device token' }, 401);
      if (identity.unbound) return deviceUnboundResponse(identity.deviceId);
      const rawOffset = url.searchParams.get('offset') ?? '0';
      const rawAnchor = url.searchParams.get('anchorAtMs');
      const now = Date.now();
      const offset = Number(rawOffset);
      const anchorAtMs = rawAnchor === null ? now : Number(rawAnchor);
      if (!/^\d+$/.test(rawOffset) || offset > 100000 || (rawAnchor !== null && !/^\d+$/.test(rawAnchor))
          || !Number.isSafeInteger(anchorAtMs) || anchorAtMs > now || anchorAtMs < 0) {
        return json({ error: 'Invalid correction evidence cursor' }, 400);
      }
      const { weekStart, weekEnd } = getBeijingWeekForTimestamp(now);
      const page = await listDeviceCorrectionEvidencePage(env, identity.profileId, identity.deviceId,
        weekStart, weekEnd, anchorAtMs, offset);
      return json({ schemaVersion: 2, weekStart, weekEnd, anchorAtMs, ...page });
    }

    // Privacy-minimal, device-only evidence; never relax parent ledger authorization.
    if (request.method === 'GET' && path === '/device/usage-interval-evidence/v3') {
      const identity = await verifyDeviceTokenFromRequest(request, env);
      if (!identity) return json({ error: 'Invalid device token' }, 401);
      if (identity.unbound) return deviceUnboundResponse(identity.deviceId);
      const now = Date.now();
      const { weekStart, weekEnd } = getBeijingWeekForTimestamp(now);
      const date = url.searchParams.get('date') || '';
      const rawOffset = url.searchParams.get('offset') ?? '0';
      const rawAnchor = url.searchParams.get('anchorAtMs');
      const offset = Number(rawOffset);
      const anchorAtMs = rawAnchor === null ? now : Number(rawAnchor);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < weekStart || date > weekEnd
        || !/^\d+$/.test(rawOffset) || !Number.isSafeInteger(offset) || offset > 10000
        || (rawAnchor !== null && !/^\d+$/.test(rawAnchor)) || !Number.isSafeInteger(anchorAtMs)
        || anchorAtMs > now || anchorAtMs < Date.parse(`${weekStart}T00:00:00+08:00`)) {
        return json({ error: 'INTERVAL_EVIDENCE_CURSOR' }, 400);
      }
      if(url.searchParams.has('effectiveRevision')){
        if(!identity.deviceId)return json({error:'Device identity missing'},403);
        const value=url.searchParams.get('effectiveRevision')!;
        const today=new Date(now+28800000).toISOString().slice(0,10);
        const allowed=['date','offset','anchorAtMs','effectiveRevision'];
        if(!/^(0|[1-9]\d*)$/.test(value)||!Number.isSafeInteger(Number(value))||date>=today||
          !Number.isFinite(Date.parse(date+'T00:00:00Z'))||new Date(date+'T00:00:00Z').toISOString().slice(0,10)!==date||
          [...url.searchParams.keys()].some(k=>!allowed.includes(k)||url.searchParams.getAll(k).length!==1))
          return json({error:'INTERVAL_EVIDENCE_CURSOR'},400);
        try{
          const page=await effectiveIntervalPage(env,identity.profileId,identity.deviceId,date,Number(value),anchorAtMs,offset);
          if(!page)return json({error:'WEB_EFFECTIVE_INCOMPLETE'},409);
          const current=await verifyDeviceTokenFromRequest(request,env);
          if(!current||current.unbound||current.profileId!==identity.profileId||current.deviceId!==identity.deviceId||
            getBeijingWeekForTimestamp(Date.now()).weekStart!==weekStart)
            return json({error:'EFFECTIVE_SCOPE_CHANGED'},409);
          const response=json({schemaVersion:3,date,weekStart,weekEnd,anchorAtMs,...page});
          response.headers.set('Cache-Control','no-store');
          return response;
        }catch(error){
          if(error instanceof Error&&error.message==='WEB_EFFECTIVE_SOURCE_CHANGED')
            return json({error:'WEB_EFFECTIVE_SOURCE_CHANGED'},409);
          return json({error:'INTERVAL_EVIDENCE_UNAVAILABLE'},503);
        }
      }
      try {
        const page = await listDeviceIntervalEvidencePage(env, identity.profileId, identity.deviceId,
          date, anchorAtMs, offset);
        const response = json({ schemaVersion: 3, date, weekStart, weekEnd, anchorAtMs, ...page });
        response.headers.set('Cache-Control', 'no-store');
        return response;
      } catch {
        return json({ error: 'INTERVAL_EVIDENCE_UNAVAILABLE' }, 503);
      }
    }

    if (path === '/device/shared-web-source-binding/v2') {
      const requestId = request.method === 'POST' ? request.headers.get('X-TimeOnChrome-Request-Id') : null;
      let diagnostic: SharedWebSourceBindingDiagnostic | undefined;
      const finish = (response: Response, code: string) => {
        if (diagnostic) {
          try {
            console.info({
              event: 'shared_web_source_binding_v2', requestId, ...diagnostic, httpStatus: response.status, code,
            });
          } catch { /* 日志异常不能改变证明交换的 HTTP 结果。 */ }
        }
        return response;
      };
      const reject = (code: string, status: number) => finish(json({code},status),code);
      try {
        const identity = await verifyDeviceTokenFromRequest(request,env);
        if (!identity) return json({code:'INVALID_DEVICE_TOKEN'},401);
        if (identity.unbound) return deviceUnboundResponse(identity.deviceId);
        if (!identity.deviceId) return json({code:'SHARED_SOURCE_BINDING_UNAVAILABLE'},403);
        if (requestId && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestId))
          diagnostic = { stage: 'request' };
        if (env.SHARED_WEB_CONTRIBUTIONS_ENABLED !== 'true') return reject('SHARED_WEB_SYNC_UNAVAILABLE',503);
        if (request.method !== 'POST') return json({code:'METHOD_NOT_ALLOWED'},405);
        if ([...url.searchParams].length) return reject('INVALID_WEB_SOURCE_SCOPE',400);
        if (diagnostic) diagnostic.stage = 'profile_check';
        const owner = await env.DB.prepare('SELECT account_id FROM profiles WHERE id = ?')
          .bind(identity.profileId).first<{account_id:string}>();
        if (!owner) return reject('CHILD_NOT_FOUND',404);
        const scope = {accountId:owner.account_id,childId:identity.profileId,deviceId:identity.deviceId,
          deviceToken:request.headers.get('Authorization')!.slice(7)};
        const readPolicy=readSharedAccessPolicyV2ForChild;
        if (diagnostic) diagnostic.stage = 'policy_check';
        const policy = await readPolicy(env.DB,scope.accountId,scope.childId,env.SHARED_ACCESS_EXECUTION_ENABLED === 'true');
        if (!policy) return reject('CHILD_NOT_FOUND',404);
        const capturedPolicyIdentity=await createSharedAccessPolicyIdentityV2(policy);
        if (diagnostic) diagnostic.stage = 'scope_proof';
        const body=await readSharedWebJson(request,2048);
        if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==1||!Object.hasOwn(body,'scopeProof'))
          return reject('INVALID_WEB_SOURCE_SCOPE',400);
        const result=await issueSharedWebSourceBindingV2(env,scope,(body as {scopeProof:unknown}).scopeProof,undefined,diagnostic);
        if (diagnostic) diagnostic.stage = 'device_recheck';
        const current = await verifyDeviceTokenFromRequest(request,env);
        if (!current || current.unbound || current.profileId !== identity.profileId || current.deviceId !== identity.deviceId)
          return reject('SHARED_ACCESS_BINDING_CHANGED',409);
        if (diagnostic) diagnostic.stage = 'policy_recheck';
        const currentPolicy=await readPolicy(env.DB,scope.accountId,scope.childId,env.SHARED_ACCESS_EXECUTION_ENABLED === 'true');
        if(!currentPolicy||JSON.stringify(await createSharedAccessPolicyIdentityV2(currentPolicy))!==JSON.stringify(capturedPolicyIdentity))
          return reject('SHARED_ACCESS_POLICY_CHANGED',409);
        const response = json(result); response.headers.set('Cache-Control','no-store');
        if (diagnostic) diagnostic.stage = 'complete';
        return finish(response,'OK');
      } catch (error) {
        const code = error instanceof Error ? error.message : '';
        const invalid = /^(INVALID_WEB_SOURCE_(SCOPE|PROOF|BINDING|KEY)|INVALID_WEB_CONTRIBUTION(_DATE)?)$/.test(code);
        const conflict = /^(WEB_SOURCE_(SCOPE_MISMATCH|PROOF_EXPIRED)|SHARED_ACCESS_(POLICY_CHANGED|BINDING_CHANGED|ASSIGNMENT_UNAVAILABLE))$/.test(code);
        const signature=code==='WEB_SOURCE_PROOF_SIGNATURE_INVALID';
        const unavailable=code==='SOURCE_SCOPE_LIMIT'||code==='WEB_SOURCE_BINDING_UNAVAILABLE';
        return reject(invalid || conflict || signature || unavailable || code === 'WEB_CONTRIBUTION_BODY_TOO_LARGE' ? code : 'SHARED_WEB_SYNC_UNAVAILABLE',
          invalid ? 400 : signature ? 403 : conflict ? 409 : code === 'WEB_CONTRIBUTION_BODY_TOO_LARGE' ? 413 : 503);
      }
    }

    // Read only the authenticated device's Child policy, never a caller-selected scope.
    if (request.method === 'GET' && path === '/device/shared-access/v2') {
      try {
        const identity = await verifyDeviceTokenFromRequest(request, env);
        if (!identity) return json({ code: 'INVALID_DEVICE_TOKEN' }, 401);
        if (identity.unbound) return deviceUnboundResponse(identity.deviceId);
        if ([...url.searchParams].length) return json({ code: 'INVALID_SHARED_ACCESS_QUERY' }, 400);
        const owner = await env.DB.prepare('SELECT account_id FROM profiles WHERE id = ?')
          .bind(identity.profileId).first<{ account_id: string }>();
        if (!owner) return json({ code: 'CHILD_NOT_FOUND' }, 404);
        const read = readSharedAccessPolicyV2ForChild;
        const policy = await read(env.DB, owner.account_id, identity.profileId, env.SHARED_ACCESS_EXECUTION_ENABLED === 'true');
        if (!policy) return json({ code: 'CHILD_NOT_FOUND' }, 404);
        return json({ schemaVersion: policy.schemaVersion, profileId: identity.profileId, policy }, 200);
      } catch {
        return json({ code: 'SHARED_ACCESS_POLICY_UNAVAILABLE' }, 503);
      }
    }

    // GET /device/config
    if (request.method === 'GET' && path === '/device/config') {
      try {
        const authHeader = request.headers.get('Authorization');
        const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
        const deviceIdentity = await verifyDeviceTokenFromRequest(request, env, { updateLastSeen: true });
        if (!deviceIdentity) return json({ error: 'Invalid device token' }, 401);
        if (deviceIdentity.unbound) return deviceUnboundResponse(deviceIdentity.deviceId);
        const profileId = deviceIdentity.profileId;

        const row = await env.DB.prepare(
          `SELECT p.config, p.version, p.name AS profile_name, a.email AS account_email
           FROM profiles p
           JOIN accounts a ON a.id = p.account_id
           WHERE p.id = ?`
        ).bind(profileId).first<{
          config: string;
          version: number;
          profile_name: string;
          account_email: string;
        }>();

        // Fetch monitoring_enabled (column added in migration 002; default 1 if not present)
        let monitoringEnabled = 1;
        try {
          const deviceRow = token ? await env.DB.prepare(
            `SELECT monitoring_enabled FROM devices WHERE device_token = ?`
          ).bind(token).first<{ monitoring_enabled: number }>() : null;
          monitoringEnabled = deviceRow?.monitoring_enabled ?? 1;
        } catch (_) { /* column not yet migrated */ }
        const systemAccessRecord = await getSystemAccessConfigRecord(env);
        const profileVersion = Number(row?.version || 0);
        const systemAccessVersion = Number(systemAccessRecord.version || 0);
        const configData = applySystemAccessDefaultsToProfileConfig(row?.config ? JSON.parse(row.config) : {}, systemAccessRecord.config);
        const correctionTo = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const correctionFrom = new Date(Date.parse(`${correctionTo}T00:00:00Z`) - 13 * 86400000).toISOString().slice(0, 10);
        const corrections = await listUsageAccountingCorrections(env, profileId, {
          from: correctionFrom,
          to: correctionTo,
          deviceId: deviceIdentity.deviceId,
        });
        const correctionsRevision = `${correctionFrom}:${correctionTo}:${corrections.length}:${corrections.reduce((latest, row) => Math.max(latest, row.createdAt), 0)}`;
        configData.usageAccountingCorrectionsV1 = compactUsageAccountingCorrectionDeltas(corrections);
        const effectiveTimeQuota = buildEffectiveTimeQuota(configData);
        configData.timeQuota = {
          ...(configData.timeQuota || {}),
          daily: effectiveTimeQuota.daily,
        };

        return json({
          data:               configData,
          version:            composeDeviceConfigVersion(profileVersion, systemAccessVersion),
          profile_version:    profileVersion,
          system_access_version: systemAccessVersion,
          usage_accounting_corrections_revision: correctionsRevision,
          config_revision:    `${profileVersion}:${systemAccessVersion}:${correctionsRevision}`,
          profile_id:         profileId,
          device_id:          deviceIdentity.deviceId,
          profile_name:       row?.profile_name || null,
          account_email:      row?.account_email || null,
          monitoring_enabled: monitoringEnabled,
        });
      } catch (e: any) {
        return json({
          error: 'Failed to read device config',
          code: 'DEVICE_CONFIG_READ_FAILED',
          message: e?.message || String(e),
        }, 500);
      }
    }

    // POST /device/identity-link - 绑定后补写弱 Chrome identity metadata
    if (request.method === 'POST' && path === '/device/identity-link') {
      const deviceIdentity = await verifyDeviceTokenFromRequest(request, env, { updateLastSeen: true });
      if (!deviceIdentity) return json({ error: 'Invalid device token' }, 401);
      if (deviceIdentity.unbound) return deviceUnboundResponse(deviceIdentity.deviceId);
      const body = await request.json<DeviceIdentityLinkBody>().catch(() => ({} as DeviceIdentityLinkBody));
      const identityHash = await chromeIdentityHash(env, body.chromeIdentityId);
      if (!identityHash) return json({ success: false, code: 'IDENTITY_UNAVAILABLE', error: 'Chrome identity unavailable' }, 200);
      await updateDeviceIdentityMetadata(env, deviceIdentity.deviceId, {
        chromeIdentityHash: identityHash,
        platform: body.platform,
        browser: body.browser,
        extensionVersion: body.extensionVersion,
      });
      return json({ success: true, identityLinked: true });
    }

    // POST /device/managed-recover/bootstrap - managed policy anchor recovery without device token
    if (request.method === 'POST' && path === '/device/managed-recover/bootstrap') {
      const now = Date.now();
      const body = await request.json<ManagedRecoveryBootstrapBody>().catch(() => ({} as ManagedRecoveryBootstrapBody));
      const tenantId = normalizeManagedPolicyId(body.tenantId, 128);
      const devicePolicyId = normalizeManagedPolicyId(body.devicePolicyId, 128);
      const platform = normalizePlatform(body.platform);
      if (!tenantId || !devicePolicyId) {
        return json({ success: false, status: 'MANAGED_POLICY_MALFORMED', code: 'MANAGED_POLICY_MALFORMED' }, 200);
      }
      if (!isSupportedRecoveryPlatform(platform)) {
        return json({ success: false, status: 'UNSUPPORTED_PLATFORM', code: 'UNSUPPORTED_PLATFORM' }, 200);
      }

      const rows = await env.DB.prepare(
        `SELECT m.id AS mapping_id, m.profile_id, m.device_id, m.status AS mapping_status,
                d.device_name, d.status AS device_status, p.name AS profile_name
         FROM managed_device_mappings_v1 m
         JOIN devices d ON d.id = m.device_id AND d.profile_id = m.profile_id
         JOIN profiles p ON p.id = m.profile_id
         WHERE m.tenant_id = ? AND m.device_policy_id = ?`
      ).bind(tenantId, devicePolicyId).all<{
        mapping_id: string; profile_id: string; device_id: string; mapping_status?: string;
        device_name?: string; device_status?: string; profile_name?: string;
      }>();
      const mappings = rows.results || [];
      if (mappings.length <= 0) {
        return json({ success: false, status: 'NO_MAPPING', code: 'NO_MAPPING' }, 200);
      }
      if (mappings.length > 1) {
        return json({ success: false, status: 'MAPPING_CONFLICT', code: 'MAPPING_CONFLICT' }, 200);
      }
      const mapping = mappings[0];
      if (mapping.mapping_status && mapping.mapping_status !== 'active') {
        return json({ success: false, status: 'MAPPING_DISABLED', code: 'MAPPING_DISABLED' }, 200);
      }
      if (mapping.device_status === 'unbound') {
        return deviceUnboundResponse(mapping.device_id);
      }

      const newToken = generateDeviceToken();
      await env.DB.prepare(
        `UPDATE devices
         SET device_token = ?, last_seen = ?, last_recovered_at = ?, recovery_status = 'managed_policy_recovered',
             platform = COALESCE(?, platform), browser = COALESCE(?, browser)
         WHERE id = ? AND COALESCE(status, 'bound') = 'bound'`
      ).bind(
        newToken,
        now,
        now,
        platform,
        trimString(body.browser, 64),
        mapping.device_id
      ).run();
      await env.DB.prepare(
        `UPDATE managed_device_mappings_v1
         SET last_recovered_at = ?, updated_at = ?
         WHERE id = ?`
      ).bind(now, now, mapping.mapping_id).run().catch(() => {});
      await recordManagedRecoveredDeviceRequest(env, {
        profileId: mapping.profile_id,
        platform,
        browser: body.browser,
        extensionVersion: body.extensionVersion,
        deviceNameHint: body.deviceNameHint,
        deviceId: mapping.device_id,
        message: 'Managed policy recovered mapped device candidate.',
        now,
      }).catch(() => {});

      return json({
        success: true,
        status: 'RECOVERED',
        device_token: newToken,
        device_id: mapping.device_id,
        profile_id: mapping.profile_id,
        profile_name: mapping.profile_name || null,
        recovered: true,
        recoverySource: 'managed_policy',
      });
    }
    // 定向请求使用独立路由，旧 Worker 不会将其解释为普通弱身份恢复。
    if (request.method === 'POST' && (path === '/device/recover/bootstrap' || path === '/device/recover/targeted')) {
      const now = Date.now();
      const body = await request.json<DeviceRecoveryBootstrapBody>().catch(() => null) || {};
      const platform = normalizePlatform(body.platform);
      const targetLocked = path === '/device/recover/targeted';
      const targetDeviceId = typeof body.recoveryDeviceId === 'string' ? body.recoveryDeviceId : null;
      const targetProfileId = typeof body.recoveryProfileId === 'string' ? body.recoveryProfileId : null;
      const noCandidate = () => json({ success: false, status: 'NO_CANDIDATE', code: 'NO_CANDIDATE' });
      if (targetLocked) {
        if (platform !== 'windows' || !targetDeviceId || !targetProfileId || targetDeviceId.length > 128 || targetProfileId.length > 128) {
          return noCandidate();
        }
      } else if (Object.hasOwn(body, 'recoveryDeviceId') || Object.hasOwn(body, 'recoveryProfileId')) {
        return noCandidate();
      }
      const identityHash = await chromeIdentityHash(env, body.chromeIdentityId);
      if (!identityHash) {
        return json({ success: false, status: 'IDENTITY_UNAVAILABLE', code: 'IDENTITY_UNAVAILABLE' }, 200);
      }
      if (!isSupportedRecoveryPlatform(platform)) {
        return json({ success: false, status: 'UNSUPPORTED_PLATFORM', code: 'UNSUPPORTED_PLATFORM' }, 200);
      }

      const candidateResult = await env.DB.prepare(
        `SELECT d.id, d.profile_id, p.name AS profile_name,
                CASE WHEN ? IS NOT NULL THEN d.device_token END AS target_token
         FROM devices d
         JOIN profiles p ON p.id = d.profile_id
         WHERE d.chrome_identity_hash = ?
           AND d.platform = ?
           AND COALESCE(d.status, 'bound') = 'bound'
           AND (? IS NULL OR (d.id = ? AND d.profile_id = ?))
         ORDER BY COALESCE(d.last_seen, 0) DESC`
      ).bind(targetDeviceId, identityHash, platform, targetDeviceId, targetDeviceId, targetProfileId)
        .all<{ id: string; profile_id: string; profile_name: string | null; target_token: string | null }>();
      const candidates = candidateResult.results || [];

      if (platform !== 'windows' && candidates.length === 1) {
        const candidate = candidates[0];
        const newToken = generateDeviceToken();
        await env.DB.prepare(
          `UPDATE devices
           SET device_token = ?, last_seen = ?, last_recovered_at = ?, recovery_status = 'auto_recovered'
           WHERE id = ? AND COALESCE(status, 'bound') = 'bound'`
        ).bind(newToken, now, now, candidate.id).run();
        await markPendingRecoveryRequestsRecovered(env, {
          profileId: candidate.profile_id,
          identityHash,
          platform,
          deviceId: candidate.id,
          now,
        }).catch(() => {});
        await recordRecoveredDeviceRequest(env, {
          profileId: candidate.profile_id,
          identityHash,
          platform,
          browser: body.browser,
          extensionVersion: body.extensionVersion,
          deviceNameHint: body.deviceNameHint,
          deviceId: candidate.id,
          message: 'Auto recovered unique device candidate.',
          now,
        }).catch(() => {});
        return json({
          success: true,
          status: 'RECOVERED',
          device_token: newToken,
          device_id: candidate.id,
          profile_id: candidate.profile_id,
          profile_name: candidate.profile_name || null,
          recovered: true,
        });
      }

      if (candidates.length <= 0) {
        return noCandidate();
      }

      const sameProfile = new Set(candidates.map(c => c.profile_id));
      if (sameProfile.size !== 1) {
        return json({ success: false, status: 'MULTIPLE_CANDIDATES', code: 'MULTIPLE_CANDIDATES' }, 200);
      }

      const pollToken = generateDeviceToken();
      const requestId = crypto.randomUUID();
      const pollHash = await pollTokenHash(env, pollToken);
      const candidate = candidates[0];
      if (targetLocked && !candidate.target_token) return noCandidate();
      const targetStamp = candidate.target_token ? await recoveryTargetStamp(env, candidate.id, candidate.target_token) : null;
      const message = platform === 'windows' ? await signWindowsRecovery(env, requestId, { targetLocked, targetStamp, note: null }) : null;
      await env.DB.prepare(
        `INSERT INTO device_recovery_requests_v1 (
          id, profile_id, chrome_identity_hash, platform, browser, extension_version, device_name_hint,
          candidate_device_id, candidate_count, poll_token_hash, status, message, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
      ).bind(
        requestId,
        candidate.profile_id,
        identityHash,
        platform,
        trimString(body.browser, 64),
        trimString(body.extensionVersion, 32),
        trimString(body.deviceNameHint, 128),
        platform !== 'windows' || targetLocked ? candidate.id : null,
        candidates.length,
        pollHash,
        message,
        now,
        now
      ).run();
      if (platform !== 'windows') await cleanupDeviceRecoveryRequests(env, candidate.profile_id, now);
      return json({
        success: false,
        status: 'PENDING_CLOUD_CONFIRMATION',
        code: 'PENDING_CLOUD_CONFIRMATION',
        recoveryRequestId: requestId,
        recoveryPollToken: pollToken,
      }, 202);
    }

    // GET /device/recover/status?requestId=...&pollToken=...
    if (request.method === 'GET' && path === '/device/recover/status') {
      const requestId = url.searchParams.get('requestId') || '';
      const pollToken = url.searchParams.get('pollToken') || '';
      if (!requestId || !pollToken) return json({ error: 'requestId and pollToken required' }, 400);
      const pollHash = await pollTokenHash(env, pollToken);
      const row = await env.DB.prepare(
        `SELECT r.id, r.status, r.profile_id, r.candidate_device_id, r.result_device_id, r.result_profile_id, r.message, r.created_at,
                r.platform, r.browser, r.device_name_hint, r.chrome_identity_hash,
                d.profile_id AS device_profile_id, p.name AS profile_name, d.status AS device_status
         FROM device_recovery_requests_v1 r
         LEFT JOIN devices d ON d.id = r.result_device_id
         LEFT JOIN profiles p ON p.id = COALESCE(r.result_profile_id, d.profile_id)
         WHERE r.id = ? AND r.poll_token_hash = ?`
      ).bind(requestId, pollHash).first<RecoveryPollRow>();
      if (!row) return json({ error: 'Recovery request not found', code: 'RECOVERY_REQUEST_NOT_FOUND' }, 404);
      if (row.platform === 'windows') return pollWindowsDeviceRecovery(env, row, pollHash);
      if (row.status === 'approved' && row.result_device_id) {
        if (row.device_status === 'unbound') return deviceUnboundResponse(row.result_device_id);
        const now = Date.now();
        const newToken = generateDeviceToken();
        await env.DB.prepare(
          `UPDATE devices SET device_token = ?, last_seen = ?, last_recovered_at = ?, recovery_status = 'cloud_approved_recovered'
           WHERE id = ? AND COALESCE(status, 'bound') = 'bound'`
        ).bind(newToken, now, now, row.result_device_id).run();
        await env.DB.prepare(
          `UPDATE device_recovery_requests_v1 SET status = 'recovered', updated_at = ?, decided_at = COALESCE(decided_at, ?) WHERE id = ?`
        ).bind(now, now, requestId).run();
        return json({
          success: true,
          status: 'RECOVERED',
          device_token: newToken,
          device_id: row.result_device_id,
          profile_id: row.result_profile_id || row.device_profile_id,
          profile_name: row.profile_name || null,
        });
      }
      if (row.status === 'approved_new' && row.result_profile_id) {
        const now = Date.now();
        const newToken = generateDeviceToken();
        const deviceId = crypto.randomUUID();
        const deviceName = (row.device_name_hint || 'Recovered Chrome Extension').slice(0, 64);
        await env.DB.prepare(
          `INSERT INTO devices (
            id, profile_id, device_token, device_name, last_seen, created_at,
            platform, browser, chrome_identity_hash, identity_linked_at, last_recovered_at, recovery_status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'cloud_approved_new')`
        ).bind(
          deviceId,
          row.result_profile_id,
          newToken,
          deviceName,
          now,
          now,
          row.platform || null,
          row.browser || null,
          row.chrome_identity_hash || null,
          row.chrome_identity_hash ? now : null,
          now
        ).run();
        await env.DB.prepare(
          `UPDATE device_recovery_requests_v1 SET status = 'recovered', result_device_id = ?, updated_at = ?, decided_at = COALESCE(decided_at, ?) WHERE id = ?`
        ).bind(deviceId, now, now, requestId).run();
        return json({
          success: true,
          status: 'RECOVERED',
          device_token: newToken,
          device_id: deviceId,
          profile_id: row.result_profile_id,
          profile_name: row.profile_name || null,
        });
      }
      return json({ success: false, status: row.status, message: row.message || null });
    }

    // PUT /device/config
    if (request.method === 'PUT' && path === '/device/config') {
      const deviceIdentity = await verifyDeviceTokenFromRequest(request, env, { updateLastSeen: true });
      if (!deviceIdentity) return json({ error: 'Invalid device token' }, 401);
      if (deviceIdentity.unbound) return deviceUnboundResponse(deviceIdentity.deviceId);
      return json({
        success: false,
        error: 'Device config writes are deprecated',
        code: 'DEVICE_CONFIG_WRITE_DEPRECATED',
      }, 410);
    }

    // GET /device/quota-state?date=YYYY-MM-DD
    if (request.method === 'GET' && path === '/device/quota-state') {
      const deviceIdentity = await verifyDeviceTokenFromRequest(request, env);
      if (!deviceIdentity) return json({ error: 'Invalid device token' }, 401);
      if (deviceIdentity.unbound) return deviceUnboundResponse(deviceIdentity.deviceId);
      const profileId = deviceIdentity.profileId;

      const dateParam = url.searchParams.get('date');
      if (!dateParam || !/^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
        return json({ error: 'date param required (YYYY-MM-DD)' }, 400);
      }

      // Get config for quota limits. Usage attribution comes from the V1 target ledger.
      const profileRow = await env.DB.prepare(
        `SELECT config FROM profiles WHERE id = ?`
      ).bind(profileId).first<{ config: string }>();

      const config = profileRow?.config ? JSON.parse(profileRow.config) : {};
      const borrow                  = config.quotaBorrow   ?? null;
      const effectiveQuota = getEffectiveQuotaForDate(config, dateParam as any).todayEffectiveQuota;
      const limitSeconds = (minutes: number | null | undefined) => {
        if (minutes === null || minutes === undefined) return null;
        const number = Number(minutes);
        return Number.isFinite(number) ? Math.max(0, number * 60) : null;
      };
      const dailyOnlineQuota = limitSeconds(effectiveQuota.onlineMinutes);
      const dailyStudyQuota = limitSeconds(effectiveQuota.studyMinutes);
      const dailyUndeterminedQuota = limitSeconds(effectiveQuota.compositeMinutes);
      const effectiveDailyRestSec = limitSeconds(effectiveQuota.restMinutes);
      const weeklyRestLimitSec = limitSeconds(effectiveQuota.weeklyRestMinutes);

      if(await webPending(env,profileId))return json({error:'WEB_EFFECTIVE_INCOMPLETE'},409);
      const weekStartStr=getBeijingWeekForTimestamp(Date.parse(dateParam+'T00:00:00+08:00')).weekStart;
      const raw=await env.DB.prepare(`SELECT device_id,date,target_key,channel,mode,quota_bucket,duration_seconds
        FROM target_stats_v1 WHERE profile_id=? AND date BETWEEN ? AND ? AND channel='active'`)
        .bind(profileId,weekStartStr,dateParam).all();
      const effective=await projectWeb(env,profileId,weekStartStr,dateParam);
      if(effective.missing.length||effective.days.some(d=>!d.complete))return json({error:'WEB_EFFECTIVE_INCOMPLETE'},409);
      const rows=applyCorrectionsToV1StatsRows(effectiveStatsRows(raw.results,effective.affected,'daily_target'),
        effective.corrections.filter(c=>c.channel==='active'),'daily_target').filter(row=>row.channel==='active');
      const dayBuckets:Record<string,number>={};
      let weekRestSeconds=0;
      for(const row of rows){
        if(row.date===dateParam)dayBuckets[row.quota_bucket]=(dayBuckets[row.quota_bucket]??0)+row.duration_seconds;
        if(row.quota_bucket==='rest')weekRestSeconds+=row.duration_seconds;
      }
      const studySeconds = dayBuckets.study || 0;
      const undeterminedSeconds = dayBuckets.composite || 0;
      const restSeconds = dayBuckets.rest || 0;
      const onlineSeconds = Object.values(dayBuckets).reduce((sum, seconds) => sum + Number(seconds || 0), 0);


      const isLimited = (seconds: number | null) => seconds !== null && Number.isFinite(Number(seconds));
      const restLockedByDay    = isLimited(effectiveDailyRestSec) && restSeconds    >= Number(effectiveDailyRestSec);
      const restLockedByWeek   = isLimited(weeklyRestLimitSec)    && weekRestSeconds >= Number(weeklyRestLimitSec);

      return json({
        date: dateParam,
        weekStart: weekStartStr,
        computedAt: Date.now(),
        source: 'target_stats_v1',
        onlineLocked:       isLimited(dailyOnlineQuota)      && onlineSeconds      >= Number(dailyOnlineQuota),
        studyLocked:        isLimited(dailyStudyQuota)       && studySeconds       >= Number(dailyStudyQuota),
        restLocked:         restLockedByDay || restLockedByWeek,
        dailyRestLocked:    restLockedByDay,
        weeklyRestLocked:   restLockedByWeek,
        undeterminedLocked: isLimited(dailyUndeterminedQuota) && undeterminedSeconds >= Number(dailyUndeterminedQuota),
        onlineSeconds, studySeconds, undeterminedSeconds, restSeconds,
        weekRestSeconds, weeklyRestLimitSec,
        quotaBorrow: borrow,
      });
    }

    return json({ error: 'Not found' }, 404);
  },
};
