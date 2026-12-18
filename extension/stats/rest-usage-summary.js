import { effectiveWebView } from '../core/effective-web-usage.js';
import { buildLocalQuotaProjectionV2 } from '../core/quota-read-model-v2.js';
import { getBeijingWeekPeriod } from '../core/profile-account-v2.js';
import { getAdminApplicationUsageAnalysisView } from './application-usage-read-model.js';

const known = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const total = (webSeconds, applicationSeconds) => ({ webSeconds, applicationSeconds,
  totalSeconds: known(webSeconds) && known(applicationSeconds) ? webSeconds + applicationSeconds : null });

export function buildRestUsageSummary({ date, period, localProjection, applicationView } = {}) {
  const day = localProjection?.days.find(row => row.date === date);
  const correctionsValid = localProjection && !localProjection.correctionIssues.some(issue=>!issue.date || issue.date === date);
  const webToday = correctionsValid && (!day || day.complete) ? localProjection.today.byQuotaBucket.rest || 0 : null;
  const webWeek = correctionsValid && localProjection.complete ? localProjection.weekRestSeconds : null;
  const appToday = applicationView?.range.from === date && known(applicationView.totalSeconds)
    && applicationView.bucketsComplete && known(applicationView.bucketTotals?.rest) ? applicationView.bucketTotals.rest : null;
  const series = applicationView?.weekSummarySeries;
  // 七日槽位必须连续，未来日不参与完整性和用量计算。
  const elapsedSeries = series?.filter(row => !row.date || row.date <= date);
  const start = Date.parse(period.weekStart);
  const covered = series?.length === 7 && (series.every(row => !row.date)
    || series.every((row, i) => Date.parse(row.date) === start + i * 86400000));
  const appWeek = covered && elapsedSeries.length > 0 && elapsedSeries.every(row => known(row.totalSeconds) && known(row.effectiveRestSeconds))
    ? elapsedSeries.reduce((sum, row) => sum + row.effectiveRestSeconds, 0) : null;
  return { date, ...period, today: total(webToday, appToday), week: total(webWeek, appWeek) };
}

export async function readRestUsageSummary({ now = Date.now(), force = false, recheck = false } = {}) {
  const date = new Date(now + 8 * 3_600_000).toISOString().slice(0, 10);
  const period = getBeijingWeekPeriod(date);
  const [data, applicationView] = await Promise.all([
    chrome.storage.local.get(['daily_usage_stats_v1', 'cloud_device_id', 'guardian_config', 'cloud_profile_id','effective_web_usage_v1', 'device_account_v2_state', 'usage_segments_index_v1', 'ledger_binding_scope_v1',
      'usage_segments_v1','segment_sync_outbox_v1',
      'stats_sync_outbox_v1','target_stats_sync_outbox_v1','hourly_stats_sync_outbox_v1','hourly_target_stats_sync_outbox_v1',
      'browser_bridge_v2_state_v1','usage_settlement_journal_v1','usage_compacted_facts_v1']).catch(() => null),
    getAdminApplicationUsageAnalysisView({ mode: 'day', date, force, recheck }).catch(() => null),
  ]);
  const effective = data?.effective_web_usage_v1 ? await effectiveWebView(data,period.weekStart) : null;
  const stats = effective?.daily || data?.daily_usage_stats_v1;
  const localProjection = stats && typeof stats === 'object' && !Array.isArray(stats)
    ? buildLocalQuotaProjectionV2(stats, { date, ...period, deviceId: data.cloud_device_id || null,
      effective, corrections: effective?.corrections || data.guardian_config?.usageAccountingCorrectionsV1 || [] }) : null;
  return buildRestUsageSummary({ date, period, localProjection, applicationView });
}
