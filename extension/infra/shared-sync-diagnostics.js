import { isUsagePlanRefreshRejection, readNativeHostDiagnosticState, readNativeUsagePlanRefreshDiagnostic, readNativeUsagePlanStatusDiagnostic, readNativeUsagePlanDiagnostics } from './native-host-client.js';
import { readCurrentApplicationIdentityConfirmation } from './shared-web-reusable-binding.js';
import { readApplicationIdentityBindingDiagnostic } from './shared-web-reusable-binding.js';
import { SHARED_WEB_IDENTITY_ERRORS } from '../core/shared-web-native.js';
import { readSharedAccessPolicyContext, readSharedAccessPolicyV2Lkg } from './shared-access-policy-reader.js';
import * as sourceStatisticsContract from '../core/shared-contracts/1.58.0/source-statistics.js';
import { PROFILE_ACCOUNT_V2_SHADOW_CACHE_KEY, isProfileAccountShadowScopeCurrent } from '../core/profile-account-shadow-v2.js';

import { readBrowserUsagePlanStatusDiagnostic, usagePlanDiagnosticDate } from '../product/usage-plan-runtime.js';

export const SHARED_SYNC_DIAGNOSTICS_MESSAGE = 'TIMEONCHROME_SHARED_SYNC_DIAGNOSTICS_READ';
const integer = v => Number.isSafeInteger(v) && v >= 0 ? v : null;
const boolean = v => typeof v === 'boolean' ? v : null;
const knownErrors = new Set(['native_host_unavailable', 'native_port_disconnected', 'native_response_timeout',
  'native_invalid_response', 'native_post_failed', 'runtime_service_unavailable', 'heartbeat_build_failed',
  'shared_web_not_prepared', 'shared_web_disabled', 'shared_web_identity_changed', 'shared_web_native_rejected',
  'shared_web_binding_unavailable', 'shared_web_watermark_unavailable', 'shared_web_stale', 'shared_web_upload_unavailable',
  'shared_web_sync_unavailable', 'shared_web_basis_unavailable', 'shared_web_replacement_context_changed',
  'shared_web_binding_expired', 'shared_web_local_version_changed', 'shared_web_local_read_failed',
  'shared_web_invalid_watermark', 'shared_web_invalid_ack', 'shared_web_context_unavailable',
  'shared_web_queue_size_limit', 'shared_web_statistics_invalid', 'shared_web_queue_content_conflict',
  'shared_web_ordinal_exhausted', 'shared_web_native_unavailable', 'shared_web_unsupported',
  'shared_web_connection_changed', 'shared_web_busy', 'shared_web_invalid_request',
  'shared_web_scope_unavailable', 'shared_web_proof_unavailable', 'shared_web_identity_unverified',
  'shared_web_invalid_reusable_proof', 'INVALID_WEB_SOURCE_SCOPE', 'INVALID_WEB_SOURCE_PROOF',
  'INVALID_WEB_SOURCE_BINDING', 'INVALID_WEB_SOURCE_KEY', 'WEB_SOURCE_SCOPE_MISMATCH', 'WEB_SOURCE_PROOF_EXPIRED',
  'WEB_SOURCE_PROOF_SIGNATURE_INVALID', 'WEB_SOURCE_ASSIGNMENT_CHANGED', 'WEB_SOURCE_BINDING_CONFLICT',
  'WEB_SOURCE_BINDING_UNAVAILABLE', 'SHARED_ACCESS_ASSIGNMENT_UNAVAILABLE', 'SHARED_ACCESS_BINDING_CHANGED',
  'SHARED_ACCESS_POLICY_CHANGED', 'SHARED_WEB_SYNC_UNAVAILABLE', ...SHARED_WEB_IDENTITY_ERRORS]);
const errorCode = v => v == null ? null : knownErrors.has(v) ? v : 'unknown';
const dateKey = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const capabilities = ['application-usage-seconds-read-v1', 'shared-web-source-reusable-v2',
  'quota-buckets-read-v1', 'quota-buckets-sources-v1', 'shared-access-policy-v2', 'shared-forced-use-runtime-v2',
  'usage-plan-status-v1', 'usage-plan-diagnostics-v1'];
const sourceOrigins = ['native', 'cloud', 'last_known_good', 'local_plus_cloud_other', 'cloud_other',
  'fresh_with_last_known_good_days', 'unavailable'];
