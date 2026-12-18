// Unified quota projection. This module only reads existing accounting outputs.

import { getBeijingWeekPeriod } from './profile-account-v2.js';
import { readCloudQuotaProfileAccount, readCloudSourceStatistics, readSharedAccessPolicyCloudScope } from '../infra/cloud-sync.js';
import { validateQuotaBucketsSnapshot } from './shared-contracts/1.58.0/source-statistics.js';

export const QUOTA_READ_MODEL_V2_KEY = 'quota_read_model_v2';

const SEGMENTS_KEY = 'usage_segments_v1';
const SEGMENT_OUTBOX_KEY = 'segment_sync_outbox_v1';

function seconds(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.floor(number)) : 0;
}

function add(target, key, value) {
  if (!key) return;
  target[key] = seconds(target[key]) + seconds(value);
}

function emptyProjection() {
  return {
    onlineSeconds: 0,
    byQuotaBucket: {},
    byDomain: {},
  };
}

function projectionFromDayStats(dayStats) {
  const projection = emptyProjection();
  for (const [domain, row] of Object.entries(dayStats?.domains || {})) {
    const activeSeconds = seconds(row?.activeSeconds);
    projection.onlineSeconds += activeSeconds;
    if (activeSeconds > 0) add(projection.byDomain, domain, activeSeconds);
  }
  let allocatedSeconds = 0;
  for (const target of Object.values(dayStats?.targets || {})) {
    for (const [bucket, value] of Object.entries(target?.activeByQuotaBucket || {})) {
      add(projection.byQuotaBucket, bucket || 'unknown', value);
      allocatedSeconds += seconds(value);
    }
  }
  const compactedActive = seconds(dayStats?.compactedByChannel?.active);
  if (compactedActive > 0 && projection.onlineSeconds < compactedActive) {
    projection.onlineSeconds += compactedActive - projection.onlineSeconds;
  }
  projection.unallocatedSeconds = Math.max(0, projection.onlineSeconds - allocatedSeconds);
  projection.complete = projection.unallocatedSeconds === 0;
  return projection;
}

export function buildLocalQuotaProjectionV2(statsByDate = {}, { date, weekStart, weekEnd, deviceId = null, corrections = [], effective = null } = {}) {
  const days = [];
  let complete = true;
  for (const dateKey of Object.keys(statsByDate || {}).sort()) {
    if (dateKey < weekStart || dateKey > weekEnd) continue;
    const projection = projectionFromDayStats(statsByDate[dateKey]);
    days.push({ date: dateKey, ...projection });
    complete = complete && projection.complete;
  }
  const correctionIssues = [...(effective?.issues || [])];
  if (effective?.invalid) correctionIssues.push({date,reason:'effective_read_failed'});
  // 保留旧简表兼容路径。每个日期独立验证原量，不能把同批转入作为转出依据。
  const pending = new Map(), seen = new Map();
  for (const c of Array.isArray(corrections) ? corrections : []) {
    if (!c || c.channel !== 'active' || c.date < weekStart || c.date > weekEnd
      || (deviceId && c.deviceId && c.deviceId !== deviceId)) continue;
    const day = days.find(item => item.date === c.date);
    const reject = reason => correctionIssues.push({id:c.id || null,date:c.date,reason});
    if (!day) { reject('local_day_missing'); continue; }
    const from = c.originalQuotaBucket || c.originalMode || 'unknown';
    const to = c.effectiveQuotaBucket || c.effectiveMode || 'unknown';
    const amount = c.durationSeconds;
    if (!Number.isSafeInteger(amount) || amount <= 0 || !['study','composite','rest','other'].includes(to)
        || !['study','composite','rest','other'].includes(from)) { reject('invalid_correction'); continue; }
    if (c.id) {
      const claim = JSON.stringify([c.date,c.domain,c.deviceId,from,to,amount]);
      if (seen.has(c.id)) {
        if (seen.get(c.id).claim !== claim) {
          reject('correction_conflict');
          correctionIssues.push({id:c.id,date:seen.get(c.id).date,reason:'correction_conflict'});
        }
        continue;
      }
      seen.set(c.id,{claim,date:c.date});
    }
    if (!pending.has(day)) pending.set(day,{out:{},in:{}});
    const changes = pending.get(day);
    add(changes.out,from,amount);
    add(changes.in,to,amount);
    if (seconds(day.byQuotaBucket[from]) < changes.out[from]) reject('original_bucket_too_small');
  }
  const failed = new Set(correctionIssues.map(issue => issue.date));
  for (const day of days) {
    if (failed.has(day.date)) { day.complete = false; continue; }
    const changes = pending.get(day);
    if (!changes) continue;
    for (const [key,value] of Object.entries(changes.out)) day.byQuotaBucket[key] -= value;
    for (const [key,value] of Object.entries(changes.in)) add(day.byQuotaBucket,key,value);
  }
  complete &&= !correctionIssues.length;
  const today = days.find((entry) => entry.date === date) || emptyProjection();
  if (failed.has(date)) today.complete = false;
  const weekRestSeconds = days.reduce((sum, day) => sum + seconds(day.byQuotaBucket.rest), 0);
  return { today, weekRestSeconds, days, complete, correctionIssues, effectiveRevision: effective?.revision };
}

