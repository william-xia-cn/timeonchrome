import { PROFILE_ACCOUNT_V2_SHADOW_CACHE_KEY, isProfileAccountShadowScopeCurrent } from '../core/profile-account-shadow-v2.js';
import * as sourceStatisticsContract from '../core/shared-contracts/1.58.0/source-statistics.js';
import { readSharedAccessPolicyContext } from './shared-access-policy-reader.js';
import { readCloudSourceStatistics } from './cloud-sync.js';
import { readApplicationStatisticsSourceProof } from './shared-web-reusable-binding.js';
import { runStorageMutation } from './storage-budget.js';

export const SOURCE_STATISTICS_SHADOW_KEY = 'source_statistics_shadow_v1';
export const SOURCE_STATISTICS_SHADOW_CACHE_KEY = 'source_statistics_shadow_cache_v1';
export const SOURCE_STATISTICS_SHADOW_ALARM = 'source_statistics_shadow_refresh';
const REFRESH_INTERVAL_MINUTES = 5;
const CACHE_MAX_AGE_MS = 8 * 86_400_000;
const OFFSET_MS = 28_800_000;
const dayAt = time => new Date(time + OFFSET_MS).toISOString().slice(0, 10);
const expected = (source, childId, range) => ({ source, childId, fromDate: range.fromDate, toDate: range.toDate });
const validSnapshot = (value, scope, now) => {
  try {
    sourceStatisticsContract.validateQuotaBucketsSnapshot(value, scope);
    return value.readAtMs <= now + 300_000 && now - value.readAtMs <= CACHE_MAX_AGE_MS;
  } catch (_) { return false; }
};
function validApplicationSources(value, context, range, now) {
  try {
    sourceStatisticsContract.validateQuotaBucketsSources(value, { childId: context.childId, ...range });
    return [value.local, value.other].every(snapshot => snapshot === null
      || validSnapshot(snapshot, expected('application', context.childId, range), now)) ? value : null;
  } catch (_) { return null; }
}
export function sourceStatisticsWeekRange(now = Date.now()) {
  const today = dayAt(now), midnight = Date.parse(`${today}T00:00:00+08:00`);
  const mondayOffset = (new Date(midnight + OFFSET_MS).getUTCDay() + 6) % 7;
  const fromDate = dayAt(midnight - mondayOffset * 86_400_000);
  return { fromDate, toDate: today, dates: sourceStatisticsContract.sourceStatisticsDates(fromDate, today) };
}

export async function buildWebQuotaBucketsSnapshot({ childId, fromDate, toDate, quotaModels, readAtMs = Date.now() }) {
  const dates = sourceStatisticsContract.sourceStatisticsDates(fromDate, toDate);
  if (!Array.isArray(quotaModels) || quotaModels.length !== dates.length) throw Error('source_statistics_web_unavailable');
  const versions = new Set(quotaModels.map(model => model?.effectiveRevision));
  const snapshots = new Set(quotaModels.map(model => model?.otherDevices?.snapshotId));
  const mixed = snapshots.size > 1 || versions.size > 1 && quotaModels.some(model => model?.effectiveRevision > 0);
  const days = dates.map((date, index) => {
    const model = quotaModels[index], usage = model?.usage;
    const pending = mixed || usage?.effectiveDayIncomplete === true;
    if ((!model?.ok && !pending) || model?.date !== date || !usage) throw Error('source_statistics_web_unavailable');
    const bucketsSeconds = { study: usage.studySeconds, composite: usage.compositeSeconds, rest: usage.restSeconds };
    if (!Object.values(bucketsSeconds).every(value => Number.isSafeInteger(value) && value >= 0)) {
      throw Error('source_statistics_web_unavailable');
    }
    const complete = !pending && (usage.weekRestIncomplete
      ? model.local?.today?.complete !== false : model.completeness?.complete === true);
    return { date, bucketsSeconds, settledThroughMs: null, complete,
      reasonCodes: pending ? ['EFFECTIVE_USAGE_INCOMPLETE'] : complete ? [] : ['WEB_QUOTA_READ_INCOMPLETE'] };
  });
  const snapshot = { schemaVersion: 2, durationUnit: 'seconds', source: 'web', childId,
    fromDate, toDate, readAtMs, days };
  sourceStatisticsContract.validateQuotaBucketsSnapshot(snapshot, { source: 'web', childId, fromDate, toDate });
  return snapshot;
}