const sourceErrors = new Set(['source_statistics_disabled', 'source_statistics_unavailable',
  'source_statistics_invalid_response',
  'APPLICATION_STATISTICS_NOT_AVAILABLE', 'APPLICATION_STATISTICS_INCOMPLETE', 'APPLICATION_QUOTA_USAGE_INCOMPLETE',
  'WEB_STATISTICS_NOT_AVAILABLE', 'WEB_QUOTA_USAGE_INCOMPLETE', 'APPLICATION_LOCAL_MISSING', 'APPLICATION_OTHER_MISSING',
  'QUOTA_BUCKETS_PARTIAL', 'WEB_SOURCE_UNAVAILABLE', 'WEB_SOURCE_PARTIAL', 'APPLICATION_SOURCE_UNAVAILABLE', 'APPLICATION_SOURCE_PARTIAL',
  ...SHARED_WEB_IDENTITY_ERRORS, 'source_statistics_native_binding_required', 'source_statistics_native_binding_unavailable',
  'application_identity_usage_binding_unavailable', 'shared_web_identity_changed', 'shared_web_scope_unavailable',
  'shared_web_proof_unavailable', 'shared_web_identity_unverified', 'shared_web_invalid_reusable_proof',
  'SOURCE_STATISTICS_INVALID', 'SOURCE_STATISTICS_CONTEXT_CHANGED', 'SOURCE_STATISTICS_STALE', 'SOURCE_STATISTICS_UNAVAILABLE',
  'SOURCE_STATISTICS_TIMEOUT', 'SOURCE_STATISTICS_REDIRECTED', 'SOURCE_STATISTICS_RESPONSE_TOO_LARGE',
  'QUOTA_BUCKETS_INVALID', 'QUOTA_BUCKETS_CONTEXT_CHANGED', 'QUOTA_BUCKETS_STALE', 'QUOTA_BUCKETS_UNAVAILABLE',
  'QUOTA_BUCKETS_TIMEOUT', 'QUOTA_BUCKETS_REDIRECTED', 'QUOTA_BUCKETS_RESPONSE_TOO_LARGE',
  'BROWSER_BRIDGE_MESSAGE_REJECTED', 'RUNTIME_SERVICE_UNAVAILABLE',
  'native_host_unavailable', 'native_port_disconnected', 'native_response_timeout', 'native_post_failed', 'native_invalid_response',
  'source_statistics_native_context_unavailable', 'source_statistics_native_context_changed',
  'source_statistics_native_invalid_request', 'source_statistics_native_busy', 'managed_marker_unavailable',
  'source_statistics_context_changed', 'source_statistics_identity_unavailable', 'source_statistics_native_timeout',
  'source_statistics_native_unavailable', 'source_statistics_native_unsupported', 'source_statistics_native_invalid_response',
  'source_statistics_web_identity_unavailable', 'source_statistics_web_unavailable', 'source_statistics_application_unavailable',
  'shared_access_unauthorized', 'shared_access_unbound', 'shared_access_unsupported', 'shared_access_snapshot_changed',
  'shared_access_unavailable', 'shared_access_invalid_policy', 'shared_access_cancelled']);
const sourceError = value => value == null ? null : sourceErrors.has(value) ? value : 'unknown';
const sourceOrigin = value => sourceOrigins.includes(value) ? value : 'unknown';
const statisticsReasons = new Set(['WEB_LOCAL_DAY_INCOMPLETE', 'WEB_QUOTA_READ_INCOMPLETE', 'WEB_QUOTA_READ_UNAVAILABLE', 'LOCAL_STATISTICS_MISSING',
  'LOCAL_STATISTICS_INCOMPLETE', 'SOURCE_UNAVAILABLE', 'APPLICATION_STATISTICS_NOT_AVAILABLE',
  'APPLICATION_STATISTICS_INCOMPLETE', 'APPLICATION_QUOTA_USAGE_INCOMPLETE', 'WEB_STATISTICS_NOT_AVAILABLE',
  'WEB_QUOTA_USAGE_INCOMPLETE', 'APPLICATION_LOCAL_MISSING', 'APPLICATION_OTHER_MISSING', 'QUOTA_BUCKETS_PARTIAL',
  'WEB_SOURCE_UNAVAILABLE', 'WEB_SOURCE_PARTIAL', 'APPLICATION_SOURCE_UNAVAILABLE', 'APPLICATION_SOURCE_PARTIAL']);
const statisticsReasonCodes = value => Array.isArray(value)
  ? value.slice(0, 16).map(code => statisticsReasons.has(code) ? code : 'UNKNOWN_REASON') : null;
