import {webWrites} from '../services/effectiveGate';
// Profiles 路由 - 孩子 Profile CRUD
import {webDecisionChanges,configuredBlockedHosts} from '../services/effectiveWebUsage';
import { json, Env, verifyAccountToken } from '../db/middleware';
import { validateQuotaAuditRequest } from '../../../extension/core/quota-audit.js';
import { PROTECTED_SYSTEM_SITE_CLASSIFICATIONS, applySystemAccessDefaultsToProfileConfig, getSystemAccessConfig, mergeWithDefaults, stripDerivedSiteAccessFields, systemAccessDefaultsResponse, type SystemAccessConfig } from '../config/system-access-config';
import { normalizeSiteClassificationTarget, resolveSiteAccessClassification, validateSiteAccessConfig } from '../../../extension/core/site-classification.js';
import { buildEffectiveTimeQuota } from '../../../extension/core/quota-config.js';
import { projectDailyRestReminderV1 } from '@timeonchrome/app-runtime-contracts/daily-rest-reminder';
import { projectSharedAccessPolicyV2, createSharedAccessPolicyIdentityV2, type UnifiedChildAccessPolicyV2 } from '@timeonchrome/app-runtime-contracts/shared-access';
import { nativeChildDeletedOutboxStatement } from '../services/nativeAppIdentityBridge';
import { appRuntimeChildDeletedOutboxStatement } from '../services/appRuntimeIdentityBridge';
import { readQuotaManagementState } from '../services/sourceStatistics';
import { clock } from '../services/usagePlanCalendar.mjs';
import { materialize } from '../services/usagePlan.mjs';
import { newProfileTimeDefaults } from '../services/newProfileTimeDefaults.mjs';
import { defaultDowntimeConfig, validateDowntimeConfig, normalizeDowntimeConfig } from '../../../pages/downtime-config.js';
import { isOpenWindowsRecovery, readWindowsRecovery, readWindowsRecoveryTarget, recoveryTargetStamp, signWindowsRecovery, WINDOWS_RECOVERY_PREFIX, WINDOWS_RECOVERY_TTL_MS } from './deviceRecoveryPolicy';

type DeviceRecoveryActionBody = {
  action?: string;
  deviceId?: string;
  confirmedDeviceId?: string;
  message?: string;
};

type DeviceRecoveryRequest = {
  id: string;
  status: string;
  candidate_device_id: string | null;
  platform: string;
  chrome_identity_hash: string | null;
  message: string | null;
  created_at: number;
};

async function decideWindowsRecovery(env: Env, profileId: string, row: DeviceRecoveryRequest, action: string, body: DeviceRecoveryActionBody, now: number): Promise<Response> {
  const cutoff = now - WINDOWS_RECOVERY_TTL_MS;
  const recovery = await readWindowsRecovery(env, row.id, row.message);
  if (!recovery || row.created_at <= cutoff) {
    return json({ error: 'Recovery request expired', code: 'RECOVERY_REQUEST_EXPIRED' }, 409);
  }
  const note = typeof body.message === 'string' ? body.message.slice(0, 500) || null : null;
  const notPending = () => json({ error: 'Recovery request is not pending', code: 'RECOVERY_REQUEST_NOT_PENDING' }, 409);
  if (action === 'approve') {
    const deviceId = typeof body.deviceId === 'string' && body.deviceId.trim() ? body.deviceId : null;
    if (!deviceId || (!recovery.targetLocked && body.confirmedDeviceId !== deviceId)) {
      return json({ error: 'Explicit device confirmation required', code: 'RECOVERY_DEVICE_SELECTION_REQUIRED' }, 400);
    }
    if (recovery.targetLocked && deviceId !== row.candidate_device_id) {
      return json({ error: 'Recovery target is locked', code: 'RECOVERY_TARGET_LOCKED' }, 409);
    }
    const targetChanged = () => json({ error: 'Recovery target changed or already has an active approval', code: 'RECOVERY_TARGET_CHANGED' }, 409);
    const device = row.chrome_identity_hash ? await readWindowsRecoveryTarget(env, deviceId, profileId, row.chrome_identity_hash) : null;
    if (!device) return targetChanged();
    const targetStamp = await recoveryTargetStamp(env, deviceId, device.device_token);
    if (recovery.targetLocked && recovery.targetStamp !== targetStamp) return targetChanged();
    const message = await signWindowsRecovery(env, row.id, { ...recovery, targetStamp, note });
    const result = await env.DB.prepare(
      `UPDATE device_recovery_requests_v1 AS r
       SET status = 'approved', result_device_id = ?, result_profile_id = ?, message = ?, updated_at = ?, decided_at = ?
       WHERE r.id = ? AND r.profile_id = ? AND r.status = 'pending' AND r.message = ? AND r.created_at > ?
         AND EXISTS (
           SELECT 1 FROM devices d
           WHERE d.id = ? AND d.device_token = ? AND d.profile_id = r.profile_id
             AND d.chrome_identity_hash = r.chrome_identity_hash AND d.platform = r.platform
             AND COALESCE(d.status, 'bound') = 'bound'
             AND (? = 1 OR d.last_recovered_at IS NULL OR d.last_recovered_at < r.created_at)
         )
         AND NOT EXISTS (
           SELECT 1 FROM device_recovery_requests_v1 other
           WHERE other.status = 'approved' AND other.result_device_id = ? AND other.created_at > ?
             AND other.message LIKE ? AND instr(other.message, ?) > 0
         )`
    ).bind(deviceId, profileId, message, now, now, row.id, profileId, row.message, cutoff,
      deviceId, device.device_token, recovery.targetLocked ? 1 : 0, deviceId, cutoff, `${WINDOWS_RECOVERY_PREFIX}%`, targetStamp).run();
    return result.meta.changes === 1 ? json({ success: true, status: 'approved' }) : targetChanged();
  }

  if (action === 'create_new' && recovery.targetLocked) {
    return json({ error: 'Recovery target is locked', code: 'RECOVERY_TARGET_LOCKED' }, 409);
  }
  if (action !== 'create_new' && action !== 'ignore' && action !== 'reject') {
    return json({ error: 'Unsupported recovery action', code: 'UNSUPPORTED_RECOVERY_ACTION' }, 400);
  }
  const status = action === 'create_new' ? 'approved_new' : 'ignored';
  const message = await signWindowsRecovery(env, row.id, { ...recovery, note });
  const result = await env.DB.prepare(
    `UPDATE device_recovery_requests_v1
     SET status = ?, result_profile_id = ?, message = ?, updated_at = ?, decided_at = ?
     WHERE id = ? AND profile_id = ? AND status = 'pending' AND message = ? AND created_at > ?`
  ).bind(status, action === 'create_new' ? profileId : null, message, now, now, row.id, profileId, row.message, cutoff).run();
  return result.meta.changes === 1 ? json({ success: true, status }) : notPending();
}

type ManagedDeviceMappingBody = {
  tenantId?: string;
  devicePolicyId?: string;
  deviceId?: string;
  status?: string;
};

type CreateDeviceBody = {
  device_name?: string;
  platform?: string;
  browser?: string;
};

type ProfileConfigUpdateBody = {
  explicitSiteResets?: unknown;
  data?: unknown;
  expectedVersion?: unknown;
  sourceAction?: unknown;
};

function normalizeOtherUsageRules(input: unknown, previous: unknown, now: number):
  { ok: true; rules: Record<string, unknown>[] } | { ok: false } {
  if (!Array.isArray(input)) return { ok: false };
  const existing = Array.isArray(previous) ? previous : [];
  const seen = new Set<string>();
  const rules: Record<string, unknown>[] = [];
  for (const value of input) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false };
    const rule = value as Record<string, unknown>;
    if (Object.keys(rule).some(key => !['classification', 'targetType', 'normalizedValue'].includes(key)) ||
        rule.classification !== 'other' || !['host', 'url'].includes(String(rule.targetType)) ||
        typeof rule.normalizedValue !== 'string') return { ok: false };
    const target = normalizeSiteClassificationTarget(rule.normalizedValue);
    if (!target.ok || target.targetType !== rule.targetType) return { ok: false };
    const key = `${target.targetType}:${target.normalizedValue}`;
    if (seen.has(key)) return { ok: false };
    seen.add(key);
    const old = existing.find(item => item && item.classification === 'other' &&
      item.targetType === target.targetType &&
      (item.normalizedValue || item.targetValue) === target.normalizedValue);
    rules.push({
      id: typeof old?.id === 'string' ? old.id : `usage_rule_${crypto.randomUUID()}`,
      ...(typeof old?.requestId === 'string' ? { requestId: old.requestId } : {}),
      classification: 'other', targetType: target.targetType,
      targetValue: target.normalizedValue, normalizedValue: target.normalizedValue,
      createdAt: Number.isFinite(old?.createdAt) ? old.createdAt : now,
      updatedAt: Number.isFinite(old?.updatedAt) ? old.updatedAt : now,
    });
  }
  return { ok: true, rules };
}

function normalizeManagedPolicyId(value: unknown, max = 128): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim().slice(0, max);
  if (!text || !/^[A-Za-z0-9._:-]+$/.test(text)) return null;
  return text;
}

function trimString(value: unknown, max = 128): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text ? text.slice(0, max) : null;
}

function normalizePlatform(value: unknown): string | null {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return null;
  if (/mac|darwin|os x/.test(raw)) return 'macos';
  if (/win/.test(raw)) return 'windows';
  if (/cros|chromeos/.test(raw)) return 'chromeos';
  if (/linux/.test(raw)) return 'linux';
  return raw.slice(0, 64);
}

function generateDeviceToken(): string {
  const array = new Uint8Array(32);
  crypto.getRandomValues(array);
  return Array.from(array, b => b.toString(16).padStart(2, '0')).join('');
}

function canonicalizeAuditValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeAuditValue);
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    if (/password|token|secret|cookie/i.test(key)) continue;
    if (['updatedAt', 'lockedDomains'].includes(key)) continue;
    result[key] = canonicalizeAuditValue(record[key]);
  }
  return result;
}

function canonicalAuditJson(value: unknown): string {
  return JSON.stringify(canonicalizeAuditValue(value));
}