export function buildWebSourceBreakdown({ fromDate, toDate, quotaModels, context, profileAccountCache, readAtMs = Date.now() }) {
  const dates = sourceStatisticsContract.sourceStatisticsDates(fromDate, toDate);
  const weekEnd = dayAt(Date.parse(`${fromDate}T00:00:00+08:00`) + 6 * 86_400_000);
  const amount = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const buckets = (projection, complete) => projection?.byQuotaBucket && Object.fromEntries(
    ['study', 'composite', 'rest'].map(key => [key,
      Object.hasOwn(projection.byQuotaBucket, key) ? amount(projection.byQuotaBucket[key]) : complete === true ? 0 : null]));
  const cache = profileAccountCache, snapshot = cache?.current;
  const scoped = isProfileAccountShadowScopeCurrent(cache, context, fromDate, weekEnd, readAtMs, { allowExpired: true });
  const inventory = scoped ? snapshot.completeness : null;
  const listNames = ['expectedDevices', 'missingDevices', 'incompatibleDevices', 'staleDevices', 'incompleteDevices'];
  const inventoryKnown = inventory?.inventoryAvailable === true && listNames.every(key => Array.isArray(inventory[key])
    && inventory[key].every(id => typeof id === 'string' && id.length > 0)
    && new Set(inventory[key]).size === inventory[key].length);
  const accounts = scoped ? snapshot.deviceAccounts.filter(row => row?.deviceId && row.deviceId !== context.deviceId) : [];
  const missing = Array.isArray(inventory?.effectiveMissingDays)
    ? inventory.effectiveMissingDays.filter(row => row?.deviceId && row.date >= fromDate && row.date <= toDate) : [];
  const peerMissing = missing.filter(row => row.deviceId !== context.deviceId);
  const otherIds = new Set([...peerMissing.map(row => row.deviceId), ...accounts.map(row => row.deviceId), ...(inventoryKnown
    ? inventory.expectedDevices.filter(id => id !== context.deviceId) : [])]);
  const modelsMatchSnapshot = Array.isArray(quotaModels) && quotaModels.length === dates.length && quotaModels.every((model, index) =>
    model?.ok === true && model.date === dates[index] && model.weekStart === fromDate && model.weekEnd === weekEnd
    && model.otherDevices?.snapshotId === snapshot?.snapshotId);
  const none = inventoryKnown && modelsMatchSnapshot && otherIds.size === 0 && listNames.slice(1)
    .every(key => inventory[key].every(id => id === context.deviceId));
  const localDays = [], otherDays = [];
  let knownOther = false;
  for (const [index, date] of dates.entries()) {
    const model = quotaModels?.[index]?.date === date ? quotaModels[index] : null;
    const local = model?.local?.today;
    const localPending = local?.effectivePending === true || missing.some(row => row.deviceId === context.deviceId && row.date === date);
    const localComplete = localPending ? false : typeof local?.complete === 'boolean' ? local.complete : null;
    const localBuckets = buckets(local, localComplete);
    localDays.push({ date, bucketsSeconds: localBuckets || null, complete: localComplete,
      settledThroughMs: null, readAtMs, reasonCodes: localPending ? ['EFFECTIVE_USAGE_INCOMPLETE'] : localComplete === false ? ['WEB_LOCAL_DAY_INCOMPLETE'] : [] });
    const dayAccounts = accounts.filter(row => row.date === date && row.quotaProjection);
    const otherReadable = scoped && (model?.ok === true || model?.usage?.effectiveDayIncomplete) && model.weekStart === fromDate && model.weekEnd === weekEnd
      && model.otherDevices?.snapshotId === snapshot.snapshotId;
    // Consume the published result. Missing devices/increments are cloud diagnostics.
    const noBase = peerMissing.some(row => row.date === date);
    const otherPending = noBase || accounts.some(row => row.date === date && (row.effectiveReasonCodes?.length
      || inventory?.effectiveRevision !== model?.effectiveRevision && (inventory?.effectiveRevision > 0 || model?.effectiveRevision > 0)));
    const otherComplete = otherReadable && !otherPending && dayAccounts.every(row => row.complete === true);
    const otherBuckets = otherReadable && (!noBase || dayAccounts.length)
      ? buckets(model.otherDevices.today, !noBase) || null : null;
    knownOther ||= !!otherBuckets;
    otherDays.push({ date, bucketsSeconds: otherBuckets, complete: otherReadable ? otherComplete : null,
      settledThroughMs: null, readAtMs, reasonCodes: otherPending ? ['EFFECTIVE_USAGE_INCOMPLETE'] : otherReadable && !otherComplete ? ['SOURCE_UNAVAILABLE'] : [] });
  }
  return { snapshotId: scoped ? snapshot.snapshotId : null, local: { fromDate, toDate, readAtMs, days: localDays },
    other: none ? null : { fromDate, toDate, readAtMs, days: otherDays },
    otherState: none ? 'none' : knownOther ? 'available' : 'unknown' };
}