const cloudStages = new Set(['accepted', 'timeout', 'cancelled', 'http', 'transport', 'size', 'format', 'scope', 'stale',
  'details_missing', 'details_invalid', 'details_unpaired', 'details_revoked']);
const cloudPublicCodes = new Set(['CHILD_NOT_FOUND', 'SOURCE_STATISTICS_INVALID', 'SOURCE_STATISTICS_CONTEXT_CHANGED',
  'SOURCE_STATISTICS_UNAVAILABLE', 'SOURCE_STATISTICS_RESPONSE_LIMIT', 'APPLICATION_SOURCE_UNAVAILABLE',
  'APPLICATION_SCOPE_UNAVAILABLE', 'APPLICATION_DATABASE_MEMORY_LIMIT', 'APPLICATION_SCHEMA_UNAVAILABLE',
  'APPLICATION_ACCOUNT_CHILD_SCOPE_MISMATCH',
  'APPLICATION_STATISTICS_SOURCE_LIMIT', 'APPLICATION_STATISTICS_ROW_LIMIT', 'APPLICATION_STATISTICS_DURATION_OVERFLOW',
  'APPLICATION_STATISTICS_CHUNKS_MISSING', 'APPLICATION_STATISTICS_HASH_MISMATCH', 'APPLICATION_STATISTICS_INVALID_PUBLICATION',
  'APPLICATION_STATISTICS_NOT_AVAILABLE', 'APPLICATION_STATISTICS_UNAVAILABLE', 'APPLICATION_STATISTICS_INCOMPLETE',
  'APPLICATION_STATISTICS_SOURCE_UNAVAILABLE', 'APPLICATION_QUOTA_USAGE_INCOMPLETE']);
function projectCloudAttempt(attempt) {
  if (!['web', 'application'].includes(attempt?.source) || !cloudStages.has(attempt.stage)) return null;
  return { source: attempt.source, details: boolean(attempt.details), hasProof: boolean(attempt.hasProof),
    requestId: typeof attempt.requestId === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(attempt.requestId) ? attempt.requestId : null,
    elapsedMs: integer(attempt.elapsedMs), stage: attempt.stage,
    httpStatus: integer(attempt.httpStatus) && attempt.httpStatus >= 100 && attempt.httpStatus <= 599 ? attempt.httpStatus : null,
    publicCode: cloudPublicCodes.has(attempt.publicCode) ? attempt.publicCode : null };
}

function projectApplicationSources(value, context, fromDate, toDate, now) {
  const unknown = { available: false, local: null, other: null, otherState: 'unknown' };
  try {
    sourceStatisticsContract.validateQuotaBucketsSources(value, { childId: context.childId, fromDate, toDate });
    for (const snapshot of [value.local, value.other]) {
      if (snapshot && (snapshot.readAtMs > now + 300000 || now - snapshot.readAtMs > 8 * 86400000)) return unknown;
    }
    const project = snapshot => snapshot && ({ fromDate, toDate, readAtMs: snapshot.readAtMs,
      days: snapshot.days.map(day => ({ date: day.date, bucketsSeconds: { ...day.bucketsSeconds },
        complete: day.complete, settledThroughMs: day.settledThroughMs, readAtMs: snapshot.readAtMs,
        reasonCodes: statisticsReasonCodes(day.reasonCodes) })) });
    return { available: true, local: project(value.local), other: project(value.other), otherState: value.otherState };
  } catch (_) { return unknown; }
}

