// infra/cloud-sync.js — 云同步 + 心跳
import { getStatsRange, getDateKey } from './storage.js';
import { syncCompositePageEvidence } from './composite-page-observer.js';
import { createOptionalEvidenceRunner } from './optional-evidence-runner.js';
import { pumpQuotaAudit } from './quota-audit-upload.js';
import { recordSyncHealth } from './diagnostic-evidence.js';
import { DEFAULT_CONFIG } from './storage.js';
import { normalizeRuntimeSiteAccessConfig } from '../core/site-access-config-normalizer.js';
import { readDowntimeConfig } from '../core/downtime.js';
import { isUsagePlanEndpoint } from '../core/usage-plan-execution.js';
import * as sourceStatisticsContract from '../core/shared-contracts/1.58.0/source-statistics.js';
import {
  buildSiteClassificationRequestsUploadPayload,
  getPendingSiteClassificationRequestUploads,
  markSiteClassificationRequestUploadFailed,
  markSiteClassificationRequestsResolved,
  markSiteClassificationRequestsUploaded,
  mergeCloudSiteClassificationRequests,
} from './storage.js';
import {
  getPendingUsageSegments, getPendingDailyStats,
  getPendingHourlyStats,
  getPendingTargetStats,
  getPendingHourlyTargetStats,
  buildUsageSegmentsUploadPayload, buildDailyStatsUploadPayload,
  buildHourlyStatsUploadPayload,
  buildTargetStatsUploadPayload,
  buildHourlyTargetStatsUploadPayload,
  buildUsageDateSyncSnapshot, rebuildFrozenUsageDatePayloads, isV2EvidenceWithinRetention, splitSegmentByLocalHour,
  getAllUsageSegments,
  getDailyUsageStats,
  getHourlyUsageStats,
  getUsageSegmentsByDate,
  rebuildHourlyUsageStats,
  markUsageSegmentsUploadedByContentHash, markDailyStatsUploaded,
  markHourlyStatsUploaded,
  markTargetStatsUploaded,
  markHourlyTargetStatsUploaded,
  markUsageSegmentUploadFailed, markDailyStatsUploadFailed,
  markHourlyStatsUploadFailed,
  markTargetStatsUploadFailed,
  markHourlyTargetStatsUploadFailed,
  normalizeUploadErrorCode,
} from '../core/usage-segments.js';
import {
  getPendingMediaSegments, getPendingDailyMediaStats,
  getPendingHourlyMediaStats,
  buildMediaSegmentsUploadPayload, buildDailyMediaStatsUploadPayload,
  buildHourlyMediaStatsUploadPayload,
  markMediaSegmentsUploaded, markDailyMediaStatsUploaded,
  markHourlyMediaStatsUploaded,
  markMediaSegmentUploadFailed, markDailyMediaStatsUploadFailed,
  markHourlyMediaStatsUploadFailed,
  reconcileDailyMediaStatsOutbox,
  reconcileHourlyMediaStatsOutbox,
} from '../runtime/media-session.js';
import {
  getPendingClientLogsForUpload,
  markClientLogUploadFailed,
  markClientLogsUploaded,
  sanitizeClientLogForUpload,
  logClientEventBestEffort,
  logClientEvent,
} from './client-logs.js';
import { resolveActivationState } from '../core/activation-gate.js';
import { runV1StorageMaintenance } from './storage-maintenance.js';
import { drainUsageSettlementJournal, reconcileUsageLedger } from '../core/usage-segments.js';
import { budgetedLocalSet, runStorageMutation, withoutStorageMaintenance } from './storage-budget.js';
import { createLedgerBindingIsolation, sameLedgerBinding } from './ledger-binding.js';
import { closeCurrentSession, getSession as getTimingSession, runSessionCommit, recordBindingCutover } from '../runtime/session.js';
import { closeMediaSession, getMediaSessions, runMediaBindingChange } from '../runtime/media-session.js';
import { isSyncRetryCandidate } from './sync-retry-policy.js';
import {
  advanceCloudFailureIncident,
  normalizeCloudFailureCode,
  resolveCloudFailureIncidents,
  safeUploadFailureEvidence,
} from './cloud-failure-incident.js';
import {
  CLOUD_QUOTA_STATE_FACT_KEY,
  getQuotaCalendarContext,
  makeCloudQuotaStateFact,
} from '../core/quota-state-facts.js';
import {
  getPendingDeviceAccountV2Dates,
  getPendingDeviceAccountV2Reconciliations,
  markDeviceAccountV2Committed,
  markDeviceAccountV2Failed,
  markDeviceAccountV2Manifest,
  markDeviceAccountV2Published,
  markDeviceAccountV2Reconciliation,
  reserveDeviceAccountV2EmptyDayReplacement,
  prepareDeviceAccountV2Upload, buildDeviceAccountRows, buildDeviceAccountSnapshot,
  validateDeviceAccountRows, hashDeviceAccountValue, verifyLegacyCountBounds,
} from '../core/device-account-v2.js';
import { getBeijingWeekPeriod } from '../core/profile-account-v2.js';
import {
  storeProfileAccountShadowSnapshot,
  validateProfileAccountSnapshotPages,
} from '../core/profile-account-shadow-v2.js';

const cloudStorageSet = (items) => typeof budgetedLocalSet === 'function'
  ? budgetedLocalSet(items, { priority: 'sync', source: 'cloud_sync' })
  : chrome.storage.local.set(items);

const ledgerBinding = createLedgerBindingIsolation({
  read: keys => chrome.storage.local.get(keys),
  mutate: task => runStorageMutation(task, { priority: 'ledger', source: 'ledger_binding' }),
  apiBase: () => getCloudApiBase(),
  boundary: (commit, scope) => runSessionCommit(() => runMediaBindingChange(() => withoutStorageMaintenance(async () => {
    const session = await getTimingSession();
    const bindingScope = scope || { profileId: null, deviceId: null };
    if (session?.state && session?.startTime) {
      const result = await closeCurrentSession('binding_scope_changed', { alreadySerialized: true, bindingScope });
      if (!result.ok) throw Error('ledger_binding_settlement_failed');
    }
    if (Object.keys(await getMediaSessions()).length) {
      await closeMediaSession('binding_scope_changed', { alreadySerialized: true, bindingScope });
    }
    const result = await commit();
    recordBindingCutover();
    rawUploadConnectivity = null;
    return result;
  })), { bindingTransition: true }),
});
const runBindingScopedUpload = task => ledgerBinding.upload(scope => {
  if (scope.deviceToken !== syncState.deviceToken || scope.deviceId !== syncState.deviceId
      || scope.profileId !== syncState.profileId || scope.apiBase !== getCloudApiBase()) {
    throw Error('ledger_binding_changed');
  }
  return task(scope);
});

const CLOUD_CONFIG = {
  API_BASE: 'https://guardian-api.william-xia-cn.workers.dev',
  SYNC_INTERVAL_MS: 15 * 60 * 1000,
  SESSION_UPLOAD_HOUR: 8,
  MAX_RETRY_ATTEMPTS: 3,
  REQUEST_TIMEOUT_MS: 15000,
  SYNC_STALE_LOCK_MS: 2 * 60 * 1000,
  MAX_HISTORY_USAGE_DATES_PER_SYNC: 7,
  KEYS: {
    DEVICE_TOKEN: 'cloud_device_token',
    DEVICE_ID: 'cloud_device_id',
    PROFILE_ID: 'cloud_profile_id',
    CREDENTIALS: 'cloud_credentials',
    ACCOUNT_TOKEN: 'account_token',
    ACCOUNT_REFRESH_TOKEN: 'account_refresh_token',
    ACCOUNT_EMAIL: 'cloud_account_email',
    CONNECTION_STATE: 'cloud_connection_state_v1',
    CHROME_IDENTITY_STATUS: 'cloud_chrome_identity_status_v1',
    IDENTITY_LINK_LAST_AT: 'cloud_identity_link_last_at',
    RECOVERY_REQUEST_ID: 'cloud_device_recovery_request_id',
    RECOVERY_POLL_TOKEN: 'cloud_device_recovery_poll_token',
    RECOVERY_STATE: 'cloud_device_recovery_state_v1',
    BOUND_RECOVERY: 'cloud_bound_device_recovery_v1',
    LAST_SYNC: 'cloud_last_sync',
    PENDING_STATS: 'cloud_pending_stats',
    PENDING_SESSIONS: 'cloud_pending_sessions',
    LOCAL_CONFIG: 'cloud_local_config',
    CONFIG_VERSION: 'cloud_config_version',
    PROFILE_CONFIG_VERSION: 'cloud_profile_config_version',
    SYSTEM_ACCESS_VERSION: 'cloud_system_access_version',
    ACCOUNTING_CORRECTIONS_REVISION: 'cloud_accounting_corrections_revision',
    MONITORING_ENABLED: 'cloud_monitoring_enabled',
    V1_SYNC_ENABLED: 'statsFoundationV1SyncEnabled',
    V1_LAST_SYNC_AT: 'cloud_v1_last_sync_at',
    V1_LAST_SYNC_ERROR: 'cloud_v1_last_sync_error',
    V1_LAST_SEGMENT_UPLOAD_AT: 'cloud_v1_last_segment_upload_at',
    V1_LAST_STATS_UPLOAD_AT: 'cloud_v1_last_stats_upload_at',
    V1_LAST_HOURLY_STATS_UPLOAD_AT: 'cloud_v1_last_hourly_stats_upload_at',
    V1_LAST_TARGET_STATS_UPLOAD_AT: 'cloud_v1_last_target_stats_upload_at',
    V1_LAST_HOURLY_TARGET_STATS_UPLOAD_AT: 'cloud_v1_last_hourly_target_stats_upload_at',
    USAGE_STATS_HISTORY_SCHEDULE: 'usage_stats_history_schedule_v1',
    USAGE_STATS_HISTORY_SYNCED_THROUGH_DATE: 'usage_stats_history_synced_through_date_v1',
    USAGE_STATS_TODAY_LAST_UPLOAD_AT: 'usage_stats_today_last_upload_at_v1',
    USAGE_STATS_TODAY_LAST_ERROR: 'usage_stats_today_last_error_v1',
    USAGE_STATS_HISTORY_LAST_UPLOAD_AT: 'usage_stats_history_last_upload_at_v1',
    USAGE_STATS_HISTORY_LAST_ERROR: 'usage_stats_history_last_error_v1',
    V1_LAST_MEDIA_SEGMENT_UPLOAD_AT: 'cloud_v1_last_media_segment_upload_at',
    V1_LAST_MEDIA_STATS_UPLOAD_AT: 'cloud_v1_last_media_stats_upload_at',
    V1_LAST_HOURLY_MEDIA_STATS_UPLOAD_AT: 'cloud_v1_last_hourly_media_stats_upload_at',
    V1_LAST_SITE_REQUEST_SYNC_AT: 'cloud_v1_last_site_request_sync_at',
    V1_LAST_CLIENT_LOG_UPLOAD_AT: 'cloud_v1_last_client_log_upload_at',
    USAGE_UPLOAD_BACKOFF: 'cloud_usage_upload_backoff_v1',
    MEDIA_UPLOAD_BACKOFF: 'cloud_media_upload_backoff_v1',
    FAILURE_INCIDENT: 'cloud_failure_incident_v1'
  }
};

const DEVICE_RECOVERY_RETRY_MS = 5 * 60 * 1000;
const BOUND_RECOVERY_ATTEMPT_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_USAGE_SEGMENTS_PER_BATCH = 100;
const MAX_MEDIA_SEGMENTS_PER_BATCH = 100;
const MAX_MEDIA_SEGMENT_BATCHES_PER_SYNC = 4;
const USAGE_UPLOAD_BACKOFF_STEPS_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000];
const EMPTY_UPLOAD_BACKOFF = { attempt: 0, nextRetryAt: 0, lastError: null };
const activeSegmentUploads = new Set();
let rawUploadConnectivity = null;
const DEVICE_IDENTITY_LINK_INTERVAL_MS = 24 * 60 * 60 * 1000;
let cloudIncidentWriteQueue = Promise.resolve();

let syncState = {
  isSyncing: false,
  syncStartedAt: 0,
  lastConfigVersion: 0,
  lastProfileConfigVersion: 0,
  lastSystemAccessVersion: 0,
  lastAccountingCorrectionsRevision: '',
  deviceToken: null,
  deviceId: null,
  profileId: null,
  monitoringEnabled: 1,
  v1SyncEnabled: false,
  currentRequestId: null,
  followUpSyncRequested: false,
  followUpForceRetryExhausted: false,
  apiBase: CLOUD_CONFIG.API_BASE,
};

function createSegmentBatchId(kind, ids) {
  const values = Array.isArray(ids) ? ids.filter(Boolean) : [];
  return `${kind}:${values.length}:${values[0] || 'empty'}:${values[values.length - 1] || 'empty'}`.slice(0, 512);
}

function parseSegmentUploadAck(response, requestedIds) {
  const requested = [...new Set((Array.isArray(requestedIds) ? requestedIds : []).filter(Boolean))];
  const requestedSet = new Set(requested);
  let acceptedIds = [...new Set((Array.isArray(response?.acceptedIds) ? response.acceptedIds : [])
    .filter((id) => requestedSet.has(id)))];

  const rejected = (Array.isArray(response?.rejected) ? response.rejected : [])
    .filter((item) => item?.id && requestedSet.has(item.id) && !acceptedIds.includes(item.id))
    .map((item) => ({
      id: item.id,
      code: normalizeUploadErrorCode(item.code || item.message || 'segment_rejected'),
    }));

  const hasStructuredAck = Array.isArray(response?.acceptedIds) || Array.isArray(response?.rejected);
  if (
    !hasStructuredAck &&
    response?.success === true &&
    Number(response?.count ?? response?.accepted) === requested.length &&
    Number(response?.failed || 0) === 0
  ) {
    acceptedIds = requested;
  }

  const accounted = new Set([...acceptedIds, ...rejected.map((item) => item.id)]);
  const missingIds = requested.filter((id) => !accounted.has(id));
  return { acceptedIds, rejected, missingIds };
}

async function applySegmentUploadAck(response, requestedIds, markUploaded, markFailed) {
  const ack = parseSegmentUploadAck(response, requestedIds);
  if (ack.acceptedIds.length > 0) await markUploaded(ack.acceptedIds);

  const failuresByCode = new Map();
  for (const item of ack.rejected) {
    const ids = failuresByCode.get(item.code) || [];
    ids.push(item.id);
    failuresByCode.set(item.code, ids);
  }
  if (ack.missingIds.length > 0) failuresByCode.set('upload_missing_ack', ack.missingIds);
  for (const [code, ids] of failuresByCode) await markFailed(ids, code);

  return {
    ...ack,
    uploaded: ack.acceptedIds.length,
    failed: ack.rejected.length + ack.missingIds.length,
    errors: [
      ...ack.rejected.map((item) => `${item.id}: ${item.code}`),
      ...ack.missingIds.map((id) => `${id}: upload_missing_ack`),
    ],
  };
}

function parseUsageSegmentUploadAck(response, requestedSegments) {
  const requested = (Array.isArray(requestedSegments) ? requestedSegments : [])
    .filter((item) => item && typeof item.id === 'string' && /^[0-9a-f]{64}$/.test(item.contentHash));
  const requestedById = new Map(requested.map((item) => [item.id, item.contentHash]));
  const accepted = [];
  const acceptedIds = new Set();
  for (const item of Array.isArray(response?.accepted) ? response.accepted : []) {
    if (!item || typeof item.id !== 'string' || acceptedIds.has(item.id)) continue;
    if (requestedById.get(item.id) !== item.contentHash) continue;
    accepted.push({ id: item.id, contentHash: item.contentHash });
    acceptedIds.add(item.id);
  }

  const rejected = (Array.isArray(response?.rejected) ? response.rejected : [])
    .filter((item) => item?.id && requestedById.has(item.id) && !acceptedIds.has(item.id))
    .map((item) => ({
      id: item.id,
      code: normalizeUploadErrorCode(item.code || item.message || 'segment_rejected'),
    }));
  const accounted = new Set([...acceptedIds, ...rejected.map((item) => item.id)]);
  const missingIds = [...requestedById.keys()].filter((id) => !accounted.has(id));
  return { accepted, rejected, missingIds };
}

async function applyUsageSegmentUploadAck(response, requestedSegments, markUploaded, markFailed) {
  const ack = parseUsageSegmentUploadAck(response, requestedSegments);
  if (ack.accepted.length > 0) await markUploaded(ack.accepted);

  const failuresByCode = new Map();
  for (const item of ack.rejected) {
    const ids = failuresByCode.get(item.code) || [];
    ids.push(item.id);
    failuresByCode.set(item.code, ids);
  }
  if (ack.missingIds.length > 0) failuresByCode.set('upload_missing_content_ack', ack.missingIds);
  for (const [code, ids] of failuresByCode) await markFailed(ids, code);

  return {
    ...ack,
    uploaded: ack.accepted.length,
    failed: ack.rejected.length + ack.missingIds.length,
    errors: [
      ...ack.rejected.map((item) => `${item.id}: ${item.code}`),
      ...ack.missingIds.map((id) => `${id}: upload_missing_content_ack`),
    ],
  };
}

function createCloudRequestId(scope = 'cloud') {
  const random = Math.random().toString(36).slice(2, 8);
  return `${scope}-${Date.now().toString(36)}-${random}`;
}

function logCloudFailureIncidentBestEffort(event = {}) {
  cloudIncidentWriteQueue = cloudIncidentWriteQueue.then(async () => {
    const data = await chrome.storage.local.get(CLOUD_CONFIG.KEYS.FAILURE_INCIDENT).catch(() => ({}));
    const transition = advanceCloudFailureIncident(data?.[CLOUD_CONFIG.KEYS.FAILURE_INCIDENT], {
      scope: event.scope || event.eventCode || 'cloud',
      level: event.level || 'warning',
      error: event.error || event.message,
      eventCode: event.eventCode || 'cloud_failure',
      evidence: event.evidence || null,
    });
    await cloudStorageSet({ [CLOUD_CONFIG.KEYS.FAILURE_INCIDENT]: transition.state }).catch(() => {});
    if (!transition.shouldLog) return;
    const writeEvidence = typeof logClientEvent === 'function' ? logClientEvent : logClientEventBestEffort;
    const written = await writeEvidence({
      level: event.level || 'warning',
      category: 'cloud',
      eventCode: event.eventCode || 'cloud_failure',
      module: 'infra/cloud-sync',
      message: event.safeMessage || 'Cloud operation failed',
      details: {
        fingerprint: transition.record.fingerprint,
        errorCode: transition.record.code,
        count: transition.record.count,
        firstAt: transition.record.firstAt,
        lastAt: transition.record.lastAt,
        ...(transition.record.firstEvidence || {}),
      },
    });
    if (written?.ok === false) {
      transition.record.lastLoggedAt = 0;
      await cloudStorageSet({ [CLOUD_CONFIG.KEYS.FAILURE_INCIDENT]: transition.state }).catch(() => {});
    }
  }).catch(() => {});
  return cloudIncidentWriteQueue;
}

function resolveCloudFailureIncidentsBestEffort() {
  cloudIncidentWriteQueue = cloudIncidentWriteQueue.then(async () => {
    const data = await chrome.storage.local.get(CLOUD_CONFIG.KEYS.FAILURE_INCIDENT).catch(() => ({}));
    const transition = resolveCloudFailureIncidents(data?.[CLOUD_CONFIG.KEYS.FAILURE_INCIDENT]);
    if (!transition.resolved) return;
    await cloudStorageSet({ [CLOUD_CONFIG.KEYS.FAILURE_INCIDENT]: transition.state }).catch(() => {});
    logClientEventBestEffort({
      level: 'info',
      category: 'cloud',
      eventCode: 'cloud_failure_incident_resolved',
      module: 'infra/cloud-sync',
      message: 'Cloud failure incident recovered',
      details: transition.summary,
    });
  }).catch(() => {});
  return cloudIncidentWriteQueue;
}

function summarizeCloudErrors(errors) {
  const values = Array.isArray(errors) ? errors : [];
  const scopes = [...new Set(values.map((value) => String(value || '').split(':', 1)[0]).filter(Boolean))]
    .sort()
    .slice(0, 4);
  const codes = [...new Set(values.map((value) => normalizeCloudFailureCode(value)))].sort().slice(0, 4);
  return {
    scope: `sync_${scopes.join('_') || 'unknown'}`,
    error: codes.join('_') || 'unknown_error',
  };
}

function getCloudClientVersion() {
  try {
    return chrome.runtime.getManifest()?.version || null;
  } catch (_) {
    return null;
  }
}

function getClientPlatform() {
  const uaPlatform = (globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform || '').toString().toLowerCase();
  if (/mac/.test(uaPlatform)) return 'macos';
  if (/win/.test(uaPlatform)) return 'windows';
  if (/cros|chromeos/.test(uaPlatform)) return 'chromeos';
  if (/linux/.test(uaPlatform)) return 'linux';
  return uaPlatform || 'unknown';
}

function getClientBrowserName() {
  return 'Chrome';
}

async function getRuntimeActivationStateSafe() {
  try {
    return await resolveActivationState();
  } catch (error) {
    return {
      activated: false,
      activationMode: 'disabled',
      reason: 'runtime_activation_check_failed',
      privacyConsentRequired: false,
      error: error?.message || String(error),
    };
  }
}

function applyActivationCloudEndpoint(activation) {
  syncState.apiBase = activation?.managedPolicy?.cloudEndpoint || CLOUD_CONFIG.API_BASE;
}

function getCloudApiBase() {
  return syncState.apiBase || CLOUD_CONFIG.API_BASE;
}

// Optional read adapter: captured credentials only, no binding/config mutations or parent session.
export async function readSharedAccessPolicyCloudScope() {
  const activation = await requireRuntimeActivation();
  return activation.ok ? { ok: true, apiBase: getCloudApiBase() }
    : { ok: false, errorCode: 'shared_access_inactive' };
}