const status = selected => ({ origin: selected.origin, missing: !selected.snapshot,
  complete: !!selected.snapshot && selected.snapshot.days.every(day => day.complete),
  readAtMs: selected.snapshot?.readAtMs ?? null, days: selected.snapshot?.days ?? [] });

export function createSourceStatisticsShadow({ readContext = readSharedAccessPolicyContext,
  readSourceProof = readApplicationStatisticsSourceProof, cloudRead = readCloudSourceStatistics,
  write = (items, guard) => runStorageMutation(async store => {
    if (await guard()) await store.set(items, { allowMaintenance: false });
  }, { priority: 'derived', source: 'source_statistics_shadow' }),
  isEnabled = () => false, now = Date.now } = {}) {
  let active = true, generation = 0, busy = false, controller = null, lastRunAt = 0;
  async function cloudContext() {
    const context = await readContext();
    if (!context?.deviceToken || !context.apiBase || !context.childId || !context.scopeHash) {
      throw Error('source_statistics_identity_unavailable');
    }
    return context;
  }
  async function readCloud(context, range, source, signal, sourceProof = null) {
    const details = sourceProof !== null;
    const unavailable = (stage, diagnostic) => ({ snapshot: null, origin: 'unavailable',
      errorCode: 'source_statistics_' + source + '_unavailable',
      diagnostic: { ...(diagnostic || { source, details, hasProof: !!sourceProof }), stage } });
    if (signal.aborted) return unavailable('cancelled');
    const response = await Promise.resolve().then(() => cloudRead({ deviceToken: context.deviceToken,
      apiBase: context.apiBase, childId: context.childId, signal }, { schemaVersion: 2, source,
      fromDate: range.fromDate, toDate: range.toDate, scope: 'all',
      ...(details && source === 'application' ? { includeSources: true, ...(sourceProof ? { sourceProof } : {}) } : {}) })).catch(() => null);
    const diagnostic = response?.diagnostic;
    if (signal.aborted) return unavailable('cancelled', diagnostic);
    if (!response?.ok) return unavailable(diagnostic?.stage || 'transport', diagnostic);
    if (!response.snapshot || !Number.isSafeInteger(response.snapshot.readAtMs)) return unavailable('format', diagnostic);
    const at = now();
    if (response.snapshot.readAtMs > at + 300_000 || at - response.snapshot.readAtMs > 120_000) {
      return unavailable('stale', diagnostic);
    }
    if (!validSnapshot(response.snapshot, expected(source, context.childId, range), at)) return unavailable('format', diagnostic);
    const applicationSources = validApplicationSources(response.applicationSources, context, range, at);
    return { snapshot: response.snapshot, origin: 'cloud', errorCode: null, applicationSources,
      diagnostic: { ...(diagnostic || { source, details, hasProof: !!sourceProof }), stage: details && !applicationSources
        ? response.applicationSources != null || diagnostic?.stage === 'details_invalid' ? 'details_invalid' : 'details_missing'
        : 'accepted' } };
  }
  function readBoth(context, range, signal) {
    return Promise.all([readCloud(context, range, 'web', signal), readCloud(context, range, 'application', signal)]);
  }
  async function writeBestEffort(values, guard) {
    try { await write(values, guard); } catch (_) {}
  }
  const sameFacts = (first, second) => !!first && !!second && first.days.every((day, index) => {
    const other = second.days[index];
    return day.date === other.date && day.complete === other.complete && day.settledThroughMs === other.settledThroughMs
      && ['study', 'composite', 'rest'].every(bucket => day.bucketsSeconds[bucket] === other.bucketsSeconds[bucket])
      && day.reasonCodes.length === other.reasonCodes.length && day.reasonCodes.every(code => other.reasonCodes.includes(code));
  });
  async function current(epoch, signal, context, range) {
    const latest = await cloudContext().catch(() => null);
    return epoch === generation && !signal.aborted && isEnabled() && range.toDate === dayAt(now())
      && latest?.childId === context.childId && latest.scopeHash === context.scopeHash && latest.apiBase === context.apiBase;
  }
  async function refresh({ force = false } = {}) {
    if (!active || !isEnabled() || busy || !force && now() - lastRunAt < REFRESH_INTERVAL_MINUTES * 60_000) {
      return { ok: false, skipped: true };
    }
    busy = true; lastRunAt = now();
    const epoch = ++generation;
    controller?.abort(); controller = new AbortController();
    const signal = controller.signal;
    try {
      const range = sourceStatisticsWeekRange(now()), context = await cloudContext();
      const [web, application] = await readBoth(context, range, signal);
      const isCurrent = () => current(epoch, signal, context, range);
      if (!await isCurrent() || epoch !== generation || signal.aborted) {
        return { ok: false, errorCode: 'source_statistics_context_changed' };
      }
      const report = { schemaVersion: 2, scopeHash: context.scopeHash,
        status: web.snapshot && application.snapshot ? 'available' : 'incomplete',
        fromDate: range.fromDate, toDate: range.toDate, readAtMs: now(),
        cloudAttempts: [web.diagnostic, application.diagnostic], source: { web: status(web), application: status(application) },
        webErrorCode: web.errorCode, applicationErrorCode: application.errorCode };
      const cache = { schemaVersion: 2, childId: context.childId,
        scopeHash: context.scopeHash, fromDate: range.fromDate, toDate: range.toDate,
        web: web.snapshot, application: application.snapshot, applicationSources: null,
        webOrigin: web.origin, applicationOrigin: application.origin };
      await writeBestEffort({ [SOURCE_STATISTICS_SHADOW_CACHE_KEY]: cache, [SOURCE_STATISTICS_SHADOW_KEY]: report }, isCurrent);
      if (!application.snapshot) return { ok: true, report };
      const sourceProof = await Promise.resolve().then(() => readSourceProof(context)).catch(() => null);
      if (!await isCurrent() || epoch !== generation || signal.aborted) {
        return { ok: false, errorCode: 'source_statistics_context_changed' };
      }
      if (!sourceProof) return { ok: true, report };
      const details = await readCloud(context, range, 'application', signal, sourceProof);
      const currentProof = details.applicationSources && !signal.aborted
        ? await Promise.resolve().then(() => readSourceProof(context)).catch(() => null) : null;
      if (!await isCurrent() || epoch !== generation || signal.aborted) {
        return { ok: false, errorCode: 'source_statistics_context_changed' };
      }
      const proofCurrent = !!currentProof && currentProof.signature === sourceProof.signature;
      const matches = sameFacts(application.snapshot, details.snapshot);
      const detailStage = details.applicationSources
        ? !proofCurrent ? 'details_revoked' : !matches ? 'details_unpaired' : details.diagnostic.stage
        : details.diagnostic.stage;
      const finalReport = { ...report, readAtMs: now(), cloudAttempts: [...report.cloudAttempts,
        { ...details.diagnostic, stage: detailStage }] };
      await writeBestEffort({ [SOURCE_STATISTICS_SHADOW_CACHE_KEY]: { ...cache,
        applicationSources: proofCurrent && matches ? details.applicationSources : null },
      [SOURCE_STATISTICS_SHADOW_KEY]: finalReport }, isCurrent);
      return { ok: true, report: finalReport };
    } catch (_) { return { ok: false, errorCode: 'source_statistics_unavailable' }; }
    finally { if (epoch === generation) { busy = false; controller = null; } }
  }
  function invalidate() {
    generation++; controller?.abort(); controller = null; busy = false; lastRunAt = 0;
  }
  async function readSources(date) {
    if (!active || !isEnabled()) return { ok: false, errorCode: 'source_statistics_disabled' };
    const epoch = generation;
    try {
      const range = sourceStatisticsWeekRange(now());
      if (date !== range.toDate) return { ok: false, errorCode: 'source_statistics_period_changed' };
      const context = await cloudContext();
      const request = new AbortController();
      const [web, application] = await readBoth(context, range, request.signal);
      const latest = await cloudContext();
      if (epoch !== generation || latest.scopeHash !== context.scopeHash || latest.childId !== context.childId
        || latest.apiBase !== context.apiBase || date !== dayAt(now()) || !isEnabled()) {
        return { ok: false, errorCode: 'source_statistics_context_changed' };
      }
      return { ok: true, childId: context.childId, scopeHash: context.scopeHash,
        cloudOnly: true, sourceStatistics: { web: web.snapshot, application: application.snapshot },
        missingSources: [!web.snapshot ? 'web' : null, !application.snapshot ? 'application' : null].filter(Boolean) };
    } catch (_) { return { ok: false, errorCode: 'source_statistics_unavailable' }; }
  }
  return { refresh, readSources, invalidate, configure(value) { active = value === true; invalidate(); },
    inspect: () => ({ active, busy }) };
}