function projectWebSources(value, context, profileAccountCache, fromDate, toDate, now) {
  const unknown = { available: false, local: null, other: null, otherState: 'unknown' };
  try {
    const dates = sourceStatisticsContract.sourceStatisticsDates(fromDate, toDate);
    const project = source => {
      if (source?.fromDate !== fromDate || source.toDate !== toDate || integer(source.readAtMs) === null
        || source.readAtMs > now + 300000 || now - source.readAtMs > 8 * 86400000
        || !Array.isArray(source.days) || source.days.length !== dates.length) throw Error('invalid source explanation');
      return { fromDate, toDate, readAtMs: source.readAtMs, days: source.days.map((day, index) => {
        if (day?.date !== dates[index]) throw Error('invalid source date');
        return { date: day.date, bucketsSeconds: day.bucketsSeconds ? Object.fromEntries(
          ['study', 'composite', 'rest'].map(key => [key, integer(day.bucketsSeconds[key])])) : null,
        complete: boolean(day.complete), settledThroughMs: null, readAtMs: source.readAtMs,
        reasonCodes: statisticsReasonCodes(day.reasonCodes) };
      }) };
    };
    const safeProject = source => { try { return project(source); } catch (_) { return null; } };
    const weekEnd = new Date(Date.parse(fromDate + 'T00:00:00Z') + 6 * 86400000).toISOString().slice(0, 10);
    const scoped = isProfileAccountShadowScopeCurrent(profileAccountCache, context, fromDate, weekEnd, now, { allowExpired: true })
      && value?.snapshotId === profileAccountCache.current.snapshotId;
    const local = safeProject(value?.local), other = scoped ? safeProject(value?.other) : null;
    const inventory = scoped ? profileAccountCache.current.completeness : null;
    const inventoryLists = ['expectedDevices', 'missingDevices', 'incompatibleDevices', 'staleDevices', 'incompleteDevices'];
    const noOther = inventory?.inventoryAvailable === true && inventoryLists.every(key => Array.isArray(inventory[key])
      && inventory[key].every(id => id === context.deviceId))
      && profileAccountCache.current.deviceAccounts.every(row => row?.deviceId === context.deviceId);
    const otherState = scoped && value?.otherState === 'none' && noOther ? 'none'
      : scoped && value?.otherState === 'available' && other ? 'available' : 'unknown';
    return { available: !!(local || other), local, other: otherState === 'none' ? null : other, otherState };
  } catch (_) { return unknown; }
}