function changedAuditKeys(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys]
    .filter((key) => canonicalAuditJson(before[key]) !== canonicalAuditJson(after[key]))
    .sort();
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function normalizeProfileConfigSourceAction(value: unknown): string {
  const source = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[a-z0-9_.:-]{1,64}$/.test(source) ? source : 'profile_config_put';
}

function profileConfigRequestId(request: Request): string | null {
  const value = request.headers.get('cf-ray') || request.headers.get('x-request-id');
  return value ? value.trim().slice(0, 128) : null;
}

// 默认配置（与 background.js DEFAULT_CONFIG 保持一致）

// ── Schema defaults：仅用于 merge / repair / 缺字段补齐 ──
// 不得包含推荐网站名单，网站列表始终为 []
function buildSchemaDefaults() {
  return {
    version: '1.3',
    mode: 'study',
    enabled: true,
    studyList: [],
    compositeList: [],
    unsafeList: [],
    restrictedEntertainmentList: [],
    dailyOnlineQuota:        0,
    dailyStudyQuota:         0,
    dailyRestQuota:          120,
    dailyUndeterminedQuota:  60,
    weeklyRestQuota:        null,
    domainQuotas: {},
    classificationRules: [],
    siteClassificationRulesV1: [],
    quotaState: {
      onlineLocked: false,
      studyLocked: false,
      restLocked: false,
      undeterminedLocked: false,
      dailyRestLocked: false,
      weeklyRestLocked: false,
    },
    schedule: {
      enabled: false,
      days: {
        0: { enabled: true, start: '08:00', end: '21:00' },
        1: { enabled: true, start: '15:00', end: '21:00' },
        2: { enabled: true, start: '15:00', end: '21:00' },
        3: { enabled: true, start: '15:00', end: '21:00' },
        4: { enabled: true, start: '15:00', end: '21:00' },
        5: { enabled: true, start: '15:00', end: '21:00' },
        6: { enabled: true, start: '08:00', end: '21:00' },
      },
    },
    timeQuota: {
      accountingVersion: 1,
      daily: {
        monday:    { studyMinutes: null, restMinutes: 120, compositeMinutes: 120, onlineMinutes: null },
        tuesday:   { studyMinutes: null, restMinutes: 120, compositeMinutes: 120, onlineMinutes: null },
        wednesday: { studyMinutes: null, restMinutes: 120, compositeMinutes: 120, onlineMinutes: null },
        thursday:  { studyMinutes: null, restMinutes: 120, compositeMinutes: 120, onlineMinutes: null },
        friday:    { studyMinutes: null, restMinutes: 120, compositeMinutes: 120, onlineMinutes: null },
        saturday:  { studyMinutes: null, restMinutes: 120, compositeMinutes: 120, onlineMinutes: null },
        sunday:    { studyMinutes: null, restMinutes: 120, compositeMinutes: 120, onlineMinutes: null },
      },
      weekly: { restMinutes: null },
    },
    timeWindows: {
      daily: {
        monday:    { studyWindows: null, compositeWindows: null, restWindows: [{ start: '15:30', end: '24:00' }] },
        tuesday:   { studyWindows: null, compositeWindows: null, restWindows: [{ start: '15:30', end: '24:00' }] },
        wednesday: { studyWindows: null, compositeWindows: null, restWindows: [{ start: '15:30', end: '24:00' }] },
        thursday:  { studyWindows: null, compositeWindows: null, restWindows: [{ start: '15:30', end: '24:00' }] },
        friday:    { studyWindows: null, compositeWindows: null, restWindows: [{ start: '15:30', end: '24:00' }] },
        saturday:  { studyWindows: null, compositeWindows: null, restWindows: [{ start: '15:30', end: '24:00' }] },
        sunday:    { studyWindows: null, compositeWindows: null, restWindows: [{ start: '15:30', end: '24:00' }] },
      },
    },
    restConfig:         { reminderInterval: 15, maxRestDuration: 60, firstReminderMinutes: 120, repeatReminderMinutes: 60, weeklyFirstReminderMinutes: 840 },
    autonomyConfig:     { restrictedEntryConfirmationRequired: true, softReminderTimeoutAction: 'end_rest', timeWindowAdvisoryEnabled: false, scheduleReminderIntervalMinutes: 30 },
    downtimeConfig:     defaultDowntimeConfig(),
    autoStudyConfig:    { enabled: true, requiredSeconds: 60 },
    clientLoggingPolicyV1: {
      localEnabled: true,
      localMinLevel: 'warning',
      uploadEnabled: false,
      uploadMinLevel: 'error',
      categories: [],
      uploadCategories: [],
      targetDeviceIds: [],
      sampleRate: 1,
      retentionDays: 7,
      expiresAt: null,
    },
  };
}

// 用同一份系统默认名单还原写入前后两份档案，旧档案仍从 effective 反推 custom。
function rebuildProfileSiteLists(mergedConfig: Record<string, unknown>, siteAccessDefaults: SystemAccessConfig, compositeSystemDefaults: string[]) {
  if (!mergedConfig.customStudyList && Array.isArray(mergedConfig.studyList)) {
    const defaultSet = new Set(siteAccessDefaults.defaultStudySites.map(d => d.toLowerCase()));
    mergedConfig.customStudyList = (mergedConfig.studyList as string[]).filter(
      d => !defaultSet.has(d.toLowerCase())
    );
  }
  if (!mergedConfig.customRestrictedEntertainmentList && Array.isArray(mergedConfig.restrictedEntertainmentList)) {
    const defaultSet = new Set(siteAccessDefaults.defaultRestrictedEntertainmentSites.map(d => d.toLowerCase()));
    mergedConfig.customRestrictedEntertainmentList = (mergedConfig.restrictedEntertainmentList as string[]).filter(
      d => !defaultSet.has(d.toLowerCase())
    );
  }
  if (!mergedConfig.customBlockedSites && Array.isArray(mergedConfig.unsafeList)) {
    const defaultSet = new Set(siteAccessDefaults.defaultBlockedSites.map(d => d.toLowerCase()));
    mergedConfig.customBlockedSites = (mergedConfig.unsafeList as string[]).filter(
      d => !defaultSet.has(d.toLowerCase())
    );
  }
  if (!mergedConfig.customCompositeList && Array.isArray(mergedConfig.compositeList)) {
    const defaultSet = new Set(compositeSystemDefaults.map(d => d.toLowerCase()));
    mergedConfig.customCompositeList = (mergedConfig.compositeList as string[]).filter(
      d => !defaultSet.has(d.toLowerCase())
    );
  }

  // 重新计算 effective 字段（系统配置 + 家长自定义）
  if (Array.isArray(mergedConfig.customStudyList)) {
    mergedConfig.studyList = mergeWithDefaults(
      mergedConfig.customStudyList as string[],
      siteAccessDefaults.defaultStudySites
    );
  }
  if (Array.isArray(mergedConfig.customCompositeList)) {
    mergedConfig.compositeList = mergeWithDefaults(
      mergedConfig.customCompositeList as string[],
      compositeSystemDefaults
    );
  }
  if (Array.isArray(mergedConfig.customRestrictedEntertainmentList)) {
    mergedConfig.restrictedEntertainmentList = mergeWithDefaults(
      mergedConfig.customRestrictedEntertainmentList as string[],
      siteAccessDefaults.defaultRestrictedEntertainmentSites
    );
  }
  if (Array.isArray(mergedConfig.customBlockedSites)) {
    mergedConfig.unsafeList = mergeWithDefaults(
      mergedConfig.customBlockedSites as string[],
      siteAccessDefaults.defaultBlockedSites
    );
  }
}

// 仅比较管理分类，不改共享读取器返回的审批状态、优先级或持久化规则。
function profileSiteConflictPairs(config: Record<string, unknown>) {
  const category = (value: string) => value === 'rejected' ? 'restricted' : value;
  const { conflicts } = validateSiteAccessConfig(config);
  const pairs = new Map<string, typeof conflicts[number]>();
  for (const conflict of conflicts) {
    const next = category(conflict.classification);
    for (const entry of conflict.existing) {
      const prior = category(entry.classification);
      if (next === prior) continue;
      // 必须逐对比较，避免同数量替换、同主机第三类或规则顺序掩盖新冲突。
      const key = JSON.stringify([conflict.key, ...[prior, next].sort()]);
      pairs.set(key, { ...conflict, existing: [entry] });
    }
  }
  return pairs;
}

const SITE_ACCESS_CONFIG_KEYS = new Set([
  'studyList',
  'compositeList',
  'unsafeList',
  'restrictedEntertainmentList',
  'customStudyList',
  'customCompositeList',
  'customRestrictedEntertainmentList',
  'customBlockedSites',
  'classificationRules',
  'siteClassificationRulesV1',
]);

function normalizeWindowList(windows: any): any[] | null {
  if (!Array.isArray(windows) || windows.length === 0) return null;
  return windows;
}

// 计算单日的在线时段 = studyWindows ∪ compositeWindows ∪ restWindows 的并集
// 任一模式全天允许时，在线时段也显示为全天允许
function computeOnlineWindowsForDay(dayWindows: { studyWindows: any; compositeWindows?: any; restWindows: any }): any[] | null {
  const study = normalizeWindowList(dayWindows.studyWindows);
  const composite = normalizeWindowList(dayWindows.compositeWindows);
  const rest = normalizeWindowList(dayWindows.restWindows);

  if (study === null || composite === null || rest === null) {
    return null;
  }

  // 合并、排序、合并重叠区间
  const merged = [...study, ...composite, ...rest].sort((a: any, b: any) => a.start.localeCompare(b.start));
  const result: any[] = [];
  for (const w of merged) {
    if (result.length === 0 || w.start > result[result.length - 1].end) {
      result.push({ start: w.start, end: w.end });
    } else {
      // 有重叠，扩展当前区间
      result[result.length - 1].end = w.end > result[result.length - 1].end ? w.end : result[result.length - 1].end;
    }
  }
  return result;
}

// 为 config 中 daily 的每一天注入派生的 onlineWindows
// 不修改 source-of-truth，仅在内存中计算用于返回
function injectDerivedOnlineWindows(config: Record<string, unknown>): void {
  const daily = (config.timeWindows as any)?.daily;
  if (!daily) return;
  const days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
  for (const day of days) {
    const dayCfg = daily[day];
    if (!dayCfg) continue;
    dayCfg.onlineWindows = computeOnlineWindowsForDay(dayCfg);
  }
}

