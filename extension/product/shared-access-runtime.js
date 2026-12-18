import { readSharedAccessPolicyV2Lkg, readSharedAccessPolicyContext } from '../infra/shared-access-policy-reader.js';
import { readCurrentSourceStatistics } from '../infra/source-statistics-shadow.js';
import { browserExecutionFence } from '../infra/shared-browser-execution-fence.js';
import { canonicalSharedAccessPolicyV2, createSharedAccessPolicyIdentityV2 } from '../core/shared-contracts/1.58.0/shared-access.js';
import { sourceStatisticsDates } from '../core/shared-contracts/1.58.0/source-statistics.js';
import * as sourceStatisticsContract from '../core/shared-contracts/1.58.0/source-statistics.js';

const effectiveUsagePending = row => row.reasonCodes.includes('EFFECTIVE_USAGE_INCOMPLETE')
  || row.reasonCodes.includes('APPLICATION_EFFECTIVE_USAGE_UNCONFIRMED');
const failure = errorCode => ({ ok: false, errorCode, executionEnabled: false });
export function createIndependentSharedAccessRuntime({ enabled = false, readPolicy = readSharedAccessPolicyV2Lkg,
  readSources = readCurrentSourceStatistics, readScope = readSharedAccessPolicyContext,
  readConfigContext = async () => {
    const data = await chrome.storage.local.get(['cloud_profile_config_version', 'guardian_config']);
    return { version: data.cloud_profile_config_version, config: data.guardian_config };
  }, fence = browserExecutionFence } = {}) {
  const reject = code => { fence.invalidate(); return failure(code); };
  return { schemaVersion: 2, enabled: () => enabled, async read(date, expectedScope) {
    if (!enabled) return failure('shared_access_execution_disabled');
    try {
      const scope = await readScope(), local = await readConfigContext(), result = await readPolicy();
      if (expectedScope && ['apiBase','deviceToken','deviceId','childId'].some(key => scope?.[key] !== expectedScope[key]))
        return reject('shared_access_source_scope_changed');
      const policy = result?.policy;
      if (!result?.ok || policy?.schemaVersion !== 2 || policy.stage !== 'shared'
        || !Number.isSafeInteger(local?.version) || local.version < 0
        || policy.revision !== `profile-config:${local.version}` || !local.config) return reject('shared_access_policy_version_unavailable');
      const policyIdentity = await createSharedAccessPolicyIdentityV2(policy);
      const sources = await readSources(date);
      if (sources?.ok && (sources.childId !== scope.childId || sources.scopeHash !== scope.scopeHash)) {
        return reject('shared_access_source_scope_changed');
      }
      const [latestScope, latestConfig, latestPolicy] = await Promise.all([readScope(), readConfigContext(), readPolicy()]);
      if (latestScope?.scopeHash !== scope.scopeHash || latestConfig?.version !== local.version
        || JSON.stringify(latestConfig?.config) !== JSON.stringify(local.config)
        || !latestPolicy?.ok || canonicalSharedAccessPolicyV2(latestPolicy.policy) !== canonicalSharedAccessPolicyV2(policy)) {
        return reject('shared_access_context_changed');
      }
      const bytes = new TextEncoder().encode(JSON.stringify([policyIdentity, sources?.sourceStatistics ?? null],
        (key, value) => ['readAtMs', 'settledThroughMs'].includes(key) ? undefined : value));
      const executionRevision = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
        .map(value => value.toString(16).padStart(2, '0')).join('');
      const pendingDays = Object.values(sources?.sourceStatistics || {}).flatMap(source =>
        source?.days?.filter(effectiveUsagePending) || []);
      const eitherSourceMissing = !sources?.ok || sources.cloudOnly && ['web', 'application'].some(key => !sources.sourceStatistics?.[key]);
      const unconfirmedDays = sources?.cloudOnly
        ? Object.values(sources.sourceStatistics || {}).flatMap(source => source?.days?.filter(row => !row.complete) || []) : [];
      const pendingQuotaReasons = eitherSourceMissing || pendingDays.length || unconfirmedDays.length ? ['weeklyRest'] : [];
      if (eitherSourceMissing || [...pendingDays, ...unconfirmedDays].some(row => row.date === date))
        pendingQuotaReasons.push('dailyStudy', 'dailyComposite', 'dailyRest');
      return { ok: true, policy, policyIdentity, pendingQuotaReasons, sourceStatistics: sources?.ok ? sources.sourceStatistics : null,
        cloudOnly: sources?.cloudOnly === true || !sources?.ok, statisticsAvailable: sources?.ok === true, sourceErrorCode: sources?.ok ? null : sources?.errorCode || 'shared_access_source_unavailable', localConfig: local.config,
        executionRevision, source: 'shared_source_statistics_v2', executionEnabled: false };
    } catch (_) { return reject('shared_access_runtime_unavailable'); }
  } };
}

let runtime = createIndependentSharedAccessRuntime();
export function configureSharedAccessRuntime({ enabled = false, schemaVersion = 2, ...readers } = {}) {
  browserExecutionFence.invalidate();
  runtime = createIndependentSharedAccessRuntime({ enabled: enabled && schemaVersion === 2, ...readers });
}
export function isSharedAccessRuntimeEnabled() { return runtime.enabled(); }
export function isSharedAccessRuntimeV2Enabled() { return runtime.enabled() && runtime.schemaVersion === 2; }
export function readSharedAccessRuntime(date, expectedScope) { return runtime.read(date, expectedScope); }