function projectionFromCloudAccount(account) {
  const source = account?.quotaProjection;
  if (!source || !Array.isArray(source.byQuotaBucket) || !Array.isArray(source.byDomain)) return null;
  const projection = emptyProjection();
  projection.onlineSeconds = seconds(source.activeSeconds);
  for (const row of source.byQuotaBucket) add(projection.byQuotaBucket, row?.quotaBucket, row?.durationSeconds);
  for (const row of source.byDomain) add(projection.byDomain, row?.domain, row?.durationSeconds);
  projection.complete = account?.complete === true;
  return projection;
}

// 云端按段、本机按小时返回更正。对齐到同一段及转出、转入桶，不能只比总秒数。
function correctionSignature(rows, hourly) {
  const totals = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.segmentId, hourly ? row.fromBucket : row.originalQuotaBucket,
      hourly ? row.toBucket : row.effectiveQuotaBucket]);
    totals.set(key, (totals.get(key) || 0) + (hourly ? row.seconds : row.durationSeconds));
  }
  return JSON.stringify([...totals].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

function unchangedPublishedDay(account, day, head, covered) {
  if (!day?.complete || account.complete !== true || head?.status !== 'published' || head.complete !== true
    || !head.rawFactHash || head.rawFactHash !== account.rawFactHash || head.revision !== account.revision
    || !Number.isSafeInteger(head.rawFactCount) || head.rawFactCount !== account.rawFactCount) return false;
  const published = projectionFromCloudAccount(account);
  if (!published) return false;
  // effectiveWebView 已校验发布基底和未上传增量。只比较基底，增量仍归本机。
  if (covered && (!covered.complete || covered.rawFactHash !== head.rawFactHash
    || covered.baseRevision !== head.revision)) return false;
  if (correctionSignature(covered?.changes || [], true) !== correctionSignature(account.accountingCorrections || [], false))
    return false;
  const buckets = covered?.buckets || day.byQuotaBucket;
  if (published.onlineSeconds !== (covered?.totalSeconds ?? day.onlineSeconds)) return false;
  const keys = new Set([...Object.keys(buckets), ...Object.keys(published.byQuotaBucket)]);
  return [...keys].every(key => (buckets[key] ?? 0) === (published.byQuotaBucket[key] ?? 0));
}

function mergeProjection(target, source) {
  target.onlineSeconds += seconds(source?.onlineSeconds);
  for (const [bucket, value] of Object.entries(source?.byQuotaBucket || {})) add(target.byQuotaBucket, bucket, value);
  for (const [domain, value] of Object.entries(source?.byDomain || {})) add(target.byDomain, domain, value);
}

function normalizedList(value) {
  return [...new Set((Array.isArray(value) ? value : []).filter((item) => typeof item === 'string' && item))].sort();
}

export function buildQuotaReadModelV2({
  date,
  weekStart,
  weekEnd,
  deviceId,
  localProjection,
  cloudSnapshot,
  publishedHeads = {},
  coveredDays = [],
  pending = {},
  now = Date.now(),
} = {}) {
  const local = localProjection || { today: emptyProjection(), weekRestSeconds: 0, days: [], complete: false };
  const cloudPeriodMatches = cloudSnapshot?.period?.weekStart === weekStart && cloudSnapshot?.period?.weekEnd === weekEnd;
  const otherToday = emptyProjection();
  let otherWeekRestSeconds = 0;
  const otherDeviceIds = new Set();
  const projectionMissingDevices = new Set();
  const affected = new Set((local.correctionIssues || []).map(issue => issue.date || date));

  const localPending = new Set(affected);
  if (cloudPeriodMatches) {
    // 有原段、无设备日发布时没有账户行。独立的缺日清单由同一快照摘要覆盖。
    const missingDays = cloudSnapshot.completeness?.effectiveMissingDays;
    for (const row of Array.isArray(missingDays) ? missingDays : []) {
      if (row?.deviceId && row.date >= weekStart && row.date <= weekEnd) {
        affected.add(row.date);
        if (row.deviceId === deviceId) localPending.add(row.date);
      }
    }
    for (const account of cloudSnapshot.deviceAccounts || []) {
      if (!account?.deviceId) continue;
      const remoteRevision = cloudSnapshot.completeness?.effectiveRevision;
      // 本机行只核对发布依据，不再计入用量。档案先到时，仅放过证实未受影响的日期。
      if (account.deviceId === deviceId) {
        if (account.effectiveReasonCodes?.length || (remoteRevision > (local.effectiveRevision ?? 0)
          && !unchangedPublishedDay(account, local.days?.find(day => day.date === account.date),
            publishedHeads[account.date], coveredDays.find(day => day.date === account.date)))) {
          localPending.add(account.date || date);
          affected.add(account.date || date);
        }
        continue;
      }
      const mixed = remoteRevision !== local.effectiveRevision && (remoteRevision > 0 || local.effectiveRevision > 0);
      if (mixed || account.effectiveReasonCodes?.length) affected.add(account.date || date);
      const projection = projectionFromCloudAccount(account);
      if (!projection) {
        projectionMissingDevices.add(account.deviceId);
        continue;
      }
      otherDeviceIds.add(account.deviceId);
      if (account.date === date) mergeProjection(otherToday, projection);
      otherWeekRestSeconds += seconds(projection.byQuotaBucket.rest);
    }
  }

  const usage = {
    totalSeconds: seconds(local.today?.onlineSeconds) + seconds(otherToday.onlineSeconds),
    studySeconds: seconds(local.today?.byQuotaBucket?.study) + seconds(otherToday.byQuotaBucket.study),
    compositeSeconds: seconds(local.today?.byQuotaBucket?.composite) + seconds(otherToday.byQuotaBucket.composite),
    restSeconds: seconds(local.today?.byQuotaBucket?.rest) + seconds(otherToday.byQuotaBucket.rest),
    weekRestSeconds: seconds(local.weekRestSeconds) + otherWeekRestSeconds,
    domainSeconds: { ...(local.today?.byDomain || {}) },
  };
  for (const [domain, value] of Object.entries(otherToday.byDomain)) add(usage.domainSeconds, domain, value);
  usage.undeterminedSeconds = usage.compositeSeconds;
  usage.totalMinutes = Math.floor(usage.totalSeconds / 60);
  usage.studyMinutes = Math.floor(usage.studySeconds / 60);
  usage.compositeMinutes = Math.floor(usage.compositeSeconds / 60);
  usage.undeterminedMinutes = usage.compositeMinutes;
  usage.restMinutes = Math.floor(usage.restSeconds / 60);
  usage.weekRestMinutes = Math.floor(usage.weekRestSeconds / 60);

  // 未决日期保留已知用量供展示和排查，不能用原桶触发该日或所属周的动作。
  const dayPending = affected.has(date);
  if (affected.size) {
    usage.effectiveDayIncomplete = dayPending;
    usage.weekRestIncomplete = true;
    usage.weekRestSeconds = usage.weekRestMinutes = null;
  }
  const cloudCompleteness = cloudPeriodMatches ? (cloudSnapshot.completeness || {}) : {};
  const missingDevices = normalizedList(cloudCompleteness.missingDevices);
  const incompatibleDevices = normalizedList(cloudCompleteness.incompatibleDevices);
  const staleDevices = normalizedList(cloudCompleteness.staleDevices);
  const incompleteDevices = normalizedList([
    ...(cloudCompleteness.incompleteDevices || []),
    ...projectionMissingDevices,
  ]);
  const otherDevicesUnknown = !cloudPeriodMatches || cloudCompleteness.inventoryAvailable !== true || missingDevices.length > 0 ||
    incompatibleDevices.length > 0 || incompleteDevices.length > 0;

  return {
    ok: !dayPending,
    ...(dayPending ? { accountingUnavailable: true, error: 'effective_usage_unconfirmed' } : {}),
    schemaVersion: 2,
    accountingVersion: 2,
    date,
    weekStart,
    weekEnd,
    computedAt: now,
    source: cloudPeriodMatches ? 'local_plus_cloud_other_devices' : 'local_only',
    usage,
    local: {
      today: localPending.has(date) ? { ...local.today, complete: false, effectivePending: true } : local.today,
      weekRestSeconds: seconds(local.weekRestSeconds),
      complete: local.complete === true && !localPending.size,
    },
    otherDevices: {
      deviceIds: [...otherDeviceIds].sort(),
      today: otherToday,
      weekRestSeconds: otherWeekRestSeconds,
      snapshotId: cloudPeriodMatches ? cloudSnapshot.snapshotId : null,
      asOf: cloudPeriodMatches ? cloudSnapshot.asOf : null,
    },
    pending: {
      segmentCount: seconds(pending.segmentCount),
      activeSeconds: seconds(pending.activeSeconds),
    },
    completeness: {
      // Execution uses confirmed amounts; cloud coverage is diagnostic only.
      complete: local.complete === true && !affected.size,
      localComplete: local.complete === true && !localPending.size,
      cloudSnapshotAvailable: cloudPeriodMatches,
      deviceInventoryAvailable: cloudCompleteness.inventoryAvailable === true,
      cloudCoverageComplete: cloudPeriodMatches && cloudCompleteness.complete === true && !otherDevicesUnknown,
      otherDevicesUnknown,
      expectedDevices: normalizedList(cloudCompleteness.expectedDevices),
      missingDevices,
      incompatibleDevices,
      staleDevices,
      incompleteDevices,
    },
  };
}

const BINDING_KEYS = ['cloud_device_id', 'cloud_profile_id', 'cloud_device_token'];
const beijingDate = time => new Date(time + 28_800_000).toISOString().slice(0, 10);
const sumWeek = days => days.reduce((sum, day) => sum + day.bucketsSeconds.rest, 0);

export function pendingCloudQuotaUsage(data, period, throughDate, profile) {
  const dirty = new Set(data?.[SEGMENT_OUTBOX_KEY]?.dirtySegmentIds || []);
  const covered = Object.fromEntries((profile?.deviceAccounts || [])
    .filter(row => row.deviceId === data.cloud_device_id).map(row => [row.date, row]));
  const localHead = data.device_account_v2_state?.byDate || {};
  const segments = data?.[SEGMENTS_KEY] || {};
  let segmentCount = 0, activeSeconds = 0;
  const pendingDates = new Set();
  let publicationPending = false;
  for (const [date,head] of Object.entries(localHead)) {
    if (date < period.weekStart || date > throughDate || !head?.rawFactHash) continue;
    const row = covered[date];
    if (!row || row.rawFactHash !== head.rawFactHash || row.revision !== head.revision
      || !row.complete || row.lossCount !== 0 || row.effectiveReasonCodes?.length) pendingDates.add(date);
  }
  const seen = new Set();
  for (const segment of Object.values(segments)) {
    if (segment.channel !== 'active' || segment.date < period.weekStart || segment.date > throughDate
      || segment.profileId !== data.cloud_profile_id || segment.deviceId !== data.cloud_device_id
      || seen.has(segment.id)) continue;
    seen.add(segment.id);
    const row = covered[segment.date];
    const cutoff = row?.complete === true && row?.lossCount === 0 && !row.effectiveReasonCodes?.length
      ? row.generatedAt : null;
    // 迟到的旧段也可能仍在队列中。只有时间界线不能证明它已发布。
    const queued = dirty.has(segment.id);
    const later = Number.isSafeInteger(cutoff) && (segment.endMs > cutoff || segment.createdAt > cutoff);
    if (queued || later || profile && !row) {
      segmentCount++;
      activeSeconds += seconds(segment.durationSeconds);
    } else if (pendingDates.has(segment.date) || !row && !localHead[segment.date]?.publishedAt) {
      // 已接收但与当前发布头对不上的部分，不能从全日原段推算出准确差额。
      publicationPending = true;
    }
  }
  const binding = data.ledger_binding_scope_v1;
  if (pendingDates.size && binding?.profileId === data.cloud_profile_id && binding.deviceId === data.cloud_device_id)
    publicationPending = true;
  return { segmentCount, activeSeconds, publicationPending };
}

export function projectConfirmedWebQuota({ date, period, profile, web, pending, now }) {
  const rows = profile?.deviceAccounts || [];
  const meta = profile?.completeness || {};
  const profileMatches = profile?.period?.weekStart === period.weekStart && profile?.period?.weekEnd === period.weekEnd
    && profile.expiresAt > now && meta.inventoryAvailable === true;
  const missing = ['missingDevices', 'incompatibleDevices', 'staleDevices', 'incompleteDevices'];
  const coverage = profileMatches && missing.filter(key => key !== 'incompleteDevices').every(key => !(meta[key]?.length))
    && (meta.incompleteDevices || []).every(id => rows.some(row => row.deviceId === id && !row.complete)
      || (meta.effectiveMissingDays || []).some(row => row.deviceId === id));
  const affected = meta.effectiveMissingDays || [];
  const projectionFor = day => {
    if (!coverage || !day?.complete || affected.some(row => row.date === day.date)) return null;
    const projection = emptyProjection(), seen = new Set();
    for (const row of rows) {
      if (row.date !== day.date) continue;
      if (seen.has(row.deviceId) || row.complete !== true || row.lossCount !== 0 || row.effectiveReasonCodes?.length
        || (row.effectiveRevision !== undefined && row.effectiveRevision !== meta.effectiveRevision)) return null;
      const account = projectionFromCloudAccount(row);
      if (!account) return null;
      seen.add(row.deviceId);
      mergeProjection(projection, account);
    }
    return ['study','composite','rest'].every(key => (projection.byQuotaBucket[key] || 0) === day.bucketsSeconds[key])
      ? projection : null;
  };
  const confirmed = web?.days.map(projectionFor) || [];
  const todayWeb = web?.days.at(-1), today = confirmed.at(-1);
  const dayOk = todayWeb?.date === date && !!today;
  const weekOk = dayOk && confirmed.every(Boolean);
  const usage = dayOk ? {
    totalSeconds: today.onlineSeconds, totalMinutes: Math.floor(today.onlineSeconds / 60), domainSeconds: today.byDomain,
    studySeconds: todayWeb.bucketsSeconds.study, studyMinutes: Math.floor(todayWeb.bucketsSeconds.study / 60),
    compositeSeconds: todayWeb.bucketsSeconds.composite, compositeMinutes: Math.floor(todayWeb.bucketsSeconds.composite / 60),
    undeterminedSeconds: todayWeb.bucketsSeconds.composite, undeterminedMinutes: Math.floor(todayWeb.bucketsSeconds.composite / 60),
    restSeconds: todayWeb.bucketsSeconds.rest, restMinutes: Math.floor(todayWeb.bucketsSeconds.rest / 60),
  } : {};
  return { schemaVersion: 2, accountingVersion: 2, date, ...period, computedAt: now, source: 'cloud_confirmed',
    ok: dayOk === true, accountingUnavailable: dayOk !== true, pending,
    usage: { ...usage, effectiveDayIncomplete: dayOk !== true, weekRestIncomplete: !weekOk,
      weekRestSeconds: weekOk ? sumWeek(web.days) : null, weekRestMinutes: weekOk ? Math.floor(sumWeek(web.days) / 60) : null },
    completeness: { complete: dayOk === true && weekOk, cloudSnapshotAvailable: profileMatches === true,
      cloudCoverageComplete: coverage === true, otherDevicesUnknown: !coverage } };
}

export async function readQuotaReadModelV2({ date = null, now = Date.now(), storage = chrome.storage.local,
  readScope = readSharedAccessPolicyCloudScope, readProfile = readCloudQuotaProfileAccount,
  readSource = readCloudSourceStatistics, clock = Date.now } = {}) {
  const dateKey = date || beijingDate(now);
  const period = getBeijingWeekPeriod(dateKey);
  let pending = null;
  const unavailable = () => projectConfirmedWebQuota({ date: dateKey, period, pending, now });
  try {
    const [data, cloud] = await Promise.all([storage.get(BINDING_KEYS), readScope()]);
    const scope = { apiBase: cloud?.apiBase, deviceId: data.cloud_device_id, childId: data.cloud_profile_id,
      deviceToken: data.cloud_device_token };
    if (cloud?.ok !== true || beijingDate(now) !== dateKey
      || !Object.values(scope).every(value => typeof value === 'string' && value)) return unavailable();
    const [profile, response] = await Promise.all([
      Promise.resolve().then(() => readProfile(scope, period.weekStart)).catch(() => null),
      Promise.resolve().then(() => readSource(scope, { schemaVersion: 2, source: 'web', scope: 'all',
        fromDate: period.weekStart, toDate: dateKey })).catch(() => null),
    ]);
    // 本机只提供待同步提示。在网络请求完成后再读，避免清掉请求期间新到的待上传段。
    const [binding, latest] = await Promise.all([storage.get([...BINDING_KEYS, SEGMENTS_KEY, SEGMENT_OUTBOX_KEY,
      'device_account_v2_state', 'ledger_binding_scope_v1']), readScope()]);
    const checkedAt = clock();
    if (!latest?.ok || latest.apiBase !== scope.apiBase || BINDING_KEYS.some(key => data[key] !== binding[key])
      || beijingDate(checkedAt) !== dateKey) return unavailable();
    const ledger = binding.ledger_binding_scope_v1;
    const scoped = !ledger || ledger.apiBase === scope.apiBase && ledger.profileId === scope.childId && ledger.deviceId === scope.deviceId;
    const current = profile?.period?.weekStart === period.weekStart && profile?.period?.weekEnd === period.weekEnd
      && profile.expiresAt > checkedAt && profile.completeness?.inventoryAvailable === true;
    if (scoped) pending = pendingCloudQuotaUsage(binding, period, dateKey, current ? profile : null);
    let web = null;
    if (response?.ok) {
      const candidate = validateQuotaBucketsSnapshot(response.snapshot, { source: 'web', childId: scope.childId,
        fromDate: period.weekStart, toDate: dateKey });
      if (candidate.readAtMs <= checkedAt + 300_000 && checkedAt - candidate.readAtMs <= 120_000) web = candidate;
    }
    return projectConfirmedWebQuota({ date: dateKey, period, profile, web, pending, now: checkedAt });
  } catch (_) {
    return unavailable();
  }
}