export function projectSharedV2Observation(stored, context, policyResult, debuggerGranted, now, nativeState = {}, identityConfirmation = null) {
  const today = new Date(now + 28800000).toISOString().slice(0, 10);
  const midnight = Date.parse(today + 'T00:00:00Z');
  const monday = new Date(midnight - (new Date(midnight).getUTCDay() + 6) % 7 * 86400000).toISOString().slice(0, 10);
  const cache = stored.source_statistics_shadow_cache_v1;
  const scopeCurrent = !!context?.childId && !!context?.scopeHash && cache?.childId === context.childId
    && cache.scopeHash === context.scopeHash && cache.fromDate === monday && cache.toDate === today;
  const report = scopeCurrent && stored.source_statistics_shadow_v1?.fromDate === monday
    && stored.source_statistics_shadow_v1?.toDate === today ? stored.source_statistics_shadow_v1 : null;
  const reportGenerationCurrent = report && integer(report.readAtMs) !== null && report.readAtMs <= now
    && now - report.readAtMs <= 8 * 86400000 && ['web', 'application'].some(name =>
      cache[name]?.childId === context.childId && integer(cache[name]?.readAtMs) !== null
      && cache[name].readAtMs === report.source?.[name]?.readAtMs);
  const sources = {};
  for (const name of ['web', 'application']) {
    const snapshot = scopeCurrent ? cache[name] : null;
    const valid = snapshot?.childId === context?.childId && snapshot?.source === name
      && snapshot?.fromDate === monday && snapshot?.toDate === today
      && integer(snapshot.readAtMs) !== null && snapshot.readAtMs <= now + 300000 && now - snapshot.readAtMs <= 8 * 86400000
      && Array.isArray(snapshot.days) && snapshot.days.length <= 7;
    const reportCurrent = valid && report?.source?.[name]?.readAtMs === snapshot.readAtMs;
    sources[name] = { available: valid, origin: valid ? sourceOrigin((reportCurrent ? report.source[name].origin : null)
      || cache[name + 'Origin']) : 'unknown',
      fromDate: valid ? snapshot.fromDate : null, toDate: valid ? snapshot.toDate : null,
      readAtMs: valid ? snapshot.readAtMs : null, weeklyTotalSeconds: null,
      errorCode: reportGenerationCurrent ? sourceError(report[name + 'ErrorCode']) : null,
      days: valid ? snapshot.days.filter(day => dateKey(day.date) && day.date >= monday && day.date <= today).map(day => {
        const origin = cache[name + 'DayOrigins']?.[day.date];
        return { date: day.date, totalSeconds: integer(day.totalSeconds), complete: boolean(day.complete),
          ...(snapshot.schemaVersion === 2 ? { bucketsSeconds: Object.fromEntries(['study', 'composite', 'rest']
            .map(bucket => [bucket, integer(day.bucketsSeconds?.[bucket])])) } : {}),
          settledThroughMs: integer(day.settledThroughMs), readAtMs: integer(origin?.readAtMs ?? snapshot.readAtMs),
          localReadAtMs: integer(origin?.localReadAtMs), cloudReadAtMs: integer(origin?.cloudReadAtMs),
          origin: sourceOrigin(origin?.origin || cache[name + 'Origin']), cloudOrigin: sourceOrigin(origin?.cloudOrigin),
          categoriesSeconds: Object.fromEntries(['study', 'composite', 'rest', 'restrictedEntertainment', 'other']
            .filter(key => Object.hasOwn(day.categoriesSeconds || {}, key)).map(key => [key, integer(day.categoriesSeconds[key])])),
          reasonCodes: statisticsReasonCodes(day.reasonCodes) };
      }) : [] };
  }
  const record = stored.shared_access_policy_lkg_v2, policy = policyResult?.ok ? policyResult.policy : null;
  const attemptReport = stored.source_statistics_shadow_v1, attempt = attemptReport?.nativeAttempt;
  const cloudAttempts = report?.scopeHash === context?.scopeHash && integer(report?.readAtMs) !== null
    && report.readAtMs <= now && now - report.readAtMs <= 8 * 86400000 && Array.isArray(report.cloudAttempts)
    ? report.cloudAttempts.slice(0, 3).map(projectCloudAttempt).filter(Boolean) : [];
  const attemptScoped = !!context?.scopeHash && attemptReport?.scopeHash === context.scopeHash
    && attemptReport.fromDate === monday && attemptReport.toDate === today
    && integer(attemptReport.readAtMs) !== null && attemptReport.readAtMs <= now
    && now - attemptReport.readAtMs <= 8 * 86400000 && !!attempt;
  const memoryAttempt = nativeState.sourceStatisticsAttempt;
  const sameConnection = nativeState.connected === false ? false
    : nativeState.connected === true && memoryAttempt && integer(memoryAttempt.startedAtMs) !== null
      ? memoryAttempt.startedAtMs === attempt?.startedAtMs
        && memoryAttempt.connectionGeneration === nativeState.connectionGeneration
        && attempt?.connectionGeneration === nativeState.connectionGeneration : null;
  const policyCurrent = policy?.schemaVersion === 2 && context?.scopeHash && record?.scopeHash === context.scopeHash
    && ['schemaVersion', 'revision', 'effectiveAtMs', 'stage'].every(key => record.policy?.[key] === policy[key])
    && /^[a-f0-9]{64}$/.test(record.policyHash || '');
  return { debuggerGranted: boolean(debuggerGranted),
    scopeCurrent, cloudAttempts, nativePeerSameChild: identityConfirmation?.confirmed === true && nativeState.connected === true
      && integer(nativeState.connectionGeneration) !== null
      && identityConfirmation.connectionGeneration === nativeState.connectionGeneration
      && integer(identityConfirmation.expiresAtMs) !== null && identityConfirmation.expiresAtMs > now ? true : null,
    nativeAttempt: { available: attemptScoped, current: attemptScoped ? sameConnection : null,
      readAtMs: attemptScoped ? attemptReport.readAtMs : null,
      sent: attemptScoped ? boolean(attempt.sent) : null,
      responseReceived: attemptScoped ? boolean(attempt.responseReceived) : null,
      accepted: attemptScoped ? boolean(attempt.accepted) : null,
      errorCode: attemptScoped ? sourceError(attempt.errorCode) : null },
    policy: policyCurrent ? { schemaVersion: 2, revision: policy.revision, effectiveAtMs: integer(policy.effectiveAtMs),
      stage: ['legacy', 'shadow', 'shared'].includes(policy.stage) ? policy.stage : null,
      policyHash: record.policyHash, receivedAtMs: integer(record.receivedAtMs) } : null,
    webSources: scopeCurrent ? projectWebSources(cache.webSources, context, stored[PROFILE_ACCOUNT_V2_SHADOW_CACHE_KEY], monday, today, now)
      : { available: false, local: null, other: null, otherState: 'unknown' },
    applicationSources: scopeCurrent && sources.application.available
      && ['native', 'last_known_good', 'cloud'].includes(cache.applicationOrigin)
      ? projectApplicationSources(cache.applicationSources, context, monday, today, now)
      : { available: false, local: null, other: null, otherState: 'unknown' },
    sources };
}