function injectEffectiveTimeQuota(config: Record<string, unknown>): void {
  const effective = buildEffectiveTimeQuota(config as any);
  config.timeQuota = {
    ...((config.timeQuota as any) || {}),
    daily: effective.daily,
  };
}

// 将旧全局 timeWindows 懒迁移为 per-day 结构（内存中转换，不写入 DB）
export function migrateLegacyTimeWindows(config: Record<string, unknown>): void {
  const tw = config.timeWindows as any;
  if (!tw) return;

  // 如果已有 daily 结构，无需迁移
  if (tw.daily) return;

  // 旧全局结构：{ studyWindows, compositeWindows?, restWindows, onlineWindows }
  const oldStudy = tw.studyWindows;
  const oldComposite = tw.compositeWindows;
  const oldRest = tw.restWindows;

  const days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
  const daily: Record<string, any> = {};
  for (const day of days) {
    daily[day] = {
      studyWindows: oldStudy !== undefined ? oldStudy : null,
      compositeWindows: oldComposite !== undefined ? oldComposite : null,
      restWindows: oldRest !== undefined ? oldRest : [{ start: '15:30', end: '24:00' }],
    };
  }
  tw.daily = daily;
}

export function normalizeSharedAccessRolloutV1(value: unknown): {schemaVersion:1;stage:'legacy'|'shadow'|'shared'} | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string,unknown>;
  if (Object.keys(record).length !== 2 || Object.keys(record).some(key=>!['schemaVersion','stage'].includes(key))
    || record.schemaVersion !== 1 || typeof record.stage !== 'string'
    || !['legacy','shadow','shared'].includes(record.stage)) return null;
  return {schemaVersion:1,stage:record.stage as 'legacy'|'shadow'|'shared'};
}

/** The same owner-scoped Child projection serves the parent read and the bound Runtime capability. */
async function readSharedAccessConfiguration(db: D1Database, accountId: string, childId: string) {
  const row = await db.prepare('SELECT config, version, updated_at FROM profiles WHERE id = ? AND account_id = ?')
    .bind(childId, accountId).first<{ config: string; version: number; updated_at: number }>();
  if (!row) return null;
  const config = row.config ? JSON.parse(row.config) as Record<string, unknown> : {};
  migrateLegacyTimeWindows(config);
  injectEffectiveTimeQuota(config);
  return {config, version: Number(row.version || 0), updatedAt: Number(row.updated_at || 0)};
}

export async function readSharedAccessPolicyV2ForChild(db: D1Database, accountId: string,
  childId: string, executionEnabled = false): Promise<UnifiedChildAccessPolicyV2 | null> {
  const source = await readSharedAccessConfiguration(db, accountId, childId);
  if (!source) return null;
  return projectAccessSnapshot(source, executionEnabled);
}

export async function readDailyRestReminderForChild(db: D1Database, accountId: string,
  childId: string, executionEnabled = false) {
  const source = await readSharedAccessConfiguration(db, accountId, childId);
  if (!source) return null;
  const identity = await createSharedAccessPolicyIdentityV2(projectAccessSnapshot(source, executionEnabled));
  return projectDailyRestReminderV1(source.config.restConfig, identity);
}

function projectAccessSnapshot(source: NonNullable<Awaited<ReturnType<typeof readSharedAccessConfiguration>>>,
  executionEnabled: boolean): UnifiedChildAccessPolicyV2 {
  const policy = projectSharedAccessPolicyV2({...source.config,
    downtimeConfig: normalizeDowntimeConfig(source.config.downtimeConfig)}, source.version, source.updatedAt);
  const rollout = normalizeSharedAccessRolloutV1(source.config.sharedAccessRolloutV1);
  if (rollout) policy.stage = rollout.stage === 'shared' && !executionEnabled ? 'shadow' : rollout.stage;
  return policy;
}

// 归一化空数组为 null（UI 清除所有窗口后应为 unrestricted）
function normalizeEmptyArraysToNull(config: Record<string, unknown>): void {
  const daily = (config.timeWindows as any)?.daily;
  if (!daily) return;
  const days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
  for (const day of days) {
    const dayCfg = daily[day];
    if (!dayCfg) continue;
    if (Array.isArray(dayCfg.studyWindows) && dayCfg.studyWindows.length === 0) {
      dayCfg.studyWindows = null;
    }
    if (Array.isArray(dayCfg.compositeWindows) && dayCfg.compositeWindows.length === 0) {
      dayCfg.compositeWindows = null;
    }
    if (Array.isArray(dayCfg.restWindows) && dayCfg.restWindows.length === 0) {
      dayCfg.restWindows = null;
    }
  }
}

// 校验时间窗口合法性（后端校验兜底）
function validateTimeWindows(config: Record<string, unknown>): string | null {
  const daily = (config.timeWindows as any)?.daily;
  if (!daily) return null;
  const days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
  for (const day of days) {
    const dayCfg = daily[day];
    if (!dayCfg) continue;
    for (const type of ['studyWindows', 'compositeWindows', 'restWindows'] as const) {
      const arr = dayCfg[type];
      if (!Array.isArray(arr)) continue;
      for (const w of arr) {
        if (!w.start || !w.end) return `${day} ${type} 缺少 start/end`;
        if (w.start >= w.end) return `${day} ${type} 开始时间必须早于结束时间`;
        if (w.start === '24:00') return `${day} ${type} 24:00 不能作为开始时间`;
      }
    }
  }
  return null;
}

function validateTimeQuota(config: Record<string, unknown>): string | null {
  const timeQuota = config.timeQuota as any;
  if (timeQuota === undefined) return null;
  if (!timeQuota || typeof timeQuota !== 'object' || Array.isArray(timeQuota)) return 'timeQuota 必须是对象';
  if (Object.prototype.hasOwnProperty.call(timeQuota, 'accountingVersion') && ![1, 2].includes(timeQuota.accountingVersion)) {
    return 'timeQuota.accountingVersion 必须是 1 或 2';
  }

  const days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
  const dailyFields = ['studyMinutes', 'restMinutes', 'compositeMinutes', 'onlineMinutes'];
  const validMinutes = (value: unknown, max: number) =>
    value === null || (typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0 && value <= max);

  if (timeQuota.daily !== undefined) {
    if (!timeQuota.daily || typeof timeQuota.daily !== 'object' || Array.isArray(timeQuota.daily)) return 'timeQuota.daily 必须是对象';
    for (const day of days) {
      const dayConfig = timeQuota.daily[day];
      if (dayConfig === undefined) continue;
      if (!dayConfig || typeof dayConfig !== 'object' || Array.isArray(dayConfig)) return `${day} 配额必须是对象`;
      for (const field of dailyFields) {
        if (Object.prototype.hasOwnProperty.call(dayConfig, field) && !validMinutes(dayConfig[field], 24 * 60)) {
          return `${day}.${field} 必须是 null 或 0-1440 的整数分钟`;
        }
      }
    }
  }

  if (timeQuota.weekly !== undefined) {
    if (!timeQuota.weekly || typeof timeQuota.weekly !== 'object' || Array.isArray(timeQuota.weekly)) return 'timeQuota.weekly 必须是对象';
    if (Object.prototype.hasOwnProperty.call(timeQuota.weekly, 'restMinutes') && !validMinutes(timeQuota.weekly.restMinutes, 7 * 24 * 60)) {
      return 'weekly.restMinutes 必须是 null 或 0-10080 的整数分钟';
    }
  }
  return null;
}

function validateRestConfig(config: Record<string, unknown>): string | null {
  const restConfig = config.restConfig as any;
  if (restConfig === undefined) return null;
  if (!restConfig || typeof restConfig !== 'object' || Array.isArray(restConfig)) return 'restConfig 必须是对象';
  if (Object.hasOwn(restConfig, 'dailyReminderEnabled') && typeof restConfig.dailyReminderEnabled !== 'boolean') {
    return 'restConfig.dailyReminderEnabled 必须是布尔值';
  }
  if (Object.prototype.hasOwnProperty.call(restConfig, 'firstReminderMinutes')) {
    const value = restConfig.firstReminderMinutes;
    if (value !== null && (!Number.isInteger(value) || value < 1 || value > 1440)) {
      return 'restConfig.firstReminderMinutes 必须是 null 或 1-1440 的整数分钟';
    }
  }
  if (Object.prototype.hasOwnProperty.call(restConfig, 'repeatReminderMinutes')) {
    const value = restConfig.repeatReminderMinutes;
    if (!Number.isInteger(value) || value < 1 || value > 1440) {
      return 'restConfig.repeatReminderMinutes 必须是 1-1440 的整数分钟';
    }
  }
  if (Object.prototype.hasOwnProperty.call(restConfig, 'weeklyFirstReminderMinutes')) {
    const value = restConfig.weeklyFirstReminderMinutes;
    if (value !== null && (!Number.isInteger(value) || value < 1 || value > 10080)) {
      return 'restConfig.weeklyFirstReminderMinutes 必须是 null 或 1-10080 的整数分钟';
    }
  }
  return null;
}

function validateAutonomyConfig(config: Record<string, unknown>): string | null {
  const autonomyConfig = config.autonomyConfig as any;
  if (autonomyConfig === undefined) return null;
  if (!autonomyConfig || typeof autonomyConfig !== 'object' || Array.isArray(autonomyConfig)) return 'autonomyConfig 必须是对象';
  if (Object.hasOwn(autonomyConfig, 'quotaOverrunConfirmationRequired') && typeof autonomyConfig.quotaOverrunConfirmationRequired !== 'boolean') {
    return 'autonomyConfig.quotaOverrunConfirmationRequired 必须是布尔值';
  }
  if (Object.prototype.hasOwnProperty.call(autonomyConfig, 'timeWindowAdvisoryEnabled') && typeof autonomyConfig.timeWindowAdvisoryEnabled !== 'boolean') {
    return 'autonomyConfig.timeWindowAdvisoryEnabled 必须是布尔值';
  }
  if (Object.prototype.hasOwnProperty.call(autonomyConfig, 'scheduleReminderIntervalMinutes') &&
      (!Number.isInteger(autonomyConfig.scheduleReminderIntervalMinutes) || autonomyConfig.scheduleReminderIntervalMinutes < 1 || autonomyConfig.scheduleReminderIntervalMinutes > 1440)) {
    return 'autonomyConfig.scheduleReminderIntervalMinutes 必须是 1-1440 的整数分钟';
  }
  if (Object.prototype.hasOwnProperty.call(autonomyConfig, 'restrictedEntryConfirmationRequired') &&
      typeof autonomyConfig.restrictedEntryConfirmationRequired !== 'boolean') {
    return 'autonomyConfig.restrictedEntryConfirmationRequired 必须是布尔值';
  }
  if (Object.prototype.hasOwnProperty.call(autonomyConfig, 'softReminderTimeoutAction') &&
      !['end_rest', 'continue'].includes(autonomyConfig.softReminderTimeoutAction)) {
    return 'autonomyConfig.softReminderTimeoutAction 必须是 end_rest 或 continue';
  }
  return null;
}