async function readCapturedSharedDeviceJson({ deviceToken, apiBase, signal, reportHttpStatus = false, accept } = {}, path, body, acceptedErrorCodes = null, bindingAttemptId = null, weekMethod = null) {
  const statistics = path === '/device/source-statistics';
  let httpStatus = null;
  const failure = (errorCode, stage) => ({ ok: false, errorCode,
    ...(accept && (stage === 'transport' || stage === 'timeout')
      && (httpStatus === null || httpStatus === 200) ? { transportFailure: true } : {}),
    ...(statistics ? { stage, httpStatus } : bindingAttemptId && httpStatus !== null ? { httpStatus } : {}) });
  if (typeof deviceToken !== 'string' || !deviceToken || apiBase !== getCloudApiBase()) {
    return failure('shared_access_identity_changed', 'scope');
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(abort, CLOUD_CONFIG.REQUEST_TIMEOUT_MS);
  try {
    if (signal?.aborted) return failure('shared_access_cancelled', 'cancelled');
    const response = await fetch(`${apiBase}${path}`, {
      method: weekMethod ?? (body === undefined ? 'GET' : 'POST'),
      headers: { ...(bindingAttemptId ? { 'X-TimeOnChrome-Request-Id': bindingAttemptId } : {}),
        ...(accept ? { Accept: accept } : {}),
        Authorization: `Bearer ${deviceToken}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: controller.signal,
      redirect: 'error', cache: 'no-store',
    });
    httpStatus = response.status;
    const httpError = response.status === 401 ? 'shared_access_unauthorized'
      : response.status === 403 ? 'shared_access_unbound' : response.status === 404 ? 'shared_access_unsupported'
      : response.status === 409 ? 'shared_access_snapshot_changed'
      : 'shared_access_unavailable';
    if (!response.ok && !acceptedErrorCodes) return { ok: false, errorCode: httpError };
    const bindingStatus = bindingAttemptId || reportHttpStatus ? { httpStatus: response.status } : {};
    // Gateways may return HTML or no body. Preserve the status even without a JSON error code.
    const deviceHttpFailure = () => accept && !response.ok
      ? { ok: false, errorCode: httpError, ...bindingStatus } : null;
    const reader = response.body?.getReader();
    if (!reader) return deviceHttpFailure() ?? (statistics && !response.ok ? failure(httpError, 'http') : failure('shared_access_invalid_policy', 'format'));
    const cancelReader = () => { void reader.cancel().catch(() => {}); };
    controller.signal.addEventListener('abort', cancelReader, { once: true });
    let text = '', bytes = 0;
    const decoder = new TextDecoder();
    try {
      if (controller.signal.aborted) cancelReader();
      while (true) {
        const { value, done } = await reader.read();
        if (controller.signal.aborted) return failure(signal?.aborted ? 'shared_access_cancelled'
          : bindingAttemptId ? 'shared_access_timeout' : 'shared_access_unavailable', signal?.aborted ? 'cancelled' : 'timeout');
        if (done) break;
        bytes += value.byteLength;
        if (bytes > (weekMethod ? 1024 : 64) * 1024) {
          cancelReader();
          return failure('shared_access_invalid_policy', 'size');
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      controller.signal.removeEventListener('abort', cancelReader);
      reader.releaseLock();
    }
    let result;
    try { result = JSON.parse(text); } catch (_) {
      return deviceHttpFailure() ?? (statistics && !response.ok ? failure(httpError, 'http') : failure('shared_access_invalid_policy', 'format'));
    }
    if (statistics && !response.ok) return { ...failure(httpError, 'http'),
      publicCode: acceptedErrorCodes?.has(result?.code) ? result.code : null };
    if (!response.ok) return { ok: false, errorCode: acceptedErrorCodes.has(result?.code) ? result.code : httpError, ...bindingStatus };
    return { ok: true, value: result, ...bindingStatus };
  } catch (_) {
    if (statistics) return failure(signal?.aborted ? 'shared_access_cancelled'
      : controller.signal.aborted ? 'shared_access_timeout' : 'shared_access_unavailable',
      signal?.aborted ? 'cancelled' : controller.signal.aborted ? 'timeout' : 'transport');
    if (accept && !signal?.aborted) return failure('shared_access_unavailable', 'transport');
    return { ok: false, errorCode: signal?.aborted ? 'shared_access_cancelled'
      : bindingAttemptId && controller.signal.aborted ? 'shared_access_timeout' : 'shared_access_unavailable' };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
  }
}

export async function requestTimePlanWeek(options, method, weekStart, body) {
  if (!isUsagePlanEndpoint(options.apiBase) || !['GET','POST','PUT'].includes(method)) {
    return {ok:false,errorCode:'PLAN_EXECUTION_DISABLED'};
  }
  const query = new URLSearchParams({contract:'usage-plan-execution-v1'});
  if (weekStart) query.set('weekStart', weekStart);
  const codes = new Set(['PLAN_EXECUTION_DISABLED','PLAN_SCOPE_UNAVAILABLE','PLAN_PREVIEW_CHANGED',
    'PLAN_SCOPE_CHANGED','PLAN_REVISION_CHANGED','PLAN_NOT_READY','WEEK_NOT_STORED','PLAN_NOT_SAVABLE',
    'BUDGET_NOT_AUTHORIZED','ROUTINE_MOVE_NOT_AUTHORIZED','INVALID_ROUTINE_MOVE','ROUTINE_MOVE_SOURCE_INVALID',
    'INVALID_WEEK_START','PLAN_WEEK_UNAVAILABLE','PLAN_EVIDENCE_UNAVAILABLE','BUDGET_CONSUMED']);
  return readCapturedSharedDeviceJson(options, '/device/usage-plan-week/v1?' + query,
    method === 'GET' ? undefined : body, codes, null, method);
}

// Dedicated derived protocol: never calls original ledger or aggregate upload ACKs.
export async function readCloudUsagePlanExecution(options, cursor = null) {
  if (!isUsagePlanEndpoint(options.apiBase)) return { ok: false, errorCode: 'PLAN_EXECUTION_DISABLED' };
  const query = new URLSearchParams({ contract: 'usage-plan-execution-v1' });
  if (cursor) for (const field of ['childId', 'bindingId', 'policyVersion', 'revision', 'usageRevision', 'digest']) {
    query.set(field, String(cursor[field]));
  }
  return readCapturedSharedDeviceJson({ ...options, reportHttpStatus: true,
    accept: 'application/vnd.timeonchrome.budget-proof-v1+json' }, '/device/usage-plan-execution/v1?' + query,
    undefined, new Set(['PLAN_EXECUTION_DISABLED', 'PLAN_CONTRACT_UNSUPPORTED', 'PLAN_SCOPE_UNAVAILABLE',
      'PLAN_SCOPE_CHANGED', 'PLAN_NOT_READY', 'PLAN_EVIDENCE_UNAVAILABLE', 'PLAN_EXECUTION_UNAVAILABLE',
      'PLAN_VERSION_ROLLBACK', 'PLAN_DIGEST_CONFLICT']));
}

export async function readCloudSourceStatistics(options = {}, query = {}) {
  const requestId = crypto.randomUUID();
  const startedAt = performance.now();
  const publicCodes = new Set(['CHILD_NOT_FOUND', 'SOURCE_STATISTICS_INVALID', 'SOURCE_STATISTICS_CONTEXT_CHANGED',
    'SOURCE_STATISTICS_UNAVAILABLE', 'SOURCE_STATISTICS_RESPONSE_LIMIT', 'APPLICATION_SOURCE_UNAVAILABLE',
    'APPLICATION_SCOPE_UNAVAILABLE', 'APPLICATION_DATABASE_MEMORY_LIMIT', 'APPLICATION_SCHEMA_UNAVAILABLE',
    'APPLICATION_ACCOUNT_CHILD_SCOPE_MISMATCH',
    'APPLICATION_STATISTICS_SOURCE_LIMIT', 'APPLICATION_STATISTICS_ROW_LIMIT', 'APPLICATION_STATISTICS_DURATION_OVERFLOW',
    'APPLICATION_STATISTICS_CHUNKS_MISSING', 'APPLICATION_STATISTICS_HASH_MISMATCH', 'APPLICATION_STATISTICS_INVALID_PUBLICATION',
    'APPLICATION_STATISTICS_NOT_AVAILABLE', 'APPLICATION_STATISTICS_UNAVAILABLE', 'APPLICATION_STATISTICS_INCOMPLETE',
    'APPLICATION_STATISTICS_SOURCE_UNAVAILABLE', 'APPLICATION_QUOTA_USAGE_INCOMPLETE']);
  const finish = (result, stage, response) => ({ ...result, diagnostic: { requestId,
    source: query.source === 'application' ? 'application' : 'web', details: query.includeSources === true,
    hasProof: query.sourceProof != null, elapsedMs: Math.round(performance.now() - startedAt),
    stage, httpStatus: response?.httpStatus ?? null,
    publicCode: publicCodes.has(response?.publicCode) ? response.publicCode : null } });
  let body, includeSources;
  try {
    const transport = sourceStatisticsContract.readQuotaBucketsCloudRequest(query);
    includeSources = transport.includeSources;
    if (includeSources && !(typeof options.childId === 'string' && options.childId)) throw Error('missing expected child');
    body = { ...transport.query, ...(includeSources ? { includeSources: true } : {}),
      ...(Object.hasOwn(transport, 'sourceProof') ? { sourceProof: transport.sourceProof } : {}) };
  } catch (_) { return finish({ ok: false, errorCode: 'source_statistics_invalid_query' }, 'format'); }
  if (new TextEncoder().encode(JSON.stringify(body)).length > 16384) {
    return finish({ ok: false, errorCode: 'source_statistics_size_limit' }, 'size');
  }
  const response = await readCapturedSharedDeviceJson(options, '/device/source-statistics', body, publicCodes, requestId);
  if (!response.ok) return finish({ ok: false, errorCode: response.publicCode || response.errorCode }, response.stage, response);
  const expected = { source: query.source, childId: options.childId, fromDate: query.fromDate, toDate: query.toDate };
  const snapshot = includeSources && Object.hasOwn(response.value || {}, 'snapshot') ? response.value.snapshot : response.value;
  if (snapshot && typeof snapshot === 'object' && ['source', 'childId', 'fromDate', 'toDate'].some(key =>
    typeof snapshot[key] === 'string' && snapshot[key] !== expected[key])) {
    return finish({ ok: false, errorCode: 'source_statistics_invalid_response' }, 'scope', response);
  }
  try {
    const result = includeSources ? sourceStatisticsContract.readQuotaBucketsCloudResponse(response.value, expected)
      : { snapshot: sourceStatisticsContract.validateQuotaBucketsSnapshot(snapshot, expected) };
    return finish({ ok: true, ...result }, includeSources && !result.applicationSources
      ? response.value?.applicationSources == null ? 'details_missing' : 'details_invalid' : 'accepted', response);
  } catch (_) { return finish({ ok: false, errorCode: 'source_statistics_invalid_response' }, 'format', response); }
}
export async function requestCloudSharedWebSourceBindingV2(options = {}, scopeProof, attemptId = null) {
  if (!scopeProof || new TextEncoder().encode(JSON.stringify(scopeProof)).length > 1800)
    return { ok: false, errorCode: 'INVALID_WEB_SOURCE_SCOPE' };
  const errors = new Set(['INVALID_WEB_SOURCE_SCOPE', 'INVALID_WEB_SOURCE_PROOF', 'INVALID_WEB_SOURCE_BINDING',
    'INVALID_WEB_SOURCE_KEY', 'WEB_SOURCE_SCOPE_MISMATCH', 'WEB_SOURCE_PROOF_EXPIRED', 'WEB_SOURCE_PROOF_SIGNATURE_INVALID',
    'WEB_SOURCE_ASSIGNMENT_CHANGED', 'WEB_SOURCE_BINDING_CONFLICT', 'WEB_SOURCE_BINDING_UNAVAILABLE',
    'SHARED_ACCESS_ASSIGNMENT_UNAVAILABLE', 'SHARED_ACCESS_BINDING_CHANGED', 'SHARED_ACCESS_POLICY_CHANGED',
    'SHARED_WEB_SYNC_UNAVAILABLE', 'WEB_SOURCE_CONTEXT_CHANGED', 'WEB_SOURCE_PROOF_REQUIRED', 'SOURCE_SCOPE_LIMIT']);
  const header = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(attemptId || '')
    ? attemptId : null;
  return readCapturedSharedDeviceJson(options, '/device/shared-web-source-binding/v2', { scopeProof }, errors, header);
}


export async function readCloudSharedAccessPolicyV2(options = {}) {
  const response = await readCapturedSharedDeviceJson(options, '/device/shared-access/v2');
  if (!response.ok) return response;
  const result = response.value;
  if (!result || result.schemaVersion !== 2 || Object.keys(result).length !== 3 || !Object.hasOwn(result, 'policy')
    || typeof result.profileId !== 'string' || !result.profileId) return { ok: false, errorCode: 'shared_access_invalid_policy' };
  return { ok: true, profileId: result.profileId, policy: result.policy };
}


async function requireRuntimeActivation() {
  const activation = await getRuntimeActivationStateSafe();
  applyActivationCloudEndpoint(activation);
  if (activation.activated === true) return { ok: true, activation };
  return {
    ok: false,
    activation,
    reason: activation.reason || 'runtime_activation_required',
    privacyConsentRequired: activation.privacyConsentRequired === true,
  };
}

async function requireIdentityRecoveryActivation() {
  const runtime = await requireRuntimeActivation();
  if (!runtime.ok) return runtime;
  if (runtime.activation?.activationMode === 'managed_policy' && runtime.activation?.managedPolicy?.allowIdentityRecovery === false) {
    return { ok: false, activation: runtime.activation, reason: 'identity_recovery_disabled_by_policy' };
  }
  return runtime;
}

async function getChromeProfileIdentity() {
  try {
    const activation = await requireIdentityRecoveryActivation();
    if (!activation.ok) {
      return { ok: false, reason: activation.reason || 'runtime_activation_required' };
    }
    if (!chrome.identity?.getProfileUserInfo) {
      return { ok: false, reason: 'identity_api_unavailable' };
    }
    const info = await chrome.identity.getProfileUserInfo({ accountStatus: 'ANY' });
    const id = typeof info?.id === 'string' ? info.id.trim() : '';
    const email = typeof info?.email === 'string' ? info.email.trim().toLowerCase() : '';
    if (!id) return { ok: false, reason: 'identity_empty', email: email || null };
    return { ok: true, id, email: email || null };
  } catch (error) {
    return { ok: false, reason: 'identity_read_failed', error: error?.message || String(error) };
  }
}

async function writeChromeIdentityStatus(status = {}) {
  await cloudStorageSet({
    [CLOUD_CONFIG.KEYS.CHROME_IDENTITY_STATUS]: {
      ...status,
      platform: getClientPlatform(),
      updatedAt: Date.now(),
    },
  }).catch(() => {});
}

function buildDeviceIdentityPayload(identity) {
  return {
    chromeIdentityId: identity?.id || null,
    platform: getClientPlatform(),
    browser: getClientBrowserName(),
    extensionVersion: getCloudClientVersion(),
    deviceNameHint: `${getClientPlatform()} Chrome`,
  };
}

function buildManagedRecoveryPayload(managedPolicy) {
  return {
    tenantId: managedPolicy?.tenantId || null,
    devicePolicyId: managedPolicy?.devicePolicyId || null,
    platform: getClientPlatform(),
    browser: getClientBrowserName(),
    extensionVersion: getCloudClientVersion(),
    deviceNameHint: `${getClientPlatform()} Chrome`,
  };
}
async function tryManagedDeviceTokenBootstrap(activation, reason = 'sync') {
  const managedPolicy = activation?.managedPolicy;
  const managedDeviceToken = typeof managedPolicy?.managedDeviceToken === 'string'
    ? managedPolicy.managedDeviceToken.trim()
    : '';
  if (activation?.activationMode !== 'managed_policy' || !managedDeviceToken) {
    return { ok: false, skipped: true, reason: 'managed_device_token_unavailable' };
  }

  logDeviceRecoveryEvent('info', 'managed_device_token_adoption_started', 'Managed device token adoption started', {
    reason,
    hasManagedDeviceToken: true,
  });

  try {
    // Validate the candidate credential without changing the live binding first.
    const response = await readCapturedSharedDeviceJson({ apiBase: getCloudApiBase(), deviceToken: managedDeviceToken },
      '/device/config');
    if (!response.ok) throw Error(response.errorCode || 'managed_device_token_failed');
    const result = response.value;
    const profileId = typeof result?.profile_id === 'string' && result.profile_id.trim() ? result.profile_id.trim() : null;
    const deviceId = typeof result?.device_id === 'string' && result.device_id.trim() ? result.device_id.trim() : null;
    if (!profileId || !deviceId) {
      throw new Error('Managed device token config response missing profile_id or device_id');
    }
    await persistRecoveredBinding({
      device_token: managedDeviceToken,
      device_id: deviceId,
      profile_id: profileId,
      profile_name: result?.profile_name || result?.profileName || null,
      account_email: result?.account_email || result?.accountEmail || null,
    }, 'managed_device_token');
    await saveRecoveryState({
      status: 'managed_device_token_adopted',
      source: 'managed_device_token',
      lastError: null,
      lastRecoveredAt: Date.now(),
    });
    logDeviceRecoveryEvent('info', 'managed_device_token_adopted', 'Managed device token adopted successfully', {
      hasDeviceId: true,
      hasProfileId: true,
    });
    return { ok: true, recovered: true, source: 'managed_device_token' };
  } catch (error) {
    if (error?.code === 'DEVICE_UNBOUND') {
      return { ok: false, terminal: true, reason: 'device_unbound' };
    }
    await saveRecoveryState({
      status: 'managed_device_token_failed',
      source: 'managed_device_token',
      lastError: error?.message || String(error),
      lastAttemptAt: Date.now(),
    });
    logDeviceRecoveryEvent('error', 'managed_device_token_failed', 'Managed device token adoption failed', {
      error: error?.message || String(error),
      status: error?.status || null,
      code: error?.code || null,
    });
    return { ok: false, reason: 'managed_device_token_failed', error: error?.message || String(error) };
  }
}

async function tryManagedPolicyRecovery(activation, reason = 'sync') {
  const managedPolicy = activation?.managedPolicy;
  if (activation?.activationMode !== 'managed_policy') {
    return { ok: false, skipped: true, reason: 'managed_policy_recovery_unavailable' };
  }

  const tokenResult = await tryManagedDeviceTokenBootstrap(activation, reason);
  if (tokenResult?.recovered || tokenResult?.terminal) return tokenResult;
  if (managedPolicy?.managedDeviceToken) return tokenResult;

  if (!managedPolicy?.tenantId || !managedPolicy?.devicePolicyId) {
    return { ok: false, skipped: true, reason: 'legacy_managed_policy_recovery_unavailable' };
  }
  logDeviceRecoveryEvent('info', 'managed_device_recovery_attempt_started', 'Legacy managed policy device recovery attempt started', {
    reason,
  });
  const result = await cloudAnonymousRequest('POST', '/device/managed-recover/bootstrap', buildManagedRecoveryPayload(managedPolicy));
  logDeviceRecoveryEvent(result?.status === 'RECOVERED' ? 'info' : 'warning', 'managed_device_recovery_bootstrap_result', 'Legacy managed policy device recovery returned a result', {
    status: result?.status || result?.code || 'unknown',
  });
  if (result?.status === 'RECOVERED') {
    await persistRecoveredBinding(result, 'legacy_managed_policy_recovery');
    return { ok: true, recovered: true, source: 'legacy_managed_policy' };
  }
  if (result?.status === 'DEVICE_UNBOUND' || result?.code === 'DEVICE_UNBOUND') {
    await clearCloudBindingState('managed_recovery_unbound');
    return { ok: false, terminal: true, reason: 'device_unbound' };
  }
  const status = result?.status || result?.code || 'not_recovered';
  await saveRecoveryState({ status, lastError: status, reason: 'legacy_managed_policy_recovery' });
  return { ok: false, recovered: false, reason: status, status };
}

function logDeviceRecoveryEvent(level, eventCode, message, details = {}) {
  logClientEventBestEffort({
    level,
    category: 'cloud',
    eventCode,
    module: 'infra/cloud-sync',
    message,
    details: {
      platform: getClientPlatform(),
      deviceId: syncState.deviceId || null,
      profileId: syncState.profileId || null,
      ...details,
    },
  });
}

function normalizeConnectionError(error, endpoint) {
  const status = Number(error?.status || 0) || null;
  const code = error?.code || error?.response?.code || null;
  const message = error?.name === 'AbortError'
    ? `request timeout after ${CLOUD_CONFIG.REQUEST_TIMEOUT_MS}ms`
    : (error?.message || String(error || 'unknown_error'));
  return {
    endpoint,
    status,
    code,
    message,
    response: error?.response || null,
    at: Date.now(),
  };
}

async function updateCloudConnectionState(patch) {
  try {
    const storage = await chrome.storage.local.get(CLOUD_CONFIG.KEYS.CONNECTION_STATE);
    const previous = storage?.[CLOUD_CONFIG.KEYS.CONNECTION_STATE] || {};
    await cloudStorageSet({
      [CLOUD_CONFIG.KEYS.CONNECTION_STATE]: {
        ...previous,
        ...patch,
        updatedAt: Date.now(),
      },
    });
  } catch (_) {
    // Connection diagnostics must never affect sync.
  }
}

async function markCloudConnectionAttempt(endpoint) {
  await updateCloudConnectionState({
    lastAttemptAt: Date.now(),
    lastEndpoint: endpoint,
    deviceId: syncState.deviceId || null,
    profileId: syncState.profileId || null,
    hasDeviceToken: !!syncState.deviceToken,
  });
}

async function markCloudConnectionSuccess(endpoint, status = 200, requestBinding = null) {
  noteRawUploadConnectivity(endpoint, requestBinding);
  await updateCloudConnectionState({
    lastSuccessAt: Date.now(),
    lastEndpoint: endpoint,
    lastStatus: status,
    lastError: null,
    consecutiveFailures: 0,
    deviceId: syncState.deviceId || null,
    profileId: syncState.profileId || null,
    hasDeviceToken: !!syncState.deviceToken,
  });
}

function isCurrentUploadBinding(binding) {
  return binding?.token === syncState.deviceToken && binding?.deviceId === syncState.deviceId
    && binding?.profileId === syncState.profileId && binding?.apiBase === getCloudApiBase();
}

function noteRawUploadConnectivity(path, binding) {
  // An upload's own transport success, possibly with a missing ACK, cannot unlock raw retries.
  if (path === '/device/usage-segments/v1' || path === '/device/media-segments/v1') return;
  if (isCurrentUploadBinding(binding)) rawUploadConnectivity = { ...binding, at: Date.now() };
}

async function markCloudConnectionFailure(endpoint, error) {
  try {
    const storage = await chrome.storage.local.get(CLOUD_CONFIG.KEYS.CONNECTION_STATE);
    const previous = storage?.[CLOUD_CONFIG.KEYS.CONNECTION_STATE] || {};
    await updateCloudConnectionState({
      lastFailureAt: Date.now(),
      lastEndpoint: endpoint,
      lastError: normalizeConnectionError(error, endpoint),
      consecutiveFailures: Number(previous.consecutiveFailures || 0) + 1,
      deviceId: syncState.deviceId || null,
      profileId: syncState.profileId || null,
      hasDeviceToken: !!syncState.deviceToken,
    });
  } catch (_) {
    // Connection diagnostics must never affect sync.
  }
}

function isDeviceUnboundPayload(payload) {
  return payload?.code === 'DEVICE_UNBOUND' || (payload?.bound === false && payload?.reason === 'unbound');
}

async function clearCloudBindingState(reason = 'device_unbound') {
  rawUploadConnectivity = null;
  syncState.deviceToken = null;
  syncState.deviceId = null;
  syncState.profileId = null;
  await cloudStorageSet({
    [CLOUD_CONFIG.KEYS.DEVICE_TOKEN]: null,
    [CLOUD_CONFIG.KEYS.DEVICE_ID]: null,
    [CLOUD_CONFIG.KEYS.PROFILE_ID]: null,
  });
  console.warn('[Cloud] Device explicitly unbound by cloud, cleared binding state:', reason);
  chrome.runtime.sendMessage({ type: 'DEVICE_UNBOUND', reason }).catch(() => {});
}

function makeDeviceUnboundError(message = 'Device unbound') {
  const error = new Error(message);
  error.code = 'DEVICE_UNBOUND';
  error.nonRetryable = true;
  return error;
}

async function usageSegmentCountForDate(date) {
  try {
    const segments = await getUsageSegmentsByDate(date);
    return Array.isArray(segments) ? segments.length : 0;
  } catch (error) {
    logClientEventBestEffort({
      level: 'error',
      category: 'storage',
      eventCode: 'cloud_stats_segment_check_failed',
      module: 'infra/cloud-sync',
      message: error?.message || 'Failed to check usage segments before stats upload',
      details: { date },
    });
    return null;
  }
}

function safeDecodeCredentials(encoded) {
  if (typeof encoded !== 'string' || !encoded) return null;
  try {
    const raw = atob(encoded);
    const idx = raw.indexOf(':');
    if (idx <= 0) return null;
    const email = raw.slice(0, idx).trim();
    const password = raw.slice(idx + 1);
    if (!email || !password) return null;
    return { email, password };
  } catch (_) {
    return null;
  }
}

async function saveAccountSession({ token, refreshToken, email }) {
  const updates = {};
  if (token) updates[CLOUD_CONFIG.KEYS.ACCOUNT_TOKEN] = token;
  if (refreshToken) updates[CLOUD_CONFIG.KEYS.ACCOUNT_REFRESH_TOKEN] = refreshToken;
  if (email) updates[CLOUD_CONFIG.KEYS.ACCOUNT_EMAIL] = String(email).trim().toLowerCase();
  updates[CLOUD_CONFIG.KEYS.CREDENTIALS] = null;
  await cloudStorageSet(updates);
  return token || null;
}

async function refreshAccountSession(refreshToken) {
  if (!refreshToken) return null;
  const resp = await fetch(`${getCloudApiBase()}/auth/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken }),
  });
  if (!resp.ok) return null;
  const data = await resp.json().catch(() => null);
  if (!data?.token) return null;
  await saveAccountSession({
    token: data.token,
    refreshToken: data.refreshToken || refreshToken,
  });
  return data.token;
}

async function loginWithLegacyCredentials(encodedCredentials) {
  const creds = safeDecodeCredentials(encodedCredentials);
  if (!creds) return null;
  const resp = await fetch(`${getCloudApiBase()}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: creds.email, password: creds.password }),
  });
  if (!resp.ok) return null;
  const data = await resp.json().catch(() => null);
  if (!data?.token) return null;
  await saveAccountSession({
    token: data.token,
    refreshToken: data.refreshToken || null,
    email: creds.email,
  });
  return data.token;
}

function isAccountTokenLikelyExpired(token) {
  try {
    const body = String(token || '').split('.')[1];
    if (!body) return false;
    const json = JSON.parse(atob(body.replace(/-/g, '+').replace(/_/g, '/')));
    return Number(json?.exp || 0) > 0 && Number(json.exp) <= Math.floor(Date.now() / 1000);
  } catch (_) {
    return false;
  }
}

export async function getAccountTokenForCloudAccount() {
  const storage = await chrome.storage.local.get([
    CLOUD_CONFIG.KEYS.ACCOUNT_TOKEN,
    CLOUD_CONFIG.KEYS.ACCOUNT_REFRESH_TOKEN,
    CLOUD_CONFIG.KEYS.CREDENTIALS,
  ]);
  const storedToken = storage[CLOUD_CONFIG.KEYS.ACCOUNT_TOKEN] || null;
  if (storedToken && !isAccountTokenLikelyExpired(storedToken)) return storedToken;

  const refreshed = await refreshAccountSession(storage[CLOUD_CONFIG.KEYS.ACCOUNT_REFRESH_TOKEN]);
  if (refreshed) return refreshed;

  const migrated = await loginWithLegacyCredentials(storage[CLOUD_CONFIG.KEYS.CREDENTIALS]);
  if (migrated) return migrated;
  return null;
}

async function hydrateDeviceIdFromBindIfMissing() {
  if (syncState.deviceId || !syncState.deviceToken || !syncState.profileId) {
    return false;
  }

  try {
    const accountToken = await getAccountTokenForCloudAccount();
    if (!accountToken) {
      console.warn('[Cloud] cloud_device_id missing and no account session available to hydrate');
      return false;
    }

    const bindResp = await fetch(`${getCloudApiBase()}/device/bind`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${accountToken}`
      },
      body: JSON.stringify({
        profile_id: syncState.profileId,
        device_name: 'Chrome Extension',
        device_token: syncState.deviceToken,
      }),
    });
    if (!bindResp.ok) {
      const bindError = await bindResp.json().catch(() => null);
      if (isDeviceUnboundPayload(bindError)) {
        await clearCloudBindingState('hydrate_bind_unbound');
        throw makeDeviceUnboundError(bindError?.error || 'Device unbound');
      }
      console.warn('[Cloud] cloud_device_id hydrate bind failed:', bindResp.status);
      return false;
    }

    const bindData = await bindResp.json().catch(() => null);
    const maybeDeviceId = typeof bindData?.device_id === 'string' && bindData.device_id.trim()
      ? bindData.device_id.trim()
      : null;
    if (!maybeDeviceId) {
      console.warn('[Cloud] cloud_device_id hydrate succeeded but response has no device_id');
      return false;
    }

    await ledgerBinding.change({ cloud_device_id: maybeDeviceId,
      cloud_device_token: syncState.deviceToken, cloud_profile_id: syncState.profileId });
    syncState.deviceId = maybeDeviceId;
    console.log('[Cloud] Hydrated cloud_device_id via bind fallback');
    return true;
  } catch (e) {
    console.warn('[Cloud] cloud_device_id hydrate failed:', e?.message || e);
    return false;
  }
}

export function getSyncState() {
  return { ...syncState };
}

export function getCloudConfig() {
  return { ...CLOUD_CONFIG };
}

export async function hydrateCloudSyncStateFromStorage() {
  const storage = await chrome.storage.local.get([
    CLOUD_CONFIG.KEYS.DEVICE_TOKEN,
    CLOUD_CONFIG.KEYS.DEVICE_ID,
    CLOUD_CONFIG.KEYS.PROFILE_ID,
    CLOUD_CONFIG.KEYS.CONFIG_VERSION,
    CLOUD_CONFIG.KEYS.PROFILE_CONFIG_VERSION,
    CLOUD_CONFIG.KEYS.SYSTEM_ACCESS_VERSION,
    CLOUD_CONFIG.KEYS.ACCOUNTING_CORRECTIONS_REVISION,
    CLOUD_CONFIG.KEYS.MONITORING_ENABLED,
    CLOUD_CONFIG.KEYS.V1_SYNC_ENABLED,
  ]);

  syncState.deviceToken = storage[CLOUD_CONFIG.KEYS.DEVICE_TOKEN] || null;
  syncState.deviceId = storage[CLOUD_CONFIG.KEYS.DEVICE_ID] || null;
  syncState.profileId = storage[CLOUD_CONFIG.KEYS.PROFILE_ID] || null;
  if (!isCurrentUploadBinding(rawUploadConnectivity)) rawUploadConnectivity = null;
  syncState.lastConfigVersion = storage[CLOUD_CONFIG.KEYS.CONFIG_VERSION] || 0;
  syncState.lastProfileConfigVersion = storage[CLOUD_CONFIG.KEYS.PROFILE_CONFIG_VERSION] || 0;
  syncState.lastSystemAccessVersion = storage[CLOUD_CONFIG.KEYS.SYSTEM_ACCESS_VERSION] || 0;
  syncState.lastAccountingCorrectionsRevision = storage[CLOUD_CONFIG.KEYS.ACCOUNTING_CORRECTIONS_REVISION] || '';
  syncState.monitoringEnabled = storage[CLOUD_CONFIG.KEYS.MONITORING_ENABLED] ?? 1;

  const v1Stored = storage[CLOUD_CONFIG.KEYS.V1_SYNC_ENABLED];
  statsFoundationV1SyncEnabled = typeof v1Stored === 'boolean' ? v1Stored : true;
  syncState.v1SyncEnabled = statsFoundationV1SyncEnabled;
  if (typeof v1Stored !== 'boolean') {
    await cloudStorageSet({
      [CLOUD_CONFIG.KEYS.V1_SYNC_ENABLED]: statsFoundationV1SyncEnabled,
    }).catch(() => {});
  }

  return getSyncState();
}

function pickFirstArray(source, keys) {
  for (const key of keys) {
    const value = source?.[key];
    if (Array.isArray(value)) return value;
  }
  return null;
}

function normalizeCloudRulesConfig(cloudConfig) {
  const cfg = { ...(cloudConfig || {}) };

  const defaultStudySites = pickFirstArray(cfg, [
    'defaultStudySites',
    'defaultStudyList',
    'systemConfiguredStudySites',
    'systemConfiguredStudyList',
  ]);
  const defaultCompositeSites = pickFirstArray(cfg, [
    'defaultCompositeSites',
    'defaultCompositeList',
    'systemConfiguredCompositeSites',
    'systemConfiguredCompositeList',
  ]);
  const defaultRestrictedEntertainmentSites = pickFirstArray(cfg, [
    'defaultRestrictedEntertainmentSites',
    'defaultRestrictedEntertainmentList',
    'systemConfiguredRestrictedEntertainmentSites',
    'systemConfiguredRestrictedEntertainmentList',
  ]);
  const defaultBlockedSites = pickFirstArray(cfg, [
    'defaultBlockedSites',
    'defaultBlockedList',
    'defaultUnsafeSites',
    'defaultUnsafeList',
    'systemConfiguredBlockedSites',
    'systemConfiguredBlockedList',
    'systemConfiguredUnsafeSites',
    'systemConfiguredUnsafeList',
  ]);
  const defaultUserCompositeSites = pickFirstArray(cfg, [
    'defaultUserCompositeSites',
    'defaultUserCompositeList',
    'recommendedCompositeSites',
  ]);

  if (defaultStudySites) cfg.defaultStudySites = defaultStudySites;
  if (defaultCompositeSites) cfg.defaultCompositeSites = defaultCompositeSites;
  if (defaultRestrictedEntertainmentSites) cfg.defaultRestrictedEntertainmentSites = defaultRestrictedEntertainmentSites;
  if (defaultBlockedSites) cfg.defaultBlockedSites = defaultBlockedSites;
  if (defaultUserCompositeSites) cfg.defaultUserCompositeSites = defaultUserCompositeSites;

  return normalizeRuntimeSiteAccessConfig(cfg, { fallbackConfig: DEFAULT_CONFIG }).config;
}

const DEFAULT_SITE_LIST_FIELD_GROUPS = {
  study: [
    'defaultStudySites',
    'defaultStudyList',
    'systemConfiguredStudySites',
    'systemConfiguredStudyList',
  ],
  composite: [
    'defaultCompositeSites',
    'defaultCompositeList',
    'defaultUserCompositeSites',
    'defaultUserCompositeList',
    'recommendedCompositeSites',
    'systemConfiguredCompositeSites',
    'systemConfiguredCompositeList',
    'systemConfiguredUserCompositeSites',
    'systemConfiguredUserCompositeList',
  ],
  restricted: [
    'defaultRestrictedEntertainmentSites',
    'defaultRestrictedEntertainmentList',
    'systemConfiguredRestrictedEntertainmentSites',
    'systemConfiguredRestrictedEntertainmentList',
  ],
  blocked: [
    'defaultBlockedSites',
    'defaultBlockedList',
    'defaultUnsafeSites',
    'defaultUnsafeList',
    'systemConfiguredBlockedSites',
    'systemConfiguredBlockedList',
    'systemConfiguredUnsafeSites',
    'systemConfiguredUnsafeList',
  ],
};

function localConfigMissingCloudDefaultLists(localConfig) {
  return Object.values(DEFAULT_SITE_LIST_FIELD_GROUPS).some((keys) => !pickFirstArray(localConfig, keys));
}

function responseHasCloudDefaultLists(remoteConfig) {
  return Object.values(DEFAULT_SITE_LIST_FIELD_GROUPS).some((keys) => !!pickFirstArray(remoteConfig, keys));
}

function downtimeConfigNeedsRepair(remoteConfig, localConfig) {
  const remote = readDowntimeConfig(remoteConfig?.downtimeConfig);
  const local = readDowntimeConfig(localConfig?.downtimeConfig);
  if (!remote.ok) return false;
  return !local.ok || JSON.stringify(remote.config) !== JSON.stringify(local.config);
}

function shouldSaveDespiteVersionSkip(remoteConfig, localConfig, allowDowntimeRepair = false) {
  if (allowDowntimeRepair && downtimeConfigNeedsRepair(remoteConfig, localConfig)) return true;
  if (!responseHasCloudDefaultLists(remoteConfig)) return false;
  if (!localConfigMissingCloudDefaultLists(localConfig)) return false;
  for (const keys of Object.values(DEFAULT_SITE_LIST_FIELD_GROUPS)) {
    const localList = pickFirstArray(localConfig, keys);
    const remoteList = pickFirstArray(remoteConfig, keys);
    if (!localList && Array.isArray(remoteList)) return true;
  }
  return false;
}

// ── Cloud request ───────────────────────────────────────────────────────────────

// Auxiliary read-only evidence for BrowserBridge. It must not update normal cloud-sync health.
export async function readDeviceCorrectionEvidenceWeek() {
  if (!syncState.deviceToken) throw new Error('CORRECTION_EVIDENCE_UNAVAILABLE');
  const items = [];
  let anchorAtMs = null;
  let expectedRevision = null;
  let expectedTotal = null;
  let expectedWeek = null;
  for (let offset = 0, page = 0; page < 100; page++) {
    const params = new URLSearchParams({ offset: String(offset) });
    if (anchorAtMs !== null) params.set('anchorAtMs', String(anchorAtMs));
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8_000);
    let result;
    try {
      const response = await fetch(`${getCloudApiBase()}/device/usage-accounting-corrections/v2?${params}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${syncState.deviceToken}` },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error('CORRECTION_EVIDENCE_UNAVAILABLE');
      result = await response.json();
    } catch (_) {
      throw new Error('CORRECTION_EVIDENCE_UNAVAILABLE');
    } finally {
      clearTimeout(timeout);
    }
    if (!result || result.schemaVersion !== 2 || !Array.isArray(result.items)
      || !Number.isSafeInteger(result.anchorAtMs) || !Number.isSafeInteger(result.total)
      || typeof result.revision !== 'string') throw new Error('CORRECTION_EVIDENCE_INCOMPLETE');
    const week = `${result.weekStart}:${result.weekEnd}`;
    if (anchorAtMs === null) {
      anchorAtMs = result.anchorAtMs;
      expectedRevision = result.revision;
      expectedTotal = result.total;
      expectedWeek = week;
    } else if (result.anchorAtMs !== anchorAtMs || result.revision !== expectedRevision
      || result.total !== expectedTotal || week !== expectedWeek) {
      throw new Error('CORRECTION_EVIDENCE_REVISION_CHANGED');
    }
    items.push(...result.items);
    if (result.nextOffset === null) {
      if (items.length !== expectedTotal) throw new Error('CORRECTION_EVIDENCE_INCOMPLETE');
      return { items, revision: expectedRevision, weekStart: result.weekStart, weekEnd: result.weekEnd };
    }
    if (!Number.isSafeInteger(result.nextOffset) || result.nextOffset !== items.length
      || result.items.length === 0) throw new Error('CORRECTION_EVIDENCE_INCOMPLETE');
    offset = result.nextOffset;
  }
  throw new Error('CORRECTION_EVIDENCE_INCOMPLETE');
}

// BrowserBridge-only temporary interval evidence; never modifies sync/outbox/ledger state.
export async function readDeviceIntervalEvidenceDay(date) {
  if (!syncState.deviceToken) throw new Error('INTERVAL_EVIDENCE_UNAVAILABLE');
  const items = [];
  let anchorAtMs = null;
  let revision = null;
  let total = null;
  let week = null;
  for (let offset = 0, page = 0; page < 100; page++) {
    const params = new URLSearchParams({ date, offset: String(offset) });
    if (anchorAtMs !== null) params.set('anchorAtMs', String(anchorAtMs));
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8_000);
    let result;
    try {
      const response = await fetch(`${getCloudApiBase()}/device/usage-interval-evidence/v3?${params}`, {
        method: 'GET', headers: { Authorization: `Bearer ${syncState.deviceToken}` }, signal: controller.signal,
      });
      if (!response.ok) throw new Error('INTERVAL_EVIDENCE_UNAVAILABLE');
      result = await response.json();
    } finally { clearTimeout(timeout); }
    if (!result || result.schemaVersion !== 3 || result.date !== date || !Array.isArray(result.items)
      || result.items.length > 100 || !Number.isSafeInteger(result.anchorAtMs)
      || !Number.isSafeInteger(result.total) || result.total < 0 || result.total > 10000
      || typeof result.revision !== 'string' || typeof result.weekStart !== 'string'
      || typeof result.weekEnd !== 'string') throw new Error('INTERVAL_EVIDENCE_INCOMPLETE');
    const resultWeek = `${result.weekStart}:${result.weekEnd}`;
    if (anchorAtMs === null) {
      anchorAtMs = result.anchorAtMs; revision = result.revision; total = result.total; week = resultWeek;
    } else if (anchorAtMs !== result.anchorAtMs || revision !== result.revision
      || total !== result.total || week !== resultWeek) throw new Error('INTERVAL_EVIDENCE_REVISION_CHANGED');
    items.push(...result.items);
    if (result.nextOffset === null) {
      if (items.length !== total) throw new Error('INTERVAL_EVIDENCE_INCOMPLETE');
      return { date, items, revision, weekStart: result.weekStart, weekEnd: result.weekEnd };
    }
    if (!Number.isSafeInteger(result.nextOffset) || result.nextOffset !== items.length
      || result.items.length === 0) throw new Error('INTERVAL_EVIDENCE_INCOMPLETE');
    offset = result.nextOffset;
  }
  throw new Error('INTERVAL_EVIDENCE_INCOMPLETE');
}