export async function readSharedV2Observation(stored, permissions, {
  readContext = readSharedAccessPolicyContext, readPolicy = readSharedAccessPolicyV2Lkg,
  readConfirmation = readCurrentApplicationIdentityConfirmation, readNative = readNativeHostDiagnosticState,
  readBindingDiagnostic = readApplicationIdentityBindingDiagnostic,
  now = Date.now, nativeState = {} } = {}) {
  const [context, policy, granted] = await Promise.all([
    Promise.resolve().then(readContext).catch(() => null), Promise.resolve().then(readPolicy).catch(() => null),
    permissions?.contains ? Promise.resolve().then(() => permissions.contains({ permissions: ['debugger'] })).catch(() => null) : null]);
  let confirmation = null, currentContext = context;
  let bindingAttempt = context ? await Promise.resolve().then(readBindingDiagnostic).catch(() => null) : null;
  try { confirmation = await readConfirmation(context); } catch (_) { /* Identity read failure does not invalidate local statistics. */ }
  try {
    const latestContext = await readContext();
    if (!context || !latestContext || !['apiBase', 'deviceId', 'childId', 'deviceToken', 'scopeHash']
      .every(key => context[key] === latestContext[key])) currentContext = null;
  } catch (_) { currentContext = null; }
  try {
    const latestNative = readNative();
    if (!currentContext || latestNative?.connected !== true
      || latestNative.connectionGeneration !== nativeState.connectionGeneration) {
      confirmation = null;
      bindingAttempt = null;
    }
  } catch (_) { confirmation = null; bindingAttempt = null; }
  const observation = projectSharedV2Observation(stored, currentContext, policy, granted, now(), nativeState, confirmation);
  return { ...observation, bindingAttempt };
}
function projectPlanDiagnostics(value, today) {
  const unverified = { status: 'unverified', revision: null, usageRevision: null, balance: null, reason: null };
  if (!value || Object.keys(value).some(key => !['status', 'revision', 'usageRevision', 'balance', 'reason'].includes(key))) {
    return unverified;
  }
  if (value.status === 'inactive' && value.revision == null && value.usageRevision == null && value.balance == null) {
    const reason = ['machine_plan_disabled', 'machine_plan_rejected'].includes(value.reason) ? value.reason : null;
    return { status: 'inactive', revision: null, usageRevision: null, balance: null, reason };
  }
  const balance = value?.balance;
  const amounts = [balance?.dayRemainingSeconds ?? null, balance?.weekRemainingSeconds ?? null];
  if (value.status !== 'adopted' || integer(value.revision) === null || integer(value.usageRevision) === null
    || balance?.date !== today || typeof balance.confirmed !== 'boolean'
    || Object.keys(balance).some(key => !['date', 'confirmed', 'dayRemainingSeconds', 'weekRemainingSeconds'].includes(key))
    || amounts.some(amount => amount !== null && (integer(amount) === null || !balance.confirmed))) {
    return unverified;
  }
  return { status: 'adopted', revision: value.revision, usageRevision: value.usageRevision, reason: null,
    balance: { date: today, confirmed: balance.confirmed, dayRemainingSeconds: amounts[0], weekRemainingSeconds: amounts[1] } };
}