function validateForcedUsePolicy(config: Record<string, unknown>): string | null {
  const policy = config.forcedUsePolicyV1 as any;
  if (policy === undefined) return null;
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)
    || policy.schemaVersion !== 1 || typeof policy.enabled !== 'boolean') {
    return 'forcedUsePolicyV1 需要 schemaVersion=1 和 enabled 布尔值';
  }
  const keys = ['schemaVersion', 'enabled', 'reminderIntervalMinutes',
    'quotaOverrunMinutes', 'advisoryWindowDailyMaxMinutes'];
  if (Object.keys(policy).length !== keys.length || keys.some(key => !Object.hasOwn(policy, key))) {
    return 'forcedUsePolicyV1 字段不完整或包含未知字段';
  }
  if (!Number.isInteger(policy.reminderIntervalMinutes)
    || policy.reminderIntervalMinutes < 1 || policy.reminderIntervalMinutes > 1440) {
    return 'reminderIntervalMinutes 必须是 1-1440 的整数分钟';
  }
  const overrun = policy.quotaOverrunMinutes;
  const quotaKeys = ['dailyStudy', 'dailyComposite', 'dailyRest', 'dailyOnline', 'weeklyRest', 'domain'];
  if (!overrun || typeof overrun !== 'object' || Array.isArray(overrun)
    || Object.keys(overrun).length !== quotaKeys.length || quotaKeys.some(key => !Object.hasOwn(overrun, key))) {
    return 'quotaOverrunMinutes 必须为六类配额提供完整配置';
  }
  for (const key of quotaKeys) {
    const value = overrun[key];
    if (value !== null && (!Number.isInteger(value) || value < 0 || value > 10080)) {
      return `quotaOverrunMinutes.${key} 必须是 null 或 0-10080 的整数分钟`;
    }
  }
  const dailyMax = policy.advisoryWindowDailyMaxMinutes;
  if (dailyMax !== null && (!Number.isInteger(dailyMax) || dailyMax < 1 || dailyMax > 1440)) {
    return 'advisoryWindowDailyMaxMinutes 必须是 null 或 1-1440 的整数分钟';
  }
  return null;
}

function validateForcedUseExecutionConfig(config: Record<string, unknown>, incoming: Record<string, unknown>): string | null {
  const quotaPatch = incoming.timeQuota as any;
  const relevant = Object.hasOwn(incoming, 'forcedUsePolicyV1')
    || quotaPatch && Object.hasOwn(quotaPatch, 'accountingVersion');
  if (!relevant || (config.forcedUsePolicyV1 as any)?.enabled !== true) return null;
  return Number((config.timeQuota as any)?.accountingVersion) === 2 ? null
    : '统一强行使用需要V2配额计算，请与自主度配置一起保存';
}

// 当 timeQuota 中所有天的某个字段值完全一致且为有限值时，同步对应的 daily legacy 字段。
// weeklyRestQuota 不再由每日配额派生。
function syncLegacyQuota(config: Record<string, unknown>): void {
  const daily = (config.timeQuota as any)?.daily;
  if (!daily) return;
  const days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

  const allSameFinite = (field: string): number | null => {
    let val: number | undefined = undefined;
    for (const day of days) {
      const v = daily[day]?.[field];
      if (v === null || v === undefined || typeof v !== 'number') return null;
      if (val === undefined) val = v;
      else if (val !== v) return null;
    }
    return val ?? null;
  };

  const studyMinutes = allSameFinite('studyMinutes');
  if (studyMinutes !== null) config.dailyStudyQuota = studyMinutes;

  const restMinutes = allSameFinite('restMinutes');
  if (restMinutes !== null) config.dailyRestQuota = restMinutes;

  const compositeMinutes = allSameFinite('compositeMinutes');
  if (compositeMinutes !== null) config.dailyUndeterminedQuota = compositeMinutes;

  const onlineMinutes = allSameFinite('onlineMinutes');
  if (onlineMinutes !== null) config.dailyOnlineQuota = onlineMinutes;

  const weekly = (config.timeQuota as any)?.weekly;
  if (weekly && Object.prototype.hasOwnProperty.call(weekly, 'restMinutes')) {
    const weeklyRest = weekly.restMinutes;
    config.weeklyRestQuota = typeof weeklyRest === 'number' && weeklyRest > 0 ? weeklyRest : 0;
  }
}

// ── Initial config：新建 profile 仅写用户自定义 source lists ──
// 系统网站默认清单由 system_access_config_v1 作为运行时 source 加载
function buildDefaultConfig(siteAccessDefaults: SystemAccessConfig): object {
  const customStudyList = [
    'keystoneacademy.cn',
    'powerschool.keystoneacademy.cn',
    'managebac.cn',
    'reach.cloud',
    'schoolsbuddy.cn',
    'afficienta.com',
  ];
  const customCompositeList: string[] = [];
  const compositeSystemDefaults = mergeWithDefaults(siteAccessDefaults.defaultUserCompositeSites || [], siteAccessDefaults.defaultCompositeSites);
  const schemaDefaults = buildSchemaDefaults();
  return {
    ...schemaDefaults,
    autonomyConfig: { ...schemaDefaults.autonomyConfig, quotaOverrunConfirmationRequired: false },
    studyList: mergeWithDefaults(customStudyList, siteAccessDefaults.defaultStudySites),
    compositeList: mergeWithDefaults(customCompositeList, compositeSystemDefaults),
    restrictedEntertainmentList: siteAccessDefaults.defaultRestrictedEntertainmentSites,
    unsafeList: siteAccessDefaults.defaultBlockedSites,
    customStudyList,
    customCompositeList,
    customRestrictedEntertainmentList: [],
    customBlockedSites: [],
  };
}

function validateCompositeReviewConfig(config: Record<string, unknown>): string | null {
  if (!Object.prototype.hasOwnProperty.call(config, 'compositeReviewConfig')) return null;
  const value = config.compositeReviewConfig;
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || !Object.prototype.hasOwnProperty.call(value, 'enabled')
      || typeof (value as Record<string, unknown>).enabled !== 'boolean'
      || Object.keys(value).some(key => key !== 'enabled')) {
    return 'compositeReviewConfig.enabled must be boolean';
  }
  return null;
}