async function cloudRequest(method, path, body = null, retries = 3, signal = null) {
  if (!syncState.deviceToken) {
    throw new Error('No device token');
  }
  const captured = { token: syncState.deviceToken, deviceId: syncState.deviceId,
    profileId: syncState.profileId, apiBase: getCloudApiBase() };
  const assertBinding = () => {
    if (captured.token !== syncState.deviceToken || captured.deviceId !== syncState.deviceId
        || captured.profileId !== syncState.profileId || captured.apiBase !== getCloudApiBase()) {
      throw Object.assign(new Error('ledger_binding_changed'), { nonRetryable: true });
    }
  };

  let lastError = null;
  const batchId = createCloudRequestId('batch');
  await markCloudConnectionAttempt(path);
  for (let attempt = 0; attempt < retries; attempt++) {
    assertBinding();
    if (signal?.aborted) throw new DOMException('Optional request cancelled', 'AbortError');
    const controller = new AbortController();
    let timedOut = false;
    let rejectCancellation;
    const cancelled = new Promise((_, reject) => { rejectCancellation = reject; });
    const abort = () => {
      controller.abort();
      const error = new Error(timedOut
        ? `request timeout after ${CLOUD_CONFIG.REQUEST_TIMEOUT_MS}ms` : 'Optional request cancelled');
      error.name = 'AbortError';
      rejectCancellation(error);
    };
    signal?.addEventListener('abort', abort, { once: true });
    const timeoutId = setTimeout(() => { timedOut = true; abort(); }, CLOUD_CONFIG.REQUEST_TIMEOUT_MS);
    const requestId = syncState.currentRequestId || createCloudRequestId('request');
    try {
      const headers = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${captured.token}`,
      };
      const clientVersion = getCloudClientVersion();
      if (clientVersion) headers['X-TimeOnChrome-Version'] = clientVersion;
      if (captured.deviceId) headers['X-TimeOnChrome-Device-Id'] = captured.deviceId;
      if (requestId) headers['X-TimeOnChrome-Request-Id'] = requestId;
      const options = {
        method,
        signal: controller.signal,
        headers,
      };

      if (body) {
        options.body = JSON.stringify(body);
      }

      const resp = await Promise.race([fetch(`${captured.apiBase}${path}`, options), cancelled]);

      if (resp.ok) {
        const contentType = resp.headers.get('content-type');
        if (contentType && contentType.includes('application/json')) {
          const payload = await Promise.race([resp.json(), cancelled]);
          clearTimeout(timeoutId);
          assertBinding();
          if (isDeviceUnboundPayload(payload)) {
            await clearCloudBindingState('cloud_response_unbound');
            throw makeDeviceUnboundError(payload?.error || 'Device unbound');
          }
          await markCloudConnectionSuccess(path, resp.status, captured);
          try {
            if (Array.isArray(body?.segments) && typeof safeUploadFailureEvidence === 'function') {
              const ack = parseSegmentUploadAck(payload, body.segments.map(s => s.id));
              if (ack.rejected.length || ack.missingIds.length) {
                const evidence = safeUploadFailureEvidence({ requestId, batchId, endpoint: path, body, status: resp.status, response: payload });
                evidence.missingAckIds = ack.missingIds.slice(0, 5);
                void logCloudFailureIncidentBestEffort({ scope: evidence.endpoint, error: ack.missingIds.length ? 'upload_missing_ack' : 'segment_rejected', eventCode: 'cloud_upload_ack_incomplete', evidence });
              }
            }
          } catch (_) { /* Evidence must not turn a successful upload into a failure. */ }
          return payload;
        }
        clearTimeout(timeoutId);
        assertBinding();
        await markCloudConnectionSuccess(path, resp.status, captured);
        return { success: true };
      }

      const responseText = await Promise.race([resp.text().catch(() => ''), cancelled]);
      clearTimeout(timeoutId);
      assertBinding();
      let err = { error: `HTTP ${resp.status}` };
      if (responseText) {
        try {
          err = JSON.parse(responseText);
        } catch {
          err = { error: responseText.slice(0, 300) };
        }
      }
      if (isDeviceUnboundPayload(err)) {
        await clearCloudBindingState('cloud_error_unbound');
        throw makeDeviceUnboundError(err?.error || 'Device unbound');
      }
      const message = err?.error || err?.message || `HTTP ${resp.status}`;
      const nonRetryable = resp.status >= 400 && resp.status < 500 && resp.status !== 429;
      const error = new Error(`HTTP ${resp.status}: ${message}`);
      error.status = resp.status;
      error.code = err?.code || null;
      error.response = err;
      error.endpoint = path;
      if (nonRetryable) {
        error.nonRetryable = true;
      }
      throw error;

    } catch (e) {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) throw e;
      lastError = e;
      e.requestId = requestId;
      e.batchId = batchId;
      try {
        if (typeof safeUploadFailureEvidence === 'function' && path !== '/device/client-logs/v1') {
          const evidence = safeUploadFailureEvidence({ requestId, batchId, endpoint: path, body, status: e.status, response: e.response });
          void logCloudFailureIncidentBestEffort({ scope: evidence.endpoint, error: e, eventCode: 'cloud_request_failed', evidence });
        }
      } catch (_) { /* Preserve the original upload error and retry behavior. */ }
      const errorMessage = e?.name === 'AbortError'
        ? `request timeout after ${CLOUD_CONFIG.REQUEST_TIMEOUT_MS}ms`
        : e.message;
      console.error(`[Cloud] Attempt ${attempt + 1} failed:`, errorMessage);
      if (e.message.includes('expired') || e.message.includes('Unauthorized') || e.nonRetryable) {
        if (e?.code !== 'DEVICE_UNBOUND') {
          await markCloudConnectionFailure(path, e);
        }
        throw e;
      }
      if (attempt < retries - 1) {
        await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
      }
    } finally {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', abort);
    }
  }

  const rootMessage = lastError?.message || 'unknown_error';
  const error = new Error(`Max retries exceeded: ${rootMessage}`);
  error.endpoint = path;
  error.cause = lastError;
  if (lastError?.status) error.status = lastError.status;
  if (lastError?.code) error.code = lastError.code;
  if (lastError?.response) error.response = lastError.response;
  error.requestId = lastError?.requestId;
  error.batchId = batchId;
  await markCloudConnectionFailure(path, error);
  throw error;
}

const optionalCompositeEvidenceSync = createOptionalEvidenceRunner(async (signal) => {
  const local = await chrome.storage.local.get('guardian_config');
  if (signal.aborted || local.guardian_config?.compositeReviewConfig?.enabled !== true || !syncState.deviceToken || syncState.monitoringEnabled === 0) return;
  await syncCompositePageEvidence((method, path, body) => cloudRequest(method, path, body, 1, signal), { signal });
});

async function cloudAnonymousRequest(method, path, body = null, { trackConnection = true } = {}) {
  const endpoint = path.split('?')[0];
  if (trackConnection) await markCloudConnectionAttempt(endpoint);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), CLOUD_CONFIG.REQUEST_TIMEOUT_MS);
  try {
    const headers = { 'Content-Type': 'application/json' };
    const clientVersion = getCloudClientVersion();
    const requestId = syncState.currentRequestId || createCloudRequestId('recover');
    if (clientVersion) headers['X-TimeOnChrome-Version'] = clientVersion;
    if (requestId) headers['X-TimeOnChrome-Request-Id'] = requestId;
    const resp = await fetch(`${getCloudApiBase()}${path}`, {
      method,
      signal: controller.signal,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    clearTimeout(timeoutId);
    const payload = await resp.json().catch(() => null);
    if (!resp.ok) {
      const error = new Error(payload?.error || payload?.message || `HTTP ${resp.status}`);
      error.status = resp.status;
      error.code = payload?.code || null;
      error.response = payload;
      error.endpoint = endpoint;
      if (trackConnection) await markCloudConnectionFailure(endpoint, error);
      throw error;
    }
    if (trackConnection) await markCloudConnectionSuccess(endpoint, resp.status);
    return payload || { success: true };
  } catch (error) {
    clearTimeout(timeoutId);
    if (trackConnection) await markCloudConnectionFailure(endpoint, error);
    throw error;
  }
}

async function linkChromeIdentityIfPossible({ force = false } = {}) {
  const activation = await requireIdentityRecoveryActivation();
  if (!activation.ok) return { ok: false, skipped: true, reason: activation.reason || 'runtime_activation_required' };
  if (!syncState.deviceToken) return { ok: false, skipped: true, reason: 'no_device_token' };
  const storage = await chrome.storage.local.get(CLOUD_CONFIG.KEYS.IDENTITY_LINK_LAST_AT).catch(() => ({}));
  const lastAt = Number(storage?.[CLOUD_CONFIG.KEYS.IDENTITY_LINK_LAST_AT] || 0);
  if (!force && lastAt > 0 && Date.now() - lastAt < DEVICE_IDENTITY_LINK_INTERVAL_MS) {
    return { ok: true, skipped: true, reason: 'recently_linked' };
  }
  const identity = await getChromeProfileIdentity();
  if (!identity.ok) {
    await writeChromeIdentityStatus({ available: false, reason: identity.reason, error: identity.error || null });
    logClientEventBestEffort({
      level: 'warning',
      category: 'cloud',
      eventCode: 'chrome_identity_unavailable',
      module: 'infra/cloud-sync',
      message: 'Chrome profile identity is unavailable for device recovery',
      details: { reason: identity.reason, platform: getClientPlatform() },
    });
    return { ok: false, skipped: true, reason: identity.reason };
  }
  const result = await cloudRequest('POST', '/device/identity-link', buildDeviceIdentityPayload(identity), 1);
  await cloudStorageSet({ [CLOUD_CONFIG.KEYS.IDENTITY_LINK_LAST_AT]: Date.now() }).catch(() => {});
  await writeChromeIdentityStatus({ available: true, linked: result?.identityLinked !== false, reason: null });
  logDeviceRecoveryEvent('info', 'device_recovery_identity_linked', 'Chrome profile identity linked for device recovery', {
    linked: result?.identityLinked !== false,
  });
  return { ok: true, linked: result?.identityLinked !== false };
}

async function saveRecoveryState(patch = {}) {
  const storage = await chrome.storage.local.get(CLOUD_CONFIG.KEYS.RECOVERY_STATE).catch(() => ({}));
  const previous = storage?.[CLOUD_CONFIG.KEYS.RECOVERY_STATE] || {};
  await cloudStorageSet({
    [CLOUD_CONFIG.KEYS.RECOVERY_STATE]: {
      ...previous,
      ...patch,
      updatedAt: Date.now(),
    },
  }).catch(() => {});
}

async function persistRecoveredBinding(payload, source = 'device_recovery', expectedBinding = null) {
  const updates = {
    [CLOUD_CONFIG.KEYS.DEVICE_TOKEN]: payload.device_token || payload.deviceToken || null,
    [CLOUD_CONFIG.KEYS.DEVICE_ID]: payload.device_id || payload.deviceId || null,
    [CLOUD_CONFIG.KEYS.PROFILE_ID]: payload.profile_id || payload.profileId || null,
    [CLOUD_CONFIG.KEYS.RECOVERY_REQUEST_ID]: null,
    [CLOUD_CONFIG.KEYS.RECOVERY_POLL_TOKEN]: null,
  };
  if (!updates[CLOUD_CONFIG.KEYS.DEVICE_TOKEN] || !updates[CLOUD_CONFIG.KEYS.PROFILE_ID]) {
    throw new Error('Recovered binding is missing device token or profile id');
  }
  if (payload.profile_name || payload.profileName) updates.cloud_profile_name = payload.profile_name || payload.profileName;
  if (payload.account_email || payload.accountEmail) {
    updates[CLOUD_CONFIG.KEYS.ACCOUNT_EMAIL] = String(payload.account_email || payload.accountEmail).trim().toLowerCase();
  }
  await ledgerBinding.change(updates, expectedBinding);
  syncState.deviceToken = updates[CLOUD_CONFIG.KEYS.DEVICE_TOKEN];
  syncState.deviceId = updates[CLOUD_CONFIG.KEYS.DEVICE_ID];
  syncState.profileId = updates[CLOUD_CONFIG.KEYS.PROFILE_ID];
  await saveRecoveryState({
    status: 'recovered', source, lastRecoveredAt: Date.now(), lastError: null,
    claimReplacementAttempted: false, claimReplacementIdentity: null,
  });
  logClientEventBestEffort({
    level: 'warning',
    category: 'cloud',
    eventCode: 'device_binding_recovered',
    module: 'infra/cloud-sync',
    message: 'Device binding recovered by cloud',
    details: {
      source,
      deviceId: syncState.deviceId || null,
      profileId: syncState.profileId || null,
      platform: getClientPlatform(),
    },
  });
}

function isTerminalDeviceRecoveryStatus(status) {
  const value = String(status || '').toUpperCase();
  return new Set([
    'IGNORED',
    'EXPIRED',
    'FAILED',
    'RECOVERY_REQUEST_NOT_FOUND',
    'DEVICE_UNBOUND',
  ]).has(value);
}

async function clearPendingDeviceRecoveryState(requestId, pollToken, status, message = null) {
  const { DEVICE_TOKEN, RECOVERY_REQUEST_ID, RECOVERY_POLL_TOKEN, RECOVERY_STATE } = CLOUD_CONFIG.KEYS;
  await runStorageMutation(async storage => {
    const current = await storage.get([DEVICE_TOKEN, RECOVERY_REQUEST_ID, RECOVERY_POLL_TOKEN, RECOVERY_STATE]);
    if (current[DEVICE_TOKEN] || current[RECOVERY_REQUEST_ID] !== requestId || current[RECOVERY_POLL_TOKEN] !== pollToken) return;
    const now = Date.now();
    await storage.set({
      [RECOVERY_REQUEST_ID]: null,
      [RECOVERY_POLL_TOKEN]: null,
      [RECOVERY_STATE]: {
        ...current[RECOVERY_STATE],
        source: 'device_recovery',
        status: status.toLowerCase(),
        recoveryRequestId: null,
        lastAttemptAt: now,
        lastPollAt: now,
        lastError: message || status,
        updatedAt: now,
      },
    }, { allowMaintenance: false });
  }, { priority: 'critical', source: 'device_recovery_close' });
}

async function pollPendingDeviceRecovery(recoverUnconfirmedClaim) {
  const { DEVICE_TOKEN, DEVICE_ID, PROFILE_ID, RECOVERY_REQUEST_ID, RECOVERY_POLL_TOKEN, RECOVERY_STATE } = CLOUD_CONFIG.KEYS;
  const keys = [RECOVERY_REQUEST_ID, RECOVERY_POLL_TOKEN];
  if (recoverUnconfirmedClaim) keys.push(DEVICE_TOKEN, DEVICE_ID, PROFILE_ID);
  const storage = await chrome.storage.local.get([...keys, RECOVERY_STATE]).catch(() => ({}));
  const requestId = storage[RECOVERY_REQUEST_ID];
  const pollToken = storage[RECOVERY_POLL_TOKEN];
  if (recoverUnconfirmedClaim && storage[DEVICE_TOKEN]) return { ok: false, skipped: true, reason: 'device_already_bound' };
  if (!requestId || !pollToken) return { ok: false, skipped: true, reason: 'no_pending_recovery' };
  const requestedIdentity = recoverUnconfirmedClaim ? storage[RECOVERY_STATE]?.claimReplacementIdentity : null;
  const identityMatches = async () => {
    if (!requestedIdentity) return true;
    const identity = await getChromeProfileIdentity();
    return identity.ok && await hashDeviceAccountValue(identity.id) === requestedIdentity;
  };
  if (!await identityMatches()) {
    const status = 'recovery_target_mismatch';
    await clearPendingDeviceRecoveryState(requestId, pollToken, status);
    return { ok: false, terminal: true, status };
  }
  let result = null;
  try {
    result = await cloudAnonymousRequest('GET', `/device/recover/status?requestId=${encodeURIComponent(requestId)}&pollToken=${encodeURIComponent(pollToken)}`);
  } catch (error) {
    if (!recoverUnconfirmedClaim || !isTerminalDeviceRecoveryStatus(error.code)) {
      await saveRecoveryState({ status: 'pending_cloud_confirmation', lastPollAt: Date.now(), lastError: error?.message || String(error) });
      throw error;
    }
    result = { status: error.code };
  }
  const receivedStatus = String(result?.status || result?.code || 'pending');
  const resultDeviceId = result?.device_id || result?.deviceId;
  const resultProfileId = result?.profile_id || result?.profileId;
  const credentialReturned = recoverUnconfirmedClaim
    ? receivedStatus.toUpperCase() === 'RECOVERED' && (result.device_token || result.deviceToken)
    : receivedStatus === 'RECOVERED';
  if (recoverUnconfirmedClaim && receivedStatus.toUpperCase() === 'RECOVERED'
      && (!await identityMatches()
        || ((credentialReturned || resultDeviceId) && storage[DEVICE_ID] && storage[DEVICE_ID] !== resultDeviceId)
        || ((credentialReturned || resultProfileId) && storage[PROFILE_ID] && storage[PROFILE_ID] !== resultProfileId))) {
    const status = 'recovery_target_mismatch';
    await clearPendingDeviceRecoveryState(requestId, pollToken, status);
    return { ok: false, terminal: true, status };
  }
  if (credentialReturned) {
    const expectedBinding = recoverUnconfirmedClaim ? Object.fromEntries(keys.map(key => [key, storage[key]])) : null;
    await persistRecoveredBinding(result, 'cloud_approved_recovery', expectedBinding);
    logDeviceRecoveryEvent('info', 'device_recovery_poll_result', 'Device recovery polling completed with recovered binding', {
      status: 'RECOVERED',
      recoveryRequestId: requestId,
    });
    return { ok: true, recovered: true };
  }
  const status = recoverUnconfirmedClaim && receivedStatus.toUpperCase() === 'RECOVERED' ? 'credential_claim_unconfirmed' : receivedStatus;
  if (isTerminalDeviceRecoveryStatus(status) || status === 'credential_claim_unconfirmed') {
    await clearPendingDeviceRecoveryState(requestId, pollToken, status, result?.message || result?.error || null);
    logDeviceRecoveryEvent('warning', 'device_recovery_poll_result', 'Device recovery polling reached a terminal state', {
      status,
      recoveryRequestId: requestId,
    });
    return { ok: true, recovered: false, terminal: true, status };
  }
  await saveRecoveryState({ status: result?.status || 'pending', lastPollAt: Date.now(), lastError: result?.message || null });
  logDeviceRecoveryEvent('info', 'device_recovery_poll_result', 'Device recovery polling did not return a binding yet', {
    status,
    recoveryRequestId: requestId,
  });
  return { ok: true, recovered: false, pending: true, status };
}

let unboundRecoveryInFlight = null;

async function tryRecoverCloudBindingIfMissing(reason = 'sync') {
  const activation = await requireRuntimeActivation();
  if (!supportsBoundDeviceRecovery(activation.activation)) return recoverCloudBindingIfMissing(reason, activation, false);
  if (!unboundRecoveryInFlight) {
    unboundRecoveryInFlight = recoverCloudBindingIfMissing(reason, activation, true)
      .finally(() => { unboundRecoveryInFlight = null; });
  }
  return unboundRecoveryInFlight;
}

async function recoverCloudBindingIfMissing(reason, activation, recoverUnconfirmedClaim) {
  if (!activation.ok) {
    await saveRecoveryState({ status: activation.reason || 'runtime_activation_required', lastError: activation.reason || 'runtime_activation_required' });
    return { ok: false, skipped: true, reason: activation.reason || 'runtime_activation_required' };
  }
  if (syncState.deviceToken) return { ok: true, skipped: true, reason: 'has_device_token' };
  const { DEVICE_TOKEN, DEVICE_ID, PROFILE_ID, RECOVERY_REQUEST_ID, RECOVERY_POLL_TOKEN, RECOVERY_STATE } = CLOUD_CONFIG.KEYS;
  const bindingKeys = [DEVICE_TOKEN, DEVICE_ID, PROFILE_ID, RECOVERY_REQUEST_ID, RECOVERY_POLL_TOKEN];
  const storage = await chrome.storage.local.get([
    RECOVERY_STATE, ...bindingKeys,
  ]).catch(() => null);
  if (recoverUnconfirmedClaim && (!storage || storage[DEVICE_TOKEN])) {
    return { ok: false, skipped: true, reason: 'recovery_binding_unavailable' };
  }
  const expected = recoverUnconfirmedClaim ? Object.fromEntries(bindingKeys.map(key => [key, storage[key]])) : null;
  const previous = storage?.[CLOUD_CONFIG.KEYS.RECOVERY_STATE] || {};
  const lastAttemptAt = Number(previous.lastAttemptAt || 0);
  const hasPendingRecoveryRequest = !!(storage?.[CLOUD_CONFIG.KEYS.RECOVERY_REQUEST_ID] && storage?.[CLOUD_CONFIG.KEYS.RECOVERY_POLL_TOKEN]);
  if (hasPendingRecoveryRequest) {
    const pending = await pollPendingDeviceRecovery(recoverUnconfirmedClaim).catch((error) => ({ ok: false, pending: true, reason: 'recovery_poll_failed', error: error?.message || String(error) }));
    if (pending?.recovered || pending?.pending || pending?.terminal) return pending;
    return { ok: false, skipped: true, reason: pending?.reason || 'recovery_poll_failed' };
  }
  const previousOrdinaryRecovery = previous.source !== 'bound_windows_heartbeat';
  if (recoverUnconfirmedClaim && previousOrdinaryRecovery
      && (previous.status === 'ignored' || previous.status === 'recovery_target_mismatch' || previous.claimReplacementAttempted === true)) {
    return { ok: false, skipped: true, terminal: true, reason: previous.status };
  }
  if (lastAttemptAt > 0 && Date.now() - lastAttemptAt < DEVICE_RECOVERY_RETRY_MS) {
    return { ok: false, skipped: true, reason: 'retry_backoff' };
  }

  const replacingUnconfirmedClaim = recoverUnconfirmedClaim && previousOrdinaryRecovery
    && previous.status === 'credential_claim_unconfirmed';
  const target = replacingUnconfirmedClaim ? {
    recoveryDeviceId: storage[CLOUD_CONFIG.KEYS.DEVICE_ID], recoveryProfileId: storage[CLOUD_CONFIG.KEYS.PROFILE_ID],
  } : null;
  if (target && (!target.recoveryDeviceId || !target.recoveryProfileId)) {
    return { ok: false, skipped: true, terminal: true, reason: 'recovery_target_unavailable' };
  }
  const attemptState = { status: 'attempting', source: 'device_recovery', reason, lastAttemptAt: Date.now(), platform: getClientPlatform() };
  if (!replacingUnconfirmedClaim) await saveRecoveryState(attemptState);
  logDeviceRecoveryEvent('info', 'device_recovery_attempt_started', 'Device binding recovery attempt started', { reason });

  if (activation.activation?.activationMode === 'managed_policy') {
    const managedResult = await tryManagedPolicyRecovery(activation.activation, reason).catch((error) => {
      logDeviceRecoveryEvent('error', 'managed_device_recovery_failed', 'Managed policy device recovery request failed', {
        error: error?.message || String(error),
      });
      return { ok: false, reason: 'managed_policy_recovery_failed', error: error?.message || String(error) };
    });
    if (managedResult?.recovered || managedResult?.terminal) return managedResult;
    if (activation.activation?.managedPolicy?.allowIdentityRecovery === false) {
      return managedResult || { ok: false, reason: 'identity_recovery_disabled_by_policy' };
    }
  }

  const identity = await getChromeProfileIdentity();
  if (!identity.ok) {
    await writeChromeIdentityStatus({ available: false, reason: identity.reason, error: identity.error || null });
    await saveRecoveryState({
      status: replacingUnconfirmedClaim ? 'credential_claim_unconfirmed' : 'identity_unavailable', lastError: identity.reason,
    });
    logDeviceRecoveryEvent('warning', 'device_recovery_identity_unavailable', 'Chrome profile identity unavailable during device recovery', {
      reason: identity.reason,
      error: identity.error || null,
    });
    return { ok: false, reason: identity.reason };
  }
  await writeChromeIdentityStatus({ available: true, reason: null });

  try {
    if (replacingUnconfirmedClaim) {
      const claimReplacementIdentity = await hashDeviceAccountValue(identity.id);
      const reserved = await runStorageMutation(async storage => {
        const current = await storage.get([DEVICE_TOKEN, DEVICE_ID, PROFILE_ID, RECOVERY_REQUEST_ID, RECOVERY_POLL_TOKEN, RECOVERY_STATE]);
        const recovery = current[RECOVERY_STATE];
        if (current[DEVICE_TOKEN] || current[RECOVERY_REQUEST_ID] || current[RECOVERY_POLL_TOKEN]
            || current[DEVICE_ID] !== target.recoveryDeviceId || current[PROFILE_ID] !== target.recoveryProfileId
            || recovery?.status !== 'credential_claim_unconfirmed' || recovery.claimReplacementAttempted === true) return false;
        await storage.set({
          [RECOVERY_STATE]: { ...recovery, ...attemptState, claimReplacementAttempted: true, claimReplacementIdentity, updatedAt: Date.now() },
        }, { allowMaintenance: false });
        return true;
      }, { priority: 'critical', source: 'device_recovery_replacement' }).catch(() => false);
      if (!reserved) return { ok: false, skipped: true, reason: 'recovery_replacement_unavailable' };
    }
    const result = await cloudAnonymousRequest('POST', target ? '/device/recover/targeted' : '/device/recover/bootstrap', {
      ...buildDeviceIdentityPayload(identity), ...target,
    }, { trackConnection: !target });
    logDeviceRecoveryEvent(result?.status === 'RECOVERED' ? 'info' : 'warning', 'device_recovery_bootstrap_result', 'Device recovery bootstrap returned a result', {
      status: result?.status || result?.code || 'unknown',
      recoveryRequestId: result?.recoveryRequestId || null,
    });
    if (expected) {
      const activeIdentity = await getChromeProfileIdentity();
      if (!activeIdentity.ok || activeIdentity.id !== identity.id) return { ok:false, skipped:true, reason:'recovery_target_changed' };
    }
    if (result?.status === 'RECOVERED' && !target) {
      if (expected && ((expected[DEVICE_ID] && expected[DEVICE_ID] !== result.device_id) ||
          (expected[PROFILE_ID] && expected[PROFILE_ID] !== result.profile_id))) {
        return { ok:false, skipped:true, reason:'recovery_target_mismatch' };
      }
      await persistRecoveredBinding(result, 'auto_recovery', expected);
      return { ok: true, recovered: true };
    }
    if (result?.status === 'PENDING_CLOUD_CONFIRMATION') {
      const receipt = { [RECOVERY_REQUEST_ID]: result.recoveryRequestId, [RECOVERY_POLL_TOKEN]: result.recoveryPollToken };
      const pendingState = { status: 'pending_cloud_confirmation', recoveryRequestId: result.recoveryRequestId, lastError: 'waiting_cloud_confirmation' };
      if (expected) {
        if (!result.recoveryRequestId || !result.recoveryPollToken) return { ok: false, reason:'invalid_recovery_receipt' };
        const claimReplacementIdentity = await hashDeviceAccountValue(identity.id);
        const accepted = await runStorageMutation(async local => {
          const current = await local.get([...bindingKeys, RECOVERY_STATE]);
          if (bindingKeys.some(key => current[key] !== expected[key])) return false;
          await local.set({ ...receipt, [RECOVERY_STATE]: {
            ...current[RECOVERY_STATE], ...pendingState, claimReplacementIdentity, updatedAt: Date.now(),
          } }, { allowMaintenance:false });
          return true;
        }, { priority:'critical', source:'device_recovery_pending' });
        if (!accepted) return { ok:false, skipped:true, reason:'recovery_target_changed' };
      } else {
        await cloudStorageSet(receipt).catch(() => {});
        await saveRecoveryState(pendingState);
      }
      logDeviceRecoveryEvent('warning', 'device_recovery_pending_cloud_confirmation', 'Device recovery is waiting for cloud confirmation', {
        recoveryRequestId: result.recoveryRequestId || null,
      });
      return { ok: true, recovered: false, status: 'pending_cloud_confirmation' };
    }
    if (result?.status === 'DEVICE_UNBOUND' || result?.code === 'DEVICE_UNBOUND') {
      if (!expected) await clearCloudBindingState('recovery_unbound');
      return { ok: false, reason: 'device_unbound' };
    }
    await saveRecoveryState({ status: result?.status || result?.code || 'not_recovered', lastError: result?.code || null });
    return { ok: false, reason: result?.code || result?.status || 'not_recovered' };
  } catch (error) {
    await saveRecoveryState({ status: 'failed', lastError: error?.message || String(error) });
    logDeviceRecoveryEvent('error', 'device_recovery_failed', 'Device recovery request failed', {
      error: error?.message || String(error),
    });
    return { ok: false, reason: 'recovery_failed', error: error?.message || String(error) };
  }
}

function supportsBoundDeviceRecovery(activation) {
  return activation?.activationMode === 'user_consent' && getClientPlatform() === 'windows';
}

async function captureBoundDeviceRecovery() {
  const { deviceToken: token, deviceId, profileId } = syncState;
  if (!token || !deviceId || !profileId) return null;
  const apiBase = getCloudApiBase();
  const tokenFingerprint = await hashDeviceAccountValue(token);
  return { token, scope: { tokenFingerprint, deviceId, profileId, apiBase } };
}

async function updateBoundDeviceRecovery(binding, decide) {
  const { DEVICE_TOKEN, DEVICE_ID, PROFILE_ID, BOUND_RECOVERY, RECOVERY_STATE } = CLOUD_CONFIG.KEYS;
  return runStorageMutation(async storage => {
    const data = await storage.get([DEVICE_TOKEN, DEVICE_ID, PROFILE_ID, BOUND_RECOVERY, RECOVERY_STATE]);
    if (data[DEVICE_TOKEN] !== binding.token || data[DEVICE_ID] !== binding.scope.deviceId
        || data[PROFILE_ID] !== binding.scope.profileId || getCloudApiBase() !== binding.scope.apiBase) return null;
    const previous = data[BOUND_RECOVERY];
    const current = sameLedgerBinding(previous?.scope, binding.scope)
      && previous.scope.tokenFingerprint === binding.scope.tokenFingerprint ? previous : null;
    const change = decide(current);
    if (!change) return current;
    const { next, status, token } = change;
    const now = Date.now();
    const updates = {
      [BOUND_RECOVERY]: next,
      [RECOVERY_STATE]: {
        ...data[RECOVERY_STATE],
        status,
        source: 'bound_windows_heartbeat',
        deviceId: binding.scope.deviceId,
        profileId: binding.scope.profileId,
        recoveryRequestId: next?.receipt?.id || null,
        lastError: status === 'idle' || status === 'credential_saved' || status === 'recovered' ? null : status,
        updatedAt: now,
        ...(next?.lastAttemptAt ? { lastAttemptAt: next.lastAttemptAt } : {}),
        ...(next?.lastPollAt ? { lastPollAt: next.lastPollAt } : {}),
        ...(status === 'recovered' ? { lastRecoveredAt: now } : {}),
      },
    };
    if (token) updates[DEVICE_TOKEN] = token;
    await storage.set(updates, { allowMaintenance: false });
    return next;
  }, { priority: 'critical', source: 'bound_device_recovery' });
}

async function boundRecoveryStillEligible(binding) {
  const activation = await getRuntimeActivationStateSafe();
  return activation.activated === true && supportsBoundDeviceRecovery(activation)
    && getCloudApiBase() === binding.scope.apiBase;
}

async function requestBoundDeviceApproval(binding, state, renewAttempts) {
  const identity = await getChromeProfileIdentity();
  if (!identity.ok || !await boundRecoveryStillEligible(binding)) return false;
  const identityFingerprint = await hashDeviceAccountValue(identity.id);
  const now = Date.now();
  const reserved = await updateBoundDeviceRecovery(binding, current => ({
    next: { ...current, status: 'attempting', attempts: renewAttempts ? 1 : state.attempts + 1,
      attemptWindowStartedAt: renewAttempts ? now : state.attemptWindowStartedAt || now,
      replacingClaim: state.replacingClaim || state.status === 'credential_claim_unconfirmed',
      lastAttemptAt: now, identityFingerprint },
    status: 'attempting',
  }));
  if (!reserved) return false;

  let result;
  try {
    result = await cloudAnonymousRequest('POST', '/device/recover/targeted', {
      ...buildDeviceIdentityPayload(identity),
      recoveryDeviceId: binding.scope.deviceId,
      recoveryProfileId: binding.scope.profileId,
    }, { trackConnection: false });
  } catch (error) {
    // The request may have reached the Worker. Only one delayed replacement is allowed.
    if (!error.status || error.status >= 500 || error.status === 429) return false;
    result = { status: error.status === 404 ? 'targeted_recovery_unavailable' : 'recovery_failed' };
  }
  if (!await boundRecoveryStillEligible(binding)) return false;
  const receipt = result?.status === 'PENDING_CLOUD_CONFIRMATION'
    && typeof result.recoveryRequestId === 'string' && result.recoveryRequestId
    && typeof result.recoveryPollToken === 'string' && result.recoveryPollToken
    ? { id: result.recoveryRequestId, pollToken: result.recoveryPollToken } : null;
  if (!result?.status || (result.status === 'PENDING_CLOUD_CONFIRMATION' && !receipt)) return false;
  // The targeted endpoint must ask for approval. A bootstrap result never supplies credentials.
  const status = receipt ? 'pending_cloud_confirmation' : {
    NO_CANDIDATE: 'recovery_target_unavailable',
    targeted_recovery_unavailable: 'targeted_recovery_unavailable',
  }[result?.status] || 'recovery_failed';
  await updateBoundDeviceRecovery(binding, current => ({ next: { ...current, status, receipt }, status }));
  return false;
}

async function pollBoundDeviceApproval(binding, state) {
  const identity = await getChromeProfileIdentity();
  if (!identity.ok || !await boundRecoveryStillEligible(binding)) return false;
  const identityFingerprint = await hashDeviceAccountValue(identity.id);
  const current = await updateBoundDeviceRecovery(binding, () => null);
  if (current?.receipt?.id !== state.receipt.id) return false;
  let result;
  if (identityFingerprint === state.identityFingerprint) {
    const { id, pollToken } = state.receipt;
    try {
      result = await cloudAnonymousRequest('GET', `/device/recover/status?requestId=${encodeURIComponent(id)}&pollToken=${encodeURIComponent(pollToken)}`,
        null, { trackConnection: false });
    } catch (error) {
      if (!isTerminalDeviceRecoveryStatus(error.code) && ![401, 403, 404, 410].includes(error.status)) return false;
      result = { status: isTerminalDeviceRecoveryStatus(error.code) ? error.code : 'RECOVERY_REQUEST_NOT_FOUND' };
    }
    if (!await boundRecoveryStillEligible(binding)) return false;
    if (String(result?.status).toLowerCase() === 'recovered') {
      const activeIdentity = await getChromeProfileIdentity();
      if (!activeIdentity.ok || await hashDeviceAccountValue(activeIdentity.id) !== identityFingerprint) {
        result = { status: 'RECOVERY_TARGET_CHANGED' };
      }
    }
  } else {
    result = { status: 'RECOVERY_TARGET_CHANGED' };
  }

  let status = String(result?.status || '').toLowerCase();
  if (status === 'recovered') {
    const token = result.device_token || result.deviceToken;
    const deviceId = result.device_id || result.deviceId;
    const profileId = result.profile_id || result.profileId;
    if ((deviceId && deviceId !== binding.scope.deviceId) || (profileId && profileId !== binding.scope.profileId)) {
      status = 'recovery_target_mismatch';
    } else if (!token) {
      status = 'credential_claim_unconfirmed';
    } else if (typeof token === 'string' && token !== binding.token
        && deviceId === binding.scope.deviceId && profileId === binding.scope.profileId) {
      const tokenFingerprint = await hashDeviceAccountValue(token);
      const saved = await updateBoundDeviceRecovery(binding, current => ({
        next: { scope: { ...binding.scope, tokenFingerprint }, status: 'credential_saved',
          lastAttemptAt: current.lastAttemptAt, lastPollAt: Date.now() },
        status: 'credential_saved', token,
      })).catch(async () => {
        const status = 'credential_save_failed';
        await updateBoundDeviceRecovery(binding, current => ({
          next: { ...current, status, lastPollAt: Date.now() }, status,
        })).catch(() => {});
        return null;
      });
      if (!saved) return false;
      await hydrateCloudSyncStateFromStorage();
      return syncState.deviceToken === token && isCurrentUploadBinding({ token, ...binding.scope });
    } else {
      status = 'recovery_target_mismatch';
    }
  } else if (!isTerminalDeviceRecoveryStatus(status) && status !== 'recovery_target_changed') {
    await updateBoundDeviceRecovery(binding, current => ({
      next: { ...current, lastPollAt: Date.now() }, status: current.status,
    }));
    return false;
  }
  await updateBoundDeviceRecovery(binding, current => ({
    next: { ...current, status, receipt: null, failures: 0, lastPollAt: Date.now(),
      retryAt: Date.now() + DEVICE_RECOVERY_RETRY_MS }, status,
  }));
  return false;
}

async function handleBoundDeviceHeartbeatFailure(binding, error) {
  const state = await updateBoundDeviceRecovery(binding, current => {
    if (current?.status === 'credential_saved' && error.status === 401) {
      const status = 'credential_auth_rejected';
      return { next: { ...current, status }, status };
    }
    const status = current?.status || 'heartbeat_unauthorized';
    if (!['heartbeat_unauthorized', 'attempting', 'credential_claim_unconfirmed'].includes(status)) return null;
    const failures = error.status === 401 ? Math.min(2, (current?.failures || 0) + 1) : 0;
    if (failures === (current?.failures || 0)) return null;
    if (!failures && status === 'heartbeat_unauthorized') return { next: null, status: 'idle' };
    return { next: { scope: binding.scope, attempts: 0, ...current, failures, status }, status };
  });
  if (!state || error.status !== 401) return false;
  if (state.status === 'pending_cloud_confirmation' || state.status === 'credential_save_failed') return pollBoundDeviceApproval(binding, state);
  const now = Date.now();
  const renewAttempts = state.status === 'attempting' && !state.replacingClaim && state.attemptWindowStartedAt > 0
    && now - state.attemptWindowStartedAt >= BOUND_RECOVERY_ATTEMPT_WINDOW_MS;
  if (!['heartbeat_unauthorized', 'attempting', 'credential_claim_unconfirmed'].includes(state.status)
      || state.failures < 2 || (state.attempts >= 2 && !renewAttempts)
      || (state.retryAt && now < state.retryAt)
      || (state.lastAttemptAt && now - state.lastAttemptAt < DEVICE_RECOVERY_RETRY_MS)) return false;
  return requestBoundDeviceApproval(binding, state, renewAttempts);
}

function summarizeDailyStatsPayload(date, payload) {
  const domains = Array.isArray(payload?.domains) ? payload.domains : [];
  const modeCounts = {};
  const channelCounts = { active: 0, backgroundMedia: 0, pip: 0 };
  let invalidRows = 0;
  let nonPositiveRows = 0;
  let missingRequiredRows = 0;
  let totalRows = 0;

  for (const item of domains) {
    const domain = typeof item?.domain === 'string' ? item.domain.trim() : '';
    if (!domain || !payload?.date) {
      missingRequiredRows++;
      continue;
    }

    const rows = [
      { channel: 'active', byMode: item?.activeByMode },
      { channel: 'backgroundMedia', byMode: item?.backgroundMediaByMode },
      { channel: 'pip', byMode: item?.pipByMode },
    ];

    for (const row of rows) {
      const byMode = row.byMode && typeof row.byMode === 'object' ? row.byMode : {};
      const entries = Object.entries(byMode);
      if (entries.length === 0) continue;
      for (const [mode, value] of entries) {
        totalRows++;
        const seconds = Number(value);
        if (!Number.isFinite(seconds)) {
          invalidRows++;
          continue;
        }
        if (seconds <= 0) {
          nonPositiveRows++;
          continue;
        }
        if (channelCounts[row.channel] !== undefined) {
          channelCounts[row.channel]++;
        }
        modeCounts[mode] = (modeCounts[mode] || 0) + 1;
      }
    }
  }

  return {
    date,
    domainCount: domains.length,
    totalExpandedRows: totalRows,
    invalidRows,
    nonPositiveRows,
    missingRequiredRows,
    channelCounts,
    modeCounts,
  };
}

function isCloudSchemaIncompatibilityError(error) {
  const text = [
    error?.message,
    error?.code,
    error?.response?.message,
    error?.response?.error,
  ].filter(Boolean).join(' ');
  return /no such column|no such table|schema/i.test(text);
}

function logCloudSchemaIncompatibility(endpoint, error) {
  if (!isCloudSchemaIncompatibilityError(error)) return;
  logClientEventBestEffort({
    level: 'error',
    category: 'cloud',
    eventCode: 'cloud_schema_incompatibility_detected',
    module: 'infra/cloud-sync',
    message: error?.message || 'Cloud schema incompatibility detected',
    details: { endpoint, status: error?.status || null, code: error?.code || null, response: error?.response || null },
  });
}

// ── Pull config ─────────────────────────────────────────────────────────────────

/**
 * @returns {Promise<{status: 'updated'|'skipped'|'failed', version: number|null, error: string|null}>}
 */
export async function pullCloudConfig(getConfigFn, saveConfigFn, updateDeclarativeRulesFn) {
  try {
    const result = await cloudRequest('GET', '/device/config');

    if (!result || typeof result !== 'object') {
      console.warn('[Cloud] Pull config: API returned invalid response structure');
      return { status: 'failed', version: null, error: 'Invalid API response' };
    }

    if (!result.data) {
      console.warn('[Cloud] Pull config: response missing "data" field, skipping');
      return { status: 'failed', version: result.version || null, error: 'No config data in response' };
    }

    const cloudVersion = result.version || 0;
    const profileConfigVersion = Number(result.profile_version || 0);
    const systemAccessVersion = Number(result.system_access_version || 0);
    const accountingCorrectionsRevision = typeof result.usage_accounting_corrections_revision === 'string'
      ? result.usage_accounting_corrections_revision
      : '';
    const hasSplitRevision = Number.isSafeInteger(profileConfigVersion) && profileConfigVersion >= 0 &&
      Number.isSafeInteger(systemAccessVersion) && systemAccessVersion > 0 &&
      accountingCorrectionsRevision.length > 0;
    if (typeof cloudVersion !== 'number' || cloudVersion < 0) {
      console.warn('[Cloud] Pull config: invalid version number', cloudVersion);
      return { status: 'failed', version: cloudVersion, error: 'Invalid config version' };
    }

    const monitoringEnabled = result.monitoring_enabled ?? 1;
    const maybeProfileId = typeof result.profile_id === 'string' && result.profile_id.trim() ? result.profile_id.trim() : null;
    const maybeDeviceId = typeof result.device_id === 'string' && result.device_id.trim() ? result.device_id.trim() : null;
    const syncMetadata = { [CLOUD_CONFIG.KEYS.MONITORING_ENABLED]: monitoringEnabled };
    if (maybeProfileId) syncMetadata[CLOUD_CONFIG.KEYS.PROFILE_ID] = maybeProfileId;
    if (maybeDeviceId) syncMetadata[CLOUD_CONFIG.KEYS.DEVICE_ID] = maybeDeviceId;
    if (result.profile_name || result.profileName) syncMetadata.cloud_profile_name = result.profile_name || result.profileName;
    if (result.account_email || result.accountEmail) {
      syncMetadata[CLOUD_CONFIG.KEYS.ACCOUNT_EMAIL] = String(result.account_email || result.accountEmail).trim().toLowerCase();
    }
    await cloudStorageSet(syncMetadata);
    syncState.monitoringEnabled = monitoringEnabled;
    if (maybeProfileId) syncState.profileId = maybeProfileId;
    if (maybeDeviceId) syncState.deviceId = maybeDeviceId;
    const localConfig = await getConfigFn();

    const revisionAlreadyApplied = hasSplitRevision
      ? profileConfigVersion <= syncState.lastProfileConfigVersion &&
        systemAccessVersion <= syncState.lastSystemAccessVersion &&
        accountingCorrectionsRevision === syncState.lastAccountingCorrectionsRevision
      : cloudVersion > 0 && cloudVersion <= syncState.lastConfigVersion;
    const sameRevision = hasSplitRevision
      ? profileConfigVersion === syncState.lastProfileConfigVersion &&
        systemAccessVersion === syncState.lastSystemAccessVersion &&
        accountingCorrectionsRevision === syncState.lastAccountingCorrectionsRevision
      : cloudVersion > 0 && cloudVersion === syncState.lastConfigVersion;
    if (revisionAlreadyApplied &&
      !shouldSaveDespiteVersionSkip(result.data, localConfig, sameRevision)) {
      const localRuntime = normalizeRuntimeSiteAccessConfig(localConfig, { fallbackConfig: DEFAULT_CONFIG });
      if (localRuntime.changed) {
        await saveConfigFn(localRuntime.config);
        if (updateDeclarativeRulesFn) await updateDeclarativeRulesFn(localRuntime.config);
      }
      console.log('[Cloud] Config up to date, skip pull (local:', syncState.lastConfigVersion, 'cloud:', cloudVersion, ')');
      await cloudStorageSet({ [CLOUD_CONFIG.KEYS.LAST_SYNC]: Date.now() });
      return { status: 'skipped', version: cloudVersion, error: null };
    }

    await cloudStorageSet({
      [CLOUD_CONFIG.KEYS.LOCAL_CONFIG]: result.data,
      [CLOUD_CONFIG.KEYS.CONFIG_VERSION]: cloudVersion,
      ...(hasSplitRevision ? {
        [CLOUD_CONFIG.KEYS.PROFILE_CONFIG_VERSION]: profileConfigVersion,
        [CLOUD_CONFIG.KEYS.SYSTEM_ACCESS_VERSION]: systemAccessVersion,
        [CLOUD_CONFIG.KEYS.ACCOUNTING_CORRECTIONS_REVISION]: accountingCorrectionsRevision,
      } : {}),
      [CLOUD_CONFIG.KEYS.LAST_SYNC]: Date.now()
    });

    // 云端配置为唯一来源，不再与本地 DEFAULT_CONFIG merge
    // 仅保留终端专属字段（不通过云端同步）
    const cloudConfig = normalizeCloudRulesConfig(result.data);
    const mergedConfig = {
      ...cloudConfig,
      // 终端专属字段：不通过云端同步，始终使用本地值
      adminPasswordHash: localConfig.adminPasswordHash,
      isInitialized: localConfig.isInitialized,
      lockedDomains: localConfig.lockedDomains,
    };
    // quotaState 由 pullCloudQuotaState 单独同步，此处不覆盖
    if (localConfig.quotaState) {
      mergedConfig.quotaState = localConfig.quotaState;
    }
    await saveConfigFn(mergedConfig);
    if (updateDeclarativeRulesFn) await updateDeclarativeRulesFn(mergedConfig);

    syncState.lastConfigVersion = cloudVersion;
    if (hasSplitRevision) {
      syncState.lastProfileConfigVersion = profileConfigVersion;
      syncState.lastSystemAccessVersion = systemAccessVersion;
      syncState.lastAccountingCorrectionsRevision = accountingCorrectionsRevision;
    }
    console.log('[Cloud] Config updated, version:', cloudVersion);
    return { status: 'updated', version: cloudVersion, error: null };
  } catch (e) {
    console.error('[Cloud] Failed to pull config:', e.message);
    logCloudSchemaIncompatibility('/device/config', e);
    logCloudFailureIncidentBestEffort({
      level: 'error',
      eventCode: 'cloud_config_pull_failed',
      scope: 'config_pull',
      error: e,
      safeMessage: 'Cloud config pull failed',
    });
    return { status: 'failed', version: null, error: e.message };
  }
}

// ── Pull quota state ────────────────────────────────────────────────────────────

/**
 * Cloud quota state is a fact input only. It must not trigger mode changes,
 * notifications, Reminder redirects, or all-tab scans.
 * @returns {Promise<{synced: boolean, changed: boolean, oldState: object|null, newState: object|null, error: string|null}>}
 */
export async function pullCloudQuotaState(getConfigFn, saveConfigFn) {
  try {
    const calendar = getQuotaCalendarContext();
    const result = await cloudRequest('GET', `/device/quota-state?date=${calendar.date}`);
    const fact = makeCloudQuotaStateFact(result, calendar);
    if (!fact) {
      throw new Error('cloud_quota_period_mismatch');
    }
    const previous = await chrome.storage.local.get([CLOUD_QUOTA_STATE_FACT_KEY]);
    const oldFact = previous?.[CLOUD_QUOTA_STATE_FACT_KEY] || null;
    const changed = JSON.stringify(oldFact) !== JSON.stringify(fact);
    await cloudStorageSet({ [CLOUD_QUOTA_STATE_FACT_KEY]: fact });
    return { synced: true, changed, oldState: oldFact?.state || null, newState: fact.state, fact, error: null };
  } catch (e) {
    console.error('[Cloud] Failed to pull quota state:', e.message);
    return { synced: false, changed: false, oldState: null, newState: null, error: e.message };
  }
}

function usesQuotaAccountingV2(config = {}) {
  return Number(config?.timeQuota?.accountingVersion) === 2;
}

// ── Upload stats ────────────────────────────────────────────────────────────────

/**
 * @returns {Promise<{uploaded: number, failed: number, skipped: boolean}>}
 */
// ── Legacy stats upload (V0 compatibility path) ─────────────────────────────────

/**
 * 旧版 stats 上传 — 仅上传 active aggregate（无 backgroundMedia、无 PiP、无 segments）。
 * 使用 getStatsRange() 读取 daily_usage_stats_v1（Phase 1C 迁移）。
 * 不是 Stats Foundation segment upload 路径。
 * V1 替换项：`uploadDailyStatsV1()` + `uploadUsageSegmentsV1()`。
 */
export async function uploadStats() {
  return runBindingScopedUpload(() => uploadStatsForBinding());
}
async function uploadStatsForBinding() {
  try {
    const statsRange = await getStatsRange(7);

    const storage = await chrome.storage.local.get(CLOUD_CONFIG.KEYS.PENDING_STATS);
    let pendingStats = storage[CLOUD_CONFIG.KEYS.PENDING_STATS] || {};

    for (let i = 0; i < 7; i++) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const dateStr = d.toISOString().slice(0, 10);

      const dayData = statsRange[dateStr] || {};
      const stats = Object.entries(dayData)
        .filter(([domain, sec]) => domain !== 'audioSeconds' && domain !== 'backgroundMediaByDomain' && domain !== 'pipSeconds' && domain !== 'pipByDomain' && typeof sec === 'number' && sec > 0)
        .map(([domain, sec]) => ({ domain, active_sec: sec, passive_sec: 0 }));

      if (stats.length > 0) {
        pendingStats[dateStr] = { stats, timestamp: Date.now() };
      }
    }

    const dates = Object.keys(pendingStats);
    if (dates.length === 0) {
      console.log('[Cloud] No stats to upload');
      return { uploaded: 0, failed: 0, skipped: true };
    }

    let uploaded = 0;
    let failed = 0;
    for (const date of dates) {
      const { stats } = pendingStats[date];
      try {
        await cloudRequest('POST', '/device/stats', { date, stats });
        delete pendingStats[date];
        console.log('[Cloud] Stats uploaded:', date, `(${stats.length} domains)`);
        uploaded++;
      } catch (e) {
        console.error('[Cloud] Failed to upload stats for', date, e.message);
        failed++;
      }
    }

    await cloudStorageSet({ [CLOUD_CONFIG.KEYS.PENDING_STATS]: pendingStats });
    return { uploaded, failed, skipped: false };
  } catch (e) {
    console.error('[Cloud] Failed to upload stats:', e.message);
    return { uploaded: 0, failed: 0, skipped: false, error: e.message };
  }
}

// ── Sync now ────────────────────────────────────────────────────────────────────

/**
 * @returns {Promise<{configPulled: boolean, statsUploaded: boolean, quotaSynced: boolean, hadFailure: boolean, errors: string[]}>}
 */
export async function syncNow(getConfigFn, saveConfigFn, updateDeclarativeRulesFn, optionsOrLegacyRedirectAllTabs = {}, _legacyRedirectQuotaViolatingTabs = null, legacyOptions = {}) {
  const activation = await requireRuntimeActivation();
  if (!activation.ok) {
    console.log('[Cloud] Sync skipped: runtime activation required');
    return {
      configPulled: false,
      siteRequestsSynced: false,
      statsUploaded: false,
      quotaSynced: false,
      hadFailure: false,
      skipped: true,
      reason: activation.reason || 'runtime_activation_required',
      errors: [],
    };
  }
  const options = typeof optionsOrLegacyRedirectAllTabs === 'function'
    ? (legacyOptions || {})
    : (optionsOrLegacyRedirectAllTabs || {});
  await hydrateCloudSyncStateFromStorage();
  if (!syncState.deviceToken) {
    await tryRecoverCloudBindingIfMissing('sync_now');
  }
  if (!syncState.deviceToken) {
    console.log('[Cloud] Sync skipped: no device token (not yet initialized or unbound)');
    return { configPulled: false, siteRequestsSynced: false, statsUploaded: false, quotaSynced: false, hadFailure: true, errors: ['device recovery pending or unavailable'] };
  }

  return runBindingScopedUpload(async () => {
  if (syncState.isSyncing) {
    const ageMs = Date.now() - Number(syncState.syncStartedAt || 0);
    if (ageMs > CLOUD_CONFIG.SYNC_STALE_LOCK_MS) {
      console.warn('[Cloud] Stale sync lock detected, resetting:', ageMs);
      syncState.isSyncing = false;
      syncState.syncStartedAt = 0;
    } else {
      console.log('[Cloud] Sync already in progress; scheduling follow-up sync');
      syncState.followUpSyncRequested = true;
      syncState.followUpForceRetryExhausted = syncState.followUpForceRetryExhausted || !!options.forceRetryExhausted;
      return {
        configPulled: false,
        siteRequestsSynced: false,
        statsUploaded: false,
        quotaSynced: false,
        hadFailure: false,
        skipped: true,
        reason: 'sync_already_in_progress',
        followUpScheduled: true,
        errors: [],
      };
    }
  }

  syncState.isSyncing = true;
  syncState.syncStartedAt = Date.now();
  const previousRequestId = syncState.currentRequestId;
  syncState.currentRequestId = createCloudRequestId('sync');
  const errors = [];

  try {
    try {
      await runV1StorageMaintenance({ reason: 'cloud_sync_preflight' });
      await reconcileUsageLedger();
      await drainUsageSettlementJournal();
    } catch (maintenanceError) {
      console.warn('[Cloud] Storage maintenance preflight failed:', maintenanceError?.message || maintenanceError);
    }
    await hydrateDeviceIdFromBindIfMissing();
    await linkChromeIdentityIfPossible().catch((error) => {
      console.warn('[Cloud] Chrome identity link failed:', error?.message || error);
    });

    const configResult = await pullCloudConfig(getConfigFn, saveConfigFn, updateDeclarativeRulesFn);
    const configPulled = configResult.status === 'updated';
    if (configResult.status === 'failed') {
      errors.push('config: ' + (configResult.error || 'unknown'));
    }

    const siteRequestResult = await syncSiteClassificationRequestsV1({
      enabled: true,
      forceRetryExhausted: !!options.forceRetryExhausted,
    });
    const siteRequestsSynced = siteRequestResult.failed === 0 && (siteRequestResult.errors || []).length === 0;
    if (!siteRequestsSynced) {
      errors.push(...(siteRequestResult.errors || ['site requests: unknown failure']).map((e) => `site_requests: ${e}`));
    }

    let classificationSyncEffects = null;
    const shouldRunClassificationEffects = !!(
      configPulled ||
      Number(siteRequestResult.uploaded || 0) > 0 ||
      Number(siteRequestResult.pulled || 0) > 0
    );
    if (shouldRunClassificationEffects && typeof options.afterClassificationSync === 'function') {
      try {
        classificationSyncEffects = await options.afterClassificationSync({
          source: 'cloud_sync',
          configPulled,
          siteRequestResult,
        });
      } catch (e) {
        const message = e?.message || String(e);
        errors.push(`classification_effects: ${message}`);
        logClientEventBestEffort({
          level: 'warning',
          category: 'access',
          eventCode: 'classification_sync_effects_failed',
          module: 'infra/cloud-sync',
          message,
          details: { configPulled, siteRequestsPulled: siteRequestResult.pulled || 0 },
        });
      }
    }

    const clientLogResult = await uploadClientLogsV1({ enabled: true });

    let statsUploaded = false;
    if (syncState.monitoringEnabled !== 0) {
      if (statsFoundationV1SyncEnabled) {
        const v1Result = await syncStatsFoundationV1({
          enabled: true,
          forceRetryExhausted: !!options.forceRetryExhausted,
        });
        statsUploaded = !v1Result.hadFailure;
        if (v1Result.hadFailure) {
          await cloudStorageSet({
            [CLOUD_CONFIG.KEYS.V1_LAST_SYNC_ERROR]: (v1Result.errors || []).join('; ') || 'v1 sync failed',
          }).catch(() => {});
          errors.push(...(v1Result.errors || ['stats_v1: unknown failure']).map((e) => `stats_v1: ${e}`));
        }
      } else {
        const statsResult = await uploadStats();
        statsUploaded = statsResult.uploaded > 0 || statsResult.skipped;
        if (statsResult.failed > 0) {
          errors.push(`stats: ${statsResult.failed} date(s) failed`);
        }
        if (statsResult.error) {
          errors.push('stats: ' + statsResult.error);
        }
      }
    } else {
      statsUploaded = true; // monitoring disabled, intentionally skipped
    }

    let quotaSynced = false;
    if (syncState.monitoringEnabled !== 0) {
      const currentConfig = await getConfigFn();
      if (usesQuotaAccountingV2(currentConfig)) {
        await chrome.storage.local.remove(CLOUD_QUOTA_STATE_FACT_KEY).catch(() => {});
        quotaSynced = true;
      } else {
        const quotaResult = await pullCloudQuotaState(getConfigFn, saveConfigFn);
        quotaSynced = quotaResult.synced;
        if (quotaResult.error) {
          errors.push('quota: ' + quotaResult.error);
        }
      }
    } else {
      quotaSynced = true; // monitoring disabled, intentionally skipped
    }

    const hadFailure = errors.length > 0;
    const syncHealth = typeof recordSyncHealth === 'function' ? await recordSyncHealth({ failed: hadFailure }) : null;
    if (typeof pumpQuotaAudit === 'function') await pumpQuotaAudit((path, options) => cloudRequest('POST', path, JSON.parse(options.body), 1));
    if (hadFailure) {
      console.warn('[Cloud] Sync completed with errors:', errors.join('; '), errors);
      const incident = summarizeCloudErrors(errors);
      await logCloudFailureIncidentBestEffort({
        level: 'warning',
        eventCode: 'cloud_sync_completed_with_errors',
        scope: incident.scope,
        error: incident.error,
        safeMessage: 'Cloud sync completed with errors',
      });
    } else {
      console.log('[Cloud] Sync completed successfully');
      if (Number(clientLogResult.failed || 0) === 0 && (!syncHealth || syncHealth.state === 'confirmed')) {
        await resolveCloudFailureIncidentsBestEffort();
      }
    }

    return {
      configPulled,
      siteRequestsSynced,
      classificationSyncEffects,
      statsUploaded,
      quotaSynced,
      clientLogsUploaded: clientLogResult.uploaded || 0,
      hadFailure,
      errors,
    };
  } catch (e) {
    console.error('[Cloud] Sync failed:', e.message);
    if (typeof recordSyncHealth === 'function') void recordSyncHealth({ failed: true });
    await logCloudFailureIncidentBestEffort({
      level: 'error',
      eventCode: 'cloud_sync_failed',
      scope: 'sync_fatal',
      error: e,
      safeMessage: 'Cloud sync failed',
    });
    const code = e?.code ? `${e.code}: ` : '';
    return { configPulled: false, siteRequestsSynced: false, statsUploaded: false, quotaSynced: false, hadFailure: true, errors: [`${code}${e.message}`] };
  } finally {
    const shouldRunFollowUpSync = syncState.followUpSyncRequested;
    const followUpForceRetryExhausted = syncState.followUpForceRetryExhausted;
    syncState.followUpSyncRequested = false;
    syncState.followUpForceRetryExhausted = false;
    syncState.currentRequestId = previousRequestId;
    syncState.isSyncing = false;
    syncState.syncStartedAt = 0;
    if (!shouldRunFollowUpSync) optionalCompositeEvidenceSync.start();
    if (shouldRunFollowUpSync) {
      await syncNow(getConfigFn, saveConfigFn, updateDeclarativeRulesFn, {
        ...options,
        forceRetryExhausted: !!options.forceRetryExhausted || !!followUpForceRetryExhausted,
        queuedAfterInProgress: true,
      });
    }
  }
  }).catch(error => ({ configPulled: false, siteRequestsSynced: false, statsUploaded: false,
    quotaSynced: false, hadFailure: true, errors: [error.message] }));
}

// ── V1 Stats Foundation sync orchestration ──────────────────────────────────────

// Feature gate：stats_foundation_v1_sync — 设置为 true 以启用新的 v1 上传路径。
// 在云端 v1 端点实现并由 Product Owner 批准之前，保持 false。
let statsFoundationV1SyncEnabled = true;

/**
 * 启用/禁用 Stats Foundation v1 同步路径。
 * 仅在托管环境中公开（例如 Playwright 测试），不在产品 UI 中公开。
 */
export function setStatsFoundationV1SyncEnabled(enabled) {
  statsFoundationV1SyncEnabled = !!enabled;
  syncState.v1SyncEnabled = statsFoundationV1SyncEnabled;
  cloudStorageSet({
    [CLOUD_CONFIG.KEYS.V1_SYNC_ENABLED]: statsFoundationV1SyncEnabled,
  }).catch(() => {});
}

export function isStatsFoundationV1SyncEnabled() {
  return statsFoundationV1SyncEnabled;
}

export async function getStatsFoundationV1SyncStatus() {
  const count = value => value?.pendingCount == null ? null : Number(value.pendingCount);
  const [segPending, statsPending, hourlyStatsPending, targetStatsPending, hourlyTargetStatsPending, mediaSegPending, mediaStatsPending, hourlyMediaStatsPending, siteRequestPending, clientLogPending, storage] = await Promise.all([
    getPendingUsageSegments().catch(() => ({ pendingCount: null })),
    getPendingDailyStats().catch(() => ({ pendingCount: null })),
    getPendingHourlyStats().catch(() => ({ pendingCount: null })),
    getPendingTargetStats().catch(() => ({ pendingCount: null })),
    getPendingHourlyTargetStats().catch(() => ({ pendingCount: null })),
    getPendingMediaSegments().catch(() => ({ pendingCount: null })),
    getPendingDailyMediaStats().catch(() => ({ pendingCount: null })),
    getPendingHourlyMediaStats().catch(() => ({ pendingCount: null })),
    getPendingSiteClassificationRequestUploads().catch(() => ({ pendingCount: null })),
    getPendingClientLogsForUpload().catch(() => ({ pendingCount: null })),
    chrome.storage.local.get([
      CLOUD_CONFIG.KEYS.V1_SYNC_ENABLED,
      CLOUD_CONFIG.KEYS.V1_LAST_SYNC_AT,
      CLOUD_CONFIG.KEYS.V1_LAST_SYNC_ERROR,
      CLOUD_CONFIG.KEYS.V1_LAST_SEGMENT_UPLOAD_AT,
      CLOUD_CONFIG.KEYS.V1_LAST_STATS_UPLOAD_AT,
      CLOUD_CONFIG.KEYS.V1_LAST_HOURLY_STATS_UPLOAD_AT,
      CLOUD_CONFIG.KEYS.V1_LAST_TARGET_STATS_UPLOAD_AT,
      CLOUD_CONFIG.KEYS.V1_LAST_HOURLY_TARGET_STATS_UPLOAD_AT,
      CLOUD_CONFIG.KEYS.USAGE_STATS_HISTORY_SYNCED_THROUGH_DATE,
      CLOUD_CONFIG.KEYS.USAGE_STATS_TODAY_LAST_UPLOAD_AT,
      CLOUD_CONFIG.KEYS.USAGE_STATS_TODAY_LAST_ERROR,
      CLOUD_CONFIG.KEYS.USAGE_STATS_HISTORY_LAST_UPLOAD_AT,
      CLOUD_CONFIG.KEYS.USAGE_STATS_HISTORY_LAST_ERROR,
      CLOUD_CONFIG.KEYS.V1_LAST_MEDIA_SEGMENT_UPLOAD_AT,
      CLOUD_CONFIG.KEYS.V1_LAST_MEDIA_STATS_UPLOAD_AT,
      CLOUD_CONFIG.KEYS.V1_LAST_HOURLY_MEDIA_STATS_UPLOAD_AT,
      CLOUD_CONFIG.KEYS.V1_LAST_SITE_REQUEST_SYNC_AT,
      CLOUD_CONFIG.KEYS.V1_LAST_CLIENT_LOG_UPLOAD_AT,
      CLOUD_CONFIG.KEYS.CONNECTION_STATE,
    ]).catch(() => ({})),
  ]);
  return {
    enabled: !!(storage?.[CLOUD_CONFIG.KEYS.V1_SYNC_ENABLED] ?? statsFoundationV1SyncEnabled),
    pendingSegments: count(segPending),
    pendingStatsDates: count(statsPending),
    pendingHourlyStats: count(hourlyStatsPending),
    pendingTargetStatsDates: count(targetStatsPending),
    pendingHourlyTargetStats: count(hourlyTargetStatsPending),
    pendingMediaSegments: count(mediaSegPending),
    pendingMediaStatsDates: count(mediaStatsPending),
    pendingHourlyMediaStats: count(hourlyMediaStatsPending),
    pendingSiteClassificationRequests: count(siteRequestPending),
    pendingClientLogs: count(clientLogPending),
    lastSyncAt: Number(storage?.[CLOUD_CONFIG.KEYS.V1_LAST_SYNC_AT] || 0),
    lastError: storage?.[CLOUD_CONFIG.KEYS.V1_LAST_SYNC_ERROR] || null,
    lastSegmentUploadAt: Number(storage?.[CLOUD_CONFIG.KEYS.V1_LAST_SEGMENT_UPLOAD_AT] || 0),
    lastStatsUploadAt: Number(storage?.[CLOUD_CONFIG.KEYS.V1_LAST_STATS_UPLOAD_AT] || 0),
    lastHourlyStatsUploadAt: Number(storage?.[CLOUD_CONFIG.KEYS.V1_LAST_HOURLY_STATS_UPLOAD_AT] || 0),
    lastTargetStatsUploadAt: Number(storage?.[CLOUD_CONFIG.KEYS.V1_LAST_TARGET_STATS_UPLOAD_AT] || 0),
    lastHourlyTargetStatsUploadAt: Number(storage?.[CLOUD_CONFIG.KEYS.V1_LAST_HOURLY_TARGET_STATS_UPLOAD_AT] || 0),
    usageStatsHistorySyncedThroughDate: storage?.[CLOUD_CONFIG.KEYS.USAGE_STATS_HISTORY_SYNCED_THROUGH_DATE] || null,
    usageStatsTodayLastUploadAt: Number(storage?.[CLOUD_CONFIG.KEYS.USAGE_STATS_TODAY_LAST_UPLOAD_AT] || 0),
    usageStatsTodayLastError: storage?.[CLOUD_CONFIG.KEYS.USAGE_STATS_TODAY_LAST_ERROR] || null,
    usageStatsHistoryLastUploadAt: Number(storage?.[CLOUD_CONFIG.KEYS.USAGE_STATS_HISTORY_LAST_UPLOAD_AT] || 0),
    usageStatsHistoryLastError: storage?.[CLOUD_CONFIG.KEYS.USAGE_STATS_HISTORY_LAST_ERROR] || null,
    lastMediaSegmentUploadAt: Number(storage?.[CLOUD_CONFIG.KEYS.V1_LAST_MEDIA_SEGMENT_UPLOAD_AT] || 0),
    lastMediaStatsUploadAt: Number(storage?.[CLOUD_CONFIG.KEYS.V1_LAST_MEDIA_STATS_UPLOAD_AT] || 0),
    lastHourlyMediaStatsUploadAt: Number(storage?.[CLOUD_CONFIG.KEYS.V1_LAST_HOURLY_MEDIA_STATS_UPLOAD_AT] || 0),
    lastSiteRequestSyncAt: Number(storage?.[CLOUD_CONFIG.KEYS.V1_LAST_SITE_REQUEST_SYNC_AT] || 0),
    lastClientLogUploadAt: Number(storage?.[CLOUD_CONFIG.KEYS.V1_LAST_CLIENT_LOG_UPLOAD_AT] || 0),
    connectionState: storage?.[CLOUD_CONFIG.KEYS.CONNECTION_STATE] || null,
  };
}

/**
 * 上传 pending usage segments 到云端。
 * 当 disabled（默认）时：返回 dry-run 结果，不发送网络请求，不清除 dirty outbox。
 * 当 enabled 时：构建载荷、发送到 POST /device/usage-segments/v1、标记已上传。
 *
 * @param {{ enabled?: boolean }} options
 * @returns {Promise<{uploaded: number, failed: number, skipped: boolean, dryRun: boolean, pendingCount: number, payloadSample?: object, errors: string[]}>}
 */
export async function uploadUsageSegmentsV1(options = {}) {
  return runBindingScopedUpload(() => runExclusiveSegmentUpload('usage', () => uploadUsageSegmentsForBinding(options)));
}
async function uploadUsageSegmentsForBinding({ enabled = false, recoveryOnly = false } = {}) {
  const effectiveEnabled = enabled !== undefined ? enabled : statsFoundationV1SyncEnabled;

  if (!syncState.deviceToken) {
    return { uploaded: 0, failed: 0, skipped: true, dryRun: true, pendingCount: 0, errors: ['No device token'] };
  }

  if (syncState.monitoringEnabled === 0) {
    return { uploaded: 0, failed: 0, skipped: true, dryRun: true, pendingCount: 0, errors: [] };
  }

  try {
    let backoff = effectiveEnabled ? await getRawUploadBackoff('usage') : EMPTY_UPLOAD_BACKOFF;
    const waiting = Number(backoff.nextRetryAt || 0) > Date.now();
    if (recoveryOnly && !waiting) return makeUploadPartResult({ skipped: true });
    const pending = await getPendingUsageSegments();
    const deferred = { ...makeUploadPartResult({ skipped: true }), pendingCount: pending.pendingCount,
      reason: 'retry_backoff', nextRetryAt: backoff.nextRetryAt, backoffError: backoff.lastError };
    if (waiting) {
      const reserved = pending.segments.length > 0 && await reserveRawUploadRecovery('usage', backoff);
      if (!reserved) return deferred;
      backoff = reserved;
    }
    if (pending.pendingCount === 0) {
      return { uploaded: 0, failed: 0, skipped: true, dryRun: !effectiveEnabled, pendingCount: 0, errors: [] };
    }

    const batchIds = pending.segments.slice(0, MAX_USAGE_SEGMENTS_PER_BATCH).map(s => s.id);

    if (!effectiveEnabled) {
      // Dry-run：报告待处理状态但不发送任何内容
      const payload = await buildUsageSegmentsUploadPayload(batchIds.slice(0, 5));
      return {
        uploaded: 0,
        failed: 0,
        skipped: true,
        dryRun: true,
        pendingCount: pending.pendingCount,
        batchSize: batchIds.length,
        payloadSample: {
          schemaVersion: payload.schemaVersion,
          segmentCount: payload.segments.length,
          firstDomain: payload.segments[0]?.domain || null,
        },
        skippedReason: 'stats_foundation_v1_sync is disabled',
        retryCounts: pending.retryCounts,
        errors: [],
      };
    }

    // Enabled 路径：构建载荷并发送到云端
    let uploaded = 0;
    let failed = 0;
    let retryError = null;
    const errors = [];
    const payload = await buildUsageSegmentsUploadPayload(batchIds);

    if (payload.segments.length === 0) {
      return { uploaded: 0, failed: 0, skipped: true, dryRun: false, pendingCount: pending.pendingCount, errors: [] };
    }

    try {
      const response = await cloudRequest('POST', '/device/usage-segments/v1', {
        batchId: createSegmentBatchId('usage', batchIds),
        segments: payload.segments,
      }, 1);
      const ack = await applyUsageSegmentUploadAck(
        response,
        payload.segments,
        markUsageSegmentsUploadedByContentHash,
        markUsageSegmentUploadFailed
      );
      uploaded = ack.uploaded;
      failed = ack.failed;
      if (ack.missingIds.length > 0) retryError = 'upload_missing_content_ack';
      errors.push(...ack.errors);
      await cloudStorageSet({
        [CLOUD_CONFIG.KEYS.V1_LAST_SEGMENT_UPLOAD_AT]: Date.now(),
      });
      console.log('[Cloud-V1] Usage segments uploaded:', uploaded);
    } catch (e) {
      await markUsageSegmentUploadFailed(batchIds, e.message);
      failed = batchIds.length;
      retryError = normalizeUploadErrorCode(e);
      errors.push(`segments: ${e.message}`);
      console.error('[Cloud-V1] Failed to upload segments:', e.message);
      logCloudSchemaIncompatibility('/device/usage-segments/v1', e);
      logCloudFailureIncidentBestEffort({
        level: 'error',
        eventCode: 'cloud_usage_segment_upload_failed',
        scope: 'usage_segments_upload',
        error: e,
        safeMessage: 'Usage segment upload failed',
      });
    }

    const nextBackoff = await updateRawUploadBackoff('usage', backoff, { failed, retryError });
    return {
      uploaded,
      failed,
      skipped: false,
      dryRun: false,
      pendingCount: pending.pendingCount - uploaded,
      errors,
      ...(waiting ? { recoveryAttempted: true } : {}),
      ...(nextBackoff ? { backoff: nextBackoff } : {}),
    };
  } catch (e) {
    console.error('[Cloud-V1] Segment upload orchestration failed:', e.message);
    return { uploaded: 0, failed: 0, skipped: false, dryRun: !effectiveEnabled, pendingCount: 0, errors: [e.message] };
  }
}

/**
 * 上传 pending daily stats v1 到云端。
 * 当 disabled（默认）时：返回 dry-run 结果，不发送网络请求，不清除 dirty outbox。
 * 当 enabled 时：构建载荷、发送到 POST /device/stats/v1、标记已上传。
 *
 * @param {{ enabled?: boolean }} options
 * @returns {Promise<{uploaded: number, failed: number, skipped: boolean, dryRun: boolean, pendingCount: number, payloadSample?: object, errors: string[]}>}
 */
export async function uploadDailyStatsV1({ enabled = false, forceRetryExhausted = false } = {}) {
  const effectiveEnabled = enabled !== undefined ? enabled : statsFoundationV1SyncEnabled;

  if (!syncState.deviceToken) {
    return { uploaded: 0, failed: 0, skipped: true, dryRun: true, pendingCount: 0, errors: ['No device token'] };
  }

  if (syncState.monitoringEnabled === 0) {
    return { uploaded: 0, failed: 0, skipped: true, dryRun: true, pendingCount: 0, errors: [] };
  }

  try {
    const pending = await getPendingDailyStats();
    const dirtyDates = pending.dirtyDates || Object.keys(pending.stats || {});

    if (dirtyDates.length === 0) {
      return { uploaded: 0, failed: 0, skipped: true, dryRun: !effectiveEnabled, pendingCount: 0, errors: [] };
    }

    // 每个批次限制日期数量
    const MAX_DATES_PER_BATCH = 7;
    const exhaustedDates = dirtyDates.filter((date) =>
      Number(pending.retryCounts?.[date] || 0) >= CLOUD_CONFIG.MAX_RETRY_ATTEMPTS
    );
    const candidateDates = forceRetryExhausted
      ? dirtyDates
      : dirtyDates.filter((date) => !exhaustedDates.includes(date));
    const batchDates = candidateDates.slice(0, MAX_DATES_PER_BATCH);

    if (!effectiveEnabled) {
      // Dry-run
      const samplePayload = batchDates.length > 0
        ? await buildDailyStatsUploadPayload(batchDates[0])
        : null;
      return {
        uploaded: 0,
        failed: 0,
        skipped: true,
        dryRun: true,
        pendingCount: dirtyDates.length,
        batchSize: batchDates.length,
        payloadSample: samplePayload ? {
          schemaVersion: samplePayload.schemaVersion,
          date: samplePayload.date,
          domainCount: samplePayload.domains.length,
        } : null,
        skippedReason: 'stats_foundation_v1_sync is disabled',
        retryCounts: pending.retryCounts,
        errors: [],
      };
    }

    if (batchDates.length === 0 && exhaustedDates.length > 0) {
      return {
        uploaded: 0,
        failed: exhaustedDates.length,
        skipped: false,
        dryRun: false,
        pendingCount: dirtyDates.length,
        errors: exhaustedDates.map((date) => `stats ${date}: retry exhausted (${pending.retryCounts?.[date] || 0})`),
      };
    }

    let uploaded = 0;
    let failed = 0;
    const errors = [];

    for (const date of batchDates) {
      const payload = await buildDailyStatsUploadPayload(date);
      if (!payload || payload.domains.length === 0) {
        const segmentCount = await usageSegmentCountForDate(date);
        if (segmentCount === 0) {
          await markDailyStatsUploaded([date], Date.now(), pending.revisions);
        } else {
          const message = segmentCount === null
            ? 'Daily stats payload empty and usage segment check failed'
            : 'Daily stats payload empty while usage segments exist';
          await markDailyStatsUploadFailed([date], message);
          failed++;
          errors.push(`stats ${date}: ${message}`);
          logClientEventBestEffort({
            level: 'error',
            category: 'cloud',
            eventCode: 'cloud_daily_stats_payload_inconsistent',
            module: 'infra/cloud-sync',
            message,
            details: { date, segmentCount },
          });
        }
        continue;
      }

      try {
        // 发送嵌套聚合形状（buildDailyStatsUploadPayload 的输出）。
        // Worker 将 byMode 对象展开为 stats_v1 的逐 channel+mode 行。
        await cloudRequest('POST', '/device/stats/v1', payload);
        const cleared = await markDailyStatsUploaded([date], Date.now(), pending.revisions);
        if (cleared > 0) uploaded++;
        await cloudStorageSet({
          [CLOUD_CONFIG.KEYS.V1_LAST_STATS_UPLOAD_AT]: Date.now(),
        });
        console.log('[Cloud-V1] Daily stats uploaded:', date, `(${payload.domains.length} domains)`);
      } catch (e) {
        await markDailyStatsUploadFailed([date], e.message);
        failed++;
        errors.push(`stats ${date}: ${e.message}`);
        console.error('[Cloud-V1] Failed to upload daily stats for', date, e.message, summarizeDailyStatsPayload(date, payload));
        logCloudFailureIncidentBestEffort({
          level: 'error',
          eventCode: 'cloud_daily_stats_upload_failed',
          scope: 'daily_stats_upload',
          error: e,
          safeMessage: 'Daily stats upload failed',
        });
      }
    }

    return {
      uploaded,
      failed,
      skipped: false,
      dryRun: false,
      pendingCount: dirtyDates.length - uploaded,
      errors,
    };
  } catch (e) {
    console.error('[Cloud-V1] Stats upload orchestration failed:', e.message);
    return { uploaded: 0, failed: 0, skipped: false, dryRun: !effectiveEnabled, pendingCount: 0, errors: [e.message] };
  }
}

function isDateKeyString(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function addDaysToDateKey(dateKey, days) {
  if (!isDateKeyString(dateKey)) return null;
  const [year, month, day] = dateKey.split('-').map((part) => Number(part));
  const date = new Date(year, month - 1, day);
  date.setDate(date.getDate() + Number(days || 0));
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function compareDateKeys(a, b) {
  if (a === b) return 0;
  return String(a) < String(b) ? -1 : 1;
}

function sumObjectSeconds(value) {
  if (!value || typeof value !== 'object') return 0;
  return Object.values(value).reduce((sum, seconds) => {
    const n = Number(seconds || 0);
    return sum + (Number.isFinite(n) && n > 0 ? n : 0);
  }, 0);
}

function sumStatsDomainsSeconds(domains) {
  return (Array.isArray(domains) ? domains : []).reduce((sum, domainStats) => {
    const byModeSeconds =
      sumObjectSeconds(domainStats?.activeByMode) +
      sumObjectSeconds(domainStats?.backgroundMediaByMode) +
      sumObjectSeconds(domainStats?.pipByMode);
    if (byModeSeconds > 0) return sum + byModeSeconds;
    return sum +
      Number(domainStats?.activeSeconds || 0) +
      Number(domainStats?.backgroundMediaSeconds || 0) +
      Number(domainStats?.pipSeconds || 0);
  }, 0);
}

function sumTargetPayloadSeconds(targets) {
  return (Array.isArray(targets) ? targets : []).reduce((sum, targetStats) => {
    if (Array.isArray(targetStats?.rows) && targetStats.rows.length > 0) {
      return sum + targetStats.rows.reduce((rowSum, row) => rowSum + Number(row?.durationSeconds || 0), 0);
    }
    const byModeSeconds =
      sumObjectSeconds(targetStats?.activeByMode) +
      sumObjectSeconds(targetStats?.backgroundMediaByMode) +
      sumObjectSeconds(targetStats?.pipByMode);
    if (byModeSeconds > 0) return sum + byModeSeconds;
    return sum +
      Number(targetStats?.activeSeconds || 0) +
      Number(targetStats?.backgroundMediaSeconds || 0) +
      Number(targetStats?.pipSeconds || 0);
  }, 0);
}

function sumSegmentSeconds(segments) {
  return (Array.isArray(segments) ? segments : []).reduce((sum, segment) => {
    const seconds = Number(segment?.durationSeconds || 0);
    return sum + (Number.isFinite(seconds) && seconds > 0 ? seconds : 0);
  }, 0);
}

async function prepareHourlyUsagePayloads(hourKey) {
  let statsPayload = await buildHourlyStatsUploadPayload(hourKey);
  let targetPayload = await buildHourlyTargetStatsUploadPayload(hourKey);
  const statsSeconds = sumStatsDomainsSeconds(statsPayload?.domains);
  const targetSeconds = sumTargetPayloadSeconds(targetPayload?.targets);

  if (statsSeconds <= 0 || targetSeconds <= 0) {
    await rebuildHourlyUsageStats(hourKey, { forceWriteEmpty: true });
    statsPayload = await buildHourlyStatsUploadPayload(hourKey);
    targetPayload = await buildHourlyTargetStatsUploadPayload(hourKey);
  }

  return {
    statsPayload,
    targetPayload,
    noOp: sumStatsDomainsSeconds(statsPayload?.domains) <= 0 &&
      sumTargetPayloadSeconds(targetPayload?.targets) <= 0,
  };
}

async function clearNoOpHourlyStats(hourKeys, limit = 24) {
  const cleared = [];
  const [hourlyPending, hourlyTargetPending] = await Promise.all([
    getPendingHourlyStats(),
    getPendingHourlyTargetStats(),
  ]);
  for (const hourKey of (Array.isArray(hourKeys) ? hourKeys : []).slice(0, limit)) {
    const prepared = await prepareHourlyUsagePayloads(hourKey);
    if (!prepared.noOp) continue;
    await Promise.all([
      markHourlyStatsUploaded([hourKey], Date.now(), hourlyPending.revisions),
      markHourlyTargetStatsUploaded([hourKey], Date.now(), hourlyTargetPending.revisions),
    ]);
    cleared.push(hourKey);
  }
  return cleared;
}

async function getEarliestLocalUsageDate(today) {
  const dates = new Set();
  const [segmentsById, dailyStats, hourlyStats] = await Promise.all([
    getAllUsageSegments(),
    getDailyUsageStats(),
    getHourlyUsageStats(),
  ]);

  for (const segment of Object.values(segmentsById || {})) {
    if (isDateKeyString(segment?.date) && compareDateKeys(segment.date, today) < 0) {
      dates.add(segment.date);
    }
  }
  for (const date of Object.keys(dailyStats || {})) {
    if (isDateKeyString(date) && compareDateKeys(date, today) < 0) dates.add(date);
  }
  for (const [hourKey, stat] of Object.entries(hourlyStats || {})) {
    const date = isDateKeyString(stat?.date) ? stat.date : String(hourKey).slice(0, 10);
    if (isDateKeyString(date) && compareDateKeys(date, today) < 0) dates.add(date);
  }

  return [...dates].sort()[0] || null;
}

async function getHistoricalUsageRepairDates(today, { strict = false } = {}) {
  const dates = new Set();
  const readPending = (promise, fallback) => strict ? promise : promise.catch(() => fallback);
  const [segments, daily, target, hourly, hourlyTarget] = await Promise.all([
    readPending(getPendingUsageSegments(), { segments: [] }),
    readPending(getPendingDailyStats(), { dirtyDates: [] }),
    readPending(getPendingTargetStats(), { dirtyDates: [] }),
    readPending(getPendingHourlyStats(), { dirtyHourKeys: [] }),
    readPending(getPendingHourlyTargetStats(), { dirtyHourKeys: [] }),
  ]);
  for (const segment of segments.segments || []) {
    if (isDateKeyString(segment?.date) && compareDateKeys(segment.date, today) < 0) dates.add(segment.date);
  }
  for (const date of [...(daily.dirtyDates || []), ...(target.dirtyDates || [])]) {
    if (isDateKeyString(date) && compareDateKeys(date, today) < 0) dates.add(date);
  }
  for (const hourKey of [...(hourly.dirtyHourKeys || []), ...(hourlyTarget.dirtyHourKeys || [])]) {
    const date = String(hourKey || '').slice(0, 10);
    if (isDateKeyString(date) && compareDateKeys(date, today) < 0) dates.add(date);
  }
  return [...dates].sort();
}

function isRetryableUsageErrorCode(error) {
  const code = normalizeUploadErrorCode(error);
  return code === 'http_503' || code === 'http_429' || code === 'fetch_failed'
    || code === 'request_aborted' || code === 'request_timeout' || code === 'upload_missing_ack'
    || code === 'upload_missing_content_ack';
}

async function getUsageUploadBackoff() {
  const data = await chrome.storage.local.get(CLOUD_CONFIG.KEYS.USAGE_UPLOAD_BACKOFF).catch(() => ({}));
  return data?.[CLOUD_CONFIG.KEYS.USAGE_UPLOAD_BACKOFF] || EMPTY_UPLOAD_BACKOFF;
}

function nextUploadBackoff(previous, error) {
  const code = normalizeUploadErrorCode(error);
  if (!isRetryableUsageErrorCode(code)) return null;
  const attempt = Math.min(USAGE_UPLOAD_BACKOFF_STEPS_MS.length, Math.max(0, Number(previous.attempt || 0)) + 1);
  const failedAt = Date.now();
  return { attempt, nextRetryAt: failedAt + USAGE_UPLOAD_BACKOFF_STEPS_MS[attempt - 1], lastError: code, failedAt };
}

async function recordUsageUploadBackoff(error) {
  const previous = await getUsageUploadBackoff();
  const value = nextUploadBackoff(previous, error);
  if (!value) return null;
  await cloudStorageSet({
    [CLOUD_CONFIG.KEYS.USAGE_UPLOAD_BACKOFF]: { ...previous, segments: previous.segments || { ...previous, failedAt: 0 }, ...value },
  }).catch(() => {});
  return value;
}

async function clearUsageUploadBackoff() {
  const previous = await getUsageUploadBackoff();
  if (!previous.attempt) return;
  await cloudStorageSet({
    [CLOUD_CONFIG.KEYS.USAGE_UPLOAD_BACKOFF]: { ...EMPTY_UPLOAD_BACKOFF, segments: previous.segments || EMPTY_UPLOAD_BACKOFF },
  }).catch(() => {});
}

async function getRawUploadBackoff(lane) {
  if (lane === 'usage') {
    const state = await getUsageUploadBackoff();
    // A pre-upgrade deadline could represent either lane. Honor it without inferring recovery.
    return state.segments || { ...state, failedAt: 0 };
  }
  const data = await chrome.storage.local.get(CLOUD_CONFIG.KEYS.MEDIA_UPLOAD_BACKOFF).catch(() => ({}));
  return data?.[CLOUD_CONFIG.KEYS.MEDIA_UPLOAD_BACKOFF] || EMPTY_UPLOAD_BACKOFF;
}

async function setRawUploadBackoff(lane, value) {
  if (lane === 'usage') {
    const state = await getUsageUploadBackoff();
    await cloudStorageSet({ [CLOUD_CONFIG.KEYS.USAGE_UPLOAD_BACKOFF]: { ...state, segments: value } });
  } else {
    await cloudStorageSet({ [CLOUD_CONFIG.KEYS.MEDIA_UPLOAD_BACKOFF]: value });
  }
}

async function updateRawUploadBackoff(lane, previous, { failed, retryError }) {
  const next = retryError && nextUploadBackoff(previous, retryError);
  if (next) {
    await setRawUploadBackoff(lane, { ...next, recoveryUsed: previous.recoveryUsed === true }).catch(() => {});
    return next;
  }
  if (!failed && previous.attempt) await setRawUploadBackoff(lane, EMPTY_UPLOAD_BACKOFF).catch(() => {});
  return null;
}

async function reserveRawUploadRecovery(lane, backoff) {
  if (!backoff.failedAt || backoff.recoveryUsed || !isCurrentUploadBinding(rawUploadConnectivity)
    || rawUploadConnectivity.at <= backoff.failedAt
    || !['fetch_failed', 'request_timeout'].includes(backoff.lastError)) return null;
  const reserved = { ...backoff, recoveryUsed: true };
  // Persist the reservation before sending, so a worker restart cannot repeat the shortcut.
  try {
    await setRawUploadBackoff(lane, reserved);
    return reserved;
  } catch (_) {
    return null;
  }
}

async function runExclusiveSegmentUpload(lane, task, resultForSkip = makeUploadPartResult) {
  if (activeSegmentUploads.has(lane)) {
    return { ...resultForSkip({ skipped: true }), skipped: true, reason: 'upload_in_progress' };
  }
  activeSegmentUploads.add(lane);
  try {
    return await task();
  } finally {
    activeSegmentUploads.delete(lane);
  }
}

async function uploadDeviceAccountV2Shadow(pkg, options = {}) {
  return runBindingScopedUpload(scope => uploadDeviceAccountV2ForBinding(pkg, { ...options, scope }));
}

function isEmptyUsageDatePackage(pkg) {
  const source = pkg.deviceAccountSnapshot || pkg;
  return pkg.summary && !source.segmentPayloads?.length && buildDeviceAccountRows(source).length === 0;
}

async function readEmptyUsageDay(date, scope) {
  // A positive account may be published later in the same day.  This proves
  // only the state at capture, using the same date as the ledger and Guardian.
  if (date !== getDateKey()) return null;
  const [snapshot, session] = await Promise.all([
    buildUsageDateSyncSnapshot(date, { checkEmptyDay: true }),
    chrome.storage.session.get('session_v1'),
  ]);
  const prior = snapshot.priorAccount;
  if (date !== getDateKey() || date !== new Date(snapshot.capturedAt + 8 * 3600000).toISOString().slice(0, 10) ||
      !sameLedgerBinding(snapshot.repairBindingScope, scope) ||
      !snapshot.rawIndexComplete || snapshot.evidenceLoss || snapshot.emptyDayBlocked || snapshot.hasMaterializedStats ||
      session.session_v1?.state === 'ACTIVE' ||
      snapshot.compactedFactCount !== 0 || snapshot.segmentIds.length ||
      snapshot.dailyPayload?.domains?.length || snapshot.targetPayload?.targets?.length ||
      snapshot.hourlyPayloads.some(payload => payload?.domains?.length) ||
      snapshot.hourlyTargetPayloads.some(payload => payload?.targets?.length) ||
      prior && (prior.rowCount !== 0 || prior.rawFactCount !== 0 || prior.lossCount !== 0 || prior.complete !== true)) return null;
  return snapshot;
}

async function prepareEmptyUsageDay(pkg, scope) {
  if (pkg.hadMaterializedStats) return null;
  const before = await readEmptyUsageDay(pkg.date, scope);
  if (!before || before.priorAccount?.status === 'published') return null;

  const query = '?date=' + encodeURIComponent(pkg.date);
  const [remote, integrity] = await Promise.all([
    cloudRequest('GET', '/device/accounts/v2/status' + query, null, 1),
    getRemoteUsageDateIntegrity(pkg.date),
  ]);
  const prior = before.priorAccount;
  const matchingRetry = prior && remote?.found === true && remote.revision === prior.revision &&
    remote.manifestHash === prior.manifestHash && remote.statsHash === prior.statsHash &&
    remote.rawFactHash === prior.rawFactHash && remote.complete === true && remote.lossCount === 0 &&
    (remote.publishedRevision === null || remote.publishedRevision === remote.revision);
  if (remote?.success !== true || remote.date !== pkg.date || !(remote.found === false || matchingRetry) ||
      integrity?.date !== pkg.date || integrity.profileId !== scope.profileId || integrity.deviceId !== scope.deviceId ||
      !Object.keys(pkg.summary).every(key => integrity[key]?.count === 0 && integrity[key]?.seconds === 0)) return null;

  // The network checks can overlap foreground settlement. Re-read inside its
  // existing serialization boundary before reserving the zero revision.
  const prepared = await runSessionCommit(async () => {
    const current = await readEmptyUsageDay(pkg.date, scope);
    if (!current || current.priorAccountRevision !== before.priorAccountRevision ||
        current.priorAccountManifestHash !== before.priorAccountManifestHash) return null;
    return prepareDeviceAccountV2Upload(current);
  });
  return prepared?.manifest ? prepared : null;
}

let deviceAccountPreparationTail = Promise.resolve();
function prepareDeviceAccountWithRepairGuard(pkg, uploadScope) {
  const task = deviceAccountPreparationTail.then(async () => {
    if (uploadScope && isEmptyUsageDatePackage(pkg)) return prepareEmptyUsageDay(pkg, uploadScope);
    const repair = pkg.deviceAccountSnapshot;
    if (!repair) return prepareDeviceAccountV2Upload(pkg, rebuildFrozenUsageDatePayloads);
    const keys = ['device_account_v2_state', 'ledger_binding_scope_v1'];
    const scope = repair.repairBindingScope;
    const candidate = await buildDeviceAccountSnapshot(repair);
    const data = await chrome.storage.local.get(keys);
    const current = data.ledger_binding_scope_v1;
    if (!scope || !current || !scope.profileId || !scope.deviceId ||
        scope.apiBase !== current.apiBase || scope.profileId !== current.profileId ||
        scope.deviceId !== current.deviceId) return null;
    const head = data.device_account_v2_state?.byDate?.[repair.date];
    const sameCandidate = head?.statsHash === candidate.statsHash &&
      head.rawFactHash === candidate.rawFactHash && head.rawFactCount === candidate.rawFactCount &&
      head.complete === candidate.complete && head.lossCount === candidate.lossCount;
    const unchangedHead = (head?.revision ?? null) === repair.priorAccountRevision &&
      (head?.manifestHash ?? null) === repair.priorAccountManifestHash;
    if (!unchangedHead && !sameCandidate) return null;
    return prepareDeviceAccountV2Upload(repair);
  });
  // All V2 upload callers share the preparation queue; network and ACKs stay outside it.
  deviceAccountPreparationTail = task.catch(() => {});
  return task;
}

async function proveDeviceAccountEmptyDayConflict(prepared, scope) {
  const { account, manifest } = prepared;
  if (manifest.revision !== 1 || manifest.complete !== true || manifest.lossCount !== 0 ||
      manifest.rowCount < 0 || manifest.rawFactCount <= 0) return null;
  const { date } = manifest;
  const integrity = await getRemoteUsageDateIntegrity(date);
  if (integrity?.complete !== true || integrity.date !== date ||
      integrity.profileId !== scope.profileId || integrity.deviceId !== scope.deviceId) return null;

  const [remote, emptyHash] = await Promise.all([
    cloudRequest('GET', `/device/accounts/v2/status?date=${encodeURIComponent(date)}&includeRawFacts=1`, null, 1),
    hashDeviceAccountValue([]),
  ]);
  if (remote?.success !== true || remote.found !== true || remote.date !== date || remote.revision !== 1 ||
      remote.status !== 'committed' || remote.publishStatus !== 'published' || remote.publishedRevision !== 1 ||
      !remote.manifestId || remote.publishedManifestId !== remote.manifestId ||
      typeof remote.manifestHash !== 'string' || !/^[0-9a-f]{64}$/.test(remote.manifestHash) ||
      remote.manifestHash === manifest.manifestHash ||
      remote.complete !== true || remote.lossCount !== 0 || remote.rowCount !== 0 || remote.rawFactCount !== 0 ||
      remote.rawFactHash !== emptyHash || remote.statsHash !== emptyHash ||
      remote.currentRawFactCount !== manifest.rawFactCount || remote.currentRawFactHash !== manifest.rawFactHash) return null;

  return reserveDeviceAccountV2EmptyDayReplacement(prepared, scope, async () => {
    const snapshot = await buildUsageDateSyncSnapshot(date);
    if (!sameLedgerBinding(snapshot.repairBindingScope, scope) || !snapshot.rawIndexComplete ||
        snapshot.evidenceLoss || snapshot.compactedFactCount !== 0 || snapshot.pendingSegmentIds.length ||
        snapshot.segments.length !== manifest.rawFactCount || snapshot.segmentPayloads.length !== manifest.rawFactCount ||
        snapshot.segments.some(segment => segment.date !== date || segment.profileId !== scope.profileId ||
          segment.deviceId !== scope.deviceId || !Number.isSafeInteger(segment.uploadedAt) || segment.uploadedAt <= 0)) return null;

    // Integrity counts persisted rows, including separate modes or quota buckets
    // for a single domain or target in the V1 transport payload.
    const rowCounts = {
      usageSegments: account.rawFactCount,
      dailyStats: account.rows.filter(row => row.kind === 'daily_domain').length,
      targetStats: account.rows.filter(row => row.kind === 'daily_target').length,
      hourlyStats: account.rows.filter(row => row.kind === 'hourly_domain').length,
      hourlyTargetStats: account.rows.filter(row => row.kind === 'hourly_target').length,
    };
    const seconds = sumSegmentSeconds(snapshot.segments);
    const zero = manifest.rowCount === 0;
    if (zero && (manifest.statsHash !== emptyHash || prepared.chunks.length ||
        Object.values(account.totals).some(total => total !== 0) ||
        snapshot.segments.some(s => s.suspect || s.durationSeconds !== 0 || !Number.isSafeInteger(s.startMs) ||
          !Number.isSafeInteger(s.endMs) || s.endMs > manifest.generatedAt || s.startMs > s.endMs ||
          s.endMs - s.startMs >= 1000 || s.startMs < Date.parse(date + 'T00:00:00+08:00') ||
          s.endMs > Date.parse(date + 'T00:00:00+08:00') + 86400000))) return null;
    if ((zero ? seconds !== 0 : seconds <= 0) || seconds !== account.totals.daily_domain ||
        !Object.entries(rowCounts).every(([key, count]) =>
          (zero || count > 0) && integrity[key]?.count === count && integrity[key]?.seconds === seconds)) return null;
    const repaired = await buildVerifiedDeviceAccountRepair(snapshot);
    return repaired ? buildDeviceAccountSnapshot(repaired) : buildDeviceAccountSnapshot(snapshot, rebuildFrozenUsageDatePayloads);
  });
}

async function uploadDeviceAccountV2ForBinding(pkg, { enabled = false, scope, conflicts } = {}) {
  const result = { date: pkg?.date || null, uploaded: 0, skipped: !enabled, failed: 0, error: null };
  if (!enabled || !pkg?.date) return result;
  let prepared = null;
  try {
    if (pkg.evidenceLoss?.reason === 'published_reclaimed' && !pkg.segments?.length)
      return { ...result, skipped: true, reason: 'published_evidence_reclaimed' };
    if (pkg.evidenceLoss) return { ...result, skipped: true, reason: 'DEVICE_ACCOUNT_REBUILD_EVIDENCE_LOST' };
    if (pkg.deviceAccountRepairBlocked) throw new Error('DEVICE_ACCOUNT_FROZEN_REPAIR_UNVERIFIED');
    prepared = await prepareDeviceAccountWithRepairGuard(pkg, scope);
    if (!prepared) {
      const reason = scope && isEmptyUsageDatePackage(pkg)
        ? 'empty_usage_day_not_publishable' : 'stale_device_account_repair';
      return { ...result, skipped: true, reason };
    }
    result.revision = prepared.manifest.revision;
    result.complete = prepared.manifest.complete;
    if (prepared.skipped) {
      result.skipped = true;
      return result;
    }
    if (conflicts?.has(prepared.manifest.manifestHash)) {
      return { ...result, skipped: true, reason: 'revision_conflict_already_checked' };
    }
    result.skipped = false;
    let manifestResponse;
    try {
      manifestResponse = await cloudRequest('POST', '/device/accounts/v2/manifests', prepared.manifest, 1);
    } catch (error) {
      if (!scope || error.status !== 409 || error.code !== 'DEVICE_ACCOUNT_REVISION_CONFLICT') throw error;
      const replacement = await proveDeviceAccountEmptyDayConflict(prepared, scope).catch(() => null);
      if (!replacement) throw error;
      prepared = replacement;
      result.revision = prepared.manifest.revision;
      manifestResponse = await cloudRequest('POST', '/device/accounts/v2/manifests', prepared.manifest, 1);
    }
    const manifestId = manifestResponse?.manifestId;
    if (!manifestId || manifestResponse?.revision !== prepared.manifest.revision) {
      throw new Error('device_account_manifest_ack_invalid');
    }
    await markDeviceAccountV2Manifest(pkg.date, prepared.manifest.revision, prepared.manifest.manifestHash, manifestId);
    if (manifestResponse?.status !== 'committed') {
      for (const chunk of prepared.chunks) {
        await cloudRequest(
          'PUT',
          `/device/accounts/v2/manifests/${encodeURIComponent(manifestId)}/chunks/${chunk.chunkIndex}`,
          { rowCount: chunk.rowCount, chunkHash: chunk.chunkHash, rows: chunk.rows },
          1
        );
      }
    }
    const commitResponse = await cloudRequest(
      'POST', `/device/accounts/v2/manifests/${encodeURIComponent(manifestId)}/commit`, {}, 1
    );
    if (commitResponse?.status !== 'committed' || commitResponse?.revision !== prepared.manifest.revision) {
      throw new Error('device_account_commit_ack_invalid');
    }
    const published = commitResponse.publishedRevision === prepared.manifest.revision;
    if (published) {
      await markDeviceAccountV2Published(
        pkg.date,
        prepared.manifest.revision,
        prepared.manifest.manifestHash,
        Number(commitResponse.publishedAt || Date.now()),
        { status: commitResponse.reconciliationStatus,
          checkedAt: Number(commitResponse.reconciliationCheckedAt || Date.now()) }
      );
    } else {
      await markDeviceAccountV2Committed(
        pkg.date,
        prepared.manifest.revision,
        prepared.manifest.manifestHash,
        Number(commitResponse.committedAt || Date.now())
      );
    }
    result.uploaded = 1;
    result.committedAt = commitResponse.committedAt || null;
    result.published = published;
    result.publishStatus = published ? 'published' : 'received_not_published';
    result.publishError = commitResponse.publishError || null;
    if (published && commitResponse.reconciliationStatus) {
      result.reconciliationStatus = commitResponse.reconciliationStatus;
    }
    return result;
  } catch (error) {
    const errorCode = normalizeUploadErrorCode(error);
    if (prepared?.manifest) {
      if (error.status === 409 && error.code === 'DEVICE_ACCOUNT_REVISION_CONFLICT') {
        conflicts?.add(prepared.manifest.manifestHash);
      }
      await markDeviceAccountV2Failed(
        pkg.date, prepared.manifest.revision, prepared.manifest.manifestHash, errorCode
      ).catch(() => {});
    }
    result.failed = 1;
    result.error = errorCode;
    logCloudFailureIncidentBestEffort({
      level: 'warning',
      eventCode: 'cloud_device_account_v2_shadow_failed',
      scope: 'device_account_v2_shadow',
      error: errorCode,
      safeMessage: 'Device account V2 shadow upload failed',
    });
    return result;
  }
}

async function buildUsageDateUploadPackage(date) {
  let snapshot = await buildUsageDateSyncSnapshot(date).catch((error) => {
    logClientEventBestEffort({
      level: 'error',
      category: 'storage',
      eventCode: 'cloud_usage_date_snapshot_read_failed',
      module: 'infra/cloud-sync',
      message: error?.message || 'Failed to read usage date snapshot',
      details: { date },
    });
    throw error;
  });
  const hadMaterializedStats = snapshot.hasMaterializedStats;
  const hoursNeedingRepair = snapshot.hourKeys.filter((hourKey, index) =>
    sumStatsDomainsSeconds(snapshot.hourlyPayloads[index]?.domains) <= 0 ||
    sumTargetPayloadSeconds(snapshot.hourlyTargetPayloads[index]?.targets) <= 0
  );
  if (hoursNeedingRepair.length > 0) {
    // 已完整核实的纯零秒小时没有统计行，重复重建会把已确认的日期重新标脏。
    const zeroOnly = new Set();
    if (snapshot.rawIndexComplete && !snapshot.evidenceLoss && snapshot.compactedFactCount === 0) {
      const positive = new Set();
      for (const segment of snapshot.segments) {
        for (const slice of splitSegmentByLocalHour(segment)) {
          (slice.durationSeconds === 0 ? zeroOnly : positive).add(slice.hourKey);
        }
      }
      for (const key of positive) zeroOnly.delete(key);
    }
    const missing = hoursNeedingRepair.filter(key => !zeroOnly.has(key));
    for (const hourKey of missing) await rebuildHourlyUsageStats(hourKey, { forceWriteEmpty: true });
    if (missing.length) snapshot = await buildUsageDateSyncSnapshot(date);
  }
  const verification = {};
  const deviceAccountSnapshot = snapshot.evidenceLoss ? null : await buildVerifiedDeviceAccountRepair(snapshot, verification);
  // 同一份已核实的计数用于 V1 传输和 V2 清单，不写回原段或旧缓存。
  if (deviceAccountSnapshot?.zeroCountsRepaired) snapshot = deviceAccountSnapshot;

  const {
    segments, segmentIds, pendingSegmentIds, segmentPayloads,
    dailyPayload, targetPayload, hourKeys, hourlyPayloads,
    hourlyTargetPayloads, revisions, capturedAt, compactedFactCount,
  } = snapshot;
  const segmentSeconds = sumSegmentSeconds(segments);

  const dailySeconds = sumStatsDomainsSeconds(dailyPayload?.domains);
  const targetSeconds = sumTargetPayloadSeconds(targetPayload?.targets);
  const hourlySeconds = hourlyPayloads.reduce((sum, payload) => sum + sumStatsDomainsSeconds(payload?.domains), 0);
  const hourlyTargetSeconds = hourlyTargetPayloads.reduce((sum, payload) => sum + sumTargetPayloadSeconds(payload?.targets), 0);
  const legacyCountConflict = !deviceAccountSnapshot && verification.legacyCountConflict;
  const deviceAccountRepairBlocked = !deviceAccountSnapshot && snapshot.compactedFactCount === 0 &&
    [dailySeconds, targetSeconds, hourlySeconds, hourlyTargetSeconds].some(seconds => seconds < segmentSeconds);
  const errors = [];

  if (segmentSeconds > 0 && dailySeconds <= 0) errors.push({ part: 'stats', message: 'Daily stats payload empty while usage segments exist' });
  if (segmentSeconds > 0 && targetSeconds <= 0) errors.push({ part: 'targetStats', message: 'Target stats payload empty while usage segments exist' });
  if (segmentSeconds > 0 && hourlySeconds <= 0) errors.push({ part: 'hourlyStats', message: 'Hourly stats payload empty while usage segments exist' });
  if (segmentSeconds > 0 && hourlyTargetSeconds <= 0) errors.push({ part: 'hourlyTargetStats', message: 'Hourly target stats payload empty while usage segments exist' });

  return {
    date,
    hadMaterializedStats,
    segments,
    segmentIds,
    pendingSegmentIds,
    segmentPayloads,
    dailyPayload,
    targetPayload,
    hourKeys,
    hourlyPayloads,
    hourlyTargetPayloads,
    revisions,
    capturedAt,
    compactedFactCount,
    rawIndexComplete: snapshot.rawIndexComplete,
    priorRawFactCount: snapshot.priorRawFactCount,
    priorRawFactHash: snapshot.priorRawFactHash,
    evidenceLoss: snapshot.evidenceLoss,
    ...(deviceAccountSnapshot ? { deviceAccountSnapshot } : {}),
    ...(legacyCountConflict ? { legacyCountConflict: true, deviceAccountRepairBlocked: true } : {}),
    ...(deviceAccountRepairBlocked ? { deviceAccountRepairBlocked } : {}),
    errors,
    summary: {
      usageSegments: { count: segmentIds.length, seconds: segmentSeconds },
      dailyStats: { count: Array.isArray(dailyPayload?.domains) ? dailyPayload.domains.length : 0, seconds: dailySeconds },
      targetStats: { count: Array.isArray(targetPayload?.targets) ? targetPayload.targets.length : 0, seconds: targetSeconds },
      hourlyStats: { count: hourlyPayloads.reduce((sum, payload) => sum + (Array.isArray(payload?.domains) ? payload.domains.length : 0), 0), seconds: hourlySeconds },
      hourlyTargetStats: { count: hourlyTargetPayloads.reduce((sum, payload) => sum + (Array.isArray(payload?.targets) ? payload.targets.length : 0), 0), seconds: hourlyTargetSeconds },
    },
  };
}

export async function buildVerifiedDeviceAccountRepair(snapshot, verification = {}) {
  const missing = new Map();
  const rows = buildDeviceAccountRows(snapshot, missing);
  const validation = validateDeviceAccountRows(rows, snapshot.date, { requireConservation: false });
  if (!validation.ok || !rows.length) return null;
  const rawSeconds = sumSegmentSeconds(snapshot.segments);
  const sameSeconds = Object.values(validation.totals).every(seconds => seconds === rawSeconds);
  if (snapshot.evidenceLoss || Object.values(validation.totals).some(seconds => seconds > rawSeconds)) return null;
  if (sameSeconds && !snapshot.segments.some(s => s.durationSeconds === 0 ||
      Math.floor(s.startMs / 3600000) !== Math.floor((s.endMs - 1) / 3600000))) return null;

  // 旧日同一批事实不能在修复校验失败后按对象的首末时间另发一版。
  const legacyHead = sameSeconds && missing.size > 0 && snapshot.priorRawFactCount === snapshot.segments.length;
  if (legacyHead) verification.legacyCountConflict = true;

  const rebuilt = await rebuildFrozenUsageDatePayloads(snapshot);
  if (!rebuilt) return null;
  if (snapshot.priorRawFactCount > 0) {
    const facts = snapshot.segmentPayloads.slice(0, snapshot.priorRawFactCount)
      .map(({ id, contentHash }) => ({ id, contentHash }))
      .sort((left, right) => left.id.localeCompare(right.id));
    if (await hashDeviceAccountValue(facts) !== snapshot.priorRawFactHash) return null;
  }
  const repaired = { ...snapshot, ...rebuilt };
  const rebuiltRows = buildDeviceAccountRows(repaired);
  const verified = validateDeviceAccountRows(rebuiltRows, snapshot.date);
  if (!verified.ok || verified.totalSeconds !== rawSeconds) return null;

  // Every existing second must still have the same subject, period, channel, mode and bucket.
  const key = row => JSON.stringify([row.kind, row.periodKey, row.domain ?? row.targetKey,
    row.channel, row.mode, row.quotaBucket ?? null]);
  const completeRows = new Map(rebuiltRows.map(row => [key(row), row]));
  if (sameSeconds) {
    if (rows.length !== rebuiltRows.length) return null;
    const countsDiffer = rows.some(row => completeRows.get(key(row))?.segmentsCount !== row.segmentsCount);
    if (!countsDiffer && !legacyHead) return null;
    const legacy = countsDiffer ? await rebuildFrozenUsageDatePayloads(snapshot, { legacyZeroCounts: true }) : rebuilt;
    if (!legacy) return null;
    const prior = new Map(buildDeviceAccountRows({ ...snapshot, ...legacy }).map(row => [key(row), row]));
    const stable = ({ segmentsCount, firstSeenAt, lastSeenAt, ...rest }) => JSON.stringify(rest);
    const scope = snapshot.repairBindingScope;
    if (scope && snapshot.segments.some(s => s.profileId !== scope.profileId || s.deviceId !== scope.deviceId)) return null;
    if (legacyHead && !await verifyLegacyCountBounds(snapshot, rows, missing, legacy, rebuiltRows)) return null;
    // 混合版本中部分小时可能已重建。逐格仅接受能精确重现的旧行或新行。
    for (const row of rows) {
      const next = completeRows.get(key(row));
      if (!next || stable(row) !== stable(next)) return null;
      const exact = JSON.stringify(row);
      if (exact !== JSON.stringify(next) && exact !== JSON.stringify(prior.get(key(row)))) return null;
    }
    verification.legacyCountConflict = false;
    return countsDiffer ? { ...repaired, zeroCountsRepaired: true } : null;
  }
  for (const row of rows) {
    const complete = completeRows.get(key(row));
    if (!complete || complete.durationSeconds < row.durationSeconds ||
        complete.targetClassificationAtTime !== row.targetClassificationAtTime) return null;
  }
  return repaired;
}

function makeUploadPartResult({ dryRun = false, skipped = false } = {}) {
  return { uploaded: 0, failed: 0, skipped, dryRun, pendingCount: 0, errors: [] };
}

function addUploadError(result, part, message) {
  result.failed++;
  result.errors.push(`${part}: ${message}`);
}

function mergeUsageDatePartResults(target, source) {
  target.deviceAccountsV2 = [...(target.deviceAccountsV2 || []),
    ...(source.deviceAccountV2 ? [source.deviceAccountV2] : source.deviceAccountsV2 || [])];
  for (const part of ['segments', 'stats', 'hourlyStats', 'targetStats', 'hourlyTargetStats']) {
    target[part].uploaded += source[part].uploaded;
    target[part].failed += source[part].failed;
    target[part].pendingCount += source[part].pendingCount;
    target[part].errors.push(...source[part].errors);
    target[part].dryRun = target[part].dryRun && source[part].dryRun;
    target[part].skipped = target[part].skipped && source[part].skipped;
  }
  if (source.segments.retryError) target.segments.retryError = source.segments.retryError;
  target.errors.push(...source.errors);
  target.failed += source.failed;
  target.uploaded += source.uploaded;
  return target;
}

function makeUsageDateSyncResult({ dryRun = false } = {}) {
  return {
    uploaded: 0,
    failed: 0,
    skipped: false,
    dryRun,
    pendingCount: 0,
    errors: [],
    segments: makeUploadPartResult({ dryRun }),
    stats: makeUploadPartResult({ dryRun }),
    hourlyStats: makeUploadPartResult({ dryRun }),
    targetStats: makeUploadPartResult({ dryRun }),
    hourlyTargetStats: makeUploadPartResult({ dryRun }),
  };
}

function metricComplete(metric, expectedSeconds, expectedCount, requireRows = false) {
  const cloudSeconds = Math.round(Number(metric?.seconds || 0));
  const localSeconds = Math.round(Number(expectedSeconds || 0));
  const cloudCount = Number(metric?.count || 0);
  if (localSeconds <= 0 && Number(expectedCount || 0) <= 0) {
    return cloudSeconds === 0 && cloudCount === 0;
  }
  if (cloudSeconds !== localSeconds) return false;
  if (requireRows && cloudCount <= 0) return false;
  return true;
}

function isCloudIntegrityCompleteForPackage(integrity, pkg) {
  if (!integrity || typeof integrity !== 'object') return false;
  const localHasData =
    pkg.summary.usageSegments.seconds > 0 ||
    pkg.summary.dailyStats.seconds > 0 ||
    pkg.summary.targetStats.seconds > 0 ||
    pkg.summary.hourlyStats.seconds > 0 ||
    pkg.summary.hourlyTargetStats.seconds > 0;
  if (localHasData && integrity.complete === false) return false;
  if (!localHasData && pkg.summary.usageSegments.count > 0) {
    return integrity.complete === true && integrity.usageSegments?.count === pkg.summary.usageSegments.count &&
      integrity.usageSegments.seconds === 0 &&
      ['dailyStats', 'targetStats', 'hourlyStats', 'hourlyTargetStats'].every(key =>
        integrity[key]?.count === 0 && integrity[key]?.seconds === 0);
  }
  const segmentSeconds = pkg.summary.usageSegments.seconds;
  const segmentCount = pkg.summary.usageSegments.count;
  const expectedDailySeconds = pkg.summary.dailyStats.seconds > 0 ? pkg.summary.dailyStats.seconds : segmentSeconds;
  const expectedTargetSeconds = pkg.summary.targetStats.seconds > 0 ? pkg.summary.targetStats.seconds : segmentSeconds;
  const expectedHourlySeconds = pkg.summary.hourlyStats.seconds > 0 ? pkg.summary.hourlyStats.seconds : segmentSeconds;
  const expectedHourlyTargetSeconds = pkg.summary.hourlyTargetStats.seconds > 0 ? pkg.summary.hourlyTargetStats.seconds : segmentSeconds;
  return metricComplete(integrity.usageSegments, segmentSeconds, segmentCount) &&
    metricComplete(integrity.dailyStats, expectedDailySeconds, pkg.summary.dailyStats.count, expectedDailySeconds > 0) &&
    metricComplete(integrity.targetStats, expectedTargetSeconds, pkg.summary.targetStats.count, expectedTargetSeconds > 0) &&
    metricComplete(integrity.hourlyStats, expectedHourlySeconds, pkg.summary.hourlyStats.count, expectedHourlySeconds > 0) &&
    metricComplete(integrity.hourlyTargetStats, expectedHourlyTargetSeconds, pkg.summary.hourlyTargetStats.count, expectedHourlyTargetSeconds > 0);
}

async function getRemoteUsageDateIntegrity(date) {
  return cloudRequest('GET', `/device/stats-integrity/v1?date=${encodeURIComponent(date)}`, null, 2);
}

export async function uploadHourlyStatsV1({ enabled = false, forceRetryExhausted = false } = {}) {
  const effectiveEnabled = enabled !== undefined ? enabled : statsFoundationV1SyncEnabled;

  if (!syncState.deviceToken) {
    return { uploaded: 0, failed: 0, skipped: true, dryRun: true, pendingCount: 0, errors: ['No device token'] };
  }

  if (syncState.monitoringEnabled === 0) {
    return { uploaded: 0, failed: 0, skipped: true, dryRun: true, pendingCount: 0, errors: [] };
  }

  try {
    const pending = await getPendingHourlyStats();
    const dirtyHourKeys = pending.dirtyHourKeys || Object.keys(pending.stats || {});
    if (dirtyHourKeys.length === 0) {
      return { uploaded: 0, failed: 0, skipped: true, dryRun: !effectiveEnabled, pendingCount: 0, errors: [] };
    }

    if (!effectiveEnabled) {
      const exhaustedHourKeys = dirtyHourKeys.filter((hourKey) =>
        Number(pending.retryCounts?.[hourKey] || 0) >= CLOUD_CONFIG.MAX_RETRY_ATTEMPTS
      );
      const candidateHourKeys = forceRetryExhausted
        ? dirtyHourKeys
        : dirtyHourKeys.filter((hourKey) => !exhaustedHourKeys.includes(hourKey));
      const batchHourKeys = candidateHourKeys.slice(0, 24);
      const samplePayload = batchHourKeys.length > 0 ? await buildHourlyStatsUploadPayload(batchHourKeys[0]) : null;
      return {
        uploaded: 0,
        failed: 0,
        skipped: true,
        dryRun: true,
        pendingCount: dirtyHourKeys.length,
        batchSize: batchHourKeys.length,
        payloadSample: samplePayload ? {
          schemaVersion: samplePayload.schemaVersion,
          hourKey: samplePayload.hourKey,
          domainCount: samplePayload.domains.length,
        } : null,
        retryCounts: pending.retryCounts,
        errors: [],
      };
    }

    const healingOrder = [...dirtyHourKeys].sort((a, b) =>
      Number(pending.retryCounts?.[b] || 0) - Number(pending.retryCounts?.[a] || 0)
    );
    const clearedNoOpHourKeys = new Set(await clearNoOpHourlyStats(healingOrder));
    const remainingDirtyHourKeys = dirtyHourKeys.filter((hourKey) => !clearedNoOpHourKeys.has(hourKey));
    if (remainingDirtyHourKeys.length === 0) {
      return { uploaded: 0, failed: 0, skipped: true, dryRun: false, pendingCount: 0, errors: [] };
    }
    const exhaustedHourKeys = remainingDirtyHourKeys.filter((hourKey) =>
      Number(pending.retryCounts?.[hourKey] || 0) >= CLOUD_CONFIG.MAX_RETRY_ATTEMPTS
    );
    const candidateHourKeys = forceRetryExhausted
      ? remainingDirtyHourKeys
      : remainingDirtyHourKeys.filter((hourKey) => !exhaustedHourKeys.includes(hourKey));
    const batchHourKeys = candidateHourKeys.slice(0, 24);

    if (batchHourKeys.length === 0 && exhaustedHourKeys.length > 0) {
      return {
        uploaded: 0,
        failed: exhaustedHourKeys.length,
        skipped: false,
        dryRun: false,
        pendingCount: remainingDirtyHourKeys.length,
        errors: exhaustedHourKeys.map((hourKey) => `hourly stats ${hourKey}: retry exhausted (${pending.retryCounts?.[hourKey] || 0})`),
      };
    }

    let uploaded = 0;
    let failed = 0;
    const errors = [];
    for (const hourKey of batchHourKeys) {
      const prepared = await prepareHourlyUsagePayloads(hourKey);
      const payload = prepared.statsPayload;
      if (!payload || payload.domains.length === 0) {
        await Promise.all([
          markHourlyStatsUploaded([hourKey], Date.now(), pending.revisions),
          prepared.noOp ? markHourlyTargetStatsUploaded([hourKey]) : Promise.resolve(),
        ]);
        continue;
      }
      try {
        await cloudRequest('POST', '/device/hourly-stats/v1', payload);
        const cleared = await markHourlyStatsUploaded([hourKey], Date.now(), pending.revisions);
        if (cleared > 0) uploaded++;
        await cloudStorageSet({ [CLOUD_CONFIG.KEYS.V1_LAST_HOURLY_STATS_UPLOAD_AT]: Date.now() });
      } catch (e) {
        await markHourlyStatsUploadFailed([hourKey], e.message);
        failed++;
        errors.push(`hourly stats ${hourKey}: ${e.message}`);
        logCloudFailureIncidentBestEffort({
          level: 'error',
          eventCode: 'cloud_hourly_stats_upload_failed',
          scope: 'hourly_stats_upload',
          error: e,
          safeMessage: 'Hourly stats upload failed',
        });
      }
    }
    return { uploaded, failed, skipped: false, dryRun: false, pendingCount: remainingDirtyHourKeys.length - uploaded, errors };
  } catch (e) {
    return { uploaded: 0, failed: 0, skipped: false, dryRun: !effectiveEnabled, pendingCount: 0, errors: [e.message] };
  }
}

export async function uploadTargetStatsV1({ enabled = false, forceRetryExhausted = false } = {}) {
  const effectiveEnabled = enabled !== undefined ? enabled : statsFoundationV1SyncEnabled;

  if (!syncState.deviceToken) {
    return { uploaded: 0, failed: 0, skipped: true, dryRun: true, pendingCount: 0, errors: ['No device token'] };
  }

  if (syncState.monitoringEnabled === 0) {
    return { uploaded: 0, failed: 0, skipped: true, dryRun: true, pendingCount: 0, errors: [] };
  }

  try {
    const pending = await getPendingTargetStats();
    const dirtyDates = pending.dirtyDates || Object.keys(pending.stats || {});
    if (dirtyDates.length === 0) {
      return { uploaded: 0, failed: 0, skipped: true, dryRun: !effectiveEnabled, pendingCount: 0, errors: [] };
    }

    const exhaustedDates = dirtyDates.filter((date) =>
      Number(pending.retryCounts?.[date] || 0) >= CLOUD_CONFIG.MAX_RETRY_ATTEMPTS
    );
    const candidateDates = forceRetryExhausted ? dirtyDates : dirtyDates.filter((date) => !exhaustedDates.includes(date));
    const batchDates = candidateDates.slice(0, 7);

    if (!effectiveEnabled) {
      const samplePayload = batchDates.length > 0 ? await buildTargetStatsUploadPayload(batchDates[0]) : null;
      return {
        uploaded: 0,
        failed: 0,
        skipped: true,
        dryRun: true,
        pendingCount: dirtyDates.length,
        batchSize: batchDates.length,
        payloadSample: samplePayload ? {
          schemaVersion: samplePayload.schemaVersion,
          date: samplePayload.date,
          targetCount: samplePayload.targets.length,
        } : null,
        retryCounts: pending.retryCounts,
        errors: [],
      };
    }

    if (batchDates.length === 0 && exhaustedDates.length > 0) {
      return {
        uploaded: 0,
        failed: exhaustedDates.length,
        skipped: false,
        dryRun: false,
        pendingCount: dirtyDates.length,
        errors: exhaustedDates.map((date) => `target stats ${date}: retry exhausted (${pending.retryCounts?.[date] || 0})`),
      };
    }

    let uploaded = 0;
    let failed = 0;
    const errors = [];

    for (const date of batchDates) {
      const payload = await buildTargetStatsUploadPayload(date);
      if (!payload || payload.targets.length === 0) {
        const segmentCount = await usageSegmentCountForDate(date);
        if (segmentCount === 0) {
          await markTargetStatsUploaded([date], Date.now(), pending.revisions);
        } else {
          const message = segmentCount === null
            ? 'Target stats payload empty and usage segment check failed'
            : 'Target stats payload empty while usage segments exist';
          await markTargetStatsUploadFailed([date], message);
          failed++;
          errors.push(`target stats ${date}: ${message}`);
          logClientEventBestEffort({
            level: 'error',
            category: 'cloud',
            eventCode: 'cloud_target_stats_payload_inconsistent',
            module: 'infra/cloud-sync',
            message,
            details: { date, segmentCount },
          });
        }
        continue;
      }
      try {
        await cloudRequest('POST', '/device/target-stats/v1', payload);
        const cleared = await markTargetStatsUploaded([date], Date.now(), pending.revisions);
        if (cleared > 0) uploaded++;
        await cloudStorageSet({ [CLOUD_CONFIG.KEYS.V1_LAST_TARGET_STATS_UPLOAD_AT]: Date.now() });
      } catch (e) {
        await markTargetStatsUploadFailed([date], e.message);
        failed++;
        errors.push(`target stats ${date}: ${e.message}`);
        logCloudFailureIncidentBestEffort({
          level: 'error',
          eventCode: 'cloud_target_stats_upload_failed',
          scope: 'target_stats_upload',
          error: e,
          safeMessage: 'Target stats upload failed',
        });
      }
    }

    return { uploaded, failed, skipped: false, dryRun: false, pendingCount: dirtyDates.length - uploaded, errors };
  } catch (e) {
    return { uploaded: 0, failed: 0, skipped: false, dryRun: !effectiveEnabled, pendingCount: 0, errors: [e.message] };
  }
}

export async function uploadHourlyTargetStatsV1({ enabled = false, forceRetryExhausted = false } = {}) {
  const effectiveEnabled = enabled !== undefined ? enabled : statsFoundationV1SyncEnabled;

  if (!syncState.deviceToken) {
    return { uploaded: 0, failed: 0, skipped: true, dryRun: true, pendingCount: 0, errors: ['No device token'] };
  }

  if (syncState.monitoringEnabled === 0) {
    return { uploaded: 0, failed: 0, skipped: true, dryRun: true, pendingCount: 0, errors: [] };
  }

  try {
    const pending = await getPendingHourlyTargetStats();
    const dirtyHourKeys = pending.dirtyHourKeys || Object.keys(pending.stats || {});
    if (dirtyHourKeys.length === 0) {
      return { uploaded: 0, failed: 0, skipped: true, dryRun: !effectiveEnabled, pendingCount: 0, errors: [] };
    }

    if (!effectiveEnabled) {
      const exhaustedHourKeys = dirtyHourKeys.filter((hourKey) =>
        Number(pending.retryCounts?.[hourKey] || 0) >= CLOUD_CONFIG.MAX_RETRY_ATTEMPTS
      );
      const candidateHourKeys = forceRetryExhausted
        ? dirtyHourKeys
        : dirtyHourKeys.filter((hourKey) => !exhaustedHourKeys.includes(hourKey));
      const batchHourKeys = candidateHourKeys.slice(0, 24);
      const samplePayload = batchHourKeys.length > 0 ? await buildHourlyTargetStatsUploadPayload(batchHourKeys[0]) : null;
      return {
        uploaded: 0,
        failed: 0,
        skipped: true,
        dryRun: true,
        pendingCount: dirtyHourKeys.length,
        batchSize: batchHourKeys.length,
        payloadSample: samplePayload ? {
          schemaVersion: samplePayload.schemaVersion,
          hourKey: samplePayload.hourKey,
          targetCount: samplePayload.targets.length,
        } : null,
        retryCounts: pending.retryCounts,
        errors: [],
      };
    }

    const healingOrder = [...dirtyHourKeys].sort((a, b) =>
      Number(pending.retryCounts?.[b] || 0) - Number(pending.retryCounts?.[a] || 0)
    );
    const clearedNoOpHourKeys = new Set(await clearNoOpHourlyStats(healingOrder));
    const remainingDirtyHourKeys = dirtyHourKeys.filter((hourKey) => !clearedNoOpHourKeys.has(hourKey));
    if (remainingDirtyHourKeys.length === 0) {
      return { uploaded: 0, failed: 0, skipped: true, dryRun: false, pendingCount: 0, errors: [] };
    }
    const exhaustedHourKeys = remainingDirtyHourKeys.filter((hourKey) =>
      Number(pending.retryCounts?.[hourKey] || 0) >= CLOUD_CONFIG.MAX_RETRY_ATTEMPTS
    );
    const candidateHourKeys = forceRetryExhausted
      ? remainingDirtyHourKeys
      : remainingDirtyHourKeys.filter((hourKey) => !exhaustedHourKeys.includes(hourKey));
    const batchHourKeys = candidateHourKeys.slice(0, 24);

    if (batchHourKeys.length === 0 && exhaustedHourKeys.length > 0) {
      return {
        uploaded: 0,
        failed: exhaustedHourKeys.length,
        skipped: false,
        dryRun: false,
        pendingCount: remainingDirtyHourKeys.length,
        errors: exhaustedHourKeys.map((hourKey) => `hourly target stats ${hourKey}: retry exhausted (${pending.retryCounts?.[hourKey] || 0})`),
      };
    }

    let uploaded = 0;
    let failed = 0;
    const errors = [];
    for (const hourKey of batchHourKeys) {
      const prepared = await prepareHourlyUsagePayloads(hourKey);
      const payload = prepared.targetPayload;
      if (!payload || payload.targets.length === 0) {
        await Promise.all([
          markHourlyTargetStatsUploaded([hourKey], Date.now(), pending.revisions),
          prepared.noOp ? markHourlyStatsUploaded([hourKey]) : Promise.resolve(),
        ]);
        continue;
      }
      try {
        await cloudRequest('POST', '/device/hourly-target-stats/v1', payload);
        const cleared = await markHourlyTargetStatsUploaded([hourKey], Date.now(), pending.revisions);
        if (cleared > 0) uploaded++;
        await cloudStorageSet({ [CLOUD_CONFIG.KEYS.V1_LAST_HOURLY_TARGET_STATS_UPLOAD_AT]: Date.now() });
      } catch (e) {
        await markHourlyTargetStatsUploadFailed([hourKey], e.message);
        failed++;
        errors.push(`hourly target stats ${hourKey}: ${e.message}`);
        logCloudFailureIncidentBestEffort({
          level: 'error',
          eventCode: 'cloud_hourly_target_stats_upload_failed',
          scope: 'hourly_target_stats_upload',
          error: e,
          safeMessage: 'Hourly target stats upload failed',
        });
      }
    }
    return { uploaded, failed, skipped: false, dryRun: false, pendingCount: remainingDirtyHourKeys.length - uploaded, errors };
  } catch (e) {
    return { uploaded: 0, failed: 0, skipped: false, dryRun: !effectiveEnabled, pendingCount: 0, errors: [e.message] };
  }
}

async function markUsageDateMaterializationError(pkg, part, message) {
  if (part === 'stats') {
    await markDailyStatsUploadFailed([pkg.date], message);
  } else if (part === 'targetStats') {
    await markTargetStatsUploadFailed([pkg.date], message);
  } else if (part === 'hourlyStats' && pkg.hourKeys.length > 0) {
    await markHourlyStatsUploadFailed(pkg.hourKeys, message);
  } else if (part === 'hourlyTargetStats' && pkg.hourKeys.length > 0) {
    await markHourlyTargetStatsUploadFailed(pkg.hourKeys, message);
  }
  logClientEventBestEffort({
    level: 'error',
    category: 'cloud',
    eventCode: 'cloud_usage_date_payload_inconsistent',
    module: 'infra/cloud-sync',
    message,
    details: {
      date: pkg.date,
      part,
      segmentCount: pkg.summary.usageSegments.count,
      segmentSeconds: pkg.summary.usageSegments.seconds,
    },
  });
}

async function uploadUsageDatePackageParts(pkg, { enabled = false, fullSegmentRepair = false, conflicts } = {}) {
  const result = makeUsageDateSyncResult({ dryRun: !enabled });
  const partErrors = new Map((pkg.errors || []).map((item) => [item.part, item.message]));
  const segmentIds = fullSegmentRepair ? pkg.segmentIds : (pkg.pendingSegmentIds || pkg.segmentIds);

  if (!enabled) {
    result.skipped = true;
    result.pendingCount = segmentIds.length + pkg.hourKeys.length;
    for (const part of ['segments', 'stats', 'hourlyStats', 'targetStats', 'hourlyTargetStats']) {
      result[part].skipped = true;
      result[part].pendingCount = part === 'segments'
        ? segmentIds.length
        : (part === 'stats' || part === 'targetStats' ? 1 : pkg.hourKeys.length);
    }
    return result;
  }

  if (
    segmentIds.length === 0 &&
    pkg.summary.usageSegments.seconds <= 0 &&
    pkg.summary.dailyStats.seconds <= 0 &&
    pkg.summary.targetStats.seconds <= 0 &&
    pkg.summary.hourlyStats.seconds <= 0 &&
    pkg.summary.hourlyTargetStats.seconds <= 0
  ) {
    result.skipped = true;
    for (const part of ['segments', 'stats', 'hourlyStats', 'targetStats', 'hourlyTargetStats']) {
      result[part].skipped = true;
    }
    const acknowledgedZero = pkg.segmentPayloads?.length > 0 && pkg.pendingSegmentIds?.length === 0 &&
      pkg.segmentPayloads.every(segment => segment.durationSeconds === 0);
    if (!fullSegmentRepair && (isEmptyUsageDatePackage(pkg) || acknowledgedZero)) {
      result.deviceAccountV2 = await uploadDeviceAccountV2Shadow(pkg, { enabled, conflicts });
    }
    return result;
  }

  if (segmentIds.length > 0) {
    const hasFrozenSegmentPayloads = Array.isArray(pkg.segmentPayloads);
    const segmentPayloadById = new Map((pkg.segmentPayloads || []).map((segment) => [segment.id, segment]));
    for (let offset = 0; offset < segmentIds.length; offset += MAX_USAGE_SEGMENTS_PER_BATCH) {
      const batchIds = segmentIds.slice(offset, offset + MAX_USAGE_SEGMENTS_PER_BATCH);
      try {
        const payload = hasFrozenSegmentPayloads
          ? {
              schemaVersion: 1,
              segments: batchIds.map((id) => segmentPayloadById.get(id)).filter(Boolean),
            }
          : await buildUsageSegmentsUploadPayload(batchIds);
        if (payload.segments.length === 0) continue;
        const response = await cloudRequest('POST', '/device/usage-segments/v1', {
          batchId: createSegmentBatchId('usage', batchIds),
          segments: payload.segments,
        }, 1);
        const ack = await applyUsageSegmentUploadAck(
          response,
          payload.segments,
          markUsageSegmentsUploadedByContentHash,
          markUsageSegmentUploadFailed
        );
        result.segments.uploaded += ack.uploaded;
        result.uploaded += ack.uploaded;
        if (ack.failed > 0) {
          if (ack.missingIds.length > 0) result.segments.retryError = 'upload_missing_content_ack';
          result.segments.failed += ack.failed;
          result.segments.pendingCount += segmentIds.length - offset - ack.uploaded;
          result.segments.errors.push(...ack.errors.map((error) => `segments ${pkg.date}: ${error}`));
          result.failed += ack.failed;
          result.errors.push(...ack.errors.map((error) => `segments ${pkg.date}: ${error}`));
          break;
        }
      } catch (error) {
        const errorCode = normalizeUploadErrorCode(error);
        result.segments.retryError = errorCode;
        if (fullSegmentRepair && historyGlobalUploadError(error)) result.globalError = historyUploadErrorCode(error);
        await markUsageSegmentUploadFailed(batchIds, errorCode);
        result.segments.failed += batchIds.length;
        result.segments.pendingCount += segmentIds.length - offset;
        result.segments.errors.push('segments ' + pkg.date + ': ' + errorCode);
        result.failed += batchIds.length;
        result.errors.push('segments ' + pkg.date + ': ' + errorCode);
        logCloudFailureIncidentBestEffort({
          level: 'error',
          eventCode: 'cloud_usage_segment_upload_failed',
          scope: 'usage_segments_upload',
          error: errorCode,
          safeMessage: 'Usage segment upload failed',
        });
        break;
      }
    }
    if (result.segments.uploaded > 0) {
      await cloudStorageSet({ [CLOUD_CONFIG.KEYS.V1_LAST_SEGMENT_UPLOAD_AT]: Date.now() });
    }
  } else {
    result.segments.skipped = true;
  }
  if (result.segments.failed > 0) return result;
  if (pkg.legacyCountConflict) {
    // 原段仍按内容确认。保留本日统计待传，避免旧对象时间覆盖已经发布的逐行时间。
    result.failed++;
    result.errors.push('stats ' + pkg.date + ': DEVICE_ACCOUNT_FROZEN_REPAIR_UNVERIFIED');
    return result;
  }
  if (partErrors.has('stats')) {
    const message = partErrors.get('stats');
    await markUsageDateMaterializationError(pkg, 'stats', message);
    addUploadError(result.stats, `stats ${pkg.date}`, message);
    result.failed++;
    result.errors.push(`stats ${pkg.date}: ${message}`);
  } else if (pkg.summary.dailyStats.count > 0) {
    try {
      await cloudRequest('POST', '/device/stats/v1', pkg.dailyPayload);
      const cleared = await markDailyStatsUploaded([pkg.date], Date.now(), pkg.revisions?.daily);
      result.stats.uploaded += cleared > 0 ? 1 : 0;
      result.uploaded += cleared > 0 ? 1 : 0;
      await cloudStorageSet({ [CLOUD_CONFIG.KEYS.V1_LAST_STATS_UPLOAD_AT]: Date.now() });
    } catch (error) {
      await markDailyStatsUploadFailed([pkg.date], error.message);
      addUploadError(result.stats, `stats ${pkg.date}`, error.message);
      result.failed++;
      result.errors.push(`stats ${pkg.date}: ${error.message}`);
      if (fullSegmentRepair && historyGlobalUploadError(error)) {
        result.globalError = historyUploadErrorCode(error);
        return result;
      }
    }
  } else {
    await markDailyStatsUploaded([pkg.date], Date.now(), pkg.revisions?.daily);
    result.stats.skipped = true;
  }

  if (partErrors.has('targetStats')) {
    const message = partErrors.get('targetStats');
    await markUsageDateMaterializationError(pkg, 'targetStats', message);
    addUploadError(result.targetStats, `target stats ${pkg.date}`, message);
    result.failed++;
    result.errors.push(`target stats ${pkg.date}: ${message}`);
  } else if (pkg.summary.targetStats.count > 0) {
    try {
      await cloudRequest('POST', '/device/target-stats/v1', pkg.targetPayload);
      const cleared = await markTargetStatsUploaded([pkg.date], Date.now(), pkg.revisions?.target);
      result.targetStats.uploaded += cleared > 0 ? 1 : 0;
      result.uploaded += cleared > 0 ? 1 : 0;
      await cloudStorageSet({ [CLOUD_CONFIG.KEYS.V1_LAST_TARGET_STATS_UPLOAD_AT]: Date.now() });
    } catch (error) {
      await markTargetStatsUploadFailed([pkg.date], error.message);
      addUploadError(result.targetStats, `target stats ${pkg.date}`, error.message);
      result.failed++;
      result.errors.push(`target stats ${pkg.date}: ${error.message}`);
      if (fullSegmentRepair && historyGlobalUploadError(error)) {
        result.globalError = historyUploadErrorCode(error);
        return result;
      }
    }
  } else {
    await markTargetStatsUploaded([pkg.date], Date.now(), pkg.revisions?.target);
    result.targetStats.skipped = true;
  }

  if (partErrors.has('hourlyStats')) {
    const message = partErrors.get('hourlyStats');
    await markUsageDateMaterializationError(pkg, 'hourlyStats', message);
    addUploadError(result.hourlyStats, `hourly stats ${pkg.date}`, message);
    result.failed++;
    result.errors.push(`hourly stats ${pkg.date}: ${message}`);
  } else {
    let uploadedHours = 0;
    for (const payload of pkg.hourlyPayloads) {
      if (!payload || !Array.isArray(payload.domains) || payload.domains.length === 0) {
        if (payload?.hourKey) {
          await markHourlyStatsUploaded([payload.hourKey], Date.now(), pkg.revisions?.hourly);
        }
        continue;
      }
      try {
        await cloudRequest('POST', '/device/hourly-stats/v1', payload);
        const cleared = await markHourlyStatsUploaded([payload.hourKey], Date.now(), pkg.revisions?.hourly);
        if (cleared > 0) uploadedHours++;
      } catch (error) {
        await markHourlyStatsUploadFailed([payload.hourKey], error.message);
        result.hourlyStats.failed++;
        result.hourlyStats.errors.push(`hourly stats ${payload.hourKey}: ${error.message}`);
        result.failed++;
        result.errors.push(`hourly stats ${payload.hourKey}: ${error.message}`);
        if (fullSegmentRepair && historyGlobalUploadError(error)) {
          result.globalError = historyUploadErrorCode(error);
          return result;
        }
      }
    }
    if (uploadedHours > 0) {
      result.hourlyStats.uploaded += uploadedHours;
      result.uploaded += uploadedHours;
      await cloudStorageSet({ [CLOUD_CONFIG.KEYS.V1_LAST_HOURLY_STATS_UPLOAD_AT]: Date.now() });
    } else if (result.hourlyStats.failed === 0) {
      result.hourlyStats.skipped = true;
    }
  }

  if (partErrors.has('hourlyTargetStats')) {
    const message = partErrors.get('hourlyTargetStats');
    await markUsageDateMaterializationError(pkg, 'hourlyTargetStats', message);
    addUploadError(result.hourlyTargetStats, `hourly target stats ${pkg.date}`, message);
    result.failed++;
    result.errors.push(`hourly target stats ${pkg.date}: ${message}`);
  } else {
    let uploadedHours = 0;
    for (const payload of pkg.hourlyTargetPayloads) {
      if (!payload || !Array.isArray(payload.targets) || payload.targets.length === 0) {
        if (payload?.hourKey) {
          await markHourlyTargetStatsUploaded([payload.hourKey], Date.now(), pkg.revisions?.hourlyTarget);
        }
        continue;
      }
      try {
        await cloudRequest('POST', '/device/hourly-target-stats/v1', payload);
        const cleared = await markHourlyTargetStatsUploaded([payload.hourKey], Date.now(), pkg.revisions?.hourlyTarget);
        if (cleared > 0) uploadedHours++;
      } catch (error) {
        await markHourlyTargetStatsUploadFailed([payload.hourKey], error.message);
        result.hourlyTargetStats.failed++;
        result.hourlyTargetStats.errors.push(`hourly target stats ${payload.hourKey}: ${error.message}`);
        result.failed++;
        result.errors.push(`hourly target stats ${payload.hourKey}: ${error.message}`);
        if (fullSegmentRepair && historyGlobalUploadError(error)) {
          result.globalError = historyUploadErrorCode(error);
          return result;
        }
      }
    }
    if (uploadedHours > 0) {
      result.hourlyTargetStats.uploaded += uploadedHours;
      result.uploaded += uploadedHours;
      await cloudStorageSet({ [CLOUD_CONFIG.KEYS.V1_LAST_HOURLY_TARGET_STATS_UPLOAD_AT]: Date.now() });
    } else if (result.hourlyTargetStats.failed === 0) {
      result.hourlyTargetStats.skipped = true;
    }
  }

  result.deviceAccountV2 = await uploadDeviceAccountV2Shadow(pkg, { enabled, conflicts });
  return result;
}

async function retryPendingDeviceAccountsV2Shadow({ enabled = false, conflicts } = {}) {
  if (!enabled || !syncState.deviceToken || syncState.monitoringEnabled === 0) {
    return { attempted: 0, uploaded: 0, failed: 0, skipped: true, results: [] };
  }
  const dates = await getPendingDeviceAccountV2Dates();
  const result = { attempted: 0, uploaded: 0, failed: 0, skipped: true, results: [] };
  for (const date of dates) {
    if (result.attempted >= 2) break;
    try {
      const pkg = await buildUsageDateUploadPackage(date);
      if (date !== getDateKey() && isEmptyUsageDatePackage(pkg)) continue;
      const attempt = await uploadDeviceAccountV2Shadow(pkg, { enabled: true, conflicts });
      result.results.push(attempt);
      result.uploaded += attempt.uploaded;
      result.failed += attempt.failed;
    } catch (error) {
      result.failed++;
      result.results.push({ date, uploaded: 0, failed: 1, error: normalizeUploadErrorCode(error) });
    }
    result.attempted++;
    result.skipped = false;
  }
  return result;
}

async function uploadCurrentWeekDeviceAccountsV2({ enabled = false, conflicts } = {}) {
  if (!enabled || !syncState.deviceToken || syncState.monitoringEnabled === 0) {
    return { attempted: 0, uploaded: 0, failed: 0, skipped: true, results: [] };
  }
  const today = getDateKey();
  const { weekStart, weekEnd } = getBeijingWeekPeriod(today);
  const daily = await getDailyUsageStats().catch(() => ({}));
  const dates = Object.keys(daily || {})
    .filter((date) => (date >= weekStart && date <= weekEnd) || isV2EvidenceWithinRetention(date))
    .sort();
  const result = { attempted: dates.length, uploaded: 0, failed: 0, skipped: dates.length === 0, results: [] };
  for (const date of dates) {
    try {
      const pkg = await buildUsageDateUploadPackage(date);
      const attempt = await uploadDeviceAccountV2Shadow(pkg, { enabled: true, conflicts });
      result.results.push(attempt);
      result.uploaded += attempt.uploaded;
      result.failed += attempt.failed;
    } catch (error) {
      result.failed++;
      result.results.push({ date, uploaded: 0, failed: 1, error: normalizeUploadErrorCode(error) });
    }
  }
  return result;
}

async function retryPendingDeviceAccountReconciliationsV2Shadow({ enabled = false } = {}) {
  if (!enabled || !syncState.deviceToken || syncState.monitoringEnabled === 0) {
    return { attempted: 0, matched: 0, pending: 0, skipped: true };
  }
  const targets = (await getPendingDeviceAccountV2Reconciliations()).slice(0, 2);
  const result = { attempted: targets.length, matched: 0, pending: 0, failed: 0, errors: [], skipped: targets.length === 0 };
  for (const target of targets) {
    try {
      const response = await cloudRequest('POST', '/device/accounts/v2/reconcile', {
        date: target.date,
        revision: target.revision,
      }, 1);
      await markDeviceAccountV2Reconciliation(
        target.date, target.revision, target.manifestHash,
        response?.status || 'manual_review_required', Number(response?.checkedAt || Date.now())
      );
      if (response?.status === 'matched') result.matched++;
      else result.pending++;
    } catch (error) {
      result.pending++;
      result.failed++;
      result.errors.push(normalizeUploadErrorCode(error));
    }
  }
  return result;
}

async function syncProfileAccountV2ShadowSnapshot({ enabled = false } = {}) {
  const result = { fetched: false, stored: false, skipped: !enabled, error: null };
  if (!enabled || !syncState.deviceToken || syncState.monitoringEnabled === 0) return result;
  try {
    const captured = { apiBase: getCloudApiBase(), deviceId: syncState.deviceId,
      childId: syncState.profileId, deviceToken: syncState.deviceToken };
    const isCurrentScope = async (storage = chrome.storage.local) => {
      if (!Object.values(captured).every(value => typeof value === 'string' && value.length > 0)
        || getCloudApiBase() !== captured.apiBase || syncState.deviceId !== captured.deviceId
        || syncState.profileId !== captured.childId || syncState.deviceToken !== captured.deviceToken) return false;
      const binding = await storage.get(['cloud_device_id', 'cloud_profile_id', 'cloud_device_token']);
      return getCloudApiBase() === captured.apiBase && syncState.deviceId === captured.deviceId
        && syncState.profileId === captured.childId && syncState.deviceToken === captured.deviceToken
        && binding.cloud_device_id === captured.deviceId && binding.cloud_profile_id === captured.childId
        && binding.cloud_device_token === captured.deviceToken;
    };
    if (!await isCurrentScope()) throw new Error('PROFILE_ACCOUNT_SNAPSHOT_SCOPE_CHANGED');
    const date = getDateKey();
    const { weekStart } = getBeijingWeekPeriod(date);
    const first = await cloudRequest(
      'GET', `/device/accounts/v2/snapshot?weekStart=${encodeURIComponent(weekStart)}&page=0`, null, 1
    );
    if (!first?.found) {
      result.skipped = true;
      return result;
    }
    result.fetched = true;
    const pages = [first];
    const pageCount = Math.max(1, Number(first.pageCount || 1));
    for (let page = 1; page < pageCount; page++) {
      if (!await isCurrentScope()) throw new Error('PROFILE_ACCOUNT_SNAPSHOT_SCOPE_CHANGED');
      pages.push(await cloudRequest(
        'GET',
        `/device/accounts/v2/snapshot?weekStart=${encodeURIComponent(weekStart)}&snapshotId=${encodeURIComponent(first.snapshotId)}&page=${page}`,
        null,
        1
      ));
    }
    const snapshot = await validateProfileAccountSnapshotPages(pages);
    if (!await isCurrentScope()) throw new Error('PROFILE_ACCOUNT_SNAPSHOT_SCOPE_CHANGED');
    await storeProfileAccountShadowSnapshot(snapshot, {
      scope: { apiBase: captured.apiBase, deviceId: captured.deviceId, childId: captured.childId }, isCurrentScope,
    });
    result.stored = true;
    result.skipped = false;
    result.snapshotId = snapshot.snapshotId;
    result.asOf = snapshot.asOf;
    result.complete = snapshot.completeness?.complete === true;
    return result;
  } catch (error) {
    result.error = normalizeUploadErrorCode(error);
    logCloudFailureIncidentBestEffort({
      level: 'warning',
      eventCode: 'cloud_profile_account_v2_shadow_failed',
      scope: 'profile_account_v2_shadow',
      error: result.error,
      safeMessage: 'Profile account V2 shadow snapshot failed',
    });
    return result;
  }
}

async function uploadTodayUsageStatsSnapshotV1({ enabled = false, conflicts } = {}) {
  const effectiveEnabled = enabled !== undefined ? enabled : statsFoundationV1SyncEnabled;
  if (!syncState.deviceToken) {
    return { ...makeUsageDateSyncResult({ dryRun: true }), skipped: true, errors: ['No device token'] };
  }
  if (syncState.monitoringEnabled === 0) {
    return { ...makeUsageDateSyncResult({ dryRun: true }), skipped: true, errors: [] };
  }

  const date = getDateKey();
  const pkg = await buildUsageDateUploadPackage(date);
  const result = await uploadUsageDatePackageParts(pkg, { enabled: effectiveEnabled, conflicts });
  result.date = date;

  if (effectiveEnabled) {
    if (result.failed > 0 || result.errors.length > 0) {
      await cloudStorageSet({
        [CLOUD_CONFIG.KEYS.USAGE_STATS_TODAY_LAST_ERROR]: result.errors.join('; ') || 'today usage stats upload failed',
      }).catch(() => {});
    } else if (!result.skipped) {
      await cloudStorageSet({
        [CLOUD_CONFIG.KEYS.USAGE_STATS_TODAY_LAST_UPLOAD_AT]: Date.now(),
        [CLOUD_CONFIG.KEYS.USAGE_STATS_TODAY_LAST_ERROR]: null,
      }).catch(() => {});
    }
  }
  return result;
}

function historyGlobalUploadError(error) {
  const code = historyUploadErrorCode(error);
  return /^(http_(401|403|429|5\d\d)|fetch_failed|request_aborted|request_timeout|device_unbound|ledger_binding_changed|no_device_token)$/.test(code);
}

function historyUploadErrorCode(error) {
  if (error?.code === 'DEVICE_UNBOUND') return 'device_unbound';
  if (Number.isInteger(error?.status)) return `http_${error.status}`;
  if (error?.message === 'No device token') return 'no_device_token';
  return normalizeUploadErrorCode(error);
}

async function uploadHistoricalUsageStatsByWatermarkV1({ enabled = false, conflicts } = {}) {
  if (!syncState.deviceToken || syncState.monitoringEnabled === 0) {
    return { ...makeUsageDateSyncResult({ dryRun: true }), skipped: true,
      errors: syncState.deviceToken ? [] : ['No device token'] };
  }

  const today = getDateKey();
  const yesterday = addDaysToDateKey(today, -1);
  const { USAGE_STATS_HISTORY_SCHEDULE: scheduleKey,
    USAGE_STATS_HISTORY_SYNCED_THROUGH_DATE: waterlineKey,
    USAGE_STATS_HISTORY_LAST_UPLOAD_AT: lastUploadKey,
    USAGE_STATS_HISTORY_LAST_ERROR: lastErrorKey } = CLOUD_CONFIG.KEYS;
  const storage = await chrome.storage.local.get([scheduleKey, waterlineKey, 'device_account_v2_state']);
  const repairDates = await getHistoricalUsageRepairDates(today, { strict: true });
  const stored = storage[waterlineKey];
  const schedule = storage[scheduleKey] || {};
  const anchor = isDateKeyString(schedule.anchor) && schedule.anchor <= yesterday ? schedule.anchor : null;
  const earliest = isDateKeyString(stored) || anchor ? null
    : [await getEarliestLocalUsageDate(today), repairDates[0]].filter(Boolean).sort()[0];
  let waterline = isDateKeyString(stored) ? (stored < yesterday ? stored : yesterday)
    : anchor || (earliest ? addDaysToDateKey(earliest, -1) : yesterday);
  const confirmed = new Set((Array.isArray(schedule.confirmed) ? schedule.confirmed : [])
    .filter(date => isDateKeyString(date) && date > waterline && date <= yesterday));
  for (const date of repairDates) confirmed.delete(date);

  // After a bounded round, resume after its last attempt and wrap to the oldest date.
  // Revisit confirmed dates only for pending writes or a verified zero-count repair.
  const limit = CLOUD_CONFIG.MAX_HISTORY_USAGE_DATES_PER_SYNC;
  const start = addDaysToDateKey(waterline, 1);
  let cursor = isDateKeyString(schedule.cursor) && schedule.cursor <= yesterday ? schedule.cursor : null;
  const retryDates = new Set((Array.isArray(schedule.retryDates) ? schedule.retryDates : [])
    .filter(date => isDateKeyString(date) && date <= yesterday));
  const datesToProcess = new Set([...repairDates, ...retryDates]);
  // 已过连续确认线的旧错账只复查本周或保留期内的明确 mismatch。
  const recheck = new Set();
  for (const [date, head] of Object.entries(storage.device_account_v2_state?.byDate || {})) {
    if (head?.status !== 'published' || head.reconciliationStatus !== 'mismatch' ||
        !isDateKeyString(date) || date > waterline || datesToProcess.has(date)) continue;
    if (date >= getBeijingWeekPeriod(today).weekStart || isV2EvidenceWithinRetention(date)) {
      recheck.add(date);
      datesToProcess.add(date);
    }
  }
  const addUnconfirmed = (first, last) => {
    let count = 0;
    for (let date = first; date <= last && count < limit; date = addDaysToDateKey(date, 1)) {
      if (!confirmed.has(date)) {
        datesToProcess.add(date);
        count++;
      }
    }
  };
  if (cursor && cursor >= start) {
    addUnconfirmed(addDaysToDateKey(cursor, 1), yesterday);
    addUnconfirmed(start, cursor);
  } else {
    addUnconfirmed(start, yesterday);
  }
  const orderedDates = [...datesToProcess].sort();
  const dates = cursor
    ? [...orderedDates.filter(date => date > cursor), ...orderedDates.filter(date => date <= cursor)]
    : orderedDates;
  const result = makeUsageDateSyncResult({ dryRun: !enabled });
  result.waterlineBefore = waterline;
  result.waterlineAfter = waterline;
  result.dates = [];
  result.skipped = !enabled || dates.length === 0;
  if (!enabled || dates.length === 0) {
    if (!enabled) result.dates = dates.slice(0, limit);
    return result;
  }

  // Freeze the initial predecessor before a successful later date can clean up local rows.
  if (!isDateKeyString(stored) && !anchor) {
    await cloudStorageSet({ [scheduleKey]: { ...schedule, anchor: waterline } });
  }

  let firstFailure = null;
  const delivered = new Set();
  const recordFailure = (date, stage, code, { global = false, count = true } = {}) => {
    const message = `history ${date} ${stage}: ${code}`;
    firstFailure ||= message;
    retryDates.add(date);
    if (count) {
      result.failed++;
      result.errors.push(message);
    }
    if (global) result.globalError = code;
    logCloudFailureIncidentBestEffort({
      level: 'warning',
      eventCode: 'cloud_usage_history_date_failed',
      scope: `usage_history_${stage}_${date}`,
      error: code,
      evidence: { date, stage },
      safeMessage: 'Usage history date failed',
    });
  };

  for (const date of dates.slice(0, limit)) {
    result.dates.push(date);
    cursor = date;
    let stage = 'package';
    try {
      const pkg = await buildUsageDateUploadPackage(date);
      if (recheck.has(date) && !pkg.deviceAccountSnapshot?.zeroCountsRepaired) continue;
      stage = 'upload';
      const dateResult = await uploadUsageDatePackageParts(pkg, { enabled: true, fullSegmentRepair: true, conflicts });
      mergeUsageDatePartResults(result, dateResult);
      if (dateResult.failed > 0 || dateResult.errors.length > 0) {
        const globalError = dateResult.globalError || [dateResult.segments.retryError, ...dateResult.errors]
          .find(historyGlobalUploadError);
        const failedPart = ['segments', 'stats', 'targetStats', 'hourlyStats', 'hourlyTargetStats']
          .find(part => dateResult[part].failed > 0);
        recordFailure(date, failedPart || stage, globalError ? historyUploadErrorCode(globalError) : 'upload_failed',
          { global: Boolean(globalError), count: false });
        if (globalError) break;
        continue;
      }

      stage = 'integrity';
      const integrity = await getRemoteUsageDateIntegrity(date);
      if (!isCloudIntegrityCompleteForPackage(integrity, pkg)) {
        recordFailure(date, stage, 'not converged');
        continue;
      }

      retryDates.delete(date);
      delivered.add(date);
      if (date > waterline) confirmed.add(date);
    } catch (error) {
      const global = historyGlobalUploadError(error);
      recordFailure(date, stage, global ? historyUploadErrorCode(error) : 'date_failed', { global });
      if (global) break;
    }
  }

  // Hold the storage mutation lane while checking pending revisions and saving progress.
  // A new revision cannot become clean on the strength of a response for its predecessor.
  await runStorageMutation(async storage => {
    const pending = await getHistoricalUsageRepairDates(today, { strict: true });
    for (const date of pending) {
      confirmed.delete(date);
      if (delivered.delete(date)) recordFailure(date, 'revision', 'revision_pending');
    }
    const originalWaterline = waterline;
    let next = addDaysToDateKey(waterline, 1);
    while (confirmed.delete(next)) {
      waterline = next;
      next = addDaysToDateKey(waterline, 1);
    }
    await storage.set({
      [scheduleKey]: { cursor, confirmed: [...confirmed], retryDates: [...retryDates],
        anchor: isDateKeyString(stored) || originalWaterline !== waterline ? null : originalWaterline },
      ...(isDateKeyString(stored) || originalWaterline !== waterline ? { [waterlineKey]: waterline } : {}),
      [lastErrorKey]: firstFailure,
      ...(delivered.size ? { [lastUploadKey]: Date.now() } : {}),
    });
  }, { priority: 'sync', source: 'usage_history_schedule' });
  result.waterlineAfter = waterline;
  return result;
}

export async function syncUsageStatsByDateWatermarkV1(options = {}) {
  return runBindingScopedUpload(() => syncUsageStatsForBinding(options));
}
async function syncUsageStatsForBinding({ enabled = false } = {}) {
  let result;
  try {
    result = await runExclusiveSegmentUpload('usage', () => syncUsageUploadsByDateWatermarkV1({ enabled }),
      makeUsageDateSyncResult);
  } catch (error) {
    result = makeUsageDateSyncResult({ dryRun: !enabled });
    result.failed = 1;
    result.errors = [normalizeUploadErrorCode(error)];
  }
  // Reading confirmed device accounts is independent of local upload/backoff.
  const snapshot = await syncProfileAccountV2ShadowSnapshot({ enabled });
  result.profileAccountV2Shadow = snapshot;
  if (snapshot.error) {
    result.failed++;
    result.errors.push(`profileAccountV2Shadow:${snapshot.error}`);
    result.skipped = false;
  }
  if (snapshot.stored) result.skipped = false;
  return result;
}

async function syncUsageUploadsByDateWatermarkV1({ enabled = false } = {}) {
  const pendingSegments = await uploadUsageSegmentsForBinding({ enabled });
  const historyBackoff = enabled ? await getUsageUploadBackoff() : EMPTY_UPLOAD_BACKOFF;
  const historyWaiting = Number(historyBackoff.nextRetryAt || 0) > Date.now();
  const rawBlocked = pendingSegments.reason === 'retry_backoff';
  if (rawBlocked || historyWaiting || pendingSegments.recoveryAttempted
      || pendingSegments.failed > 0 || pendingSegments.errors.length > 0) {
    const result = makeUsageDateSyncResult({ dryRun: pendingSegments.dryRun });
    result.segments = { ...result.segments, ...pendingSegments };
    result.uploaded = pendingSegments.uploaded;
    result.failed = pendingSegments.failed;
    result.pendingCount = pendingSegments.pendingCount;
    result.errors = [...pendingSegments.errors];
    result.skipped = pendingSegments.skipped;
    if (pendingSegments.backoff) result.backoff = pendingSegments.backoff;
    if (rawBlocked || historyWaiting) {
      result.reason = 'retry_backoff';
      result.nextRetryAt = rawBlocked ? pendingSegments.nextRetryAt : historyBackoff.nextRetryAt;
      result.backoffError = rawBlocked ? pendingSegments.backoffError : historyBackoff.lastError;
    }
    return result;
  }

  const conflicts = new Set();
  const today = await uploadTodayUsageStatsSnapshotV1({ enabled, conflicts });
  const todayRetryable = (today.errors || []).some(isRetryableUsageErrorCode);
  const history = todayRetryable || isRetryableUsageErrorCode(today.segments.retryError)
    ? { ...makeUsageDateSyncResult({ dryRun: !enabled }), skipped: true, reason: 'previous_batch_failed' }
    : await uploadHistoricalUsageStatsByWatermarkV1({ enabled, conflicts });
  const result = makeUsageDateSyncResult({ dryRun: today.dryRun && history.dryRun });
  mergeUsageDatePartResults(result, today);
  mergeUsageDatePartResults(result, history);
  result.today = today;
  result.history = history;
  result.skipped = today.skipped && history.skipped;
  result.dryRun = today.dryRun && history.dryRun;
  result.errors = [...today.errors, ...history.errors];
  result.failed = today.failed + history.failed;
  result.uploaded = today.uploaded + history.uploaded;
  result.segments.uploaded += pendingSegments.uploaded;
  result.segments.pendingCount = Math.max(result.segments.pendingCount, pendingSegments.pendingCount);
  result.uploaded += pendingSegments.uploaded;
  const rawErrors = new Set(result.segments.errors);
  const statsErrors = result.errors.filter(error => !rawErrors.has(error));
  if (history.globalError && !history.segments.retryError) statsErrors.push(history.globalError);
  const v1Failed = result.failed;
  const runV2Stage = async (stage, task) => {
    let part;
    try { part = await task(); }
    catch (error) { part = { failed: 1, skipped: false, error: normalizeUploadErrorCode(error) }; }
    result[stage] = part;
    const errors = [...(part.errors || []), part.error,
      ...(part.results || []).flatMap(row => [row.error,
        row.publishError ? `publish:${normalizeUploadErrorCode(row.publishError)}` : null])]
      .filter(value => typeof value === 'string' && value);
    const failed = Math.max(Number(part.failed) || 0, errors.length ? 1 : 0);
    result.failed += failed;
    if (failed) result.errors.push(...[...new Set(errors.length ? errors : ['stage_failed'])]
      .map(error => `${stage}:${error}`));
    if (failed || !part.skipped && (part.attempted > 0 || part.fetched || part.stored)) result.skipped = false;
  };
  const dateAttempts = result.deviceAccountsV2 || [];
  await runV2Stage('deviceAccountV2DateUploads', async () => ({ attempted: dateAttempts.length,
    failed: dateAttempts.reduce((sum, row) => sum + (Number(row.failed) || 0), 0),
    skipped: dateAttempts.length === 0, results: dateAttempts }));
  await runV2Stage('deviceAccountV2Pending', () => retryPendingDeviceAccountsV2Shadow({ enabled, conflicts }));
  await runV2Stage('deviceAccountV2CurrentWeek', () => uploadCurrentWeekDeviceAccountsV2({ enabled, conflicts }));
  await runV2Stage('deviceAccountV2Reconciliation', () => retryPendingDeviceAccountReconciliationsV2Shadow({ enabled }));

  if (enabled) {
    const rawRetryError = result.segments.retryError;
    if (rawRetryError) {
      const backoff = await getRawUploadBackoff('usage');
      const rawBackoff = await updateRawUploadBackoff('usage', backoff, {
        failed: result.segments.failed, retryError: rawRetryError,
      });
      if (rawBackoff) result.backoff = rawBackoff;
    }
    const statsRetryError = statsErrors.find(isRetryableUsageErrorCode);
    if (statsRetryError) result.backoff = await recordUsageUploadBackoff(statsRetryError);
    else if (v1Failed === 0) await clearUsageUploadBackoff();
  }
  return result;
}
export async function uploadMediaSegmentsV1(options = {}) {
  return runBindingScopedUpload(() => runExclusiveSegmentUpload('media', () => uploadMediaSegmentsForBinding(options)));
}
async function uploadMediaSegmentsForBinding({ enabled = false, recoveryOnly = false } = {}) {
  const effectiveEnabled = enabled !== undefined ? enabled : statsFoundationV1SyncEnabled;
  if (!syncState.deviceToken) {
    return { uploaded: 0, failed: 0, skipped: true, dryRun: true, pendingCount: 0, errors: ['No device token'] };
  }
  if (syncState.monitoringEnabled === 0) {
    return { uploaded: 0, failed: 0, skipped: true, dryRun: true, pendingCount: 0, errors: [] };
  }
  try {
    let backoff = effectiveEnabled ? await getRawUploadBackoff('media') : EMPTY_UPLOAD_BACKOFF;
    const waiting = Number(backoff.nextRetryAt || 0) > Date.now();
    if (recoveryOnly && !waiting) return makeUploadPartResult({ skipped: true });
    const pending = await getPendingMediaSegments();
    if (pending.pendingCount === 0) {
      if (effectiveEnabled) await updateRawUploadBackoff('media', backoff, { failed: 0 });
      return { uploaded: 0, failed: 0, skipped: true, dryRun: !effectiveEnabled, pendingCount: 0, errors: [] };
    }
    if (waiting) {
      const reserved = await reserveRawUploadRecovery('media', backoff);
      if (!reserved) {
        return {
          uploaded: 0,
          failed: 0,
          skipped: true,
          dryRun: false,
          pendingCount: pending.pendingCount,
          reason: 'retry_backoff',
          nextRetryAt: backoff.nextRetryAt,
          errors: [],
        };
      }
      backoff = reserved;
    }
    const candidateIds = pending.segments
      .slice(0, MAX_MEDIA_SEGMENTS_PER_BATCH * (waiting ? 1 : MAX_MEDIA_SEGMENT_BATCHES_PER_SYNC))
      .map((s) => s.id);
    if (!effectiveEnabled) {
      const payload = await buildMediaSegmentsUploadPayload(candidateIds.slice(0, 5));
      return {
        uploaded: 0,
        failed: 0,
        skipped: true,
        dryRun: true,
        pendingCount: pending.pendingCount,
        batchSize: Math.min(candidateIds.length, MAX_MEDIA_SEGMENTS_PER_BATCH),
        payloadSample: {
          schemaVersion: payload.schemaVersion,
          segmentCount: payload.segments.length,
          firstDomain: payload.segments[0]?.domain || null,
          firstMediaClass: payload.segments[0]?.mediaClass || null,
        },
        retryCounts: pending.retryCounts,
        errors: [],
      };
    }

    let uploaded = 0;
    let failed = 0;
    let retryError = null;
    const errors = [];
    for (let offset = 0; offset < candidateIds.length; offset += MAX_MEDIA_SEGMENTS_PER_BATCH) {
      const batchIds = candidateIds.slice(offset, offset + MAX_MEDIA_SEGMENTS_PER_BATCH);
      try {
        const payload = await buildMediaSegmentsUploadPayload(batchIds);
        if (payload.segments.length === 0) continue;
        const response = await cloudRequest('POST', '/device/media-segments/v1', {
          batchId: createSegmentBatchId('media', batchIds),
          segments: payload.segments,
        }, 1);
        const ack = await applySegmentUploadAck(
          response,
          batchIds,
          markMediaSegmentsUploaded,
          markMediaSegmentUploadFailed
        );
        uploaded += ack.uploaded;
        failed += ack.failed;
        errors.push(...ack.errors.map((error) => `media segments: ${error}`));
        if (ack.failed > 0) {
          if (ack.missingIds.length > 0) retryError = 'upload_missing_ack';
          break;
        }
      } catch (e) {
        const errorCode = normalizeUploadErrorCode(e);
        await markMediaSegmentUploadFailed(batchIds, errorCode);
        failed += batchIds.length;
        errors.push(`media segments: ${errorCode}`);
        retryError = errorCode;
        logCloudFailureIncidentBestEffort({
          level: 'error',
          eventCode: 'cloud_media_segment_upload_failed',
          scope: 'media_segments_upload',
          error: errorCode,
          safeMessage: 'Media segment upload failed',
        });
        break;
      }
    }

    if (uploaded > 0) {
      await cloudStorageSet({ [CLOUD_CONFIG.KEYS.V1_LAST_MEDIA_SEGMENT_UPLOAD_AT]: Date.now() });
    }
    await updateRawUploadBackoff('media', backoff, { failed, retryError });
    return {
      uploaded,
      failed,
      skipped: false,
      dryRun: false,
      pendingCount: Math.max(0, pending.pendingCount - uploaded),
      errors,
      ...(waiting ? { recoveryAttempted: true } : {}),
    };
  } catch (e) {
    return { uploaded: 0, failed: 0, skipped: false, dryRun: !effectiveEnabled, pendingCount: 0, errors: [e.message] };
  }
}

export async function uploadDailyMediaStatsV1({ enabled = false, forceRetryExhausted = false } = {}) {
  const effectiveEnabled = enabled !== undefined ? enabled : statsFoundationV1SyncEnabled;
  if (!syncState.deviceToken) {
    return { uploaded: 0, failed: 0, skipped: true, dryRun: true, pendingCount: 0, errors: ['No device token'] };
  }
  if (syncState.monitoringEnabled === 0) {
    return { uploaded: 0, failed: 0, skipped: true, dryRun: true, pendingCount: 0, errors: [] };
  }
  try {
    await reconcileDailyMediaStatsOutbox();
    const pending = await getPendingDailyMediaStats();
    const dirtyDates = Object.keys(pending.stats || {});
    if (dirtyDates.length === 0) {
      return { uploaded: 0, failed: 0, skipped: true, dryRun: !effectiveEnabled, pendingCount: 0, errors: [] };
    }
    const now = Date.now();
    const exhaustedDates = dirtyDates.filter((date) =>
      Number(pending.retryCounts?.[date] || 0) >= CLOUD_CONFIG.MAX_RETRY_ATTEMPTS
    );
    const candidateDates = dirtyDates.filter((date) => isSyncRetryCandidate({
      retryCount: pending.retryCounts?.[date],
      lastAttemptAt: pending.lastAttemptAt?.[date],
      force: forceRetryExhausted,
      now,
      maxAttempts: CLOUD_CONFIG.MAX_RETRY_ATTEMPTS,
    }));
    const deferredExhaustedCount = exhaustedDates.filter((date) => !candidateDates.includes(date)).length;
    const batchDates = candidateDates.slice(0, 7);
    if (!effectiveEnabled) {
      const samplePayload = batchDates.length > 0 ? await buildDailyMediaStatsUploadPayload(batchDates[0]) : null;
      return {
        uploaded: 0,
        failed: 0,
        skipped: true,
        dryRun: true,
        pendingCount: dirtyDates.length,
        batchSize: batchDates.length,
        payloadSample: samplePayload ? {
          schemaVersion: samplePayload.schemaVersion,
          date: samplePayload.date,
          domainCount: samplePayload.domains.length,
        } : null,
        retryCounts: pending.retryCounts,
        errors: [],
      };
    }
    if (batchDates.length === 0 && exhaustedDates.length > 0) {
      return {
        uploaded: 0,
        failed: 0,
        skipped: true,
        dryRun: false,
        pendingCount: dirtyDates.length,
        deferredExhaustedCount,
        errors: [],
      };
    }
    let uploaded = 0;
    let failed = 0;
    const errors = [];
    for (const date of batchDates) {
      const payload = await buildDailyMediaStatsUploadPayload(date);
      if (!payload || payload.domains.length === 0) {
        await markDailyMediaStatsUploaded([date]);
        continue;
      }
      try {
        await cloudRequest('POST', '/device/media-stats/v1', payload);
        await markDailyMediaStatsUploaded([date]);
        uploaded++;
        await cloudStorageSet({ [CLOUD_CONFIG.KEYS.V1_LAST_MEDIA_STATS_UPLOAD_AT]: Date.now() });
      } catch (e) {
        await markDailyMediaStatsUploadFailed([date], e.message);
        failed++;
        errors.push(`media stats ${date}: ${e.message}`);
        logCloudFailureIncidentBestEffort({
          level: 'error',
          eventCode: 'cloud_daily_media_stats_upload_failed',
          scope: 'daily_media_stats_upload',
          error: e,
          safeMessage: 'Daily media stats upload failed',
        });
      }
    }
    return { uploaded, failed, skipped: false, dryRun: false, pendingCount: dirtyDates.length - uploaded, deferredExhaustedCount, errors };
  } catch (e) {
    return { uploaded: 0, failed: 0, skipped: false, dryRun: !effectiveEnabled, pendingCount: 0, errors: [e.message] };
  }
}

export async function uploadHourlyMediaStatsV1({ enabled = false, forceRetryExhausted = false } = {}) {
  const effectiveEnabled = enabled !== undefined ? enabled : statsFoundationV1SyncEnabled;
  if (!syncState.deviceToken) {
    return { uploaded: 0, failed: 0, skipped: true, dryRun: true, pendingCount: 0, errors: ['No device token'] };
  }
  if (syncState.monitoringEnabled === 0) {
    return { uploaded: 0, failed: 0, skipped: true, dryRun: true, pendingCount: 0, errors: [] };
  }
  try {
    await reconcileHourlyMediaStatsOutbox();
    const pending = await getPendingHourlyMediaStats();
    const dirtyHourKeys = Object.keys(pending.stats || {});
    if (dirtyHourKeys.length === 0) {
      return { uploaded: 0, failed: 0, skipped: true, dryRun: !effectiveEnabled, pendingCount: 0, errors: [] };
    }
    const now = Date.now();
    const exhaustedHourKeys = dirtyHourKeys.filter((hourKey) =>
      Number(pending.retryCounts?.[hourKey] || 0) >= CLOUD_CONFIG.MAX_RETRY_ATTEMPTS
    );
    const candidateHourKeys = dirtyHourKeys.filter((hourKey) => isSyncRetryCandidate({
      retryCount: pending.retryCounts?.[hourKey],
      lastAttemptAt: pending.lastAttemptAt?.[hourKey],
      force: forceRetryExhausted,
      now,
      maxAttempts: CLOUD_CONFIG.MAX_RETRY_ATTEMPTS,
    }));
    const deferredExhaustedCount = exhaustedHourKeys.filter((hourKey) => !candidateHourKeys.includes(hourKey)).length;
    const batchHourKeys = candidateHourKeys.slice(0, 24);
    if (!effectiveEnabled) {
      const samplePayload = batchHourKeys.length > 0 ? await buildHourlyMediaStatsUploadPayload(batchHourKeys[0]) : null;
      return {
        uploaded: 0,
        failed: 0,
        skipped: true,
        dryRun: true,
        pendingCount: dirtyHourKeys.length,
        batchSize: batchHourKeys.length,
        payloadSample: samplePayload ? {
          schemaVersion: samplePayload.schemaVersion,
          hourKey: samplePayload.hourKey,
          domainCount: samplePayload.domains.length,
        } : null,
        retryCounts: pending.retryCounts,
        errors: [],
      };
    }
    if (batchHourKeys.length === 0 && exhaustedHourKeys.length > 0) {
      return {
        uploaded: 0,
        failed: 0,
        skipped: true,
        dryRun: false,
        pendingCount: dirtyHourKeys.length,
        deferredExhaustedCount,
        errors: [],
      };
    }
    let uploaded = 0;
    let failed = 0;
    const errors = [];
    for (const hourKey of batchHourKeys) {
      const payload = await buildHourlyMediaStatsUploadPayload(hourKey);
      if (!payload || payload.domains.length === 0) {
        await markHourlyMediaStatsUploaded([hourKey]);
        continue;
      }
      try {
        await cloudRequest('POST', '/device/hourly-media-stats/v1', payload);
        await markHourlyMediaStatsUploaded([hourKey]);
        uploaded++;
        await cloudStorageSet({ [CLOUD_CONFIG.KEYS.V1_LAST_HOURLY_MEDIA_STATS_UPLOAD_AT]: Date.now() });
      } catch (e) {
        await markHourlyMediaStatsUploadFailed([hourKey], e.message);
        failed++;
        errors.push(`hourly media stats ${hourKey}: ${e.message}`);
        logCloudFailureIncidentBestEffort({
          level: 'error',
          eventCode: 'cloud_hourly_media_stats_upload_failed',
          scope: 'hourly_media_stats_upload',
          error: e,
          safeMessage: 'Hourly media stats upload failed',
        });
      }
    }
    return { uploaded, failed, skipped: false, dryRun: false, pendingCount: dirtyHourKeys.length - uploaded, deferredExhaustedCount, errors };
  } catch (e) {
    return { uploaded: 0, failed: 0, skipped: false, dryRun: !effectiveEnabled, pendingCount: 0, errors: [e.message] };
  }
}

export async function syncSiteClassificationRequestsV1({ enabled = true, forceRetryExhausted = false } = {}) {
  if (!syncState.deviceToken) {
    return { uploaded: 0, resolved: 0, pulled: 0, failed: 0, skipped: true, dryRun: true, pendingCount: 0, errors: ['No device token'] };
  }

  try {
    const pending = await getPendingSiteClassificationRequestUploads();
    const requests = Array.isArray(pending.requests) ? pending.requests : [];
    const now = Date.now();
    const exhaustedIds = requests
      .filter((record) => Number(record.retryCount || 0) >= CLOUD_CONFIG.MAX_RETRY_ATTEMPTS)
      .map((record) => record.id);
    const isLegacyTerminalRetry = (record) => /(?:ALREADY_CLASSIFIED|REQUEST_REJECTED)/.test(String(record.lastSyncError || ''));
    const candidates = requests.filter((record) => isSyncRetryCandidate({
      retryCount: record.retryCount,
      lastAttemptAt: record.lastSyncAttemptAt,
      force: forceRetryExhausted || isLegacyTerminalRetry(record),
      now,
      maxAttempts: CLOUD_CONFIG.MAX_RETRY_ATTEMPTS,
    }));
    const deferredExhaustedCount = exhaustedIds.filter((id) => !candidates.some((record) => record.id === id)).length;
    const batchIds = candidates.slice(0, 50).map((record) => record.id);

    if (!enabled) {
      const samplePayload = batchIds.length > 0
        ? await buildSiteClassificationRequestsUploadPayload(batchIds.slice(0, 3))
        : null;
      return {
        uploaded: 0,
        resolved: 0,
        pulled: 0,
        failed: 0,
        skipped: true,
        dryRun: true,
        pendingCount: pending.pendingCount,
        batchSize: batchIds.length,
        payloadSample: samplePayload ? {
          schemaVersion: samplePayload.schemaVersion,
          requestCount: samplePayload.requests.length,
          firstTarget: samplePayload.requests[0]?.requestedNormalizedValue || null,
        } : null,
        errors: [],
      };
    }

    let uploaded = 0;
    let resolved = 0;
    let failed = 0;
    const errors = [];

    if (batchIds.length > 0) {
      const payload = await buildSiteClassificationRequestsUploadPayload(batchIds);
      try {
        const result = await cloudRequest('POST', '/device/site-classification-requests/v1', {
          requests: payload.requests,
        });
        const savedRequests = Array.isArray(result?.requests) ? result.requests : [];
        const savedLocalIds = savedRequests
          .map((record) => record.clientRequestId || record.id)
          .filter((id) => batchIds.includes(id));
        if (savedLocalIds.length > 0) {
          await markSiteClassificationRequestsUploaded(savedLocalIds, savedRequests);
          uploaded += savedLocalIds.length;
        }
        const failedErrors = Array.isArray(result?.errors) ? result.errors : [];
        const terminalErrors = failedErrors.filter((item) =>
          (item?.code === 'ALREADY_CLASSIFIED' || item?.code === 'REQUEST_REJECTED') &&
          batchIds.includes(item?.id) &&
          !savedLocalIds.includes(item?.id)
        );
        const resolvedIds = terminalErrors.map((item) => item.id);
        if (terminalErrors.length > 0) {
          resolved += await markSiteClassificationRequestsResolved(terminalErrors);
        }
        const failedIds = failedErrors
          .map((item) => item?.id)
          .filter((id) => batchIds.includes(id) && !savedLocalIds.includes(id) && !resolvedIds.includes(id));
        if (failedIds.length > 0) {
          const message = failedErrors
            .filter((item) => failedIds.includes(item?.id))
            .map((item) => item?.code || 'upload_failed')
            .join('; ') || 'upload_failed';
          await markSiteClassificationRequestUploadFailed(failedIds, message);
          failed += failedIds.length;
          errors.push(...failedIds.map((id) => `site request ${id}: ${message}`));
        }
        const acknowledgedIds = new Set([...savedLocalIds, ...resolvedIds, ...failedIds]);
        const unacknowledgedIds = batchIds.filter((id) => !acknowledgedIds.has(id));
        if (unacknowledgedIds.length > 0) {
          await markSiteClassificationRequestUploadFailed(unacknowledgedIds, 'upload_missing_ack');
          failed += unacknowledgedIds.length;
          errors.push(`site requests: ${unacknowledgedIds.length} missing acknowledgements`);
        }
      } catch (e) {
        await markSiteClassificationRequestUploadFailed(batchIds, e.message);
        failed += batchIds.length;
        errors.push(`site requests: ${e.message}`);
        logClientEventBestEffort({
          level: 'warning',
          category: 'cloud',
          eventCode: 'site_classification_retry_failed',
          module: 'infra/cloud-sync',
          message: e?.message || 'Site classification upload retry failed',
          details: { count: batchIds.length, exhaustedRetry: batchIds.some((id) => exhaustedIds.includes(id)) },
        });
      }
    }

    let pulled = 0;
    try {
      const remote = await cloudRequest('GET', '/device/site-classification-requests/v1');
      const remoteRequests = Array.isArray(remote?.requests) ? remote.requests : [];
      pulled = remoteRequests.length;
      await mergeCloudSiteClassificationRequests(remoteRequests);
    } catch (e) {
      errors.push(`site requests pull: ${e.message}`);
    }

    await cloudStorageSet({
      [CLOUD_CONFIG.KEYS.V1_LAST_SITE_REQUEST_SYNC_AT]: Date.now(),
    }).catch(() => {});

    return {
      uploaded,
      resolved,
      pulled,
      failed,
      skipped: batchIds.length === 0 && pulled === 0,
      dryRun: false,
      pendingCount: Math.max(0, Number(pending.pendingCount || 0) - uploaded - resolved),
      deferredExhaustedCount,
      errors,
    };
  } catch (e) {
    return { uploaded: 0, resolved: 0, pulled: 0, failed: 0, skipped: false, dryRun: false, pendingCount: 0, errors: [e.message] };
  }
}

export async function uploadClientLogsV1({ enabled = true } = {}) {
  if (!syncState.deviceToken) {
    return { uploaded: 0, failed: 0, skipped: true, pendingCount: 0, errors: ['No device token'] };
  }
  if (!enabled) {
    return { uploaded: 0, failed: 0, skipped: true, pendingCount: 0, errors: [] };
  }
  try {
    const pending = await getPendingClientLogsForUpload({ limit: 100 });
    const logs = Array.isArray(pending.logs) ? pending.logs : [];
    if (logs.length === 0) {
      return { uploaded: 0, failed: 0, skipped: true, pendingCount: 0, errors: [] };
    }
    const ids = logs.map((log) => log.id).filter(Boolean);
    const payload = {
      logs: logs.map((log) => sanitizeClientLogForUpload(log)),
    };
    try {
      const response = await cloudRequest('POST', '/device/client-logs/v1', payload, 1);
      const ack = await applySegmentUploadAck(
        response,
        ids,
        markClientLogsUploaded,
        markClientLogUploadFailed
      );
      await cloudStorageSet({
        [CLOUD_CONFIG.KEYS.V1_LAST_CLIENT_LOG_UPLOAD_AT]: Date.now(),
      }).catch(() => {});
      return {
        uploaded: ack.uploaded,
        failed: ack.failed,
        skipped: false,
        pendingCount: Math.max(0, Number(pending.pendingCount || 0) - ack.uploaded),
        errors: ack.errors.map((error) => `client logs: ${error}`),
      };
    } catch (e) {
      await markClientLogUploadFailed(ids, e.message);
      logCloudFailureIncidentBestEffort({
        level: 'warning',
        eventCode: 'client_log_upload_failed',
        scope: 'client_logs_upload',
        error: e,
        evidence: typeof safeUploadFailureEvidence === 'function' ? safeUploadFailureEvidence({
          requestId: e.requestId, batchId: e.batchId, endpoint: '/device/client-logs/v1', body: payload, status: e.status, response: e.response,
        }) : null,
        safeMessage: 'Client log upload failed',
      });
      return { uploaded: 0, failed: ids.length, skipped: false, pendingCount: Number(pending.pendingCount || ids.length), errors: [`client logs: ${e.message}`] };
    }
  } catch (e) {
    return { uploaded: 0, failed: 0, skipped: false, pendingCount: 0, errors: [e.message] };
  }
}

/**
 * 编排完整的 Stats Foundation v1 同步。
 * 顺序：先上传 segments，再上传 stats（云端可以从 segments 重建 stats）。
 * 当 disabled（默认）时：两个上传路径都返回 dry-run 结果。
 *
 * @param {{ enabled?: boolean }} options
 * @returns {Promise<{segments: object, stats: object, hadFailure: boolean, dryRun: boolean, errors: string[]}>}
 */
export async function syncStatsFoundationV1(options = {}) {
  return runBindingScopedUpload(() => syncStatsFoundationForBinding(options));
}
async function syncStatsFoundationForBinding({ enabled = false, forceRetryExhausted = false } = {}) {
  const errors = [];
  let hadFailure = false;

  // 普通 usage 统计主路径：今天覆盖上传，历史按连续日期水位补齐。
  const usageStatsResult = await syncUsageStatsByDateWatermarkV1({ enabled });
  const segmentResult = usageStatsResult.segments;
  const statsResult = usageStatsResult.stats;
  const hourlyStatsResult = usageStatsResult.hourlyStats;
  const targetStatsResult = usageStatsResult.targetStats;
  const hourlyTargetStatsResult = usageStatsResult.hourlyTargetStats;
  if (usageStatsResult.failed > 0 || usageStatsResult.errors.length > 0) {
    hadFailure = true;
    errors.push(...usageStatsResult.errors);
  }

  // 6. Media segments 独立事实源
  const mediaSegmentResult = await uploadMediaSegmentsV1({ enabled });
  if (mediaSegmentResult.failed > 0 || mediaSegmentResult.errors.length > 0) {
    hadFailure = true;
    errors.push(...mediaSegmentResult.errors);
  }

  const mediaSegmentsConfirmed = !enabled || (
    !mediaSegmentResult.recoveryAttempted &&
    mediaSegmentResult.reason !== 'upload_in_progress' &&
    mediaSegmentResult.failed === 0 &&
    mediaSegmentResult.errors.length === 0 &&
    Number(mediaSegmentResult.pendingCount || 0) === 0
  );

  // 7. Daily media stats 独立物化视图。原始 segment 尚未确认时不得先行物化。
  const mediaStatsResult = mediaSegmentsConfirmed
    ? await uploadDailyMediaStatsV1({ enabled, forceRetryExhausted })
    : { uploaded: 0, failed: 0, skipped: true, dryRun: !enabled, pendingCount: 0, reason: 'media_segments_pending', errors: [] };
  if (mediaStatsResult.failed > 0 || mediaStatsResult.errors.length > 0) {
    hadFailure = true;
    errors.push(...mediaStatsResult.errors);
  }

  // 8. Hourly media stats 独立物化视图
  const hourlyMediaStatsResult = mediaSegmentsConfirmed
    ? await uploadHourlyMediaStatsV1({ enabled, forceRetryExhausted })
    : { uploaded: 0, failed: 0, skipped: true, dryRun: !enabled, pendingCount: 0, reason: 'media_segments_pending', errors: [] };
  if (hourlyMediaStatsResult.failed > 0 || hourlyMediaStatsResult.errors.length > 0) {
    hadFailure = true;
    errors.push(...hourlyMediaStatsResult.errors);
  }

  const dryRun = segmentResult.dryRun && statsResult.dryRun && hourlyStatsResult.dryRun &&
    targetStatsResult.dryRun && hourlyTargetStatsResult.dryRun &&
    mediaSegmentResult.dryRun && mediaStatsResult.dryRun && hourlyMediaStatsResult.dryRun;

  if (!dryRun && !hadFailure) {
    console.log('[Cloud-V1] Stats Foundation sync completed successfully');
    await cloudStorageSet({
      [CLOUD_CONFIG.KEYS.V1_LAST_SYNC_AT]: Date.now(),
      [CLOUD_CONFIG.KEYS.V1_LAST_SYNC_ERROR]: null,
    }).catch(() => {});
  } else if (dryRun) {
    console.log('[Cloud-V1] Stats Foundation sync dry-run completed',
      `(segments pending: ${segmentResult.pendingCount}, stats pending: ${statsResult.pendingCount})`);
  }

  return {
    usageStats: usageStatsResult,
    segments: segmentResult,
    stats: statsResult,
    hourlyStats: hourlyStatsResult,
    targetStats: targetStatsResult,
    hourlyTargetStats: hourlyTargetStatsResult,
    mediaSegments: mediaSegmentResult,
    mediaStats: mediaStatsResult,
    hourlyMediaStats: hourlyMediaStatsResult,
    hadFailure,
    dryRun,
    errors,
  };
}

// ── Heartbeat ───────────────────────────────────────────────────────────────────

let boundDeviceHeartbeatInFlight = null;

export async function sendHeartbeat(afterRecoveredSync = null) {
  const activation = await requireRuntimeActivation();
  if (!activation.ok) {
    console.log('[Cloud] Heartbeat skipped: runtime activation required');
    return { skipped: true, reason: activation.reason || 'runtime_activation_required' };
  }
  if (!supportsBoundDeviceRecovery(activation.activation)) return sendCloudHeartbeat(afterRecoveredSync);
  if (!boundDeviceHeartbeatInFlight) {
    boundDeviceHeartbeatInFlight = sendCloudHeartbeat(afterRecoveredSync, true)
      .finally(() => { boundDeviceHeartbeatInFlight = null; });
  }
  return boundDeviceHeartbeatInFlight;
}

async function syncAfterDeviceRecovery(afterRecoveredSync) {
  if (typeof afterRecoveredSync !== 'function') return;
  try {
    await afterRecoveredSync();
  } catch (e) {
    console.warn('[Cloud] Follow-up sync after device recovery failed:', e?.message || e);
    logClientEventBestEffort({
      level: 'warning',
      category: 'cloud',
      eventCode: 'device_recovery_followup_sync_failed',
      module: 'infra/cloud-sync',
      message: 'Full cloud sync after device recovery failed',
      details: { source: 'heartbeat', error: e?.message || String(e) },
    });
  }
}

async function sendCloudHeartbeat(afterRecoveredSync, targetedRecovery = false) {
  await hydrateCloudSyncStateFromStorage();
  if (!syncState.deviceToken) {
    const recoveryResult = await tryRecoverCloudBindingIfMissing('heartbeat');
    if (recoveryResult?.recovered && syncState.deviceToken) await syncAfterDeviceRecovery(afterRecoveredSync);
  }
  if (!syncState.deviceToken) return;
  const previousRequestId = syncState.currentRequestId;
  syncState.currentRequestId = createCloudRequestId('heartbeat');
  try {
    let binding = targetedRecovery ? await captureBoundDeviceRecovery().catch(() => null) : null;
    let heartbeatError = await cloudRequest('POST', '/device/heartbeat').then(() => null, error => error);
    if (binding && heartbeatError) {
      const saved = await handleBoundDeviceHeartbeatFailure(binding, heartbeatError).catch(() => false);
      if (saved) {
        binding = await captureBoundDeviceRecovery();
        heartbeatError = await cloudRequest('POST', '/device/heartbeat').then(() => null, error => error);
        if (binding && heartbeatError) await handleBoundDeviceHeartbeatFailure(binding, heartbeatError).catch(() => {});
      }
    }
    if (heartbeatError) throw heartbeatError;
    if (binding) {
      let verifiedRecovery = false;
      try {
        await updateBoundDeviceRecovery(binding, current => {
          if (!current) return null;
          verifiedRecovery = current.status === 'credential_saved';
          return { next: null, status: verifiedRecovery ? 'recovered' : 'idle' };
        });
        if (verifiedRecovery) await syncAfterDeviceRecovery(afterRecoveredSync);
      } catch (_) { /* Recovery diagnostics must never interrupt ordinary heartbeats. */ }
    }
    console.log('[Cloud] Heartbeat sent');
    if (statsFoundationV1SyncEnabled && syncState.monitoringEnabled !== 0 && isCurrentUploadBinding(rawUploadConnectivity)) {
      const options = { enabled: true, recoveryOnly: true };
      await Promise.allSettled([uploadUsageSegmentsV1(options), uploadMediaSegmentsV1(options)]);
    }
  } catch (e) {
    console.warn('[Cloud] Heartbeat failed:', e.message);
  } finally {
    syncState.currentRequestId = previousRequestId;
  }
}

// ── Init cloud sync ─────────────────────────────────────────────────────────────

export async function initCloudSync(syncNowFn) {
  const activation = await requireRuntimeActivation();
  if (!activation.ok) {
    console.log('[Cloud] Init skipped: runtime activation required');
    return { skipped: true, reason: activation.reason || 'runtime_activation_required' };
  }
  await hydrateCloudSyncStateFromStorage();

  if (!syncState.deviceToken) {
    await tryRecoverCloudBindingIfMissing('init_cloud_sync');
  }

  if (syncState.deviceToken) {
    console.log('[Cloud] Device token found, starting sync...');
    if (syncNowFn) await syncNowFn();
  } else {
    console.log('[Cloud] No device token, waiting for binding');
  }
}

// ── Cloud bind ──────────────────────────────────────────────────────────────────

/**
 * @returns {Promise<{success: boolean, device_token?: string, syncOk?: boolean, syncErrors?: string[], error?: string}>}
 */
export async function cloudBind(syncNowFn, binding = null, accountSession = null, bindingDisplay = null) {
  const activation = await requireRuntimeActivation();
  if (!activation.ok) {
    return { success: false, error: activation.reason || 'runtime_activation_required', privacyConsentRequired: activation.privacyConsentRequired === true, activationRequired: true };
  }
  if (binding) {
    const updates = {
      cloud_device_token: binding.device_token,
      cloud_device_id: binding.device_id,
      cloud_profile_id: binding.profile_id,
    };
    if (bindingDisplay) {
      updates.cloud_is_bound = true;
      if (typeof bindingDisplay.profileName === 'string') updates.cloud_profile_name = bindingDisplay.profileName;
      if (typeof bindingDisplay.deviceName === 'string') updates.cloud_device_name = bindingDisplay.deviceName;
    }
    if (accountSession) Object.assign(updates, {
      account_token: accountSession.token, account_refresh_token: accountSession.refreshToken || null,
      cloud_account_email: accountSession.email, cloud_credentials: null,
    });
    try {
      if (supportsBoundDeviceRecovery(activation.activation)) {
        const { DEVICE_TOKEN, DEVICE_ID, PROFILE_ID, BOUND_RECOVERY, RECOVERY_REQUEST_ID, RECOVERY_POLL_TOKEN, RECOVERY_STATE } = CLOUD_CONFIG.KEYS;
        const previous = await chrome.storage.local.get([DEVICE_TOKEN, DEVICE_ID, PROFILE_ID, RECOVERY_STATE]);
        if ([DEVICE_TOKEN, DEVICE_ID, PROFILE_ID].some(key => previous[key] !== updates[key])) {
          updates[BOUND_RECOVERY] = null;
          updates[RECOVERY_REQUEST_ID] = null;
          updates[RECOVERY_POLL_TOKEN] = null;
          const recovery = previous[RECOVERY_STATE];
          if (recovery?.status && recovery.status !== 'recovered') {
            updates[RECOVERY_STATE] = { ...recovery, status: 'idle', recoveryRequestId: null,
              deviceId: updates[DEVICE_ID], profileId: updates[PROFILE_ID], lastError: null,
              claimReplacementAttempted: false, claimReplacementIdentity: null, updatedAt: Date.now() };
          }
        }
      }
      await ledgerBinding.change(updates);
    }
    catch (error) { return { success: false, error: error.message }; }
  }
  const storage = await chrome.storage.local.get([
    CLOUD_CONFIG.KEYS.DEVICE_TOKEN,
    CLOUD_CONFIG.KEYS.DEVICE_ID,
    CLOUD_CONFIG.KEYS.PROFILE_ID
  ]);
  const deviceToken = storage[CLOUD_CONFIG.KEYS.DEVICE_TOKEN];
  const profileId = storage[CLOUD_CONFIG.KEYS.PROFILE_ID];

  if (!deviceToken) {
    return { error: '未找到设备 token，请先完成绑定' };
  }

  syncState.deviceToken = deviceToken;
  syncState.deviceId = storage[CLOUD_CONFIG.KEYS.DEVICE_ID] || null;
  syncState.profileId = profileId;

  if (syncNowFn) {
    const syncResult = await Promise.resolve().then(syncNowFn).catch(error => ({
      hadFailure: true,
      errors: [normalizeUploadErrorCode(error)],
    }));
    if (syncResult && syncResult.hadFailure) {
      return {
        success: true,
        device_token: deviceToken,
        syncOk: false,
        syncErrors: syncResult.errors || ['Unknown sync error'],
      };
    }
  }
  return { success: true, device_token: deviceToken, syncOk: true };
}

export { CLOUD_CONFIG };