export function buildSharedSyncDiagnostics(stored = {}, native = {}, live = {}, now = Date.now(), version = null, v2 = null,
  usagePlanRefresh = null, usagePlanStatus = null, usagePlanDiagnostics = null, browserUsagePlanStatus = null) {
  const today = usagePlanDiagnosticDate(now);
  const nativePlan = projectPlanDiagnostics(usagePlanDiagnostics, today);
  const browserPlan = projectPlanDiagnostics(browserUsagePlanStatus, today);
  // Withdrawals and revisions in flight cannot display the other endpoint's older balance.
  if (browserPlan.status !== 'adopted' || nativePlan.status !== 'adopted'
    || browserPlan.revision !== nativePlan.revision || browserPlan.usageRevision !== nativePlan.usageRevision) {
    browserPlan.balance = null;
    nativePlan.balance = null;
  }
  const host = stored.local_guardian_status_v1;
  const acknowledged = ['adopted', 'unchanged'].includes(usagePlanRefresh?.status)
    && integer(usagePlanRefresh.revision) !== null && integer(usagePlanRefresh.usageRevision) !== null;
  const rejected = usagePlanRefresh?.status === 'rejected' && isUsagePlanRefreshRejection(usagePlanRefresh.errorCode);
  const currentStatus = usagePlanDiagnostics ? nativePlan : usagePlanStatus;
  const active = currentStatus?.status === 'adopted'
    && integer(currentStatus.revision) !== null && integer(currentStatus.usageRevision) !== null;
  const inactive = currentStatus?.status === 'inactive'
    && currentStatus.revision == null && currentStatus.usageRevision == null;
  return { observedAtMs: now, version: typeof version === 'string' && /^[0-9.]{1,32}$/.test(version) ? version : null, v2,
    usagePlanRefresh: {
      status: acknowledged ? usagePlanRefresh.status : rejected ? 'rejected' : 'unconfirmed',
      revision: acknowledged ? usagePlanRefresh.revision : null,
      usageRevision: acknowledged ? usagePlanRefresh.usageRevision : null,
      atMs: acknowledged || rejected ? integer(usagePlanRefresh.atMs) : null,
      errorCode: rejected ? usagePlanRefresh.errorCode : null,
    },
    usagePlanStatus: {
      status: active ? 'adopted' : inactive ? 'inactive' : 'unverified',
      revision: active ? currentStatus.revision : null,
      usageRevision: active ? currentStatus.usageRevision : null,
    },
    usagePlanDiagnostics: nativePlan,
    browserUsagePlanStatus: browserPlan,
    connection: { connectedCurrent: boolean(native.connected), protocolVersion: integer(native.protocolVersion),
      capabilities: Array.isArray(native.capabilities) ? capabilities.filter(v => native.capabilities.includes(v)) : null,
      applicationUsageSupported: boolean(native.applicationUsageSupported), lastSuccessAtMsHistorical: integer(host?.lastSuccessAt),
      lastErrorCodeHistorical: errorCode(host?.lastErrorCode),
      responseRejection: native.lastResponseRejection ? {
        atMs: integer(native.lastResponseRejection.atMs),
        serviceErrorCode: ['BROWSER_BRIDGE_MESSAGE_REJECTED', 'RUNTIME_SERVICE_UNAVAILABLE',
          'NATIVE_ENVELOPE_REJECTED', 'NATIVE_MESSAGE_INVALID'].includes(native.lastResponseRejection.serviceErrorCode)
          || SHARED_WEB_IDENTITY_ERRORS.has(native.lastResponseRejection.serviceErrorCode) || sourceErrors.has(native.lastResponseRejection.serviceErrorCode)
          ? native.lastResponseRejection.serviceErrorCode : null,
        reason: ['service_message_rejected', 'service_unavailable', 'negative_response', 'received_at_invalid',
          'snapshot_stale', 'snapshot_revision_mismatch', 'application_request_mismatch', 'application_payload_missing'].includes(native.lastResponseRejection.reason)
          ? native.lastResponseRejection.reason : 'unknown',
        messageType: ['heartbeat', 'probe', 'dailyUsageSnapshot', 'getApplicationUsageSeconds',
          'exchangeQuotaBuckets', 'settledUsageSegments', 'getSharedReminderState', 'acknowledgeSharedReminderDelivery',
          'resolveSharedReminder', 'reportBrowserActivity', 'acknowledgeBrowserExecution',
          'getSharedWebSourceScope', 'bindSharedWebSourceV2'].includes(native.lastResponseRejection.messageType) ? native.lastResponseRejection.messageType : 'unknown',
        channel: ['health', 'statistics', 'application', 'ledger', 'sharedQuota'].includes(native.lastResponseRejection.channel) ? native.lastResponseRejection.channel : 'unknown',
      } : null },
  };
}

// Evidence is local to this worker and Chrome profile. Do not load the ledger or trigger a sync.
export function createWindowsCoverageReader({ subscribe, context }) {
  const matches = (a, b) => !!a?.profileId && !!a.deviceId && !!a.apiBase
    && a.profileId === b?.profileId && a.deviceId === b.deviceId && a.apiBase === b.apiBase;
  let latest = null;
  subscribe(segments => {
    const scope = context();
    if (!scope.bound || !matches(latest, scope)) latest = null;
    if (!scope.bound) return;
    for (const s of segments) {
      if (s.channel === 'active' && integer(s.durationSeconds) > 0
        && s.profileId === scope.profileId && s.deviceId === scope.deviceId
        && integer(s.endMs) > (latest?.endMs || 0) && s.endMs <= Date.now()) {
        latest = { profileId: scope.profileId, deviceId: scope.deviceId, apiBase: scope.apiBase, endMs: s.endMs };
      }
    }
  });
  return async storage => {
    const before = context();
    if (!before.ready || !before.bound) {
      latest = null;
      return { status: before.ready ? 'unbound' : 'starting' };
    }
    const data = await storage.get(['cloud_profile_id', 'cloud_device_id', 'ledger_binding_scope_v1',
      'segment_sync_outbox_v1', 'cloud_v1_last_segment_upload_at', 'cloud_usage_upload_backoff_v1']);
    const current = context();
    if (!current.ready || !current.bound || !matches(before, current) || !matches(current, data.ledger_binding_scope_v1)
      || current.profileId !== data.cloud_profile_id || current.deviceId !== data.cloud_device_id) {
      latest = null;
      return { status: 'unverified' };
    }
    const queue = data.segment_sync_outbox_v1?.dirtySegmentIds;
    const backoff = data.cloud_usage_upload_backoff_v1;
    const retry = integer((backoff?.segments || backoff)?.nextRetryAt);
    return { status: current.monitoring ? 'enabled' : 'paused', sync: boolean(current.sync),
      lastActiveEndMs: matches(latest, current) ? latest.endMs : null,
      pending: Array.isArray(queue) ? queue.length : null,
      lastResponseMs: integer(data.cloud_v1_last_segment_upload_at) || null,
      retryMs: Array.isArray(queue) && queue.length && retry > Date.now() ? retry : null };
  };
}