export const profilesRouter = {
  async handle(request: Request, env: Env): Promise<Response> {
    const url  = new URL(request.url);
    const path = url.pathname;

    const accountId = await verifyAccountToken(request, env.JWT_SECRET);
    if (!accountId) return json({ error: 'Unauthorized' }, 401);

    // GET /profiles
    if (request.method === 'GET' && path === '/profiles') {
      const result = await env.DB.prepare(
        `SELECT id, name, avatar_color, config, created_at, updated_at
         FROM profiles WHERE account_id = ?`
      ).bind(accountId).all<{
        id: string; name: string; avatar_color: string;
        config: string; created_at: number; updated_at: number;
      }>();

      const siteAccessDefaults = await getSystemAccessConfig(env);
      const profiles = (result.results || []).map(row => ({
        id:           row.id,
        name:         row.name,
        avatar_color: row.avatar_color,
        config:       applySystemAccessDefaultsToProfileConfig(row.config ? JSON.parse(row.config) : {}, siteAccessDefaults),
        created_at:   row.created_at,
        updated_at:   row.updated_at,
      }));

      return json({ profiles });
    }

    // POST /profiles
    if (request.method === 'POST' && path === '/profiles') {
      try {
        const { name, avatar_color } = await request.json<{ name: string; avatar_color?: string }>();
        const profileId   = crypto.randomUUID();
        const now         = Date.now();
        const avatarColor = avatar_color || '#7c6fff';
        const siteAccessDefaults = await getSystemAccessConfig(env);
        const time = clock(now);
        const defaults = newProfileTimeDefaults(time.week);
        const defaultConfig = { ...buildDefaultConfig(siteAccessDefaults), ...defaults.config };
        const configStr = JSON.stringify(stripDerivedSiteAccessFields(defaultConfig));
        const { templates, weeks } = materialize(defaults.templates, {}, time);

        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO profiles (id, account_id, name, avatar_color, config, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          ).bind(profileId, accountId, name, avatarColor, configStr, now, now),
          env.DB.prepare(
            `INSERT INTO usage_plan_templates_v1 (profile_id, revision, data_json, mutation_id, updated_at)
             VALUES (?, 1, ?, ?, ?)`
          ).bind(profileId, JSON.stringify({ ...templates, autoEnabledFor: profileId }), crypto.randomUUID(), now),
          ...Object.entries(weeks).map(([weekStart, plan]) => env.DB.prepare(
            `INSERT INTO usage_plan_weeks_v1 (profile_id, week_start, revision, data_json, updated_at)
             VALUES (?, ?, 1, ?, ?)`
          ).bind(profileId, weekStart, JSON.stringify(plan), now)),
        ]);

        return json({
          success: true,
          profile: {
            id:           profileId,
            name,
            avatar_color: avatarColor,
            config:       defaultConfig,
            created_at:   Math.floor(now / 1000),
            updated_at:   Math.floor(now / 1000),
          },
        });
      } catch (e: any) {
        return json({ error: 'Failed to create profile: ' + e.message }, 500);
      }
    }

    // ── 以下路由均需 profileId ──────────────────────────────────────────

    const configMatch      = path.match(/^\/profiles\/([^/]+)\/config$/);
    const sharedAccessStateMatch = path.match(/^\/profiles\/([^/]+)\/shared-access-state\/v1$/);
    const configHistoryMatch = path.match(/^\/profiles\/([^/]+)\/config-history\/v1$/);
    const defaultsMatch    = path.match(/^\/profiles\/([^/]+)\/defaults$/);
    const devicesMatch     = path.match(/^\/profiles\/([^/]+)\/devices$/);
    const deviceIdMatch    = path.match(/^\/profiles\/([^/]+)\/devices\/([^/]+)$/);
    const deviceTokenActionMatch = path.match(/^\/profiles\/([^/]+)\/devices\/([^/]+)\/token\/(export|reset)$/);
    const recoveryRequestsMatch = path.match(/^\/profiles\/([^/]+)\/device-recovery-requests\/v1$/);
    const recoveryRequestIdMatch = path.match(/^\/profiles\/([^/]+)\/device-recovery-requests\/v1\/([^/]+)$/);
    const managedMappingsMatch = path.match(/^\/profiles\/([^/]+)\/managed-device-mappings\/v1$/);
    const profileSelfMatch = path.match(/^\/profiles\/([^/]+)$/);

    // 抽取 profileId 并验证归属
    const profileId =
      configMatch?.[1] ?? sharedAccessStateMatch?.[1] ?? configHistoryMatch?.[1] ?? defaultsMatch?.[1] ?? devicesMatch?.[1] ?? deviceIdMatch?.[1] ?? deviceTokenActionMatch?.[1] ??
      recoveryRequestsMatch?.[1] ?? recoveryRequestIdMatch?.[1] ?? managedMappingsMatch?.[1] ?? profileSelfMatch?.[1] ?? null;

    if (!profileId) return json({ error: 'Not found' }, 404);

    const owner = await env.DB.prepare(
      `SELECT id FROM profiles WHERE id = ? AND account_id = ?`
    ).bind(profileId, accountId).first<{ id: string }>();

    if (!owner) return json({ error: 'Profile not found' }, 404);

    // GET/PUT /profiles/:id/managed-device-mappings/v1
    if (managedMappingsMatch) {
      if (request.method === 'GET') {
        const rows = await env.DB.prepare(
          `SELECT m.id, m.tenant_id, m.device_policy_id, m.profile_id, m.device_id, m.status,
                  m.created_at, m.updated_at, m.last_recovered_at, d.device_name, d.last_seen
           FROM managed_device_mappings_v1 m
           LEFT JOIN devices d ON d.id = m.device_id
           WHERE m.profile_id = ?
           ORDER BY m.updated_at DESC`
        ).bind(profileId).all();
        return json({ managedDeviceMappings: rows.results || [] });
      }

      if (request.method === 'PUT') {
        const body = await request.json<ManagedDeviceMappingBody>().catch(() => ({} as ManagedDeviceMappingBody));
        const tenantId = normalizeManagedPolicyId(body.tenantId);
        const devicePolicyId = normalizeManagedPolicyId(body.devicePolicyId);
        const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
        const status = body.status === 'disabled' ? 'disabled' : 'active';
        if (!tenantId || !devicePolicyId || !deviceId) {
          return json({ error: 'tenantId, devicePolicyId and deviceId required', code: 'MANAGED_MAPPING_INVALID' }, 400);
        }
        const dev = await env.DB.prepare(
          `SELECT id FROM devices WHERE id = ? AND profile_id = ? AND COALESCE(status, 'bound') = 'bound'`
        ).bind(deviceId, profileId).first<{ id: string }>();
        if (!dev) return json({ error: 'Device not found or unbound', code: 'MANAGED_MAPPING_DEVICE_NOT_FOUND' }, 404);
        const now = Date.now();
        const existing = await env.DB.prepare(
          `SELECT id FROM managed_device_mappings_v1 WHERE tenant_id = ? AND device_policy_id = ?`
        ).bind(tenantId, devicePolicyId).first<{ id: string }>();
        if (existing) {
          await env.DB.prepare(
            `UPDATE managed_device_mappings_v1
             SET profile_id = ?, device_id = ?, status = ?, updated_at = ?
             WHERE id = ?`
          ).bind(profileId, deviceId, status, now, existing.id).run();
          return json({ success: true, id: existing.id, updated: true });
        }
        const id = crypto.randomUUID();
        await env.DB.prepare(
          `INSERT INTO managed_device_mappings_v1 (
            id, tenant_id, device_policy_id, profile_id, device_id, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(id, tenantId, devicePolicyId, profileId, deviceId, status, now, now).run();
        return json({ success: true, id, created: true });
      }

      return json({ error: 'Method not allowed' }, 405);
    }
    // GET /profiles/:id/device-recovery-requests/v1
    if (request.method === 'GET' && recoveryRequestsMatch) {
      const now = Date.now();
      const rows = await env.DB.prepare(
        `SELECT r.id, r.profile_id, r.platform, r.browser, r.extension_version, r.device_name_hint,
                r.candidate_device_id, r.candidate_count, r.status, r.message, r.created_at,
                r.updated_at, r.decided_at, r.result_device_id, d.device_name AS candidate_device_name,
                d.last_seen AS candidate_last_seen, rd.device_name AS result_device_name,
                CASE WHEN r.platform = 'windows' AND r.status = 'pending' AND r.created_at > ? THEN (
                  SELECT json_group_array(json_object('id', eligible.id, 'device_name', eligible.device_name))
                  FROM devices eligible
                  WHERE eligible.profile_id = r.profile_id AND eligible.platform = r.platform
                    AND eligible.chrome_identity_hash = r.chrome_identity_hash
                    AND COALESCE(eligible.status, 'bound') = 'bound'
                ) END AS candidate_json
         FROM device_recovery_requests_v1 r
         LEFT JOIN devices d ON d.id = r.candidate_device_id AND d.profile_id = r.profile_id
         LEFT JOIN devices rd ON rd.id = r.result_device_id AND rd.profile_id = r.profile_id
         WHERE r.profile_id = ?
         ORDER BY r.created_at DESC
         LIMIT 50`
      ).bind(now - WINDOWS_RECOVERY_TTL_MS, profileId)
        .all<Omit<DeviceRecoveryRequest, 'chrome_identity_hash'> & { candidate_json: string | null }>();
      const recoveryRequests = await Promise.all((rows.results || []).map(async ({ candidate_json, ...row }) => {
        if (row.platform !== 'windows') return { ...row, targetLocked: false, candidates: [] };
        const recovery = await readWindowsRecovery(env, row.id, row.message);
        const expiresAt = row.created_at + WINDOWS_RECOVERY_TTL_MS;
        const status = isOpenWindowsRecovery(row.status) && (!recovery || expiresAt <= now) ? 'expired' : row.status;
        const targetLocked = recovery?.targetLocked ?? false;
        const eligible: Array<{ id: string; device_name: string }> = status === 'pending' && candidate_json ? JSON.parse(candidate_json) : [];
        const candidates = targetLocked ? eligible.filter(device => device.id === row.candidate_device_id) : eligible;
        const historicalNote = row.message?.startsWith(WINDOWS_RECOVERY_PREFIX) ? null : row.message;
        return { ...row, status, message: recovery ? recovery.note : historicalNote, targetLocked, candidates, expiresAt };
      }));
      return json({ recoveryRequests });
    }

    // PATCH /profiles/:id/device-recovery-requests/v1/:requestId
    if (request.method === 'PATCH' && recoveryRequestIdMatch) {
      const requestId = recoveryRequestIdMatch[2];
      const body = await request.json<DeviceRecoveryActionBody>().catch(() => null) || {};
      const action = String(body.action || '').trim();
      const now = Date.now();

      const recovery = await env.DB.prepare(
        `SELECT id, status, candidate_device_id, platform, chrome_identity_hash, message, created_at
         FROM device_recovery_requests_v1 WHERE id = ? AND profile_id = ?`
      ).bind(requestId, profileId).first<DeviceRecoveryRequest>();
      if (!recovery) return json({ error: 'Recovery request not found' }, 404);
      if (recovery.status !== 'pending') return json({ error: 'Recovery request is not pending', code: 'RECOVERY_REQUEST_NOT_PENDING' }, 409);
      if (recovery.platform === 'windows') return decideWindowsRecovery(env, profileId, recovery, action, body, now);

      if (action === 'approve') {
        const deviceId = body.deviceId || recovery.candidate_device_id;
        if (!deviceId) return json({ error: 'deviceId required' }, 400);
        const dev = await env.DB.prepare(
          `SELECT id FROM devices WHERE id = ? AND profile_id = ? AND COALESCE(status, 'bound') = 'bound'`
        ).bind(deviceId, profileId).first<{ id: string }>();
        if (!dev) return json({ error: 'Device not found or unbound' }, 404);
        await env.DB.prepare(
          `UPDATE device_recovery_requests_v1
           SET status = 'approved', result_device_id = ?, result_profile_id = ?, message = ?, updated_at = ?, decided_at = ?
           WHERE id = ?`
        ).bind(deviceId, profileId, body.message || null, now, now, requestId).run();
        return json({ success: true, status: 'approved' });
      }

      if (action === 'create_new') {
        await env.DB.prepare(
          `UPDATE device_recovery_requests_v1
           SET status = 'approved_new', result_profile_id = ?, message = ?, updated_at = ?, decided_at = ?
           WHERE id = ?`
        ).bind(profileId, body.message || null, now, now, requestId).run();
        return json({ success: true, status: 'approved_new' });
      }

      if (action === 'ignore' || action === 'reject') {
        await env.DB.prepare(
          `UPDATE device_recovery_requests_v1
           SET status = 'ignored', message = ?, updated_at = ?, decided_at = ?
           WHERE id = ?`
        ).bind(body.message || null, now, now, requestId).run();
        return json({ success: true, status: 'ignored' });
      }

      return json({ error: 'Unsupported recovery action', code: 'UNSUPPORTED_RECOVERY_ACTION' }, 400);
    }

    // GET /profiles/:id/config-history/v1
    if (request.method === 'GET' && configHistoryMatch) {
      const rows = await env.DB.prepare(
        `SELECT previous_version, version, config_json, config_hash, changed_keys_json,
                updated_by_account_id, source_action, request_id, created_at
           FROM profile_config_history_v1
          WHERE profile_id = ?
          ORDER BY version DESC
          LIMIT 100`
      ).bind(profileId).all<any>();
      const history = (rows.results || []).map((row: any) => {
        let config: unknown = null;
        let changedKeys: unknown = [];
        try { config = JSON.parse(String(row.config_json || '{}')); } catch {}
        try { changedKeys = JSON.parse(String(row.changed_keys_json || '[]')); } catch {}
        return {
          previousVersion: Number(row.previous_version || 0),
          version: Number(row.version || 0),
          config,
          configHash: String(row.config_hash || ''),
          changedKeys: Array.isArray(changedKeys) ? changedKeys : [],
          updatedByAccountId: row.updated_by_account_id || null,
          sourceAction: String(row.source_action || 'unattributed_update'),
          requestId: row.request_id || null,
          createdAt: Number(row.created_at || 0),
        };
      });
      return json({ profileId, history });
    }

    // GET /profiles/:id/shared-access-state/v1?date=YYYY-MM-DD — read-only shadow projection.
    if (request.method === 'GET' && sharedAccessStateMatch) {
      const policy = await readSharedAccessPolicyV2ForChild(env.DB, accountId, profileId, env.SHARED_ACCESS_EXECUTION_ENABLED === 'true');
      if (!policy) return json({ error: 'Profile not found' }, 404);
      const date = new URL(request.url).searchParams.get('date') || new Date(Date.now()+28_800_000).toISOString().slice(0,10);
      try {
        const identity=await createSharedAccessPolicyIdentityV2(policy);
        const state=await readQuotaManagementState(env,accountId,profileId,date,policy);
        const current=await readSharedAccessPolicyV2ForChild(env.DB,accountId,profileId,env.SHARED_ACCESS_EXECUTION_ENABLED==='true');
        if(!current)return json({error:'Profile not found'},404);
        if(JSON.stringify(await createSharedAccessPolicyIdentityV2(current))!==JSON.stringify(identity))
          return json({code:'SHARED_ACCESS_POLICY_CHANGED'},409);
        const response=json({profileId,...state});response.headers.set('Cache-Control','no-store');return response;
      } catch (error) {
        const code=error instanceof Error&&['INVALID_DATE','CHILD_NOT_FOUND','SHARED_ACCESS_SOURCE_LIMIT'].includes(error.message)
          ?error.message:'SHARED_ACCESS_STATE_UNAVAILABLE';
        return json({code},code==='INVALID_DATE'?400:code==='CHILD_NOT_FOUND'?404:503);
      }
    }

    // GET /profiles/:id/config
    if (request.method === 'GET' && configMatch) {
      const row = await env.DB.prepare(
        `SELECT config, version, updated_at FROM profiles WHERE id = ?`
      ).bind(profileId).first<{ config: string; version: number; updated_at: number }>();

      const siteAccessDefaults = await getSystemAccessConfig(env);
      const config = applySystemAccessDefaultsToProfileConfig(row?.config ? JSON.parse(row.config) : {}, siteAccessDefaults);

      // 懒迁移：旧全局 timeWindows → per-day 结构（内存中，不写入 DB）
      migrateLegacyTimeWindows(config);

      // 注入派生的 onlineWindows（只读，不写入 DB）
      injectDerivedOnlineWindows(config);

      // 注入有效 timeQuota（日配额主读模型，只读，不写入 DB）
      injectEffectiveTimeQuota(config);

      // 返回时包含 custom 字段（如已存在），不触发写 DB
      return json({
        data:       config,
        version:    Number(row?.version || 0),
        updated_at: row?.updated_at || 0,
        profile_id: profileId,
      });
    }

    // GET /profiles/:id/defaults — 返回系统配置清单（只读）
    if (request.method === 'GET' && defaultsMatch) {
      const siteAccessDefaults = await getSystemAccessConfig(env);
      return json(systemAccessDefaultsResponse(siteAccessDefaults));
    }

    // PUT /profiles/:id/config — 受控 merge 写入，防止残缺配置覆盖丢失字段
    if (request.method === 'PUT' && configMatch) {
      try {
        const body = await request.json<ProfileConfigUpdateBody>();
        const { data } = body;
        if (!data || typeof data !== 'object') {
          return json({ error: 'Invalid config data' }, 400);
        }

        const expectedVersion = body.expectedVersion;
        if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
          return json({
            error: 'expectedVersion is required',
            code: 'PROFILE_CONFIG_EXPECTED_VERSION_REQUIRED',
          }, 428);
        }

        const now = Date.now();

        // 1. 读取现有 config
        const existing = await env.DB.prepare(
          `SELECT config, version, updated_at FROM profiles WHERE id = ?`
        ).bind(profileId).first<{ config: string; version: number; updated_at: number }>();

        if (!existing) return json({ error: 'Profile not found' }, 404);
        const currentVersion = Number(existing.version || 0);
        if (expectedVersion !== currentVersion) {
          return json({
            error: 'Profile config has changed; reload before saving',
            code: 'PROFILE_CONFIG_VERSION_CONFLICT',
            currentVersion,
            updated_at: existing.updated_at || 0,
          }, 409);
        }

        const existingConfig = existing?.config ? JSON.parse(existing.config) : {};

        // 2. 受控 merge：schema defaults → existing → incoming
        //    使用 buildSchemaDefaults() 而非 buildDefaultConfig()
        //    确保推荐网站名单不会在 merge 中被反复注入
        const siteAccessDefaults = await getSystemAccessConfig(env);
        const compositeSystemDefaults = mergeWithDefaults(siteAccessDefaults.defaultUserCompositeSites || [], siteAccessDefaults.defaultCompositeSites);
        const incomingConfig = data as Record<string, unknown>;
        // 仅调整累计提醒时不把旧档案的默认值、派生网站清单或时段归一化写回。
        const restPatch = incomingConfig.restConfig as Record<string, unknown> | undefined;
        const reminderOnly = Object.keys(incomingConfig).length === 1 && restPatch
          && Object.keys(restPatch).length > 0 && Object.keys(restPatch).every(key =>
            ['dailyReminderEnabled', 'firstReminderMinutes', 'repeatReminderMinutes'].includes(key));
        const mergedConfig: Record<string, unknown> = reminderOnly
          ? structuredClone(existingConfig)
          : { ...buildSchemaDefaults(), ...existingConfig };

        // 白名单字段：只允许前端修改以下字段
        const ALLOWED_KEYS = new Set([
          'version', 'mode', 'enabled',
          'studyList', 'compositeList', 'unsafeList', 'restrictedEntertainmentList',
          'customStudyList', 'customCompositeList', 'customRestrictedEntertainmentList', 'customBlockedSites',
          'dailyOnlineQuota', 'dailyStudyQuota', 'dailyRestQuota',
          'dailyUndeterminedQuota', 'weeklyRestQuota',
          'domainQuotas', 'classificationRules', 'siteClassificationRulesV1', 'siteUsageClassificationRulesV1',
          'quotaState', 'schedule',
          'restConfig', 'autonomyConfig', 'forcedUsePolicyV1', 'downtimeConfig', 'autoStudyConfig', 'compositeReviewConfig',
          'clientLoggingPolicyV1',
          'timeQuota', 'timeWindows', 'sharedAccessRolloutV1',
        ]);

        if (Object.hasOwn(incomingConfig, 'downtimeConfig')) {
          const error = validateDowntimeConfig(incomingConfig.downtimeConfig);
          if (error) return json({ error, code: 'INVALID_DOWNTIME_CONFIG' }, 400);
          incomingConfig.downtimeConfig = normalizeDowntimeConfig(incomingConfig.downtimeConfig);
        }
        if (Object.hasOwn(incomingConfig, 'sharedAccessRolloutV1')) {
          const rollout = normalizeSharedAccessRolloutV1(incomingConfig.sharedAccessRolloutV1);
          if (!rollout) return json({code:'INVALID_SHARED_ACCESS_ROLLOUT'},400);
          if (rollout.stage === 'shared' && (env.SHARED_ACCESS_EXECUTION_ENABLED !== 'true'
            || env.SHARED_WEB_CONTRIBUTIONS_ENABLED !== 'true' || !env.SHARED_WEB_SOURCE_BINDING_PRIVATE_JWK))
            return json({code:'SHARED_ACCESS_EXECUTION_NOT_ENABLED'},409);
          incomingConfig.sharedAccessRolloutV1 = rollout;
        }
        if (Object.hasOwn(incomingConfig, 'siteUsageClassificationRulesV1')) {
          const usageRules = normalizeOtherUsageRules(incomingConfig.siteUsageClassificationRulesV1,
            existingConfig.siteUsageClassificationRulesV1, now);
          if (!usageRules.ok) return json({ error: 'Invalid other usage rules', code: 'INVALID_OTHER_USAGE_RULES' }, 400);
          incomingConfig.siteUsageClassificationRulesV1 = usageRules.rules;
        }
        const reviewError = validateCompositeReviewConfig(incomingConfig);
        if (reviewError) return json({ error: reviewError, code: 'INVALID_COMPOSITE_REVIEW_CONFIG' }, 400);
        const loggingPolicy = incomingConfig.clientLoggingPolicyV1 as any;
        if (loggingPolicy?.policyVersion === 2 &&
            (!['warning', 'error'].includes(loggingPolicy.uploadMinLevel) ||
             (loggingPolicy.infoExpiresAt != null && (!Number.isFinite(loggingPolicy.infoExpiresAt) || loggingPolicy.infoExpiresAt > Date.now() + 30 * 86400000)))) {
          return json({ error: 'Invalid layered logging policy', code: 'INVALID_LOGGING_POLICY' }, 400);
        }
        const auditRequest = loggingPolicy?.quotaAuditRequest;
        const previousRequest = (mergedConfig.clientLoggingPolicyV1 as any)?.quotaAuditRequest;
        if (auditRequest && JSON.stringify(auditRequest) !== JSON.stringify(previousRequest)) {
          if (auditRequest.requestId === previousRequest?.requestId) {
            return json({ error: 'An audit request ID is immutable; create a new request', code: 'IMMUTABLE_AUDIT_REQUEST' }, 400);
          }
          if (!validateQuotaAuditRequest(auditRequest) || !loggingPolicy.uploadEnabled ||
              (loggingPolicy.expiresAt && loggingPolicy.expiresAt <= Date.now()) ||
              (loggingPolicy.targetDeviceIds?.length && !loggingPolicy.targetDeviceIds.includes(auditRequest.deviceId))) {
            return json({ error: 'Invalid or unauthorized quota audit request', code: 'INVALID_QUOTA_AUDIT_REQUEST' }, 400);
          }
          const auditDevice = await env.DB.prepare('SELECT id FROM devices WHERE id = ? AND profile_id = ?')
            .bind(auditRequest.deviceId, profileId).first();
          if (!auditDevice) return json({ error: 'Audit device not found' }, 404);
        }
        const sourceAction = normalizeProfileConfigSourceAction(body.sourceAction);
        const shouldValidateSiteAccess = Object.keys(incomingConfig).some((key) => SITE_ACCESS_CONFIG_KEYS.has(key));
        const incomingQuotaValidationError = validateTimeQuota(incomingConfig);
        if (incomingQuotaValidationError) {
          return json({ error: 'Invalid timeQuota: ' + incomingQuotaValidationError }, 400);
        }
        const incomingRestConfigValidationError = validateRestConfig(incomingConfig);
        if (incomingRestConfigValidationError) {
          return json({ error: 'Invalid restConfig: ' + incomingRestConfigValidationError }, 400);
        }
        const incomingAutonomyConfigValidationError = validateAutonomyConfig(incomingConfig);
        if (incomingAutonomyConfigValidationError) {
          return json({ error: 'Invalid autonomyConfig: ' + incomingAutonomyConfigValidationError }, 400);
        }
        const incomingForcedUseValidationError = validateForcedUsePolicy(incomingConfig);
        if (incomingForcedUseValidationError) {
          return json({ error: 'Invalid forcedUsePolicyV1: ' + incomingForcedUseValidationError }, 400);
        }

        for (const [key, value] of Object.entries(incomingConfig)) {
          if (ALLOWED_KEYS.has(key)) {
            if (key === 'timeQuota' && value && typeof value === 'object' && !Array.isArray(value)) {
              const currentQuota = (mergedConfig.timeQuota as any) || {};
              const incomingQuota = value as any;
              mergedConfig.timeQuota = {
                ...currentQuota,
                ...incomingQuota,
                daily: incomingQuota.daily === undefined
                  ? currentQuota.daily
                  : { ...(currentQuota.daily || {}), ...(incomingQuota.daily || {}) },
                weekly: incomingQuota.weekly === undefined
                  ? currentQuota.weekly
                  : { ...(currentQuota.weekly || {}), ...(incomingQuota.weekly || {}) },
              };
            } else if ((key === 'restConfig' || key === 'autonomyConfig') && value && typeof value === 'object' && !Array.isArray(value)) {
              mergedConfig[key] = {
                ...((mergedConfig[key] as Record<string, unknown>) || {}),
                ...(value as Record<string, unknown>),
              };
            } else {
              mergedConfig[key] = value;
            }
          }
        }

        if (Object.hasOwn(incomingConfig, 'restConfig')) {
          const rule = mergedConfig.restConfig as Record<string, unknown>;
          if (rule.dailyReminderEnabled === true && rule.firstReminderMinutes !== null &&
              (rule.firstReminderMinutes === undefined || rule.repeatReminderMinutes === undefined || validateRestConfig(mergedConfig))) {
            return json({ error: '请同时提供有效的首次和重复提醒分钟数' }, 400);
          }
        }
        const forcedUseExecutionError = validateForcedUseExecutionConfig(mergedConfig, incomingConfig);
        if (forcedUseExecutionError) {
          return json({ error: forcedUseExecutionError, code: 'FORCED_USE_REQUIRES_V2_ACCOUNTING' }, 400);
        }

        rebuildProfileSiteLists(mergedConfig, siteAccessDefaults, compositeSystemDefaults);

        // 5. 若提交了 timeQuota，尝试无损同步 legacy 配额字段（仅当七天完全一致时）
        syncLegacyQuota(mergedConfig);

        // 6. 归一化空数组为 null（UI 清除后恢复 unrestricted）
        normalizeEmptyArraysToNull(mergedConfig);

        // 7. 校验时间配额和时间窗口合法性
        const quotaValidationError = validateTimeQuota(mergedConfig);
        if (quotaValidationError) {
          return json({ error: 'Invalid timeQuota: ' + quotaValidationError }, 400);
        }
        const validationError = validateTimeWindows(mergedConfig);
        if (validationError) {
          return json({ error: 'Invalid timeWindows: ' + validationError }, 400);
        }

        if (shouldValidateSiteAccess) {
          const conflicts = profileSiteConflictPairs(mergedConfig);
          if (conflicts.size && sourceAction === 'site_access_save') {
            const previous = { ...buildSchemaDefaults(), ...existingConfig };
            rebuildProfileSiteLists(previous, siteAccessDefaults, compositeSystemDefaults);
            for (const key of profileSiteConflictPairs(previous).keys()) conflicts.delete(key);
          }
          if (conflicts.size) {
            return json({
              error: 'SITE_ACCESS_CONFLICT',
              message: '同一网站不能同时出现在不同归类中',
              conflicts: [...conflicts.values()],
            }, 400);
          }
        }

        // 8. 清理派生字段，不持久化 source-of-truth
        //    onlineWindows 由 GET 时重新计算注入
        const daily = (mergedConfig.timeWindows as any)?.daily;
        if (daily) {
          const days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
          for (const day of days) {
            if (daily[day]?.onlineWindows !== undefined) {
              delete daily[day].onlineWindows;
            }
          }
        }

        // 9. 保护运行时状态字段（不应被前端或默认值覆盖）
        const PROTECTED_KEYS = ['adminPasswordHash', 'isInitialized', 'lockedDomains', 'updatedAt'];
        for (const key of PROTECTED_KEYS) {
          if (existingConfig[key] !== undefined) {
            mergedConfig[key] = existingConfig[key];
          }
        }

        const persisted = reminderOnly
          ? { ...existingConfig, restConfig: mergedConfig.restConfig }
          : stripDerivedSiteAccessFields(mergedConfig);
        const configStr = JSON.stringify(persisted);

        if (configStr === existing.config) {
          return json({ success: true, noChange: true, version: currentVersion, updated_at: existing.updated_at || 0 });
        }

        const nextVersion = currentVersion + 1;
        const requestId = profileConfigRequestId(request);
        const auditConfig = canonicalAuditJson(JSON.parse(configStr));
        const auditHash = await sha256Hex(auditConfig);
        const changedKeysJson = JSON.stringify(changedAuditKeys(existingConfig, JSON.parse(configStr)));
        const resets=body.explicitSiteResets;
        if(resets!==undefined){
          if(sourceAction!=='site_access_save'||!Array.isArray(resets)||resets.some(value=>{
            if(typeof value!=='string'||!value.trim()||/[*/?#]/.test(value))return true;
            const target=normalizeSiteClassificationTarget(value);
            if(!target.ok||target.targetType!=='host'||!target.normalizedValue)return true;
            const name=target.normalizedValue.replace(/^(www|m)\./,'');
            return !!PROTECTED_SYSTEM_SITE_CLASSIFICATIONS[name];
          }))return json({code:'INVALID_EXPLICIT_SITE_RESET'},400);
        }
        const blockedBefore=configuredBlockedHosts(existingConfig);
        const blockedAfter=configuredBlockedHosts(JSON.parse(configStr));
        const removed=blockedBefore.filter(host=>!blockedAfter.includes(host));
        const decisions = sourceAction==='site_access_save'
          ? webDecisionChanges(existingConfig,JSON.parse(configStr),data,resets) : [];
        for(const host of blockedAfter)if(!blockedBefore.includes(host)&&!decisions.some(item=>item.host===host))
          decisions.push({host,decision:'blocked'});
        for(const host of removed)if(!decisions.some(item=>item.host===host))decisions.push({host,decision:'unclassified'});
        for(const item of decisions)if(item.decision==='unclassified'){
          // 取消用途覆盖或自定义细则不解除继承的权限，按保留的访问分类恢复。
          const fallback=resolveSiteAccessClassification(mergedConfig,[],item.host).classification;
          if(fallback==='rejected'||fallback==='rest')item.decision='restricted';
          else if(fallback&&['restricted','blocked','study','composite'].includes(fallback))item.decision=fallback;
        }

        const results = await env.DB.batch([
          env.DB.prepare(
            `UPDATE profiles SET config = ?, version = ?, updated_at = ? WHERE id = ? AND version = ?`
          ).bind(configStr, nextVersion, now, profileId, currentVersion),
          env.DB.prepare(
            `INSERT INTO profile_config_history_v1
               (id, profile_id, previous_version, version, config_json, config_hash,
                changed_keys_json, updated_by_account_id, source_action, request_id, created_at)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
              WHERE changes()=1 AND EXISTS (
                SELECT 1 FROM profiles
                 WHERE id = ? AND version = ? AND updated_at = ? AND config = ?
              )
             ON CONFLICT(profile_id, version) DO UPDATE SET
               config_json = excluded.config_json,
               config_hash = excluded.config_hash,
               changed_keys_json = excluded.changed_keys_json,
               updated_by_account_id = excluded.updated_by_account_id,
               source_action = excluded.source_action,
               request_id = excluded.request_id`
          ).bind(
            crypto.randomUUID(), profileId, currentVersion, nextVersion, auditConfig, auditHash,
            changedKeysJson, accountId, sourceAction, requestId, now,
            profileId, nextVersion, now, configStr
          ),
          ...(decisions.length && await webWrites(env,profileId,now) ? [env.DB.prepare(`INSERT INTO effective_web_decisions_v1(profile_id,host,decision,at_ms,profile_version)
            SELECT ?1,json_extract(value,'$.host'),json_extract(value,'$.decision'),?2,?4 FROM json_each(?3)
            WHERE EXISTS (SELECT 1 FROM profile_config_history_v1 WHERE profile_id=?1 AND version=?4 AND request_id IS ?5)
            AND changes()=1`).bind(profileId,now,JSON.stringify(decisions),nextVersion,requestId)] : []),
        ]);

        const updated = Number((results[0] as any)?.meta?.changes || 0);
        // D1 includes audit-trigger writes in changes; CAS still affects at most one profile.
        // Only zero writes proves the expectedVersion guard did not match.
        if (!Number.isSafeInteger(updated) || updated < 1) {
          const latest = await env.DB.prepare(
            `SELECT version, updated_at FROM profiles WHERE id = ?`
          ).bind(profileId).first<{ version: number; updated_at: number }>();
          return json({
            error: 'Profile config has changed; reload before saving',
            code: 'PROFILE_CONFIG_VERSION_CONFLICT',
            currentVersion: Number(latest?.version || currentVersion),
            updated_at: latest?.updated_at || 0,
          }, 409);
        }

        return json({ success: true, version: nextVersion, updated_at: now });
      } catch (e: any) {
        return json({ error: 'Failed to update config: ' + e.message }, 500);
      }
    }

    // POST /profiles/:id/devices - 云端主动创建受管或预绑定设备
    if (request.method === 'POST' && devicesMatch) {
      const body = await request.json<CreateDeviceBody>().catch(() => ({} as CreateDeviceBody));
      const deviceId = crypto.randomUUID();
      const deviceToken = generateDeviceToken();
      const now = Date.now();
      const deviceName = trimString(body.device_name, 64) || 'Managed Chrome Extension';
      const platform = normalizePlatform(body.platform);
      const browser = trimString(body.browser, 64) || 'Chrome';
      await env.DB.prepare(
        `INSERT INTO devices (id, profile_id, device_token, device_name, last_seen, created_at, platform, browser, recovery_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(deviceId, profileId, deviceToken, deviceName, now, now, platform, browser, 'cloud_created').run();
      return json({
        success: true,
        profile_id: profileId,
        device_id: deviceId,
        device_token: deviceToken,
        device: {
          id: deviceId,
          profile_id: profileId,
          device_name: deviceName,
          platform,
          browser,
          created_at: now,
          status: 'bound',
        },
      });
    }
    // GET /profiles/:id/devices
    if (request.method === 'GET' && devicesMatch) {
      // Try to include monitoring_enabled (added in migration 002); fall back if column missing
      let devices: any[] = [];
      try {
        const result = await env.DB.prepare(
          `SELECT id, device_name, last_seen, monitoring_enabled, created_at, status, unbound_at,
                  platform, browser, identity_linked_at, last_recovered_at, recovery_status,
                  CASE WHEN chrome_identity_hash IS NOT NULL AND chrome_identity_hash != '' THEN 1 ELSE 0 END AS chrome_identity_linked
           FROM devices WHERE profile_id = ? AND COALESCE(status, 'bound') = 'bound' ORDER BY last_seen DESC`
        ).bind(profileId).all<{
          id: string; device_name: string; last_seen: number;
          monitoring_enabled: number; created_at: number; status?: string; unbound_at?: number;
          platform?: string; browser?: string; identity_linked_at?: number; last_recovered_at?: number; recovery_status?: string; chrome_identity_linked?: number;
        }>();
        devices = result.results || [];
      } catch (_) {
        // Fallback: column not yet migrated
        const result = await env.DB.prepare(
          `SELECT id, device_name, last_seen, created_at
           FROM devices WHERE profile_id = ? ORDER BY last_seen DESC`
        ).bind(profileId).all<{
          id: string; device_name: string; last_seen: number; created_at: number;
        }>();
        devices = (result.results || []).map(d => ({ ...d, monitoring_enabled: 1 }));
      }

      return json({ devices });
    }

    // POST /profiles/:id/devices/:deviceId/token/export|reset
    if (request.method === 'POST' && deviceTokenActionMatch) {
      const deviceId = deviceTokenActionMatch[2];
      const action = deviceTokenActionMatch[3];
      const dev = await env.DB.prepare(
        `SELECT id, profile_id, device_token, device_name, status FROM devices WHERE id = ? AND profile_id = ?`
      ).bind(deviceId, profileId).first<{ id: string; profile_id: string; device_token: string; device_name?: string; status?: string }>();
      if (!dev) return json({ error: 'Device not found', code: 'DEVICE_NOT_FOUND' }, 404);
      if ((dev.status || 'bound') === 'unbound') {
        return json({ error: 'Device is unbound; create a new device or bind again before exporting token', code: 'DEVICE_UNBOUND' }, 409);
      }

      let deviceToken = dev.device_token;
      if (action === 'reset') {
        deviceToken = generateDeviceToken();
        await env.DB.prepare(
          `UPDATE devices SET device_token = ?, recovery_status = ?, last_recovered_at = ? WHERE id = ? AND profile_id = ?`
        ).bind(deviceToken, 'token_reset', Date.now(), deviceId, profileId).run();
      }

      return json({
        success: true,
        action,
        profile_id: profileId,
        device_id: deviceId,
        device_name: dev.device_name || null,
        device_token: deviceToken,
      });
    }
    // PATCH /profiles/:id/devices/:deviceId - 重命名设备 或 切换监控
    if (request.method === 'PATCH' && deviceIdMatch) {
      const deviceId = deviceIdMatch[2];

      const dev = await env.DB.prepare(
        `SELECT id FROM devices WHERE id = ? AND profile_id = ?`
      ).bind(deviceId, profileId).first<{ id: string }>();

      if (!dev) return json({ error: 'Device not found' }, 404);

      try {
        const body = await request.json<{ name?: string; monitoring_enabled?: number }>();
        const updates: string[] = [];
        const bindings: unknown[] = [];

        if (body.name !== undefined) {
          const trimmed = body.name.trim().slice(0, 64);
          if (!trimmed) return json({ error: 'name cannot be empty' }, 400);
          updates.push('device_name = ?');
          bindings.push(trimmed);
        }
        if (body.monitoring_enabled !== undefined) {
          // Check column exists before adding to update (migration 002)
          try {
            await env.DB.prepare(`SELECT monitoring_enabled FROM devices LIMIT 1`).first();
            updates.push('monitoring_enabled = ?');
            bindings.push(body.monitoring_enabled ? 1 : 0);
          } catch (_) { /* column not yet migrated, skip */ }
        }

        if (updates.length === 0) return json({ error: 'name or monitoring_enabled required' }, 400);

        bindings.push(deviceId);
        await env.DB.prepare(
          `UPDATE devices SET ${updates.join(', ')} WHERE id = ?`
        ).bind(...bindings).run();

        return json({ success: true });
      } catch (e: any) {
        return json({ error: 'Failed to update device: ' + e.message }, 500);
      }
    }

    // DELETE /profiles/:id/devices/:deviceId - 解绑设备
    if (request.method === 'DELETE' && deviceIdMatch) {
      const deviceId = deviceIdMatch[2];

      const dev = await env.DB.prepare(
        `SELECT id FROM devices WHERE id = ? AND profile_id = ?`
      ).bind(deviceId, profileId).first<{ id: string }>();

      if (!dev) return json({ error: 'Device not found' }, 404);

      await env.DB.prepare(
        `UPDATE devices SET status = 'unbound', unbound_at = ? WHERE id = ?`
      ).bind(Date.now(), deviceId).run();

      return json({ success: true });
    }

    // PATCH /profiles/:id - 编辑档案（名称、头像颜色）
    if (request.method === 'PATCH' && profileSelfMatch) {
      try {
        const { name, avatar_color } = await request.json<{ name?: string; avatar_color?: string }>();
        if (!name && !avatar_color) return json({ error: 'name or avatar_color required' }, 400);

        const updates: string[] = [];
        const bindings: unknown[] = [];

        if (name) {
          const trimmed = name.trim().slice(0, 50);
          if (!trimmed) return json({ error: 'name cannot be empty' }, 400);
          updates.push('name = ?');
          bindings.push(trimmed);
        }
        if (avatar_color) {
          updates.push('avatar_color = ?');
          bindings.push(avatar_color);
        }

        bindings.push(profileId);
        await env.DB.prepare(
          `UPDATE profiles SET ${updates.join(', ')} WHERE id = ?`
        ).bind(...bindings).run();

        const updatedProfile = await env.DB.prepare(
          `SELECT id, name, avatar_color, config, created_at, updated_at
           FROM profiles WHERE id = ?`
        ).bind(profileId).first<{
          id: string; name: string; avatar_color: string;
          config: string; created_at: number; updated_at: number;
        }>();

        return json({
          success: true,
          profile: {
            id:           updatedProfile.id,
            name:         updatedProfile.name,
            avatar_color: updatedProfile.avatar_color,
            config:       updatedProfile.config ? JSON.parse(updatedProfile.config) : null,
            created_at:   updatedProfile.created_at,
            updated_at:   updatedProfile.updated_at,
          },
        });
      } catch (e: any) {
        return json({ error: 'Failed to update profile: ' + e.message }, 500);
      }
    }

    // DELETE /profiles/:id - 删除档案（级联删除设备、统计数据）
    if (request.method === 'DELETE' && profileSelfMatch) {
      try {
        // 1. 删除关联设备
        await env.DB.prepare(`DELETE FROM devices WHERE profile_id = ?`).bind(profileId).run();

        // 2. 删除统计数据
        await env.DB.prepare(`DELETE FROM stats WHERE profile_id = ?`).bind(profileId).run();

        // 3. 删除 R2 sessions（列出并批量删除）
        try {
          const listed = await env.SESSION_FILES.list({ prefix: `sessions/${profileId}/` });
          for (const obj of listed.objects) {
            await env.SESSION_FILES.delete(obj.key);
          }
        } catch (e) {
          // R2 删除失败不阻止整体操作
        }

        // 4. 删除 Profile 本身
        await env.DB.batch([
          env.DB.prepare(`DELETE FROM profiles WHERE id = ? AND account_id = ?`).bind(profileId, accountId),
          nativeChildDeletedOutboxStatement(env, accountId, profileId),
          appRuntimeChildDeletedOutboxStatement(env, accountId, profileId),
        ]);

        return json({ success: true });
      } catch (e: any) {
        return json({ error: 'Failed to delete profile: ' + e.message }, 500);
      }
    }

    return json({ error: 'Not found' }, 404);
  },
};