// Ephemeral projection only: it never writes Guardian configuration or accounting.
export function projectSharedRuntimeQuota(config, model, webUsage, date) {
  return projectIndependentSharedRuntimeQuota(config, model, webUsage, date);
}

export function projectIndependentSharedRuntimeQuota(config, model, webUsage, date) {
  const invalid = () => ({ ok: false, usage: { ...(webUsage?.ok === true ? webUsage : {}),
    compositeSeconds: webUsage?.ok === true ? webUsage.compositeSeconds ?? webUsage.undeterminedSeconds : null,
    ok: false, source: 'shared_source_statistics_v2', sharedIncomplete: true } });
  if (!model?.ok) return invalid();
  try {
    const policy = JSON.parse(canonicalSharedAccessPolicyV2(model.policy));
    const { web, application } = model.sourceStatistics || {};
    const midnight = Date.parse(`${date}T00:00:00+08:00`);
    const weekday = new Date(midnight + 28800000).getUTCDay();
    const fromDate = new Date(midnight - (weekday + 6) % 7 * 86400000 + 28800000).toISOString().slice(0, 10);
    const dates = sourceStatisticsDates(fromDate, date);
    if ([web, application].some(source => source && (source.fromDate !== fromDate || source.toDate !== date))
      || web && application && web.childId !== application.childId) return invalid();
    if ([web, application].some(source => source && source.schemaVersion !== 2)) return invalid();
    const project = sourceStatisticsContract.projectQuotaBucketsSeconds;
    const days = dates.map(day => project(policy, day, web || null, application || null));
    const day = days.at(-1), complete = days.every(row => row.complete);
    // 普通缺源沿用已确认用量。仅未决更正禁止使用受影响的日桶及周累计。
    const dayPending = effectiveUsagePending(day) || webUsage?.effectiveDayIncomplete === true || model.cloudOnly === true && !day.complete;
    const weekPending = dayPending || days.some(effectiveUsagePending) || webUsage?.weekRestIncomplete === true
      || model.cloudOnly === true && !complete;
    const weekRestSeconds = days.reduce((seconds, row) => seconds + row.usedSeconds.rest, 0);
    if (!Number.isSafeInteger(weekRestSeconds)) return invalid();
    const daily = {}, windows = {};
    for (const key of Object.keys(policy.dailyMinutes)) {
      const quota = policy.dailyMinutes[key], window = policy.timeWindows[key];
      daily[key] = { ...config.timeQuota?.daily?.[key], studyMinutes: quota.study,
        compositeMinutes: quota.composite, restMinutes: quota.rest };
      windows[key] = { ...config.timeWindows?.daily?.[key], studyWindows: window.study,
        compositeWindows: window.composite, restWindows: window.rest };
    }
    return { ok: true, config: { ...config,
      timeQuota: { ...config.timeQuota, accountingVersion: 2, daily,
        weekly: { ...config.timeQuota?.weekly, restMinutes: policy.weeklyRestMinutes } },
      timeWindows: { ...config.timeWindows, daily: windows },
      autonomyConfig: { ...config.autonomyConfig,
        restrictedEntryConfirmationRequired: policy.autonomy.restrictedEntryConfirmationRequired,
        quotaOverrunConfirmationRequired: policy.autonomy.quotaOverrunConfirmationRequired,
        timeWindowAdvisoryEnabled: policy.autonomy.timeWindowAdvisoryEnabled,
        softReminderTimeoutAction: policy.autonomy.softReminderTimeoutAction },
      forcedUsePolicyV1: policy.forcedUsePolicyV1 ?? undefined, downtimeConfig: policy.downtimeConfig },
      usage: { ...webUsage, ok: !dayPending, source: 'shared_source_statistics_v2',
        studySeconds: day.usedSeconds.study, studyMinutes: day.usedSeconds.study / 60,
        undeterminedSeconds: day.usedSeconds.composite, undeterminedMinutes: day.usedSeconds.composite / 60,
        compositeSeconds: day.usedSeconds.composite, compositeMinutes: day.usedSeconds.composite / 60,
        restSeconds: day.usedSeconds.rest, restMinutes: day.usedSeconds.rest / 60,
        weekRestSeconds: weekPending ? null : weekRestSeconds,
        weekRestMinutes: weekPending ? null : weekRestSeconds / 60,
        effectiveDayIncomplete: dayPending, weekRestIncomplete: weekPending,
        sharedIncomplete: !complete || weekPending,
        missingSources: [!web ? 'web' : null, !application ? 'application' : null].filter(Boolean),
        executionRevision: model.executionRevision },
      completeness: { complete: complete && !weekPending, missingSources: [!web ? 'web' : null, !application ? 'application' : null].filter(Boolean),
        reasonCodes: [...new Set(days.flatMap(row => row.reasonCodes))] }, sourceStatistics: model.sourceStatistics };
  } catch (_) { return invalid(); }
}