export function registerSharedSyncDiagnosticsReader({ runtime = chrome.runtime, storage = chrome.storage.local, readCoverage = null,
  native = readNativeHostDiagnosticState,
  permissions = typeof chrome === 'undefined' ? null : chrome.permissions, observeV2 = readSharedV2Observation,
  readUsagePlanRefresh = readNativeUsagePlanRefreshDiagnostic, readUsagePlanStatus = readNativeUsagePlanStatusDiagnostic,
  readUsagePlanDiagnostics = readNativeUsagePlanDiagnostics, readBrowserUsagePlanStatus = readBrowserUsagePlanStatusDiagnostic,
  readPlanContext = readSharedAccessPolicyContext } = {}) {
  runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type !== SHARED_SYNC_DIAGNOSTICS_MESSAGE) return false;
    let authorized = false;
    try {
      const actual = new URL(sender?.url), expected = new URL(runtime.getURL('admin/admin.html'));
      authorized = sender?.id === runtime.id && actual.protocol === expected.protocol
        && actual.host === expected.host && actual.pathname === expected.pathname;
    } catch (_) { /* Invalid sender URLs are rejected. */ }
    if (!authorized) {
      respond({ ok: false, errorCode: 'diagnostics_sender_rejected' }); return false;
    }
    void (async () => {
      let failure = 'diagnostics_storage_read_failed';
      try {
      const stored = await storage.get(['local_guardian_status_v1', 'shared_access_policy_lkg_v2',
      'source_statistics_shadow_cache_v1', 'source_statistics_shadow_v1', PROFILE_ACCOUNT_V2_SHADOW_CACHE_KEY]);
      failure = 'diagnostics_native_read_failed';
      const nativeState = native();
      const v2 = await observeV2(stored, permissions, { nativeState }).catch(() => null);
      const planRefresh = await Promise.resolve().then(readUsagePlanRefresh).catch(() => null);
      const extended = nativeState.capabilities?.includes('usage-plan-diagnostics-v1') === true;
      const readScopeHash = async () => (await Promise.resolve().then(readPlanContext).catch(() => null))?.scopeHash;
      const before = extended ? await readScopeHash() : null;
      const planDetails = extended ? await Promise.resolve().then(readUsagePlanDiagnostics).catch(() => null) : null;
      const planStatus = extended ? null : await Promise.resolve().then(readUsagePlanStatus).catch(() => null);
      const browserPlan = await Promise.resolve().then(readBrowserUsagePlanStatus).catch(() => null);
      const samePlanContext = !!before && before === await readScopeHash();
      const coverage = readCoverage
        ? await Promise.resolve().then(() => readCoverage(storage)).catch(() => ({ status: 'unavailable' })) : null;
      const latestNative = native();
      const sameConnection = nativeState.connected === true && latestNative.connected === true
        && integer(nativeState.connectionGeneration) !== null
        && nativeState.connectionGeneration === latestNative.connectionGeneration;
      failure = 'diagnostics_projection_failed';
      const diagnostics = buildSharedSyncDiagnostics(stored, nativeState, {},
        Date.now(), runtime.getManifest().version, v2, sameConnection ? planRefresh : null,
        sameConnection ? planStatus : null, sameConnection && samePlanContext ? planDetails : null, browserPlan);
      if (coverage) diagnostics.browserCoverage = coverage;
      respond({ ok: true, diagnostics });
      } catch (_) { respond({ ok: false, errorCode: failure }); }
    })();
    return true;
  });
}