let shadow = null;
export function initSourceStatisticsShadow({ isEnabled = () => false } = {}) {
  if (shadow) return shadow;
  shadow = createSourceStatisticsShadow({ isEnabled });
  chrome.alarms.create(SOURCE_STATISTICS_SHADOW_ALARM, { periodInMinutes: REFRESH_INTERVAL_MINUTES });
  const run = () => { void shadow.refresh().catch(() => {}); };
  chrome.runtime.onStartup.addListener(run);
  chrome.runtime.onInstalled.addListener(run);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    const profile = changes[PROFILE_ACCOUNT_V2_SHADOW_CACHE_KEY];
    const missingChanged = JSON.stringify(profile?.oldValue?.current?.completeness?.effectiveMissingDays)
      !== JSON.stringify(profile?.newValue?.current?.completeness?.effectiveMissingDays);
    const revisionChanged = profile?.oldValue?.current?.completeness?.effectiveRevision
      !== profile?.newValue?.current?.completeness?.effectiveRevision;
    if (!revisionChanged && !missingChanged && !['cloud_profile_id', 'cloud_device_id', 'cloud_device_token', 'effective_web_usage_v1']
      .some(key => Object.hasOwn(changes, key))) return;
    shadow.invalidate(); run();
  });
  chrome.alarms.onAlarm.addListener(alarm => { if (alarm?.name === SOURCE_STATISTICS_SHADOW_ALARM) run(); });
  run(); return shadow;
}
export function refreshSourceStatisticsShadow(options) {
  return shadow?.refresh(options) || Promise.resolve({ ok: false, skipped: true });
}
export function readCurrentSourceStatistics(date) {
  return shadow?.readSources(date) || Promise.resolve({ ok: false, errorCode: 'source_statistics_disabled' });
}
