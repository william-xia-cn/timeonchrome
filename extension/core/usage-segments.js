// core/usage-segments.js — 终端用量分段结算引擎
//
// 职责：
// - 创建不可变的 usage_segments_v1 条目
// - 增量更新 daily_usage_stats_v1 物化聚合
// - 标记 segment 和 stats 同步出站为脏
// - 按本地日期边界处理跨日分段拆分
// - 按保留期清理旧 segments 和聚合
//
// 调用者：
// - runtime/session.js   → transitionState, checkpoint, UI flush close
// - runtime/recovery.js  → lifecycle recovery close
// - background.js        → tab close, monitoring off

import { evaluateSuspectSegment } from './suspect-segments.js';
import { sanitizeIncognitoForPersistence } from './incognito-persistence.js';
import { hashUsageSegmentContent, isUsageSegmentContentHash } from './usage-segment-integrity.js';
import { budgetedLocalSet, runStorageMutation } from '../infra/storage-budget.js';
import { hashDeviceAccountValue } from './device-account-v2.js';

const sanitizePersistence = typeof sanitizeIncognitoForPersistence === 'function'
  ? sanitizeIncognitoForPersistence
  : (value) => value;
const localStorageSet = (items, options = {}) => typeof budgetedLocalSet === 'function'
  ? budgetedLocalSet(items, { priority: 'ledger', source: 'usage_ledger', ...options })
  : chrome.storage.local.set(items);
const runUsageStorageMutation = typeof runStorageMutation === 'function'
  ? runStorageMutation
  : async (task) => task({
      get: (keys = null) => chrome.storage.local.get(keys),
      set: (items) => chrome.storage.local.set(items),
      remove: (keys) => chrome.storage.local.remove(keys),
      getBytesInUse: (keys = null) => chrome.storage.local.getBytesInUse?.(keys) || 0,
    });

let persistedSegmentObserver = null;
const derivedSegmentObservers = new Set();

export function registerPersistedUsageSegmentObserver(observer) {
  persistedSegmentObserver = typeof observer === 'function' ? observer : null;
}

export function subscribePersistedUsageSegments(observer) {
  if (typeof observer !== 'function') throw new TypeError('observer must be a function');
  derivedSegmentObservers.add(observer);
  return () => derivedSegmentObservers.delete(observer);
}

// ── 常量 ─────────────────────────────────────────────────────────────────────────

const USAGE_SEGMENTS_KEY = 'usage_segments_v1';
const SEGMENT_INDEX_KEY = 'usage_segments_index_v1';
const DAILY_STATS_KEY = 'daily_usage_stats_v1';
const HOURLY_STATS_KEY = 'hourly_usage_stats_v1';
const SEGMENT_OUTBOX_KEY = 'segment_sync_outbox_v1';
const STATS_OUTBOX_KEY = 'stats_sync_outbox_v1';
const HOURLY_STATS_OUTBOX_KEY = 'hourly_stats_sync_outbox_v1';
const TARGET_STATS_OUTBOX_KEY = 'target_stats_sync_outbox_v1';
const HOURLY_TARGET_STATS_OUTBOX_KEY = 'hourly_target_stats_sync_outbox_v1';
export const USAGE_SETTLEMENT_JOURNAL_KEY = 'usage_settlement_journal_v1';
export const USAGE_COMPACTED_FACTS_KEY = 'usage_compacted_facts_v1';
const MAX_USAGE_SETTLEMENT_JOURNAL_BYTES = 48 * 1024;
const USAGE_LEDGER_RECONCILIATION_KEY = 'usage_ledger_reconciliation_v1';
const USAGE_LEDGER_RECONCILIATION_VERSION = 1;

const DEFAULT_RETENTION_DAYS = 365;
const MAX_STORED_RETRY_COUNT = 1000;

export function normalizeUploadErrorCode(error) {
  const raw = String(error?.message || error || 'unknown_error').trim();
  const lower = raw.toLowerCase();
  const httpMatch = lower.match(/(?:http(?:\s+error)?[:\s_-]*|status[:\s_-]*)(\d{3})/);
  if (httpMatch) return 'http_' + httpMatch[1];
  if (/\b503\b|service unavailable/.test(lower)) return 'http_503';
  if (/\b429\b|too many requests/.test(lower)) return 'http_429';
  if (/abort|aborted/.test(lower)) return 'request_aborted';
  if (/timed?\s*out|timeout/.test(lower)) return 'request_timeout';
  if (/failed to fetch|fetch failed|networkerror|network error|network request failed/.test(lower)) return 'fetch_failed';
  if (/^[a-z0-9_:-]{1,64}$/.test(lower)) return lower.replace(/[:-]+/g, '_');
  return 'unknown_error';
}

// 计入活跃时长的源状态
const COUNTED_STATES = new Set(['ACTIVE', 'BACKGROUND_ACTIVE', 'PIP_ACTIVE']);

// channel 映射
const STATE_TO_CHANNEL = {
  ACTIVE: 'active',
  BACKGROUND_ACTIVE: 'backgroundMedia',
  PIP_ACTIVE: 'pip',
};

const DESCRIPTION_SOURCES = new Set([
  'chrome_event',
  'timer',
  'ui_action',
  'recovery',
  'mode_boundary',
  'media',
  'debug',
  'unknown',
]);

const TARGET_SNAPSHOT_FIELDS = [
  'managedTargetId',
  'managedTargetType',
  'managedTargetNamespace',
  'managedTargetValue',
  'managedTargetLabelAtTime',
  'targetSourceAtTime',
  'targetRuleId',
  'targetMatchLevel',
  'targetClassificationAtTime',
  'quotaBucketAtTime',
];

// ── 纯函数：segment ID 生成 ─────────────────────────────────────────────────────

/**
 * 生成确定性的 segment ID。
 * 使用所有相关字段的复合键的 64 位哈希（16 个十六进制字符）。
 * 相同的输入总是产生相同的 ID — 实现重复数据删除和幂等性。
 */
export function generateSegmentId(input) {
  const composite = [
    input.profileId || '',
    input.deviceId || '',
    input.date || '',
    String(input.startMs || 0),
    String(input.endMs || 0),
    input.domain || '',
    input.channel || '',
    input.mode || '',
    input.sourceState || '',
    input.settlementReason || '',
    input.parentSegmentId || '',
    String(input.partIndex || 0),
  ].join('::');

  const hash = hash64(composite);
  const dateStr = (input.date || '19700101').replace(/-/g, '');
  return `seg-${dateStr}-${hash}`;
}

/**
 * 64 位哈希（16 个十六进制字符）— 确定性，不依赖 crypto。
 * 对重复数据删除足够；不是加密安全的。
 */
function hash64(input) {
  // 32 位 FNV-1a 哈希，带种子偏移
  function fnv1a(str, seed) {
    let h = (0x811c9dc5 ^ seed) >>> 0;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
      h = (h >>> 0);
    }
    return h;
  }

  const upper = fnv1a(input, 0).toString(16).padStart(8, '0');
  const lower = fnv1a(input, 0xdeadbeef).toString(16).padStart(8, '0');
  return upper + lower;
}

/**
 * 验证 segment ID 格式。
 */
function isValidSegmentId(id) {
  if (typeof id !== 'string') return false;
  return /^seg-\d{8}-[0-9a-f]{16}$/.test(id);
}

// ── 纯函数：channel 映射 ───────────────────────────────────────────────────────

/**
 * 将源 attention 状态映射到 usage channel。
 * 返回 null 用于不计入的状态（PASSIVE、IDLE）。
 */
export function stateToChannel(state) {
  return STATE_TO_CHANNEL[state] || null;
}

/**
 * 返回源状态是否计入结算。
 */
export function isCountedState(state) {
  return COUNTED_STATES.has(state);
}

// ── 纯函数：跨日拆分 ───────────────────────────────────────────────────────────

/**
 * 获取给定 epoch 毫秒的本地日期信息。
 * timezoneOffsetMinutes: UTC+8 = 480, UTC-5 = -300
 */
export function getLocalDateInfo(epochMs, timezoneOffsetMinutes) {
  // 构建 UTC 日期，然后按偏移量调整
  const offsetMs = (typeof timezoneOffsetMinutes === 'number' ? timezoneOffsetMinutes : -new Date().getTimezoneOffset()) * 60 * 1000;
  const localMs = epochMs + offsetMs;
  const localDate = new Date(localMs);

  const year = localDate.getUTCFullYear();
  const month = String(localDate.getUTCMonth() + 1).padStart(2, '0');
  const day = String(localDate.getUTCDate()).padStart(2, '0');
  const date = `${year}-${month}-${day}`;

  // 本地日开始的 epoch ms
  const dayStartLocal = Date.UTC(year, localDate.getUTCMonth(), localDate.getUTCDate(), 0, 0, 0, 0);
  const dayStartMs = dayStartLocal - offsetMs;
  const dayEndMs = dayStartMs + 86399999;

  return { date, dayStartMs, dayEndMs };
}

function retentionCutoffMs(retentionDays, now = Date.now()) {
  const days = Math.max(0, Math.trunc(Number(retentionDays) || 0));
  if (days === 0) return now;
  const currentBeijingDayStart = getLocalDateInfo(now, 480).dayStartMs;
  return currentBeijingDayStart - (days - 1) * 86400000;
}

export const V2_EVIDENCE_LOSS_KEY = 'device_account_v2_evidence_loss_v1';
const V2_EVIDENCE_HOLD_MS = 3 * 86400000;
const V2_EVIDENCE_KEYS = ['device_account_v2_state', 'ledger_binding_scope_v1', V2_EVIDENCE_LOSS_KEY];
const evidenceDayStart = date => Date.parse(date + 'T00:00:00+08:00');
export const isV2EvidenceWithinRetention = (date, now = Date.now()) =>
  evidenceDayStart(date) <= now && now < evidenceDayStart(date) + V2_EVIDENCE_HOLD_MS;

async function unpublishedEvidenceDates(data, dates) {
  const { profileId, deviceId } = data.ledger_binding_scope_v1 || {};
  if (!profileId || !deviceId) return new Set();
  const all = data[USAGE_SEGMENTS_KEY] || {};
  const counts = new Map();
  for (const segment of Object.values(all)) {
    if (typeof segment?.date === 'string') counts.set(segment.date, (counts.get(segment.date) || 0) + 1);
  }
  const unfinished = new Set();
  for (const date of new Set(dates)) {
    if (data[V2_EVIDENCE_LOSS_KEY]?.[date]) continue;
    const head = data.device_account_v2_state?.byDate?.[date];
    const ids = data[SEGMENT_INDEX_KEY]?.[date] || [];
    if (head?.status === 'published' && head.complete === true && head.reconciliationStatus !== 'mismatch'
      && ids.length === head.rawFactCount && new Set(ids).size === ids.length
      && ids.every(id => all[id]?.date === date && all[id].profileId === profileId && all[id].deviceId === deviceId)
      && (counts.get(date) || 0) === ids.length) {
      const { segments } = await buildUsageSegmentsUploadPayload(ids, all);
      const facts = segments.map(({ id, contentHash }) => ({ id, contentHash })).sort((a, b) => a.id.localeCompare(b.id));
      if (facts.length === ids.length && await hashDeviceAccountValue(facts) === head.rawFactHash) continue;
    }
    unfinished.add(date);
  }
  return unfinished;
}

function evidenceLossRows(prior, dates, reason, now) {
  const rows = { ...prior };
  for (const date of dates) rows[date] ||= { reason, at: now };
  return Object.fromEntries(Object.keys(rows).sort().reverse().slice(0, 32).map(date => [date, rows[date]]));
}

function normalizeTargetSnapshot(input = {}) {
  const out = {};
  for (const key of TARGET_SNAPSHOT_FIELDS) {
    const value = input?.[key];
    out[key] = typeof value === 'string' && value.trim() ? value.trim() : null;
  }
  if (!out.quotaBucketAtTime) {
    out.quotaBucketAtTime = typeof input.mode === 'string' && input.mode.trim()
      ? input.mode.trim()
      : 'unknown';
  }
  return out;
}

export function getLocalHourInfo(epochMs, timezoneOffsetMinutes) {
  const offsetMs = (typeof timezoneOffsetMinutes === 'number' ? timezoneOffsetMinutes : -new Date().getTimezoneOffset()) * 60 * 1000;
  const localMs = epochMs + offsetMs;
  const localDate = new Date(localMs);

  const year = localDate.getUTCFullYear();
  const month = String(localDate.getUTCMonth() + 1).padStart(2, '0');
  const day = String(localDate.getUTCDate()).padStart(2, '0');
  const hour = localDate.getUTCHours();
  const date = `${year}-${month}-${day}`;
  const hourKey = `${date}T${String(hour).padStart(2, '0')}`;

  const hourStartLocal = Date.UTC(year, localDate.getUTCMonth(), localDate.getUTCDate(), hour, 0, 0, 0);
  const hourStartMs = hourStartLocal - offsetMs;
  const hourEndMs = hourStartMs + 3599999;
  const dayInfo = getLocalDateInfo(epochMs, timezoneOffsetMinutes);

  return { hourKey, date, hour, hourStartMs, hourEndMs, dayStartMs: dayInfo.dayStartMs, dayEndMs: dayInfo.dayEndMs };
}

function allocateSliceSeconds(rawSlices, totalSeconds) {
  const slices = rawSlices.map((slice, index) => {
    const durationMs = Math.max(0, Number(slice.endMs || 0) - Number(slice.startMs || 0));
    return {
      ...slice,
      durationMs,
      durationSeconds: Math.floor(durationMs / 1000),
      _index: index,
      _remainderMs: durationMs % 1000,
    };
  });
  let remaining = Math.max(0, Number(totalSeconds || 0) - slices.reduce((sum, slice) => sum + slice.durationSeconds, 0));
  const order = [...slices].sort((a, b) => {
    if (b._remainderMs !== a._remainderMs) return b._remainderMs - a._remainderMs;
    return a.startMs - b.startMs;
  });
  for (const slice of order) {
    if (remaining <= 0) break;
    if (slice.durationMs <= 0 && slice._remainderMs <= 0) continue;
    slice.durationSeconds += 1;
    remaining--;
  }
  return slices
    .sort((a, b) => a._index - b._index)
    .map(({ _index, _remainderMs, durationMs, ...slice }) => slice);
}

export function splitSegmentByLocalHour(segment) {
  if (!segment || typeof segment.startMs !== 'number' || typeof segment.endMs !== 'number') return [];
  const timezoneOffsetMinutes = segment.timezone ? parseTimezoneOffset(segment.timezone) : null;
  const startMs = segment.startMs;
  const endMs = segment.endMs;
  const totalSeconds = Math.max(0, Number(segment.durationSeconds ?? Math.floor(Math.max(0, endMs - startMs) / 1000)) || 0);

  if (endMs <= startMs) {
    const info = getLocalHourInfo(startMs, timezoneOffsetMinutes);
    return [{
      ...segment,
      hourKey: info.hourKey,
      date: info.date,
      hour: info.hour,
      hourStartMs: info.hourStartMs,
      hourEndMs: info.hourEndMs,
      dayStartMs: info.dayStartMs,
      dayEndMs: info.dayEndMs,
      startMs,
      endMs,
      durationSeconds: totalSeconds,
    }];
  }

  const rawSlices = [];
  let currentMs = startMs;
  while (currentMs < endMs) {
    const info = getLocalHourInfo(currentMs, timezoneOffsetMinutes);
    const hourEndExclusive = info.hourEndMs + 1;
    const sliceEndMs = Math.min(endMs, hourEndExclusive);
    rawSlices.push({
      ...segment,
      hourKey: info.hourKey,
      date: info.date,
      hour: info.hour,
      hourStartMs: info.hourStartMs,
      hourEndMs: info.hourEndMs,
      dayStartMs: info.dayStartMs,
      dayEndMs: info.dayEndMs,
      startMs: currentMs,
      endMs: sliceEndMs,
    });
    currentMs = sliceEndMs;
  }

  return allocateSliceSeconds(rawSlices, totalSeconds);
}

/**
 * 如果 segment 跨越本地日期边界，则按日期拆分。
 * 返回一个或多个段的数组，带有 parentSegmentId、partIndex、partCount。
 */
export function splitSegmentByLocalDate(input) {
  const {
    startMs, endMs, timezone, domain, channel, mode,
    sourceState, settlementReason,
    profileId, deviceId,
  } = input;

  // 使用 timezone 映射获取开始和结束的本地日期范围
  const timezoneOffsetMinutes = timezone ? parseTimezoneOffset(timezone) : null;
  const startInfo = getLocalDateInfo(startMs, timezoneOffsetMinutes);
  const endInfo = getLocalDateInfo(endMs, timezoneOffsetMinutes);

  // 同一天 — 无需拆分
  if (startInfo.date === endInfo.date) {
    const seg = buildUsageSegment({
      ...input,
      date: startInfo.date,
      dayStartMs: startInfo.dayStartMs,
      dayEndMs: startInfo.dayEndMs,
      parentSegmentId: null,
      partIndex: 1,
      partCount: 1,
    });
    return [seg];
  }

  // 跨越日期边界 — 每个自然日一个 child segment
  const children = [];
  let currentMs = startMs;
  let partIndex = 0;

  while (currentMs < endMs) {
    const info = getLocalDateInfo(currentMs, timezoneOffsetMinutes);
    const dayEndEpoch = info.dayEndMs + 1; // 下一天的开始

    const segEndMs = Math.min(endMs, dayEndEpoch);
    const durationMs = segEndMs - currentMs;
    // 同域对象交接的取整余数仅属于第一天，不能带入新的一天。
    const carry = currentMs === startMs && Number.isInteger(input.targetCarryMs)
      && input.targetCarryMs > 0 && input.targetCarryMs < 1000 ? input.targetCarryMs : 0;
    const durationSeconds = Math.max(0, Math.floor((durationMs + carry) / 1000));

    if (durationMs > 0) {
      partIndex++;
      children.push(buildUsageSegment({
        ...input,
        date: info.date,
        dayStartMs: info.dayStartMs,
        dayEndMs: info.dayEndMs,
        startMs: currentMs,
        endMs: segEndMs,
        durationSeconds,
        parentSegmentId: null,
        partIndex,
        partCount: 0, // 最后填充
      }));
    }

    currentMs = segEndMs;
  }

  // 填充 partCount 和链接 parentSegmentId
  const parentId = children.length > 1 ? generateSegmentId({
    ...input,
    date: startInfo.date,
    partIndex: 0,
    parentSegmentId: null,
  }) : null;

  for (let i = 0; i < children.length; i++) {
    children[i].partCount = children.length;
    if (children.length > 1 && parentId) {
      children[i].parentSegmentId = parentId;
      children[i].id = generateSegmentId({ ...children[i], parentSegmentId: parentId });
    }
  }

  return children;
}

/**
 * 解析时区字符串为分钟偏移量。
 * 接受 'Asia/Shanghai' 或 '+08:00' 或 '-05:00'。
 */
function parseTimezoneOffset(tz) {
  if (!tz) return null;

  // +08:00 / -05:00 格式
  const offsetMatch = tz.match(/^([+-])(\d{2}):(\d{2})$/);
  if (offsetMatch) {
    const hours = parseInt(offsetMatch[2], 10);
    const minutes = parseInt(offsetMatch[3], 10);
    const total = hours * 60 + minutes;
    return offsetMatch[1] === '-' ? -total : total;
  }

  // 尝试常见的 IANA 时区名称
  const known = {
    'Asia/Shanghai': 480,
    'Asia/Tokyo': 540,
    'Asia/Seoul': 540,
    'Asia/Singapore': 480,
    'Asia/Kolkata': 330,
    'Europe/London': 0,
    'Europe/Paris': 60,
    'Europe/Berlin': 60,
    'America/New_York': -300,
    'America/Chicago': -360,
    'America/Denver': -420,
    'America/Los_Angeles': -480,
    'Pacific/Auckland': 780,
    'Australia/Sydney': 600,
  };

  if (known[tz] !== undefined) return known[tz];
  return null;
}

function normalizeDescriptionEndpoint(endpoint) {
  const source = DESCRIPTION_SOURCES.has(endpoint?.source) ? endpoint.source : 'unknown';
  const atMs = Number(endpoint?.atMs);
  return {
    reason: typeof endpoint?.reason === 'string' && endpoint.reason.trim() ? endpoint.reason.trim() : null,
    operation: typeof endpoint?.operation === 'string' && endpoint.operation.trim() ? endpoint.operation.trim() : null,
    source,
    atMs: Number.isFinite(atMs) && atMs > 0 ? atMs : null,
  };
}

function endpointSummary(endpoint) {
  return endpoint?.operation || endpoint?.reason || '—';
}

function normalizeSegmentDescription(description) {
  const start = normalizeDescriptionEndpoint(description?.start);
  const end = normalizeDescriptionEndpoint(description?.end);
  const summary = typeof description?.summary === 'string' && description.summary.trim()
    ? description.summary.trim()
    : `开始：${endpointSummary(start)}；结束：${endpointSummary(end)}`;
  return {
    schemaVersion: 1,
    start,
    end,
    summary,
  };
}

// ── 纯函数：segment 构建 ────────────────────────────────────────────────────────

/**
 * 从结算后的输入构建完整的 segment 对象。
 */
export function buildUsageSegment(input) {
  input = sanitizePersistence(input);
  // 从 startMs 推导日期（如果未提供）
  let date = input.date;
  if (!date && typeof input.startMs === 'number') {
    const info = getLocalDateInfo(input.startMs, input.timezone ? parseTimezoneOffset(input.timezone) : null);
    date = info.date;
  }
  if (!date) date = '1970-01-01';
  const targetSnapshot = normalizeTargetSnapshot({ ...input, mode: input.mode || 'unknown' });

  const seg = {
    id: input.incognito === true ? generateSegmentId({ ...input, date }) : (input.id || generateSegmentId({ ...input, date })),
    schemaVersion: 1,
    profileId: input.profileId || null,
    deviceId: input.deviceId || null,
    date,
    timezone: input.timezone || 'Asia/Shanghai',
    dayStartMs: input.dayStartMs,
    dayEndMs: input.dayEndMs,
    startMs: input.startMs,
    endMs: input.endMs,
    durationSeconds: input.durationSeconds || Math.max(0, Math.floor((input.endMs - input.startMs) / 1000)),
    domain: input.domain || '',
    tabId: Number.isInteger(input.tabId) ? input.tabId : null,
    windowId: Number.isInteger(input.windowId) ? input.windowId : null,
    incognito: input.incognito === true,
    ...targetSnapshot,
    channel: input.channel,
    mode: input.mode || 'unknown',
    sourceState: input.sourceState || 'UNKNOWN',
    settlementReason: input.settlementReason || 'transition_complete',
    description: normalizeSegmentDescription(input.description),
    parentSegmentId: input.parentSegmentId || null,
    partIndex: input.partIndex || 1,
    partCount: input.partCount || 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    uploadedAt: null,
  };

  // 填充 dayStartMs / dayEndMs（如果未提供）
  if (!seg.dayStartMs || !seg.dayEndMs) {
    const info = getLocalDateInfo(seg.startMs, seg.timezone ? parseTimezoneOffset(seg.timezone) : null);
    seg.dayStartMs = info.dayStartMs;
    seg.dayEndMs = info.dayEndMs;
  }

  return seg;
}

// ── 存储操作 ────────────────────────────────────────────────────────────────────

/**
 * 追加 segment 到 usage_segments_v1 存储。
 * 如果该 ID 的 segment 已存在，则不追加（幂等）。
 */
export async function appendUsageSegments(segments) {
  const data = await chrome.storage.local.get([USAGE_SEGMENTS_KEY, SEGMENT_INDEX_KEY]);
  const allSegments = data[USAGE_SEGMENTS_KEY] || {};
  const index = data[SEGMENT_INDEX_KEY] || {};

  let appended = 0;
  const persistedSegments = [];
  const flatSegments = Array.isArray(segments) ? segments : [segments];

  for (const rawSeg of flatSegments) {
    const seg = sanitizePersistence(rawSeg);
    if (!seg || !seg.id || !isValidSegmentId(seg.id)) continue;
    if (allSegments[seg.id]) continue; // 幂等

    seg.updatedAt = Date.now();
    allSegments[seg.id] = seg;
    appended++;
    persistedSegments.push({ ...seg });

    // 维护按日期索引
    if (!index[seg.date]) index[seg.date] = [];
    if (!index[seg.date].includes(seg.id)) {
      index[seg.date].push(seg.id);
    }
  }

  if (appended > 0) {
    await localStorageSet({
      [USAGE_SEGMENTS_KEY]: allSegments,
      [SEGMENT_INDEX_KEY]: index,
    });
    if (persistedSegmentObserver) {
      Promise.resolve()
        .then(() => persistedSegmentObserver(persistedSegments))
        .catch(() => {});
    }
    for (const observer of derivedSegmentObservers) {
      Promise.resolve()
        .then(() => observer(persistedSegments))
        .catch(() => {});
    }
  }

  return appended;
}

/**
 * 获取给定日期的所有 segments。
 */
export async function getUsageSegmentsByDate(date) {
  const data = await chrome.storage.local.get([USAGE_SEGMENTS_KEY, SEGMENT_INDEX_KEY]);
  const allSegments = data[USAGE_SEGMENTS_KEY] || {};
  const index = data[SEGMENT_INDEX_KEY] || {};
  const ids = index[date] || [];
  return ids.map(id => allSegments[id]).filter(Boolean);
}

/**
 * 获取所有 segments。
 */
export async function getAllUsageSegments() {
  const data = await chrome.storage.local.get(USAGE_SEGMENTS_KEY);
  return data[USAGE_SEGMENTS_KEY] || {};
}

// ── 每日聚合操作 ────────────────────────────────────────────────────────────────

/**
 * 从已结算的 segment 增量更新 daily_usage_stats_v1。
 */
export async function incrementDailyUsageStats(segment) {
  if (!segment || !segment.date || !segment.domain) return;

  const data = await chrome.storage.local.get(DAILY_STATS_KEY);
  const stats = data[DAILY_STATS_KEY] || {};

  if (!stats[segment.date]) {
    stats[segment.date] = {
      date: segment.date,
      timezone: segment.timezone || 'Asia/Shanghai',
      dayStartMs: segment.dayStartMs,
      dayEndMs: segment.dayEndMs,
      segmentsCount: 0,
      lastSegmentId: null,
      domains: {},
      targets: {},
    };
  }

  applySegmentToDailyStats(stats[segment.date], segment);

  await localStorageSet({ [DAILY_STATS_KEY]: stats });
}

export async function incrementHourlyUsageStats(segment) {
  if (!segment || !segment.domain) return;

  const slices = splitSegmentByLocalHour(segment);
  if (slices.length === 0) return;

  const data = await chrome.storage.local.get(HOURLY_STATS_KEY);
  const stats = data[HOURLY_STATS_KEY] || {};
  const dirtyHourKeys = new Set();

  for (const slice of slices) {
    if (!slice.hourKey) continue;
    if (!stats[slice.hourKey]) {
      stats[slice.hourKey] = {
        hourKey: slice.hourKey,
        date: slice.date,
        hour: slice.hour,
        timezone: slice.timezone || 'Asia/Shanghai',
        hourStartMs: slice.hourStartMs,
        hourEndMs: slice.hourEndMs,
        segmentsCount: 0,
        lastSegmentId: null,
        domains: {},
        targets: {},
      };
    }
    applySegmentToHourlyStats(stats[slice.hourKey], slice);
    dirtyHourKeys.add(slice.hourKey);
  }

  await localStorageSet({ [HOURLY_STATS_KEY]: stats });
  await markHourlyStatsSyncDirty([...dirtyHourKeys]);
  await markHourlyTargetStatsSyncDirty([...dirtyHourKeys]);
}

// 零秒保留在原段及其摘要中。旧口径只用于证明历史计数差异。
function applySegmentToDailyStats(day, segment, legacyZeroCounts = false) {
  if (!day || !segment || !segment.domain) return;

  if (!day.domains) day.domains = {};
  if (!day.targets) day.targets = {};
  const domainKey = segment.domain;
  if (!day.domains[domainKey]) {
    day.domains[domainKey] = makeEmptyDomainStats();
  }

  // 本地仍保留零秒域名外壳，既有诊断可继续区分未访问和零秒访问。
  if (!legacyZeroCounts && segment.durationSeconds === 0) return;
  const ds = day.domains[domainKey];
  const seconds = segment.durationSeconds;
  const modeKey = segment.mode || 'unknown';

  // 按 channel 的增量总计
  if (segment.channel === 'active') {
    ds.activeSeconds += seconds;
    ds.activeByMode[modeKey] = (ds.activeByMode[modeKey] || 0) + seconds;
  } else if (segment.channel === 'backgroundMedia') {
    ds.backgroundMediaSeconds += seconds;
    ds.backgroundMediaByMode[modeKey] = (ds.backgroundMediaByMode[modeKey] || 0) + seconds;
  } else if (segment.channel === 'pip') {
    ds.pipSeconds += seconds;
    ds.pipByMode[modeKey] = (ds.pipByMode[modeKey] || 0) + seconds;
  }
  applySegmentToDomainRowStats(ds, segment);

  // totalSeconds 是派生字段
  ds.totalSeconds = ds.activeSeconds + ds.backgroundMediaSeconds + ds.pipSeconds;

  // 更新首次/末次/更新时间
  const nowMs = Date.now();
  if (!ds.firstSeenAt || segment.startMs < ds.firstSeenAt) {
    ds.firstSeenAt = segment.startMs;
  }
  if (!ds.lastSeenAt || segment.endMs > ds.lastSeenAt) {
    ds.lastSeenAt = segment.endMs;
  }
  ds.lastUpdatedAt = nowMs;

  applySegmentToTargetStats(day.targets, segment, nowMs);

  day.segmentsCount = (day.segmentsCount || 0) + 1;
  day.lastSegmentId = segment.id;
}

function applySegmentToHourlyStats(hourStats, slice, legacyZeroCounts = false) {
  if (!hourStats || !slice || !slice.domain) return;

  if (!hourStats.domains) hourStats.domains = {};
  if (!hourStats.targets) hourStats.targets = {};
  const domainKey = slice.domain;
  if (!hourStats.domains[domainKey]) {
    hourStats.domains[domainKey] = makeEmptyDomainStats();
  }

  if (!legacyZeroCounts && slice.durationSeconds === 0) return;
  const ds = hourStats.domains[domainKey];
  const seconds = Number(slice.durationSeconds || 0);
  const modeKey = slice.mode || 'unknown';

  if (slice.channel === 'active') {
    ds.activeSeconds += seconds;
    ds.activeByMode[modeKey] = (ds.activeByMode[modeKey] || 0) + seconds;
  } else if (slice.channel === 'backgroundMedia') {
    ds.backgroundMediaSeconds += seconds;
    ds.backgroundMediaByMode[modeKey] = (ds.backgroundMediaByMode[modeKey] || 0) + seconds;
  } else if (slice.channel === 'pip') {
    ds.pipSeconds += seconds;
    ds.pipByMode[modeKey] = (ds.pipByMode[modeKey] || 0) + seconds;
  }
  applySegmentToDomainRowStats(ds, slice);

  ds.totalSeconds = ds.activeSeconds + ds.backgroundMediaSeconds + ds.pipSeconds;

  const nowMs = Date.now();
  if (!ds.firstSeenAt || slice.startMs < ds.firstSeenAt) {
    ds.firstSeenAt = slice.startMs;
  }
  if (!ds.lastSeenAt || slice.endMs > ds.lastSeenAt) {
    ds.lastSeenAt = slice.endMs;
  }
  ds.lastUpdatedAt = nowMs;

  applySegmentToTargetStats(hourStats.targets, slice, nowMs);

  hourStats.segmentsCount = (hourStats.segmentsCount || 0) + 1;
  hourStats.lastSegmentId = slice.id;
}

function makeEmptyDomainStats() {
  return {
    activeSeconds: 0,
    backgroundMediaSeconds: 0,
    pipSeconds: 0,
    totalSeconds: 0,
    activeByMode: {},
    backgroundMediaByMode: {},
    pipByMode: {},
    segmentsCount: 0,
    rows: {},
    firstSeenAt: null,
    lastSeenAt: null,
    lastUpdatedAt: null,
  };
}

function applySegmentToDomainRowStats(domainStats, segment) {
  if (!domainStats || !segment) return;
  const channel = segment.channel || 'active';
  const mode = segment.mode || 'unknown';
  const rowKey = `${channel}::${mode}`;
  if (!domainStats.rows || typeof domainStats.rows !== 'object') domainStats.rows = {};
  if (!domainStats.rows[rowKey]) {
    domainStats.rows[rowKey] = { channel, mode, durationSeconds: 0, segmentsCount: 0 };
  }
  const row = domainStats.rows[rowKey];
  updateStatsRowBounds(row, segment);
  row.durationSeconds = Number(row.durationSeconds || 0) + Number(segment.durationSeconds || 0);
  row.segmentsCount = Number(row.segmentsCount || 0) + 1;
  domainStats.segmentsCount = Number(domainStats.segmentsCount || 0) + 1;
}

function updateStatsRowBounds(row, segment) {
  if (!(Number(segment.durationSeconds) > 0)) return;
  const alreadyHasUsage = Number(row.durationSeconds) > 0;
  // A new segment cannot establish the boundary of an older positive row.
  if (Number.isFinite(segment.startMs)) {
    if (!alreadyHasUsage) row.firstSeenAt = segment.startMs;
    else if (Number.isFinite(row.firstSeenAt)) row.firstSeenAt = Math.min(row.firstSeenAt, segment.startMs);
  }
  if (Number.isFinite(segment.endMs)) {
    if (!alreadyHasUsage) row.lastSeenAt = segment.endMs;
    else if (Number.isFinite(row.lastSeenAt)) row.lastSeenAt = Math.max(row.lastSeenAt, segment.endMs);
  }
}

/**
 * 获取给定日期的每日聚合。
 */
export async function getDailyUsageStats(date) {
  const data = await chrome.storage.local.get(DAILY_STATS_KEY);
  const stats = data[DAILY_STATS_KEY] || {};
  if (date) return stats[date] || null;
  return stats;
}

export async function getHourlyUsageStats(hourKey = null) {
  const data = await chrome.storage.local.get(HOURLY_STATS_KEY);
  const stats = data[HOURLY_STATS_KEY] || {};
  if (hourKey) return stats[hourKey] || null;
  return stats;
}

/**
 * 从 segments 重建每日聚合（用于对账/迁移）。
 */
export async function rebuildDailyUsageStats(date, options = {}) {
  const { segments, compactedFacts } = await readDateRebuildInputs(date);
  const {
    excludeSuspect = false,
    forceWriteEmpty = false,
    cleanupMetadata = null,
  } = options || {};
  if (segments.length === 0 && compactedFacts.length === 0 && !forceWriteEmpty) return { date, rebuilt: false };

  const includedSegments = excludeSuspect
    ? segments.filter((seg) => !seg?.suspect)
    : segments;
  const firstSegment = segments[0] || {};
  const nextDayStats = {
    date,
    timezone: firstSegment.timezone || 'Asia/Shanghai',
    dayStartMs: firstSegment.dayStartMs || null,
    dayEndMs: firstSegment.dayEndMs || null,
    segmentsCount: 0,
    lastSegmentId: null,
    domains: {},
    targets: {},
  };

  if (cleanupMetadata) {
    nextDayStats.suspectCleanup = {
      ...cleanupMetadata,
      excludeSuspect: !!excludeSuspect,
      rebuiltAt: Date.now(),
    };
  }

  // 重置该日期的聚合
  const data = await chrome.storage.local.get(DAILY_STATS_KEY);
  const stats = data[DAILY_STATS_KEY] || {};

  // 从 segments 重建
  for (const seg of includedSegments) {
    applySegmentToDailyStats(nextDayStats, seg);
  }
  for (const fact of compactedFacts) {
    applyCompactedFactToStats(nextDayStats, fact);
  }

  if (includedSegments.length > 0 || compactedFacts.length > 0 || forceWriteEmpty || cleanupMetadata) {
    stats[date] = nextDayStats;
  } else {
    delete stats[date];
  }

  await localStorageSet({ [DAILY_STATS_KEY]: stats });
  await markStatsSyncDirty([date]);
  await markTargetStatsSyncDirty([date]);

  return {
    date,
    rebuilt: true,
    segmentsUsed: includedSegments.length,
    excludedSuspectSegments: segments.length - includedSegments.length,
    compactedFactsUsed: compactedFacts.length,
  };
}

export async function rebuildHourlyUsageStats(dateOrHourKey, options = {}) {
  const target = String(dateOrHourKey || '');
  const isHourKey = /^\d{4}-\d{2}-\d{2}T\d{2}$/.test(target);
  const date = isHourKey ? target.slice(0, 10) : target;
  const { segments, compactedFacts: dateCompactedFacts } = await readDateRebuildInputs(date);
  const compactedFacts = dateCompactedFacts.filter((fact) => fact.hourKey && (!isHourKey || fact.hourKey === target));
  const {
    excludeSuspect = false,
    forceWriteEmpty = false,
  } = options || {};
  if (segments.length === 0 && compactedFacts.length === 0 && !forceWriteEmpty) return { target, rebuilt: false, rebuiltHours: [] };

  const includedSegments = excludeSuspect
    ? segments.filter((seg) => !seg?.suspect)
    : segments;
  const nextByHour = {};

  for (const segment of includedSegments) {
    const slices = splitSegmentByLocalHour(segment)
      .filter((slice) => !isHourKey || slice.hourKey === target);
    for (const slice of slices) {
      if (!nextByHour[slice.hourKey]) nextByHour[slice.hourKey] = makeHourlyStatsShell(slice);
      applySegmentToHourlyStats(nextByHour[slice.hourKey], slice);
    }
  }
  for (const fact of compactedFacts) {
    if (!nextByHour[fact.hourKey]) {
      const info = getLocalHourInfo(Number(fact.earliestAt || Date.now()), null);
      nextByHour[fact.hourKey] = makeHourlyStatsShell({
        ...info,
        hourKey: fact.hourKey,
        date: fact.date,
        hour: Number(String(fact.hourKey).slice(11, 13)),
        timezone: 'Asia/Shanghai',
      });
    }
    applyCompactedFactToStats(nextByHour[fact.hourKey], fact);
  }

  const data = await chrome.storage.local.get(HOURLY_STATS_KEY);
  const stats = data[HOURLY_STATS_KEY] || {};
  for (const key of Object.keys(stats)) {
    if (isHourKey ? key === target : key.startsWith(`${date}T`)) {
      delete stats[key];
    }
  }
  for (const [key, value] of Object.entries(nextByHour)) {
    stats[key] = value;
  }
  if (Object.keys(nextByHour).length > 0 || forceWriteEmpty) {
    await localStorageSet({ [HOURLY_STATS_KEY]: stats });
  }
  const rebuiltHours = Object.keys(nextByHour).sort();
  await markHourlyStatsSyncDirty(rebuiltHours);
  await markHourlyTargetStatsSyncDirty(rebuiltHours);
  return { target, date, rebuilt: true, rebuiltHours, segmentsUsed: includedSegments.length, compactedFactsUsed: compactedFacts.length };
}

export async function markSuspectUsageSegments({ dryRun = true } = {}) {
  const data = await chrome.storage.local.get([USAGE_SEGMENTS_KEY, SEGMENT_INDEX_KEY]);
  const allSegments = data[USAGE_SEGMENTS_KEY] || {};
  const segments = Object.values(allSegments);
  const suspectByReason = {};
  const affectedDatesSet = new Set();
  let excludedSeconds = 0;
  const candidates = [];

  for (const segment of segments) {
    const evaluation = evaluateSuspectSegment(segment);
    if (!evaluation.suspect) continue;

    affectedDatesSet.add(segment.date);
    if (!segment.suspect) {
      candidates.push({ segment, evaluation });
      suspectByReason[evaluation.reason] = (suspectByReason[evaluation.reason] || 0) + 1;
      excludedSeconds += Number(segment.durationSeconds || 0);
    }
  }

  const affectedDates = [...affectedDatesSet].filter(Boolean).sort();
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      scannedCount: segments.length,
      markedCount: candidates.length,
      suspectByReason,
      excludedSeconds,
      affectedDates,
      rebuiltDates: [],
    };
  }

  const suspectMarkedAt = Date.now();
  for (const { segment, evaluation } of candidates) {
    allSegments[segment.id] = {
      ...segment,
      suspect: true,
      suspectReason: evaluation.reason,
      suspectMarkedAt,
      suspectEvidence: evaluation.evidence,
    };
  }

  if (candidates.length > 0) {
    await localStorageSet({ [USAGE_SEGMENTS_KEY]: allSegments });
  }

  const rebuiltDates = [];
  for (const date of affectedDates) {
    const reasonCountsForDate = {};
    let excludedSecondsForDate = 0;
    for (const segment of Object.values(allSegments)) {
      if (segment?.date !== date || !segment?.suspect) continue;
      const reason = segment.suspectReason || 'suspect';
      reasonCountsForDate[reason] = (reasonCountsForDate[reason] || 0) + 1;
      excludedSecondsForDate += Number(segment.durationSeconds || 0);
    }
    const result = await rebuildDailyUsageStats(date, {
      excludeSuspect: true,
      forceWriteEmpty: true,
      cleanupMetadata: {
        reason: 'mark_suspect_segments',
        suspectByReason: reasonCountsForDate,
        excludedSeconds: excludedSecondsForDate,
      },
    });
    rebuiltDates.push(result.date);
  }

  return {
    ok: true,
    dryRun: false,
    scannedCount: segments.length,
    markedCount: candidates.length,
    suspectByReason,
    excludedSeconds,
    affectedDates,
    rebuiltDates,
  };
}

// ── 出站标记 ────────────────────────────────────────────────────────────────────

function getOutboxRevision(outbox, key) {
  const value = Number(outbox?.revisions?.[key] || 0);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function bumpOutboxRevisions(outbox, values) {
  if (!outbox.revisions || typeof outbox.revisions !== 'object') outbox.revisions = {};
  for (const value of [...new Set(Array.isArray(values) ? values : [values])].filter(Boolean)) {
    outbox.revisions[value] = getOutboxRevision(outbox, value) + 1;
  }
}

/**
 * 将 segment IDs 标记为在同步出站中脏。
 */
export async function markSegmentSyncDirty(segmentIds) {
  const ids = Array.isArray(segmentIds) ? segmentIds : [segmentIds];
  const validIds = ids.filter(id => id && isValidSegmentId(id));
  if (validIds.length === 0) return;

  const data = await chrome.storage.local.get(SEGMENT_OUTBOX_KEY);
  const outbox = data[SEGMENT_OUTBOX_KEY] || { dirtySegmentIds: [], retryCounts: {}, lastErrors: {} };
  const dirtySet = new Set(outbox.dirtySegmentIds);

  for (const id of validIds) {
    dirtySet.add(id);
    // 保留现有重试计数仅在上次失败时
  }

  outbox.dirtySegmentIds = [...dirtySet];
  await localStorageSet({ [SEGMENT_OUTBOX_KEY]: outbox });
}

/**
 * 将日期标记为在统计同步出站中脏。
 */
export async function markStatsSyncDirty(dates) {
  const dateList = Array.isArray(dates) ? dates : [dates];
  const validDates = dateList.filter(d => d && typeof d === 'string');
  if (validDates.length === 0) return;
  return runUsageStorageMutation(async (storage) => {
    const data = await storage.get(STATS_OUTBOX_KEY);
    const outbox = data[STATS_OUTBOX_KEY] || { dirtyDates: [], retryCounts: {}, lastErrors: {} };
    outbox.dirtyDates = addUniqueValues(outbox.dirtyDates, validDates);
    bumpOutboxRevisions(outbox, validDates);
    await storage.set({ [STATS_OUTBOX_KEY]: outbox }, { priority: 'sync', source: 'daily_stats_dirty' });
  }, { priority: 'sync', source: 'daily_stats_dirty' });
}

export async function markTargetStatsSyncDirty(dates) {
  const dateList = Array.isArray(dates) ? dates : [dates];
  const validDates = dateList.filter(d => d && typeof d === 'string');
  if (validDates.length === 0) return;

  return runUsageStorageMutation(async (storage) => {
    const data = await storage.get(TARGET_STATS_OUTBOX_KEY);
    const outbox = data[TARGET_STATS_OUTBOX_KEY] || { dirtyDates: [], retryCounts: {}, lastErrors: {} };
    outbox.dirtyDates = addUniqueValues(outbox.dirtyDates, validDates);
    bumpOutboxRevisions(outbox, validDates);
    await storage.set({ [TARGET_STATS_OUTBOX_KEY]: outbox }, { priority: 'sync', source: 'target_stats_dirty' });
  }, { priority: 'sync', source: 'target_stats_dirty' });
}

export async function markHourlyStatsSyncDirty(hourKeys) {
  const hourKeyList = Array.isArray(hourKeys) ? hourKeys : [hourKeys];
  const validHourKeys = hourKeyList.filter((key) => key && typeof key === 'string');
  if (validHourKeys.length === 0) return;

  return runUsageStorageMutation(async (storage) => {
    const data = await storage.get(HOURLY_STATS_OUTBOX_KEY);
    const outbox = data[HOURLY_STATS_OUTBOX_KEY] || { dirtyHourKeys: [], retryCounts: {}, lastErrors: {} };
    outbox.dirtyHourKeys = addUniqueValues(outbox.dirtyHourKeys, validHourKeys);
    bumpOutboxRevisions(outbox, validHourKeys);
    await storage.set({ [HOURLY_STATS_OUTBOX_KEY]: outbox }, { priority: 'sync', source: 'hourly_stats_dirty' });
  }, { priority: 'sync', source: 'hourly_stats_dirty' });
}

export async function markHourlyTargetStatsSyncDirty(hourKeys) {
  const hourKeyList = Array.isArray(hourKeys) ? hourKeys : [hourKeys];
  const validHourKeys = hourKeyList.filter((key) => key && typeof key === 'string');
  if (validHourKeys.length === 0) return;

  return runUsageStorageMutation(async (storage) => {
    const data = await storage.get(HOURLY_TARGET_STATS_OUTBOX_KEY);
    const outbox = data[HOURLY_TARGET_STATS_OUTBOX_KEY] || { dirtyHourKeys: [], retryCounts: {}, lastErrors: {} };
    outbox.dirtyHourKeys = addUniqueValues(outbox.dirtyHourKeys, validHourKeys);
    bumpOutboxRevisions(outbox, validHourKeys);
    await storage.set({ [HOURLY_TARGET_STATS_OUTBOX_KEY]: outbox }, { priority: 'sync', source: 'hourly_target_stats_dirty' });
  }, { priority: 'sync', source: 'hourly_target_stats_dirty' });
}

/**
 * 清除同步出站状态（上传成功后调用）。
 */
export async function clearSegmentSyncOutbox() {
  await localStorageSet({
    [SEGMENT_OUTBOX_KEY]: { dirtySegmentIds: [], retryCounts: {}, lastErrors: {} },
  });
}

export async function clearStatsSyncOutbox() {
  await localStorageSet({
    [STATS_OUTBOX_KEY]: { dirtyDates: [], retryCounts: {}, lastErrors: {}, revisions: {} },
  });
}

export async function clearHourlyStatsSyncOutbox() {
  await localStorageSet({
    [HOURLY_STATS_OUTBOX_KEY]: { dirtyHourKeys: [], retryCounts: {}, lastErrors: {}, revisions: {} },
  });
}

export async function clearTargetStatsSyncOutbox() {
  await localStorageSet({
    [TARGET_STATS_OUTBOX_KEY]: { dirtyDates: [], retryCounts: {}, lastErrors: {}, revisions: {} },
  });
}

export async function clearHourlyTargetStatsSyncOutbox() {
  await localStorageSet({
    [HOURLY_TARGET_STATS_OUTBOX_KEY]: { dirtyHourKeys: [], retryCounts: {}, lastErrors: {}, revisions: {} },
  });
}

// ── 出站读取 ────────────────────────────────────────────────────────────────────

/**
 * 获取待上传的 usage segments，可选限制数量。
 * 返回完整的 segment 数据，而不仅仅是 ID。
 */
export async function getPendingUsageSegments(limit = 0) {
  const data = await chrome.storage.local.get([USAGE_SEGMENTS_KEY, SEGMENT_OUTBOX_KEY]);
  const allSegments = data[USAGE_SEGMENTS_KEY] || {};
  const outbox = data[SEGMENT_OUTBOX_KEY] || { dirtySegmentIds: [] };

  const dirtyIds = limit > 0
    ? outbox.dirtySegmentIds.slice(0, limit)
    : outbox.dirtySegmentIds;

  return {
    segments: dirtyIds.map(id => allSegments[id]).filter(Boolean),
    pendingCount: outbox.dirtySegmentIds.length,
    retryCounts: outbox.retryCounts || {},
    lastErrors: outbox.lastErrors || {},
  };
}

/**
 * 获取待上传的每日统计数据，可选过滤日期。
 */
export async function getPendingDailyStats(dates = null) {
  const data = await chrome.storage.local.get([DAILY_STATS_KEY, STATS_OUTBOX_KEY]);
  const allStats = data[DAILY_STATS_KEY] || {};
  const outbox = data[STATS_OUTBOX_KEY] || { dirtyDates: [] };

  const targetDates = dates
    ? (Array.isArray(dates) ? dates : [dates])
    : (outbox.dirtyDates || []);

  const stats = {};
  for (const date of targetDates) {
    if (allStats[date] && allStats[date].domains) {
      stats[date] = allStats[date];
    }
  }

  return {
    stats,
    dirtyDates: targetDates || [],
    pendingCount: (outbox.dirtyDates || []).length,
    retryCounts: outbox.retryCounts || {},
    lastErrors: outbox.lastErrors || {},
    revisions: outbox.revisions || {},
  };
}

export async function getPendingTargetStats(dates = null) {
  const data = await chrome.storage.local.get([DAILY_STATS_KEY, TARGET_STATS_OUTBOX_KEY]);
  const allStats = data[DAILY_STATS_KEY] || {};
  const outbox = data[TARGET_STATS_OUTBOX_KEY] || { dirtyDates: [] };

  const targetDates = dates
    ? (Array.isArray(dates) ? dates : [dates])
    : (outbox.dirtyDates || []);

  const stats = {};
  for (const date of targetDates || []) {
    if (allStats[date] && allStats[date].targets) {
      stats[date] = allStats[date];
    }
  }

  return {
    stats,
    dirtyDates: targetDates || [],
    pendingCount: (outbox.dirtyDates || []).length,
    retryCounts: outbox.retryCounts || {},
    lastErrors: outbox.lastErrors || {},
    revisions: outbox.revisions || {},
  };
}

function targetStatsKey(segment) {
  if (typeof segment?.managedTargetId === 'string' && segment.managedTargetId.trim()) {
    return segment.managedTargetId.trim();
  }
  return `fallback:domain:${segment?.domain || 'unknown'}`;
}

function makeEmptyTargetStats(segment, key) {
  const fallback = !(typeof segment?.managedTargetId === 'string' && segment.managedTargetId.trim());
  return {
    managedTargetId: fallback ? null : segment.managedTargetId,
    managedTargetType: fallback ? null : (segment.managedTargetType || null),
    managedTargetNamespace: fallback ? null : (segment.managedTargetNamespace || null),
    managedTargetValue: fallback ? null : (segment.managedTargetValue || null),
    managedTargetLabelAtTime: fallback ? null : (segment.managedTargetLabelAtTime || null),
    targetSourceAtTime: fallback ? null : (segment.targetSourceAtTime || null),
    targetRuleId: fallback ? null : (segment.targetRuleId || null),
    targetMatchLevel: fallback ? 'domain_fallback' : (segment.targetMatchLevel || null),
    targetClassificationAtTime: fallback ? null : (segment.targetClassificationAtTime || null),
    fallbackDomain: segment?.domain || null,
    targetKey: key,
    isFallback: fallback,
    activeSeconds: 0,
    backgroundMediaSeconds: 0,
    pipSeconds: 0,
    totalSeconds: 0,
    activeByMode: {},
    backgroundMediaByMode: {},
    pipByMode: {},
    activeByQuotaBucket: {},
    backgroundMediaByQuotaBucket: {},
    pipByQuotaBucket: {},
    rows: {},
    firstSeenAt: null,
    lastSeenAt: null,
    lastUpdatedAt: null,
  };
}

function incrementBucket(map, key, seconds) {
  const bucket = typeof key === 'string' && key.trim() ? key.trim() : 'unknown';
  map[bucket] = (map[bucket] || 0) + seconds;
}

function applySegmentToTargetStats(targets, segment, nowMs = Date.now()) {
  if (!targets || !segment || !segment.domain) return;
  const key = targetStatsKey(segment);
  if (!targets[key]) targets[key] = makeEmptyTargetStats(segment, key);

  const ts = targets[key];
  const seconds = Number(segment.durationSeconds || 0);
  const modeKey = segment.mode || 'unknown';
  const quotaKey = segment.quotaBucketAtTime || modeKey || 'unknown';
  const rowKey = `${segment.channel || 'active'}::${modeKey}::${quotaKey}`;
  if (!ts.rows || typeof ts.rows !== 'object') ts.rows = {};
  if (!ts.rows[rowKey]) {
    ts.rows[rowKey] = {
      channel: segment.channel || 'active',
      mode: modeKey,
      quotaBucket: quotaKey,
      durationSeconds: 0,
      segmentsCount: 0,
    };
  }
  const row = ts.rows[rowKey];
  updateStatsRowBounds(row, segment);
  row.durationSeconds = Number(row.durationSeconds || 0) + seconds;
  row.segmentsCount = Number(row.segmentsCount || 0) + 1;

  if (segment.channel === 'active') {
    ts.activeSeconds += seconds;
    incrementBucket(ts.activeByMode, modeKey, seconds);
    incrementBucket(ts.activeByQuotaBucket, quotaKey, seconds);
  } else if (segment.channel === 'backgroundMedia') {
    ts.backgroundMediaSeconds += seconds;
    incrementBucket(ts.backgroundMediaByMode, modeKey, seconds);
    incrementBucket(ts.backgroundMediaByQuotaBucket, quotaKey, seconds);
  } else if (segment.channel === 'pip') {
    ts.pipSeconds += seconds;
    incrementBucket(ts.pipByMode, modeKey, seconds);
    incrementBucket(ts.pipByQuotaBucket, quotaKey, seconds);
  }

  ts.totalSeconds = ts.activeSeconds + ts.backgroundMediaSeconds + ts.pipSeconds;
  if (!ts.firstSeenAt || segment.startMs < ts.firstSeenAt) ts.firstSeenAt = segment.startMs;
  if (!ts.lastSeenAt || segment.endMs > ts.lastSeenAt) ts.lastSeenAt = segment.endMs;
  ts.lastUpdatedAt = nowMs;
}

export async function getPendingHourlyStats(hourKeys = null) {
  const data = await chrome.storage.local.get([HOURLY_STATS_KEY, HOURLY_STATS_OUTBOX_KEY]);
  const allStats = data[HOURLY_STATS_KEY] || {};
  const outbox = data[HOURLY_STATS_OUTBOX_KEY] || { dirtyHourKeys: [] };

  const targetHourKeys = hourKeys
    ? (Array.isArray(hourKeys) ? hourKeys : [hourKeys])
    : outbox.dirtyHourKeys;

  const stats = {};
  for (const hourKey of targetHourKeys || []) {
    if (allStats[hourKey] && allStats[hourKey].domains) {
      stats[hourKey] = allStats[hourKey];
    }
  }

  return {
    stats,
    pendingCount: (outbox.dirtyHourKeys || []).length,
    dirtyHourKeys: [...new Set(outbox.dirtyHourKeys || [])],
    retryCounts: outbox.retryCounts || {},
    lastErrors: outbox.lastErrors || {},
    revisions: outbox.revisions || {},
  };
}

export async function getPendingHourlyTargetStats(hourKeys = null) {
  const data = await chrome.storage.local.get([HOURLY_STATS_KEY, HOURLY_TARGET_STATS_OUTBOX_KEY]);
  const allStats = data[HOURLY_STATS_KEY] || {};
  const outbox = data[HOURLY_TARGET_STATS_OUTBOX_KEY] || { dirtyHourKeys: [] };

  const targetHourKeys = hourKeys
    ? (Array.isArray(hourKeys) ? hourKeys : [hourKeys])
    : outbox.dirtyHourKeys;

  const stats = {};
  for (const hourKey of targetHourKeys || []) {
    if (allStats[hourKey] && allStats[hourKey].targets) {
      stats[hourKey] = allStats[hourKey];
    }
  }

  return {
    stats,
    pendingCount: (outbox.dirtyHourKeys || []).length,
    dirtyHourKeys: [...new Set(outbox.dirtyHourKeys || [])],
    retryCounts: outbox.retryCounts || {},
    lastErrors: outbox.lastErrors || {},
    revisions: outbox.revisions || {},
  };
}

// ── 出站更新（上传后）───────────────────────────────────────────────────────────

/**
 * 将 usage segments 标记为已上传。
 * 更新 uploadedAt 字段并清除出站条目。
 * 不清除 segment 记录本身。
 */
export async function markUsageSegmentsUploaded(segmentIds, uploadedAt = Date.now()) {
  const ids = [...new Set(Array.isArray(segmentIds) ? segmentIds : [segmentIds])].filter(Boolean);
  if (ids.length === 0) return;
  return runUsageStorageMutation(async (storage) => {
    const data = await storage.get([USAGE_SEGMENTS_KEY, SEGMENT_OUTBOX_KEY]);
    const allSegments = data[USAGE_SEGMENTS_KEY] || {};
    const outbox = data[SEGMENT_OUTBOX_KEY] || { dirtySegmentIds: [], retryCounts: {}, lastErrors: {} };
    const idsSet = new Set(ids);
    let modified = 0;
    for (const id of idsSet) {
      if (!allSegments[id]) continue;
      allSegments[id] = { ...allSegments[id], uploadedAt, updatedAt: Date.now() };
      modified++;
    }
    outbox.dirtySegmentIds = (outbox.dirtySegmentIds || []).filter((id) => !idsSet.has(id));
    if (!outbox.retryCounts || typeof outbox.retryCounts !== 'object') outbox.retryCounts = {};
    if (!outbox.lastErrors || typeof outbox.lastErrors !== 'object') outbox.lastErrors = {};
    for (const id of idsSet) {
      delete outbox.retryCounts[id];
      delete outbox.lastErrors[id];
    }
    const updates = { [SEGMENT_OUTBOX_KEY]: outbox };
    if (modified > 0) updates[USAGE_SEGMENTS_KEY] = allSegments;
    await storage.set(updates, { priority: 'ledger_ack', source: 'usage_segment_upload_ack' });
    return modified;
  }, { priority: 'ledger_ack', source: 'usage_segment_upload_ack' });
}

export async function markUsageSegmentsUploadedByContentHash(acceptedSegments, uploadedAt = Date.now()) {
  const accepted = (Array.isArray(acceptedSegments) ? acceptedSegments : [])
    .filter((item) => item && typeof item.id === 'string' && isUsageSegmentContentHash(item.contentHash));
  if (accepted.length === 0) return 0;
  return runUsageStorageMutation(async (storage) => {
    const data = await storage.get([USAGE_SEGMENTS_KEY, SEGMENT_OUTBOX_KEY]);
    const allSegments = data[USAGE_SEGMENTS_KEY] || {};
    const outbox = data[SEGMENT_OUTBOX_KEY] || { dirtySegmentIds: [], retryCounts: {}, lastErrors: {} };
    const acceptedIds = new Set();
    for (const item of accepted) {
      const current = sanitizePersistence(allSegments[item.id]);
      if (!current) continue;
      const currentHash = await hashUsageSegmentContent(current);
      if (currentHash !== item.contentHash) continue;
      allSegments[item.id] = { ...allSegments[item.id], uploadedAt, updatedAt: Date.now() };
      acceptedIds.add(item.id);
    }
    if (acceptedIds.size === 0) return 0;
    outbox.dirtySegmentIds = (outbox.dirtySegmentIds || []).filter((id) => !acceptedIds.has(id));
    if (!outbox.retryCounts || typeof outbox.retryCounts !== 'object') outbox.retryCounts = {};
    if (!outbox.lastErrors || typeof outbox.lastErrors !== 'object') outbox.lastErrors = {};
    for (const id of acceptedIds) {
      delete outbox.retryCounts[id];
      delete outbox.lastErrors[id];
    }
    await storage.set({
      [USAGE_SEGMENTS_KEY]: allSegments,
      [SEGMENT_OUTBOX_KEY]: outbox,
    }, { priority: 'ledger_ack', source: 'usage_segment_content_ack' });
    return acceptedIds.size;
  }, { priority: 'ledger_ack', source: 'usage_segment_content_ack' });
}

async function mutateUploadFailure(outboxKey, listKey, values, error) {
  const entries = [...new Set(Array.isArray(values) ? values : [values])].filter(Boolean);
  if (entries.length === 0) return;
  return runUsageStorageMutation(async (storage) => {
    const data = await storage.get(outboxKey);
    const outbox = data[outboxKey] || { [listKey]: [], retryCounts: {}, lastErrors: {} };
    const dirty = new Set(outbox[listKey] || []);
    if (!outbox.retryCounts || typeof outbox.retryCounts !== 'object') outbox.retryCounts = {};
    if (!outbox.lastErrors || typeof outbox.lastErrors !== 'object') outbox.lastErrors = {};
    const errorCode = normalizeUploadErrorCode(error);
    for (const value of entries) {
      dirty.add(value);
      outbox.retryCounts[value] = Math.min(MAX_STORED_RETRY_COUNT, (Number(outbox.retryCounts[value]) || 0) + 1);
      outbox.lastErrors[value] = errorCode;
    }
    outbox[listKey] = [...dirty];
    await storage.set({ [outboxKey]: outbox }, { priority: 'sync', source: 'usage_upload_failure' });
  }, { priority: 'sync', source: 'usage_upload_failure' });
}

async function markAggregateUploaded(statsKey, outboxKey, listKey, values, uploadedAt, expectedRevisions = null) {
  const entries = [...new Set(Array.isArray(values) ? values : [values])].filter(Boolean);
  if (entries.length === 0) return;
  return runUsageStorageMutation(async (storage) => {
    const data = await storage.get([statsKey, outboxKey]);
    const stats = data[statsKey] || {};
    const outbox = data[outboxKey] || { [listKey]: [], retryCounts: {}, lastErrors: {} };
    const uploadedSet = new Set(entries.filter((value) =>
      !expectedRevisions || getOutboxRevision(outbox, value) === Number(expectedRevisions[value] || 0)
    ));
    if (uploadedSet.size === 0) return 0;
    for (const value of uploadedSet) {
      if (stats[value]) stats[value] = { ...stats[value], uploadedAt, lastUploadedAt: uploadedAt };
    }
    outbox[listKey] = (outbox[listKey] || []).filter((value) => !uploadedSet.has(value));
    if (!outbox.retryCounts || typeof outbox.retryCounts !== 'object') outbox.retryCounts = {};
    if (!outbox.lastErrors || typeof outbox.lastErrors !== 'object') outbox.lastErrors = {};
    for (const value of uploadedSet) {
      delete outbox.retryCounts[value];
      delete outbox.lastErrors[value];
      delete outbox.revisions?.[value];
    }
    await storage.set({ [statsKey]: stats, [outboxKey]: outbox }, {
      priority: 'ledger_ack',
      source: 'usage_aggregate_upload_ack',
    });
    return uploadedSet.size;
  }, { priority: 'ledger_ack', source: 'usage_aggregate_upload_ack' });
}

export async function markUsageSegmentUploadFailed(segmentIds, error = 'unknown_error') {
  return mutateUploadFailure(SEGMENT_OUTBOX_KEY, 'dirtySegmentIds', segmentIds, error);
}

export async function markDailyStatsUploaded(dates, uploadedAt = Date.now(), expectedRevisions = null) {
  return markAggregateUploaded(DAILY_STATS_KEY, STATS_OUTBOX_KEY, 'dirtyDates', dates, uploadedAt, expectedRevisions);
}

export async function markHourlyStatsUploaded(hourKeys, uploadedAt = Date.now(), expectedRevisions = null) {
  return markAggregateUploaded(HOURLY_STATS_KEY, HOURLY_STATS_OUTBOX_KEY, 'dirtyHourKeys', hourKeys, uploadedAt, expectedRevisions);
}

export async function markTargetStatsUploaded(dates, uploadedAt = Date.now(), expectedRevisions = null) {
  return markAggregateUploaded(DAILY_STATS_KEY, TARGET_STATS_OUTBOX_KEY, 'dirtyDates', dates, uploadedAt, expectedRevisions);
}

export async function markHourlyTargetStatsUploaded(hourKeys, uploadedAt = Date.now(), expectedRevisions = null) {
  return markAggregateUploaded(HOURLY_STATS_KEY, HOURLY_TARGET_STATS_OUTBOX_KEY, 'dirtyHourKeys', hourKeys, uploadedAt, expectedRevisions);
}

export async function markDailyStatsUploadFailed(dates, error = 'unknown_error') {
  return mutateUploadFailure(STATS_OUTBOX_KEY, 'dirtyDates', dates, error);
}

export async function markHourlyStatsUploadFailed(hourKeys, error = 'unknown_error') {
  return mutateUploadFailure(HOURLY_STATS_OUTBOX_KEY, 'dirtyHourKeys', hourKeys, error);
}

export async function markTargetStatsUploadFailed(dates, error = 'unknown_error') {
  return mutateUploadFailure(TARGET_STATS_OUTBOX_KEY, 'dirtyDates', dates, error);
}

export async function markHourlyTargetStatsUploadFailed(hourKeys, error = 'unknown_error') {
  return mutateUploadFailure(HOURLY_TARGET_STATS_OUTBOX_KEY, 'dirtyHourKeys', hourKeys, error);
}
function compactOutbox(outbox, listKey, exists) {
  const original = Array.isArray(outbox?.[listKey]) ? outbox[listKey] : [];
  const kept = [...new Set(original.filter((id) => typeof id === 'string' && id && exists(id)))];
  const keptSet = new Set(kept);
  const retryCounts = {};
  const lastErrors = {};
  const revisions = {};
  for (const id of kept) {
    const count = Number(outbox?.retryCounts?.[id] || 0);
    if (count > 0) retryCounts[id] = Math.min(MAX_STORED_RETRY_COUNT, Math.floor(count));
    if (outbox?.lastErrors?.[id]) lastErrors[id] = normalizeUploadErrorCode(outbox.lastErrors[id]);
    const revision = getOutboxRevision(outbox, id);
    if (revision > 0) revisions[id] = revision;
  }
  return {
    value: { ...outbox, [listKey]: kept, retryCounts, lastErrors, revisions },
    removed: original.length - kept.length
      + Object.keys(outbox?.retryCounts || {}).filter((id) => !keptSet.has(id)).length
      + Object.keys(outbox?.lastErrors || {}).filter((id) => !keptSet.has(id)).length,
    pending: kept.length,
  };
}

export async function compactUsageSyncOutboxes(storageOptions = {}) {
  const storageSet = (items) => localStorageSet(items, storageOptions);
  const keys = [
    USAGE_SEGMENTS_KEY, SEGMENT_INDEX_KEY, DAILY_STATS_KEY, HOURLY_STATS_KEY, USAGE_COMPACTED_FACTS_KEY,
    SEGMENT_OUTBOX_KEY, STATS_OUTBOX_KEY, HOURLY_STATS_OUTBOX_KEY,
    TARGET_STATS_OUTBOX_KEY, HOURLY_TARGET_STATS_OUTBOX_KEY,
  ];
  const data = await chrome.storage.local.get(keys);
  const segments = data[USAGE_SEGMENTS_KEY] || {};
  const dailyStats = data[DAILY_STATS_KEY] || {};
  const hourlyStats = data[HOURLY_STATS_KEY] || {};
  const index = data[SEGMENT_INDEX_KEY] || {};
  let indexRemoved = 0;
  const compactedIndex = {};
  for (const [date, ids] of Object.entries(index)) {
    const original = Array.isArray(ids) ? ids : [];
    const kept = [...new Set(original.filter((id) => Boolean(segments[id])))];
    indexRemoved += original.length - kept.length;
    if (kept.length > 0) compactedIndex[date] = kept;
  }

  const segment = compactOutbox(data[SEGMENT_OUTBOX_KEY] || {}, 'dirtySegmentIds', (id) => Boolean(segments[id]));
  const daily = compactOutbox(data[STATS_OUTBOX_KEY] || {}, 'dirtyDates', (id) => Boolean(dailyStats[id]));
  const hourly = compactOutbox(data[HOURLY_STATS_OUTBOX_KEY] || {}, 'dirtyHourKeys', (id) => Boolean(hourlyStats[id]));
  const target = compactOutbox(data[TARGET_STATS_OUTBOX_KEY] || {}, 'dirtyDates', (id) => Boolean(dailyStats[id]));
  const hourlyTarget = compactOutbox(data[HOURLY_TARGET_STATS_OUTBOX_KEY] || {}, 'dirtyHourKeys', (id) => Boolean(hourlyStats[id]));

  await storageSet({
    [SEGMENT_INDEX_KEY]: compactedIndex,
    [SEGMENT_OUTBOX_KEY]: segment.value,
    [STATS_OUTBOX_KEY]: daily.value,
    [HOURLY_STATS_OUTBOX_KEY]: hourly.value,
    [TARGET_STATS_OUTBOX_KEY]: target.value,
    [HOURLY_TARGET_STATS_OUTBOX_KEY]: hourlyTarget.value,
  });
  return {
    removed: indexRemoved + segment.removed + daily.removed + hourly.removed + target.removed + hourlyTarget.removed,
    pendingSegments: segment.pending,
    pendingStats: daily.pending + hourly.pending + target.pending + hourlyTarget.pending,
  };
}
// ── 出站清理 ────────────────────────────────────────────────────────────────────

/**
 * 清理超过保留期的段同步出站条目。
 */
export async function pruneSegmentSyncOutbox(retentionDays = DEFAULT_RETENTION_DAYS) {
  const data = await chrome.storage.local.get([SEGMENT_OUTBOX_KEY, USAGE_SEGMENTS_KEY]);
  const outbox = data[SEGMENT_OUTBOX_KEY] || { dirtySegmentIds: [], retryCounts: {}, lastErrors: {} };
  const allSegments = data[USAGE_SEGMENTS_KEY] || {};

  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - retentionDays);
  const cutoffMs = cutoff.getTime();

  function segmentIdDateMs(id) {
    const match = typeof id === 'string' ? id.match(/^seg-(\d{4})(\d{2})(\d{2})-/) : null;
    if (!match) return null;
    return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime();
  }

  const originalIds = Array.isArray(outbox.dirtySegmentIds) ? outbox.dirtySegmentIds : [];
  const seen = new Set();
  const keptIds = [];
  let prunedCount = 0;

  for (const id of originalIds) {
    if (!id || seen.has(id)) {
      prunedCount++;
      continue;
    }
    seen.add(id);
    const dateMs = segmentIdDateMs(id);
    const missingLocalSegment = !allSegments[id];
    if (missingLocalSegment || dateMs === null) {
      prunedCount++;
      continue;
    }
    keptIds.push(id);
  }

  const kept = new Set(keptIds);
  const prunedRetry = {};
  const prunedErrors = {};
  for (const [id, count] of Object.entries(outbox.retryCounts || {})) {
    if (kept.has(id)) prunedRetry[id] = Math.min(MAX_STORED_RETRY_COUNT, Number(count) || 0);
  }
  for (const [id, error] of Object.entries(outbox.lastErrors || {})) {
    if (kept.has(id)) prunedErrors[id] = normalizeUploadErrorCode(error);
  }

  outbox.dirtySegmentIds = keptIds;
  outbox.retryCounts = prunedRetry;
  outbox.lastErrors = prunedErrors;
  await localStorageSet({ [SEGMENT_OUTBOX_KEY]: outbox });

  return prunedCount;
}
/**
 * 清理超过保留期的统计同步出站条目。
 */
export async function pruneStatsSyncOutbox(retentionDays = DEFAULT_RETENTION_DAYS) {
  const data = await chrome.storage.local.get(STATS_OUTBOX_KEY);
  const outbox = data[STATS_OUTBOX_KEY] || { dirtyDates: [], retryCounts: {}, lastErrors: {} };

  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - retentionDays);

  // 移除超过截止日期的脏日期
  const originalDates = outbox.dirtyDates;
  outbox.dirtyDates = outbox.dirtyDates.filter(d => new Date(d) >= cutoff);

  // 并行清理重试元数据
  const prunedRetry = {};
  const prunedRevisions = {};
  for (const [date, count] of Object.entries(outbox.retryCounts || {})) {
    if (new Date(date) >= cutoff) {
      prunedRetry[date] = count;
    }
  }
  outbox.retryCounts = prunedRetry;
  for (const date of outbox.dirtyDates) {
    const revision = getOutboxRevision(outbox, date);
    if (revision > 0) prunedRevisions[date] = revision;
  }
  outbox.revisions = prunedRevisions;

  await localStorageSet({ [STATS_OUTBOX_KEY]: outbox });

  return originalDates.length - outbox.dirtyDates.length;
}

export async function pruneTargetStatsSyncOutbox(retentionDays = DEFAULT_RETENTION_DAYS) {
  const data = await chrome.storage.local.get(TARGET_STATS_OUTBOX_KEY);
  const outbox = data[TARGET_STATS_OUTBOX_KEY] || { dirtyDates: [], retryCounts: {}, lastErrors: {} };

  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - retentionDays);

  const originalDates = outbox.dirtyDates || [];
  outbox.dirtyDates = originalDates.filter(d => new Date(d) >= cutoff);

  const prunedRetry = {};
  const prunedRevisions = {};
  for (const [date, count] of Object.entries(outbox.retryCounts || {})) {
    if (new Date(date) >= cutoff) {
      prunedRetry[date] = count;
    }
  }
  outbox.retryCounts = prunedRetry;
  for (const date of outbox.dirtyDates) {
    const revision = getOutboxRevision(outbox, date);
    if (revision > 0) prunedRevisions[date] = revision;
  }
  outbox.revisions = prunedRevisions;

  await localStorageSet({ [TARGET_STATS_OUTBOX_KEY]: outbox });

  return originalDates.length - outbox.dirtyDates.length;
}

export async function pruneHourlyStatsSyncOutbox(retentionDays = DEFAULT_RETENTION_DAYS) {
  const data = await chrome.storage.local.get(HOURLY_STATS_OUTBOX_KEY);
  const outbox = data[HOURLY_STATS_OUTBOX_KEY] || { dirtyHourKeys: [], retryCounts: {}, lastErrors: {} };

  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - retentionDays);

  const originalHourKeys = outbox.dirtyHourKeys || [];
  outbox.dirtyHourKeys = originalHourKeys.filter((key) => new Date(String(key).slice(0, 10)) >= cutoff);

  const prunedRetry = {};
  const prunedRevisions = {};
  for (const [hourKey, count] of Object.entries(outbox.retryCounts || {})) {
    if (new Date(String(hourKey).slice(0, 10)) >= cutoff) {
      prunedRetry[hourKey] = count;
    }
  }
  outbox.retryCounts = prunedRetry;
  for (const hourKey of outbox.dirtyHourKeys) {
    const revision = getOutboxRevision(outbox, hourKey);
    if (revision > 0) prunedRevisions[hourKey] = revision;
  }
  outbox.revisions = prunedRevisions;

  await localStorageSet({ [HOURLY_STATS_OUTBOX_KEY]: outbox });
  return originalHourKeys.length - outbox.dirtyHourKeys.length;
}

export async function pruneHourlyTargetStatsSyncOutbox(retentionDays = DEFAULT_RETENTION_DAYS) {
  const data = await chrome.storage.local.get(HOURLY_TARGET_STATS_OUTBOX_KEY);
  const outbox = data[HOURLY_TARGET_STATS_OUTBOX_KEY] || { dirtyHourKeys: [], retryCounts: {}, lastErrors: {} };

  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - retentionDays);

  const originalHourKeys = outbox.dirtyHourKeys || [];
  outbox.dirtyHourKeys = originalHourKeys.filter((key) => new Date(String(key).slice(0, 10)) >= cutoff);

  const prunedRetry = {};
  const prunedRevisions = {};
  for (const [hourKey, count] of Object.entries(outbox.retryCounts || {})) {
    if (new Date(String(hourKey).slice(0, 10)) >= cutoff) {
      prunedRetry[hourKey] = count;
    }
  }
  outbox.retryCounts = prunedRetry;
  for (const hourKey of outbox.dirtyHourKeys) {
    const revision = getOutboxRevision(outbox, hourKey);
    if (revision > 0) prunedRevisions[hourKey] = revision;
  }
  outbox.revisions = prunedRevisions;

  await localStorageSet({ [HOURLY_TARGET_STATS_OUTBOX_KEY]: outbox });
  return originalHourKeys.length - outbox.dirtyHourKeys.length;
}

// ── Payload builders ────────────────────────────────────────────────────────────

/**
 * 构建 usage segments 的上传载荷。
 * 目标端点：POST /device/usage-segments/v1（未来）
 */
export async function buildUsageSegmentsUploadPayload(segmentIds, allSegmentsSnapshot = null) {
  const ids = Array.isArray(segmentIds) ? segmentIds : [segmentIds];
  if (ids.length === 0) return { schemaVersion: 1, segments: [] };

  const data = allSegmentsSnapshot === null
    ? await chrome.storage.local.get(USAGE_SEGMENTS_KEY)
    : null;
  const allSegments = allSegmentsSnapshot === null
    ? (data[USAGE_SEGMENTS_KEY] || {})
    : allSegmentsSnapshot;

  const segments = [];
  for (const id of ids) {
    const seg = sanitizePersistence(allSegments[id]);
    if (!seg) continue;
    const uploadSegment = {
      id: seg.id,
      date: seg.date,
      timezone: seg.timezone,
      dayStartMs: seg.dayStartMs,
      dayEndMs: seg.dayEndMs,
      startMs: seg.startMs,
      endMs: seg.endMs,
      durationSeconds: seg.durationSeconds,
      domain: seg.domain,
      tabId: seg.tabId ?? null,
      windowId: seg.windowId ?? null,
      managedTargetId: seg.managedTargetId || null,
      managedTargetType: seg.managedTargetType || null,
      managedTargetNamespace: seg.managedTargetNamespace || null,
      managedTargetValue: seg.managedTargetValue || null,
      managedTargetLabelAtTime: seg.managedTargetLabelAtTime || null,
      targetSourceAtTime: seg.targetSourceAtTime || null,
      targetRuleId: seg.targetRuleId || null,
      targetMatchLevel: seg.targetMatchLevel || null,
      targetClassificationAtTime: seg.targetClassificationAtTime || null,
      quotaBucketAtTime: seg.quotaBucketAtTime || null,
      channel: seg.channel,
      mode: seg.mode,
      sourceState: seg.sourceState,
      settlementReason: seg.settlementReason,
      description: seg.description || null,
      parentSegmentId: seg.parentSegmentId || null,
      partIndex: seg.partIndex || 1,
      partCount: seg.partCount || 1,
      createdAt: seg.createdAt,
      updatedAt: seg.updatedAt,
    };
    uploadSegment.contentHash = await hashUsageSegmentContent(uploadSegment);
    segments.push(uploadSegment);
  }

  return {
    schemaVersion: 1,
    segments,
  };
}

/**
 * 构建每日统计的上传载荷。
 * 目标端点：POST /device/stats/v1（未来）
 */
export async function buildDailyStatsUploadPayload(date, allStatsSnapshot = null) {
  const data = allStatsSnapshot === null
    ? await chrome.storage.local.get(DAILY_STATS_KEY)
    : null;
  const allStats = allStatsSnapshot === null ? (data[DAILY_STATS_KEY] || {}) : allStatsSnapshot;
  const dayStats = allStats[date];

  if (!dayStats || !dayStats.domains) {
    return { schemaVersion: 1, date, timezone: 'Asia/Shanghai', dayStartMs: null, dayEndMs: null, domains: [] };
  }

  const domains = [];
  for (const [domain, ds] of Object.entries(dayStats.domains)) {
    if (ds === null || ds === undefined) continue;
    const legacyNumberSeconds = (typeof ds === 'number' && Number.isFinite(ds) && ds > 0)
      ? ds
      : 0;
    const activeSeconds = legacyNumberSeconds || ds.activeSeconds || 0;
    const backgroundMediaSeconds = (typeof ds === 'object' ? (ds.backgroundMediaSeconds || 0) : 0);
    const pipSeconds = (typeof ds === 'object' ? (ds.pipSeconds || 0) : 0);
    const activeByMode = (typeof ds === 'object' && ds.activeByMode && typeof ds.activeByMode === 'object')
      ? ds.activeByMode
      : (activeSeconds > 0 ? { unknown: activeSeconds } : {});
    const backgroundMediaByMode = (typeof ds === 'object' && ds.backgroundMediaByMode && typeof ds.backgroundMediaByMode === 'object')
      ? ds.backgroundMediaByMode
      : (backgroundMediaSeconds > 0 ? { unknown: backgroundMediaSeconds } : {});
    const pipByMode = (typeof ds === 'object' && ds.pipByMode && typeof ds.pipByMode === 'object')
      ? ds.pipByMode
      : (pipSeconds > 0 ? { unknown: pipSeconds } : {});
    const positiveRows = typeof ds === 'object'
      ? Object.values(ds.rows || {}).filter((row) =>
          row && typeof row === 'object' && Number.isFinite(Number(row.durationSeconds)) && Number(row.durationSeconds) > 0
        )
      : [];
    const positiveTotal = [activeSeconds, backgroundMediaSeconds, pipSeconds]
      .reduce((sum, seconds) => sum + (Number.isFinite(Number(seconds)) && Number(seconds) > 0 ? Number(seconds) : 0), 0);
    if (positiveRows.length === 0 && positiveTotal <= 0) continue;

    domains.push({
      domain,
      activeSeconds,
      backgroundMediaSeconds,
      pipSeconds,
      totalSeconds: (typeof ds === 'object' && Number.isFinite(ds.totalSeconds))
        ? ds.totalSeconds
        : (activeSeconds + backgroundMediaSeconds + pipSeconds),
      activeByMode,
      backgroundMediaByMode,
      pipByMode,
      segmentsCount: typeof ds === 'object' ? Number(ds.segmentsCount || 0) : 0,
      rows: positiveRows,
      firstSeenAt: typeof ds === 'object' ? ds.firstSeenAt : null,
      lastSeenAt: typeof ds === 'object' ? ds.lastSeenAt : null,
      lastUpdatedAt: typeof ds === 'object' ? ds.lastUpdatedAt : null,
    });
  }

  return {
    schemaVersion: 1,
    date,
    timezone: dayStats.timezone || 'Asia/Shanghai',
    dayStartMs: dayStats.dayStartMs,
    dayEndMs: dayStats.dayEndMs,
    segmentsCount: dayStats.segmentsCount || 0,
    lastSegmentId: dayStats.lastSegmentId || null,
    domains,
  };
}

function buildTargetRows(targets) {
  const rows = [];
  for (const [targetKey, ts] of Object.entries(targets || {})) {
    if (!ts || typeof ts !== 'object') continue;
    const activeSeconds = Number(ts.activeSeconds || 0);
    const backgroundMediaSeconds = Number(ts.backgroundMediaSeconds || 0);
    const pipSeconds = Number(ts.pipSeconds || 0);
    const totalSeconds = Number.isFinite(ts.totalSeconds)
      ? Number(ts.totalSeconds)
      : activeSeconds + backgroundMediaSeconds + pipSeconds;
    if (totalSeconds <= 0) continue;

    rows.push({
      targetKey: ts.targetKey || targetKey,
      managedTargetId: ts.managedTargetId || null,
      managedTargetType: ts.managedTargetType || null,
      managedTargetNamespace: ts.managedTargetNamespace || null,
      managedTargetValue: ts.managedTargetValue || null,
      managedTargetLabelAtTime: ts.managedTargetLabelAtTime || null,
      targetSourceAtTime: ts.targetSourceAtTime || null,
      targetRuleId: ts.targetRuleId || null,
      targetMatchLevel: ts.targetMatchLevel || null,
      targetClassificationAtTime: ts.targetClassificationAtTime || null,
      fallbackDomain: ts.fallbackDomain || null,
      isFallback: !!ts.isFallback,
      activeSeconds,
      backgroundMediaSeconds,
      pipSeconds,
      totalSeconds,
      activeByMode: ts.activeByMode || {},
      backgroundMediaByMode: ts.backgroundMediaByMode || {},
      pipByMode: ts.pipByMode || {},
      activeByQuotaBucket: ts.activeByQuotaBucket || {},
      backgroundMediaByQuotaBucket: ts.backgroundMediaByQuotaBucket || {},
      pipByQuotaBucket: ts.pipByQuotaBucket || {},
      rows: Object.values(ts.rows || {}).filter((row) =>
        row && typeof row === 'object' && Number(row.durationSeconds || 0) > 0
      ),
      firstSeenAt: ts.firstSeenAt || null,
      lastSeenAt: ts.lastSeenAt || null,
      lastUpdatedAt: ts.lastUpdatedAt || null,
    });
  }
  return rows;
}

/**
 * 构建每日 managed target 统计上传载荷。
 * 目标端点：POST /device/target-stats/v1
 */
export async function buildTargetStatsUploadPayload(date, allStatsSnapshot = null) {
  const data = allStatsSnapshot === null
    ? await chrome.storage.local.get(DAILY_STATS_KEY)
    : null;
  const allStats = allStatsSnapshot === null ? (data[DAILY_STATS_KEY] || {}) : allStatsSnapshot;
  const dayStats = allStats[date];

  if (!dayStats || !dayStats.targets) {
    return { schemaVersion: 1, date, timezone: 'Asia/Shanghai', dayStartMs: null, dayEndMs: null, targets: [] };
  }

  return {
    schemaVersion: 1,
    date,
    timezone: dayStats.timezone || 'Asia/Shanghai',
    dayStartMs: dayStats.dayStartMs,
    dayEndMs: dayStats.dayEndMs,
    segmentsCount: dayStats.segmentsCount || 0,
    lastSegmentId: dayStats.lastSegmentId || null,
    targets: buildTargetRows(dayStats.targets),
  };
}

export async function buildHourlyStatsUploadPayload(hourKey, allStatsSnapshot = null) {
  const data = allStatsSnapshot === null
    ? await chrome.storage.local.get(HOURLY_STATS_KEY)
    : null;
  const allStats = allStatsSnapshot === null ? (data[HOURLY_STATS_KEY] || {}) : allStatsSnapshot;
  const hourStats = allStats[hourKey];

  if (!hourStats || !hourStats.domains) {
    const date = typeof hourKey === 'string' ? hourKey.slice(0, 10) : null;
    const hour = typeof hourKey === 'string' ? Number(hourKey.slice(11, 13)) : null;
    return { schemaVersion: 1, hourKey, date, hour, timezone: 'Asia/Shanghai', hourStartMs: null, hourEndMs: null, domains: [] };
  }

  const domains = [];
  for (const [domain, ds] of Object.entries(hourStats.domains)) {
    if (ds === null || ds === undefined) continue;
    const activeSeconds = Number(ds.activeSeconds || 0);
    const backgroundMediaSeconds = Number(ds.backgroundMediaSeconds || 0);
    const pipSeconds = Number(ds.pipSeconds || 0);
    const positiveRows = Object.values(ds.rows || {}).filter((row) =>
      row && typeof row === 'object' && Number.isFinite(Number(row.durationSeconds)) && Number(row.durationSeconds) > 0
    );
    const positiveTotal = [activeSeconds, backgroundMediaSeconds, pipSeconds]
      .reduce((sum, seconds) => sum + (Number.isFinite(seconds) && seconds > 0 ? seconds : 0), 0);
    if (positiveRows.length === 0 && positiveTotal <= 0) continue;
    domains.push({
      domain,
      activeSeconds,
      backgroundMediaSeconds,
      pipSeconds,
      totalSeconds: Number.isFinite(ds.totalSeconds) ? ds.totalSeconds : (activeSeconds + backgroundMediaSeconds + pipSeconds),
      activeByMode: ds.activeByMode || {},
      backgroundMediaByMode: ds.backgroundMediaByMode || {},
      pipByMode: ds.pipByMode || {},
      segmentsCount: Number(ds.segmentsCount || 0),
      rows: positiveRows,
      firstSeenAt: ds.firstSeenAt || null,
      lastSeenAt: ds.lastSeenAt || null,
      lastUpdatedAt: ds.lastUpdatedAt || null,
    });
  }

  return {
    schemaVersion: 1,
    hourKey,
    date: hourStats.date || String(hourKey).slice(0, 10),
    hour: Number.isInteger(hourStats.hour) ? hourStats.hour : Number(String(hourKey).slice(11, 13)),
    timezone: hourStats.timezone || 'Asia/Shanghai',
    hourStartMs: hourStats.hourStartMs,
    hourEndMs: hourStats.hourEndMs,
    segmentsCount: hourStats.segmentsCount || 0,
    lastSegmentId: hourStats.lastSegmentId || null,
    domains,
  };
}

/**
 * 构建每小时 managed target 统计上传载荷。
 * 目标端点：POST /device/hourly-target-stats/v1
 */
export async function buildHourlyTargetStatsUploadPayload(hourKey, allStatsSnapshot = null) {
  const data = allStatsSnapshot === null
    ? await chrome.storage.local.get(HOURLY_STATS_KEY)
    : null;
  const allStats = allStatsSnapshot === null ? (data[HOURLY_STATS_KEY] || {}) : allStatsSnapshot;
  const hourStats = allStats[hourKey];

  if (!hourStats || !hourStats.targets) {
    const date = typeof hourKey === 'string' ? hourKey.slice(0, 10) : null;
    const hour = typeof hourKey === 'string' ? Number(hourKey.slice(11, 13)) : null;
    return { schemaVersion: 1, hourKey, date, hour, timezone: 'Asia/Shanghai', hourStartMs: null, hourEndMs: null, targets: [] };
  }

  return {
    schemaVersion: 1,
    hourKey,
    date: hourStats.date || String(hourKey).slice(0, 10),
    hour: Number.isInteger(hourStats.hour) ? hourStats.hour : Number(String(hourKey).slice(11, 13)),
    timezone: hourStats.timezone || 'Asia/Shanghai',
    hourStartMs: hourStats.hourStartMs,
    hourEndMs: hourStats.hourEndMs,
    segmentsCount: hourStats.segmentsCount || 0,
    lastSegmentId: hourStats.lastSegmentId || null,
    targets: buildTargetRows(hourStats.targets),
  };
}

function captureOutboxRevisions(outbox, values) {
  const revisions = {};
  for (const value of values) revisions[value] = getOutboxRevision(outbox, value);
  return revisions;
}

/**
 * 从一次 storage 读取构建某日原始事实与全部聚合上传快照。
 * 该快照只冻结同步输入，不改变任何账本或聚合值。
 */
export async function buildUsageDateSyncSnapshot(date, { checkEmptyDay = false } = {}) {
  const keys = [
    USAGE_SEGMENTS_KEY, SEGMENT_INDEX_KEY, DAILY_STATS_KEY, HOURLY_STATS_KEY,
    SEGMENT_OUTBOX_KEY, STATS_OUTBOX_KEY, TARGET_STATS_OUTBOX_KEY,
    HOURLY_STATS_OUTBOX_KEY, HOURLY_TARGET_STATS_OUTBOX_KEY, USAGE_COMPACTED_FACTS_KEY,
    'device_account_v2_state',
    'ledger_binding_scope_v1',
    V2_EVIDENCE_LOSS_KEY,
  ];
  if (checkEmptyDay) keys.push(USAGE_SETTLEMENT_JOURNAL_KEY, 'session_v1_persistent',
    'mode_boundary_intents_v1', 'cloud_pending_stats', 'cloud_pending_sessions');
  const data = await chrome.storage.local.get(keys);
  if (checkEmptyDay && [USAGE_SEGMENTS_KEY, SEGMENT_INDEX_KEY, DAILY_STATS_KEY, HOURLY_STATS_KEY,
    USAGE_COMPACTED_FACTS_KEY, V2_EVIDENCE_LOSS_KEY, USAGE_SETTLEMENT_JOURNAL_KEY,
    SEGMENT_OUTBOX_KEY, STATS_OUTBOX_KEY, TARGET_STATS_OUTBOX_KEY, HOURLY_STATS_OUTBOX_KEY,
    HOURLY_TARGET_STATS_OUTBOX_KEY, 'device_account_v2_state'].some(key => data[key] !== undefined &&
      (!data[key] || typeof data[key] !== 'object' || Array.isArray(data[key])))) {
    throw new Error('DEVICE_ACCOUNT_EMPTY_DAY_STORAGE_INVALID');
  }
  const allSegments = data[USAGE_SEGMENTS_KEY] || {};
  const index = data[SEGMENT_INDEX_KEY] || {};
  const dailyStats = data[DAILY_STATS_KEY] || {};
  const hourlyStats = data[HOURLY_STATS_KEY] || {};
  const segmentOutbox = data[SEGMENT_OUTBOX_KEY] || { dirtySegmentIds: [] };
  const dailyOutbox = data[STATS_OUTBOX_KEY] || { dirtyDates: [] };
  const targetOutbox = data[TARGET_STATS_OUTBOX_KEY] || { dirtyDates: [] };
  const hourlyOutbox = data[HOURLY_STATS_OUTBOX_KEY] || { dirtyHourKeys: [] };
  const hourlyTargetOutbox = data[HOURLY_TARGET_STATS_OUTBOX_KEY] || { dirtyHourKeys: [] };
  if (checkEmptyDay && [segmentOutbox.dirtySegmentIds, dailyOutbox.dirtyDates, targetOutbox.dirtyDates,
    hourlyOutbox.dirtyHourKeys, hourlyTargetOutbox.dirtyHourKeys].some(ids => ids !== undefined && !Array.isArray(ids))) {
    throw new Error('DEVICE_ACCOUNT_EMPTY_DAY_STORAGE_INVALID');
  }
  const compactedFacts = compactedFactsForDate(data[USAGE_COMPACTED_FACTS_KEY], date);
  const segmentIds = [...new Set(Array.isArray(index[date]) ? index[date] : [])]
    .filter((id) => Boolean(allSegments[id]));
  const segmentIdSet = new Set(segmentIds);
  const segments = segmentIds.map((id) => sanitizePersistence(allSegments[id])).filter(Boolean);
  const dirtySegmentIds = new Set(segmentOutbox.dirtySegmentIds || []);
  const pendingSegmentIds = segmentIds.filter((id) => dirtySegmentIds.has(id));
  const segmentPayload = await buildUsageSegmentsUploadPayload(segmentIds, allSegments);

  const hourKeys = new Set(
    Object.entries(hourlyStats)
      .filter(([hourKey, stats]) => stats?.date === date || String(hourKey).startsWith(`${date}T`))
      .map(([hourKey]) => hourKey)
  );
  for (const hourKey of [
    ...(hourlyOutbox.dirtyHourKeys || []),
    ...(hourlyTargetOutbox.dirtyHourKeys || []),
  ]) {
    if (String(hourKey).startsWith(`${date}T`)) hourKeys.add(hourKey);
  }
  const sortedHourKeys = [...hourKeys].sort();

  return {
    date,
    capturedAt: Date.now(),
    priorRawFactCount: data.device_account_v2_state?.byDate?.[date]?.rawFactCount ?? 0,
    priorRawFactHash: data.device_account_v2_state?.byDate?.[date]?.rawFactHash ?? null,
    priorAccountManifestHash: data.device_account_v2_state?.byDate?.[date]?.manifestHash ?? null,
    priorAccountRevision: data.device_account_v2_state?.byDate?.[date]?.revision ?? null,
    repairBindingScope: data.ledger_binding_scope_v1 ?? null,
    evidenceLoss: data[V2_EVIDENCE_LOSS_KEY]?.[date] ?? null,
    hasMaterializedStats: Object.hasOwn(dailyStats, date) || Object.keys(hourlyStats).some(hourKey => hourKeys.has(hourKey)),
    ...(checkEmptyDay ? {
      emptyDayBlocked: (Object.hasOwn(index, date) && !Array.isArray(index[date])) ||
        Object.values(allSegments).some(segment => typeof segment?.date !== 'string') ||
        (dailyOutbox.dirtyDates || []).includes(date) ||
        (targetOutbox.dirtyDates || []).includes(date) ||
        [...(hourlyOutbox.dirtyHourKeys || []), ...(hourlyTargetOutbox.dirtyHourKeys || [])]
          .some(hourKey => String(hourKey).startsWith(date + 'T')) ||
        [...dirtySegmentIds].some(id => !allSegments[id] || allSegments[id].date === date) ||
        data.session_v1_persistent?.state === 'ACTIVE' ||
        Object.keys(data[USAGE_SETTLEMENT_JOURNAL_KEY]?.entries || {}).length > 0 ||
        Object.keys(data.mode_boundary_intents_v1 || {}).length > 0 ||
        !!data.cloud_pending_stats?.[date] ||
        Object.keys(data.cloud_pending_sessions || {}).length > 0,
      priorAccount: data.device_account_v2_state?.byDate?.[date] ?? null,
    } : {}),
    rawIndexComplete: segmentIds.length === (index[date]?.length ?? 0) &&
      !Object.entries(allSegments).some(([id, segment]) => segment?.date === date && !segmentIdSet.has(id)),
    segments,
    segmentIds,
    pendingSegmentIds,
    segmentPayloads: segmentPayload.segments,
    compactedFactCount: compactedFacts.reduce((sum, fact) => sum + Math.max(1, Number(fact?.segmentCount || 1)), 0),
    dailyPayload: await buildDailyStatsUploadPayload(date, dailyStats),
    targetPayload: await buildTargetStatsUploadPayload(date, dailyStats),
    hourKeys: sortedHourKeys,
    hourlyPayloads: await Promise.all(sortedHourKeys.map((hourKey) =>
      buildHourlyStatsUploadPayload(hourKey, hourlyStats)
    )),
    hourlyTargetPayloads: await Promise.all(sortedHourKeys.map((hourKey) =>
      buildHourlyTargetStatsUploadPayload(hourKey, hourlyStats)
    )),
    revisions: {
      daily: captureOutboxRevisions(dailyOutbox, [date]),
      target: captureOutboxRevisions(targetOutbox, [date]),
      hourly: captureOutboxRevisions(hourlyOutbox, sortedHourKeys),
      hourlyTarget: captureOutboxRevisions(hourlyTargetOutbox, sortedHourKeys),
    },
  };
}

export async function rebuildFrozenUsageDatePayloads(snapshot, { legacyZeroCounts = false } = {}) {
  const { date, segments, segmentIds, segmentPayloads, compactedFactCount } = snapshot;
  if (!snapshot.rawIndexComplete || compactedFactCount !== 0 || !segments.length ||
      segments.length < snapshot.priorRawFactCount ||
      segments.length !== segmentIds.length || segments.length !== segmentPayloads.length) return null;
  const payloadIds = new Set(segmentPayloads.filter(row => isUsageSegmentContentHash(row.contentHash))
    .map(row => row.id));
  const daily = makeDailyStatsShell(segments[0]);
  const hourly = {};
  for (const segment of segments) {
    if (segment.date !== date || !payloadIds.delete(segment.id) || !segment.domain ||
        segment.suspect || !Number.isSafeInteger(segment.durationSeconds) || segment.durationSeconds < 0) return null;
    applySegmentToDailyStats(daily, segment, legacyZeroCounts);
    let allocated = 0;
    for (const slice of splitSegmentByLocalHour(segment)) {
      if (slice.date !== date || !slice.hourKey) return null;
      hourly[slice.hourKey] ||= makeHourlyStatsShell(slice);
      applySegmentToHourlyStats(hourly[slice.hourKey], slice, legacyZeroCounts);
      allocated += slice.durationSeconds;
    }
    if (allocated !== segment.durationSeconds) return null;
  }
  const days = { [date]: daily };
  const hourKeys = Object.keys(hourly).sort();
  return {
    dailyPayload: await buildDailyStatsUploadPayload(date, days),
    targetPayload: await buildTargetStatsUploadPayload(date, days),
    hourKeys,
    hourlyPayloads: await Promise.all(hourKeys.map(key => buildHourlyStatsUploadPayload(key, hourly))),
    hourlyTargetPayloads: await Promise.all(hourKeys.map(key => buildHourlyTargetStatsUploadPayload(key, hourly))),
  };
}

// ── 清理 ────────────────────────────────────────────────────────────────────────

/**
 * 删除超过保留期的 segments。
 */
export async function pruneUsageSegments(retentionDays = DEFAULT_RETENTION_DAYS) {
  const data = await chrome.storage.local.get([USAGE_SEGMENTS_KEY, SEGMENT_INDEX_KEY]);
  const allSegments = data[USAGE_SEGMENTS_KEY] || {};
  const index = data[SEGMENT_INDEX_KEY] || {};

  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - retentionDays);
  const cutoffMs = cutoff.getTime();

  let pruned = 0;
  const datesToPrune = [];

  for (const [date, ids] of Object.entries(index)) {
    const dateMs = new Date(date).getTime();
    if (dateMs < cutoffMs) {
      for (const id of ids) {
        if (allSegments[id]) {
          delete allSegments[id];
          pruned++;
        }
      }
      datesToPrune.push(date);
    }
  }

  for (const date of datesToPrune) {
    delete index[date];
  }

  if (pruned > 0) {
    await localStorageSet({
      [USAGE_SEGMENTS_KEY]: allSegments,
      [SEGMENT_INDEX_KEY]: index,
    });
  }

  return pruned;
}

export async function pruneUploadedUsageAggregates(retentionDays = 365, storageOptions = {}) {
  const hourlyRetentionDays = Number.isFinite(Number(storageOptions?.hourlyRetentionDays))
    ? Math.max(0, Number(storageOptions.hourlyRetentionDays))
    : retentionDays;
  const { hourlyRetentionDays: _ignoredHourlyRetentionDays, ...writeOptions } = storageOptions || {};
  return runUsageStorageMutation(async storage => {
  const data = await storage.get([
    DAILY_STATS_KEY, HOURLY_STATS_KEY, STATS_OUTBOX_KEY, TARGET_STATS_OUTBOX_KEY,
    HOURLY_STATS_OUTBOX_KEY, HOURLY_TARGET_STATS_OUTBOX_KEY,
    USAGE_SEGMENTS_KEY, SEGMENT_INDEX_KEY, ...V2_EVIDENCE_KEYS,
  ]);
  const daily = data[DAILY_STATS_KEY] || {};
  const hourly = data[HOURLY_STATS_KEY] || {};
  const dirtyDates = new Set([
    ...(data[STATS_OUTBOX_KEY]?.dirtyDates || []),
    ...(data[TARGET_STATS_OUTBOX_KEY]?.dirtyDates || []),
  ]);
  const dirtyHours = new Set([
    ...(data[HOURLY_STATS_OUTBOX_KEY]?.dirtyHourKeys || []),
    ...(data[HOURLY_TARGET_STATS_OUTBOX_KEY]?.dirtyHourKeys || []),
  ]);
  const now = Date.now();
  const dailyCutoffMs = retentionCutoffMs(retentionDays, now);
  const hourlyCutoffMs = retentionCutoffMs(hourlyRetentionDays, now);
  const unfinished = await unpublishedEvidenceDates(data, [
    ...Object.keys(daily).filter(date => evidenceDayStart(date) < dailyCutoffMs),
    ...Object.keys(hourly).map(key => key.slice(0, 10)).filter(date => evidenceDayStart(date) < hourlyCutoffMs),
  ]);
  const lost = new Set();
  const canDelete = date => {
    if (!unfinished.has(date)) return true;
    if (retentionDays !== 0 && isV2EvidenceWithinRetention(date, now)) return false;
    lost.add(date);
    return true;
  };
  let dailyPruned = 0;
  let hourlyPruned = 0;
  for (const [date, stat] of Object.entries(daily)) {
    if (!dirtyDates.has(date) && Number(stat?.uploadedAt || stat?.lastUploadedAt || 0) > 0
      && evidenceDayStart(date) < dailyCutoffMs && canDelete(date)) {
      delete daily[date];
      dailyPruned++;
    }
  }
  for (const [hourKey, stat] of Object.entries(hourly)) {
    if (!dirtyHours.has(hourKey) && Number(stat?.uploadedAt || stat?.lastUploadedAt || 0) > 0
      && evidenceDayStart(hourKey.slice(0, 10)) < hourlyCutoffMs && canDelete(hourKey.slice(0, 10))) {
      delete hourly[hourKey];
      hourlyPruned++;
    }
  }
  if (dailyPruned > 0 || hourlyPruned > 0) {
    await storage.set({ [DAILY_STATS_KEY]: daily, [HOURLY_STATS_KEY]: hourly,
      ...(lost.size ? { [V2_EVIDENCE_LOSS_KEY]: evidenceLossRows(data[V2_EVIDENCE_LOSS_KEY], lost,
        retentionDays === 0 ? 'storage_pressure' : 'retention_expired', now) } : {}),
    }, { allowMaintenance: false });
  }
  return { dailyPruned, hourlyPruned };
  }, writeOptions);
}

function makeCompactedFactsStore(value) {
  const store = value && typeof value === 'object' ? value : {};
  store.version = 1;
  if (!store.hourly || typeof store.hourly !== 'object') store.hourly = {};
  if (!store.daily || typeof store.daily !== 'object') store.daily = {};
  if (!store.historical || typeof store.historical !== 'object') store.historical = {};
  return store;
}

const COMPACTED_QUOTA_BUCKETS = ['study', 'composite', 'rest', 'other', 'locked', 'paused', 'unknown'];
const COMPACTED_QUOTA_STATS_FIELDS = {
  active: 'compactedActiveByQuotaBucket',
  pip: 'compactedPipByQuotaBucket',
  backgroundMedia: 'compactedBackgroundMediaByQuotaBucket',
};

function compactedQuotaBucketSeconds(fact) {
  const entries = [];
  let total = 0;
  for (const bucket of COMPACTED_QUOTA_BUCKETS) {
    const seconds = fact.quotaBucketSeconds?.[bucket];
    if (!Number.isFinite(seconds) || seconds <= 0) continue;
    entries.push([bucket, seconds]);
    total += seconds;
  }
  return total <= Number(fact.seconds || 0) ? entries : [];
}

function mergeCompactedBucket(target, source) {
  target.seconds = Math.max(0, Number(target.seconds || 0)) + Math.max(0, Number(source.seconds || 0));
  for (const [bucket, seconds] of compactedQuotaBucketSeconds(source)) {
    target.quotaBucketSeconds ??= {};
    incrementBucket(target.quotaBucketSeconds, bucket, seconds);
  }
  target.segmentCount = Math.max(0, Number(target.segmentCount || 0)) + Math.max(1, Number(source.segmentCount || 1));
  const earliest = Number(source.earliestAt || source.startMs || 0);
  const latest = Number(source.latestAt || source.endMs || 0);
  if (earliest > 0) target.earliestAt = target.earliestAt ? Math.min(target.earliestAt, earliest) : earliest;
  if (latest > 0) target.latestAt = target.latestAt ? Math.max(target.latestAt, latest) : latest;
  return target;
}

function addSegmentToCompactedFacts(store, segment) {
  for (const slice of splitSegmentByLocalHour(segment)) {
    const mode = slice.mode || 'unknown';
    const channel = slice.channel || 'active';
    const key = `${slice.hourKey}|${mode}|${channel}`;
    const bucket = store.hourly[key] || {
      hourKey: slice.hourKey,
      date: slice.date,
      mode,
      channel,
      seconds: 0,
      segmentCount: 0,
      earliestAt: null,
      latestAt: null,
    };
    store.hourly[key] = mergeCompactedBucket(bucket, {
      seconds: slice.durationSeconds,
      quotaBucketSeconds: { [slice.quotaBucketAtTime]: slice.durationSeconds },
      segmentCount: 1,
      earliestAt: slice.startMs,
      latestAt: slice.endMs,
    });
  }
  store.updatedAt = Date.now();
}

function rollupCompactedFacts(store) {
  const hourlyEntries = Object.entries(store.hourly).sort((a, b) => Number(a[1]?.latestAt || 0) - Number(b[1]?.latestAt || 0));
  while (hourlyEntries.length > 31 * 24) {
    const [key, bucket] = hourlyEntries.shift();
    const dailyKey = `${bucket.date}|${bucket.mode}|${bucket.channel}`;
    store.daily[dailyKey] = mergeCompactedBucket(store.daily[dailyKey] || {
      date: bucket.date,
      mode: bucket.mode,
      channel: bucket.channel,
      seconds: 0,
      segmentCount: 0,
      earliestAt: null,
      latestAt: null,
    }, bucket);
    delete store.hourly[key];
  }
  const dailyEntries = Object.entries(store.daily).sort((a, b) => String(a[1]?.date || '').localeCompare(String(b[1]?.date || '')));
  while (dailyEntries.length > 366 * 2) {
    const [key, bucket] = dailyEntries.shift();
    const historicalKey = `${bucket.mode}|${bucket.channel}`;
    store.historical[historicalKey] = mergeCompactedBucket(store.historical[historicalKey] || {
      mode: bucket.mode,
      channel: bucket.channel,
      seconds: 0,
      segmentCount: 0,
      earliestAt: null,
      latestAt: null,
    }, bucket);
    delete store.daily[key];
  }
  return store;
}

function compactedFactsForDate(store, date) {
  const values = [];
  for (const bucket of Object.values(store?.hourly || {})) {
    if (bucket?.date === date) values.push(bucket);
  }
  for (const bucket of Object.values(store?.daily || {})) {
    if (bucket?.date === date) values.push(bucket);
  }
  return values;
}

async function readDateRebuildInputs(date) {
  // 压缩同时移除原段并写入其汇总，重建须读取同一存储快照。
  const data = await chrome.storage.local.get([USAGE_SEGMENTS_KEY, SEGMENT_INDEX_KEY, USAGE_COMPACTED_FACTS_KEY]);
  const byId = data[USAGE_SEGMENTS_KEY] || {};
  const ids = data[SEGMENT_INDEX_KEY]?.[date] || [];
  return {
    segments: ids.map(id => byId[id]).filter(Boolean),
    compactedFacts: compactedFactsForDate(data[USAGE_COMPACTED_FACTS_KEY], date),
  };
}

function applyCompactedFactToStats(stats, fact) {
  const seconds = Math.max(0, Number(fact?.seconds || 0));
  if (!stats || seconds <= 0) return;
  const mode = fact.mode || 'unknown';
  const channel = fact.channel || 'active';
  stats.compactedSeconds = Math.max(0, Number(stats.compactedSeconds || 0)) + seconds;
  if (!stats.compactedByMode) stats.compactedByMode = {};
  if (!stats.compactedByChannel) stats.compactedByChannel = {};
  if (!stats.compactedOnlineByMode) stats.compactedOnlineByMode = {};
  stats.compactedByMode[mode] = (stats.compactedByMode[mode] || 0) + seconds;
  stats.compactedByChannel[channel] = (stats.compactedByChannel[channel] || 0) + seconds;
  if (channel === 'active' || channel === 'pip') {
    stats.compactedOnlineByMode[mode] = (stats.compactedOnlineByMode[mode] || 0) + seconds;
  }
  const quotaField = COMPACTED_QUOTA_STATS_FIELDS[channel];
  if (quotaField) {
    for (const [bucket, bucketSeconds] of compactedQuotaBucketSeconds(fact)) {
      stats[quotaField] ??= {};
      incrementBucket(stats[quotaField], bucket, bucketSeconds);
    }
  }
  stats.compactedFactsCount = Math.max(0, Number(stats.compactedFactsCount || 0)) + Math.max(1, Number(fact.segmentCount || 1));
  const earliest = Number(fact.earliestAt || 0);
  const latest = Number(fact.latestAt || 0);
  if (earliest > 0) stats.compactedEarliestAt = stats.compactedEarliestAt ? Math.min(stats.compactedEarliestAt, earliest) : earliest;
  if (latest > 0) stats.compactedLatestAt = stats.compactedLatestAt ? Math.max(stats.compactedLatestAt, latest) : latest;
}

export async function dropOldestPendingUsageSegments(limit = 50, storageOptions = {}) {
  return runUsageStorageMutation(async (storage) => {
    const keys = [
      USAGE_SEGMENTS_KEY, SEGMENT_INDEX_KEY, SEGMENT_OUTBOX_KEY, USAGE_COMPACTED_FACTS_KEY,
      DAILY_STATS_KEY, HOURLY_STATS_KEY, STATS_OUTBOX_KEY, TARGET_STATS_OUTBOX_KEY,
      HOURLY_STATS_OUTBOX_KEY, HOURLY_TARGET_STATS_OUTBOX_KEY,
      'browser_bridge_v2_state_v1',
      V2_EVIDENCE_LOSS_KEY, 'ledger_binding_scope_v1',
    ];
    const data = await storage.get(keys);
    const segments = data[USAGE_SEGMENTS_KEY] || {};
    const index = data[SEGMENT_INDEX_KEY] || {};
    const outbox = data[SEGMENT_OUTBOX_KEY] || { dirtySegmentIds: [], retryCounts: {}, lastErrors: {} };
    const daily = data[DAILY_STATS_KEY] || {};
    const hourly = data[HOURLY_STATS_KEY] || {};
    const compacted = makeCompactedFactsStore(data[USAGE_COMPACTED_FACTS_KEY]);
    const browserBridgePending = new Set(data.browser_bridge_v2_state_v1?.pendingIds || []);
    const candidates = [...new Set(outbox.dirtySegmentIds || [])]
      .map((id) => segments[id])
      .filter((segment) => segment && !browserBridgePending.has(segment.id))
      .sort((a, b) => Number(a.endMs || a.startMs || 0) - Number(b.endMs || b.startMs || 0));
    const droppedIds = [];
    const dirtyDates = new Set();
    const dirtyHours = new Set();
    let oldestAt = null;
    let newestAt = null;
    let compactedSeconds = 0;

    for (const segment of candidates) {
      if (droppedIds.length >= Math.max(1, Number(limit || 1))) break;
      const date = segment.date;
      const hourKeys = splitSegmentByLocalHour(segment).map((slice) => slice.hourKey).filter(Boolean);
      if (!date || !daily[date] || hourKeys.some((key) => !hourly[key])) continue;
      addSegmentToCompactedFacts(compacted, segment);
      compactedSeconds += Math.max(0, Number(segment.durationSeconds || 0));
      droppedIds.push(segment.id);
      dirtyDates.add(date);
      hourKeys.forEach((key) => dirtyHours.add(key));
      const at = Number(segment.endMs || segment.startMs || 0);
      oldestAt = oldestAt === null ? at : Math.min(oldestAt, at);
      newestAt = newestAt === null ? at : Math.max(newestAt, at);
      delete segments[segment.id];
    }
    if (droppedIds.length === 0) return { dropped: 0, oldestAt: null, newestAt: null };

    rollupCompactedFacts(compacted);
    const droppedSet = new Set(droppedIds);
    for (const [date, ids] of Object.entries(index)) {
      const kept = (Array.isArray(ids) ? ids : []).filter((id) => !droppedSet.has(id) && segments[id]);
      if (kept.length > 0) index[date] = kept;
      else delete index[date];
    }
    outbox.dirtySegmentIds = (outbox.dirtySegmentIds || []).filter((id) => !droppedSet.has(id) && segments[id]);
    for (const id of droppedIds) {
      delete outbox.retryCounts?.[id];
      delete outbox.lastErrors?.[id];
    }
    const statsOutbox = data[STATS_OUTBOX_KEY] || { dirtyDates: [], retryCounts: {}, lastErrors: {} };
    const targetOutbox = data[TARGET_STATS_OUTBOX_KEY] || { dirtyDates: [], retryCounts: {}, lastErrors: {} };
    const hourlyOutbox = data[HOURLY_STATS_OUTBOX_KEY] || { dirtyHourKeys: [], retryCounts: {}, lastErrors: {} };
    const hourlyTargetOutbox = data[HOURLY_TARGET_STATS_OUTBOX_KEY] || { dirtyHourKeys: [], retryCounts: {}, lastErrors: {} };
    statsOutbox.dirtyDates = addUniqueValues(statsOutbox.dirtyDates, [...dirtyDates]);
    targetOutbox.dirtyDates = addUniqueValues(targetOutbox.dirtyDates, [...dirtyDates]);
    hourlyOutbox.dirtyHourKeys = addUniqueValues(hourlyOutbox.dirtyHourKeys, [...dirtyHours]);
    hourlyTargetOutbox.dirtyHourKeys = addUniqueValues(hourlyTargetOutbox.dirtyHourKeys, [...dirtyHours]);
    bumpOutboxRevisions(statsOutbox, [...dirtyDates]);
    bumpOutboxRevisions(targetOutbox, [...dirtyDates]);
    bumpOutboxRevisions(hourlyOutbox, [...dirtyHours]);
    bumpOutboxRevisions(hourlyTargetOutbox, [...dirtyHours]);

    await storage.set({
      [USAGE_SEGMENTS_KEY]: segments,
      [SEGMENT_INDEX_KEY]: index,
      [SEGMENT_OUTBOX_KEY]: outbox,
      [USAGE_COMPACTED_FACTS_KEY]: compacted,
      [STATS_OUTBOX_KEY]: statsOutbox,
      [TARGET_STATS_OUTBOX_KEY]: targetOutbox,
      [HOURLY_STATS_OUTBOX_KEY]: hourlyOutbox,
      [HOURLY_TARGET_STATS_OUTBOX_KEY]: hourlyTargetOutbox,
      ...(data.ledger_binding_scope_v1?.profileId && data.ledger_binding_scope_v1?.deviceId
        ? { [V2_EVIDENCE_LOSS_KEY]: evidenceLossRows(data[V2_EVIDENCE_LOSS_KEY], dirtyDates, 'storage_pressure', Date.now()) }
        : {}),
    }, { priority: 'foreground', source: 'usage_emergency_compaction' });
    return { dropped: droppedIds.length, oldestAt, newestAt, compactedSeconds };
  }, { priority: 'foreground', source: 'usage_emergency_compaction', ...storageOptions });
}
export async function pruneUploadedUsageSegments(retentionDays = 30, storageOptions = {}) {
  return runUsageStorageMutation(async storage => {
  const data = await storage.get([
    USAGE_SEGMENTS_KEY, SEGMENT_INDEX_KEY, SEGMENT_OUTBOX_KEY, 'browser_bridge_v2_state_v1',
    ...V2_EVIDENCE_KEYS,
  ]);
  const allSegments = data[USAGE_SEGMENTS_KEY] || {};
  const index = data[SEGMENT_INDEX_KEY] || {};
  const pending = new Set([
    ...(data[SEGMENT_OUTBOX_KEY]?.dirtySegmentIds || []),
    ...(data.browser_bridge_v2_state_v1?.pendingIds || []),
  ]);
  const now = Date.now();
  const cutoffMs = retentionCutoffMs(retentionDays, now);
  const unfinished = await unpublishedEvidenceDates(data, Object.keys(index).filter(date => evidenceDayStart(date) < cutoffMs));
  const lost = new Set();
  const reclaimed = new Set();
  let pruned = 0;

  for (const [date, ids] of Object.entries(index)) {
    const kept = [];
    for (const id of [...new Set(Array.isArray(ids) ? ids : [])]) {
      const segment = allSegments[id];
      if (!segment) continue;
      const endMs = Number(segment.endMs || segment.startMs || 0);
      if (!pending.has(id) && Number(segment.uploadedAt || 0) > 0 && endMs > 0 && endMs < cutoffMs) {
        if (unfinished.has(date)) {
          if (retentionDays !== 0 && isV2EvidenceWithinRetention(date, now)) { kept.push(id); continue; }
          lost.add(date);
        } else if (data.ledger_binding_scope_v1?.profileId && data.ledger_binding_scope_v1?.deviceId) {
          reclaimed.add(date);
        }
        delete allSegments[id];
        pruned++;
      } else {
        kept.push(id);
      }
    }
    if (kept.length > 0) index[date] = kept;
    else delete index[date];
  }

  if (pruned > 0) {
    await storage.set({
      [USAGE_SEGMENTS_KEY]: allSegments,
      [SEGMENT_INDEX_KEY]: index,
      ...(lost.size || reclaimed.size ? { [V2_EVIDENCE_LOSS_KEY]: evidenceLossRows(
        evidenceLossRows(data[V2_EVIDENCE_LOSS_KEY], lost, retentionDays === 0 ? 'storage_pressure' : 'retention_expired', now),
        reclaimed, 'published_reclaimed', now) } : {}),
    }, { allowMaintenance: false });
  }
  return pruned;
  }, storageOptions);
}
/**
 * 删除超过保留期的每日聚合。
 */
export async function pruneDailyUsageStats(retentionDays = DEFAULT_RETENTION_DAYS) {
  const data = await chrome.storage.local.get(DAILY_STATS_KEY);
  const stats = data[DAILY_STATS_KEY] || {};

  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - retentionDays);
  const cutoffMs = cutoff.getTime();

  let pruned = 0;
  for (const date of Object.keys(stats)) {
    const dateMs = new Date(date).getTime();
    if (dateMs < cutoffMs) {
      delete stats[date];
      pruned++;
    }
  }

  if (pruned > 0) {
    await localStorageSet({ [DAILY_STATS_KEY]: stats });
  }

  return pruned;
}

export async function pruneHourlyUsageStats(retentionDays = DEFAULT_RETENTION_DAYS) {
  const data = await chrome.storage.local.get(HOURLY_STATS_KEY);
  const stats = data[HOURLY_STATS_KEY] || {};

  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - retentionDays);
  const cutoffMs = cutoff.getTime();

  let pruned = 0;
  for (const hourKey of Object.keys(stats)) {
    const dateMs = new Date(String(hourKey).slice(0, 10)).getTime();
    if (dateMs < cutoffMs) {
      delete stats[hourKey];
      pruned++;
    }
  }

  if (pruned > 0) {
    await localStorageSet({ [HOURLY_STATS_KEY]: stats });
  }

  return pruned;
}

// ── 主结算入口 ──────────────────────────────────────────────────────────────────

/**
 * 结算已完成的持续时间 segment。
 *
 * 这是所有持续时间关闭路径必须经过的单一入口点。
 * 它处理：
 * 1. 按本地日期拆分
 * 2. 构建 segment 对象
 * 3. 追加到 usage_segments_v1
 * 4. 增量更新 daily_usage_stats_v1 / hourly_usage_stats_v1
 * 5. 标记出站为脏
 *
 * @param {Object} input - Segment 输入参数
 * @returns {Promise<number>} 创建的 segments 数量
 */
function makeDailyStatsShell(segment) {
  return {
    date: segment.date,
    timezone: segment.timezone || 'Asia/Shanghai',
    dayStartMs: segment.dayStartMs,
    dayEndMs: segment.dayEndMs,
    segmentsCount: 0,
    lastSegmentId: null,
    domains: {},
    targets: {},
  };
}

function makeHourlyStatsShell(slice) {
  return {
    hourKey: slice.hourKey,
    date: slice.date,
    hour: slice.hour,
    timezone: slice.timezone || 'Asia/Shanghai',
    hourStartMs: slice.hourStartMs,
    hourEndMs: slice.hourEndMs,
    segmentsCount: 0,
    lastSegmentId: null,
    domains: {},
    targets: {},
  };
}

function addUniqueValues(current, additions) {
  return [...new Set([...(Array.isArray(current) ? current : []), ...additions])];
}

function journalByteSize(value) {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length;
  } catch (_) {
    return Number.POSITIVE_INFINITY;
  }
}

export function createUsageSettlementJournalId(input = {}) {
  const parts = splitSegmentByLocalDate({
    ...input,
    channel: input.channel || stateToChannel(input.sourceState),
  });
  const identity = parts.map((part) => part.id).filter(Boolean).join('::') || [
    input.profileId || '', input.deviceId || '', input.startMs || 0, input.endMs || 0,
    input.domain || '', input.sourceState || '', input.settlementReason || '',
  ].join('::');
  return `journal-${hash64(identity)}`;
}

export async function persistUsageSettlementJournal(input, metadata = {}) {
  const journalId = createUsageSettlementJournalId(input);
  return runUsageStorageMutation(async (storage) => {
    const data = await storage.get(USAGE_SETTLEMENT_JOURNAL_KEY);
    const journal = data[USAGE_SETTLEMENT_JOURNAL_KEY] && typeof data[USAGE_SETTLEMENT_JOURNAL_KEY] === 'object'
      ? data[USAGE_SETTLEMENT_JOURNAL_KEY]
      : { version: 1, entries: {} };
    if (!journal.entries || typeof journal.entries !== 'object') journal.entries = {};
    journal.entries[journalId] = sanitizePersistence({
      id: journalId,
      createdAt: Number(metadata.createdAt || Date.now()),
      input,
      oldSession: metadata.oldSession || null,
      nextSessionHint: metadata.nextSessionHint || null,
    }, { incognito: input?.incognito === true });
    if (journalByteSize(journal) > MAX_USAGE_SETTLEMENT_JOURNAL_BYTES) {
      const error = new Error('usage_settlement_journal_full');
      error.code = 'usage_settlement_journal_full';
      throw error;
    }
    await storage.set({ [USAGE_SETTLEMENT_JOURNAL_KEY]: journal }, {
      priority: 'foreground',
      source: 'usage_settlement_journal',
    });
    return { id: journalId, persisted: true };
  }, { priority: 'foreground', source: 'usage_settlement_journal' });
}

export async function clearUsageSettlementJournal(journalId) {
  if (!journalId) return false;
  return runUsageStorageMutation(async (storage) => {
    const data = await storage.get(USAGE_SETTLEMENT_JOURNAL_KEY);
    const journal = data[USAGE_SETTLEMENT_JOURNAL_KEY];
    if (!journal?.entries?.[journalId]) return false;
    delete journal.entries[journalId];
    await storage.set({ [USAGE_SETTLEMENT_JOURNAL_KEY]: journal }, {
      priority: 'ledger_ack',
      source: 'usage_settlement_journal_ack',
    });
    return true;
  }, { priority: 'ledger_ack', source: 'usage_settlement_journal_ack' });
}

export async function reconcileUsageLedger({ force = false } = {}) {
  return runUsageStorageMutation(async (storage) => {
    const keys = [
      USAGE_LEDGER_RECONCILIATION_KEY, USAGE_SEGMENTS_KEY, SEGMENT_INDEX_KEY,
      DAILY_STATS_KEY, HOURLY_STATS_KEY, USAGE_COMPACTED_FACTS_KEY,
      SEGMENT_OUTBOX_KEY, STATS_OUTBOX_KEY, TARGET_STATS_OUTBOX_KEY,
      HOURLY_STATS_OUTBOX_KEY, HOURLY_TARGET_STATS_OUTBOX_KEY,
    ];
    const data = await storage.get(keys);
    const previous = data[USAGE_LEDGER_RECONCILIATION_KEY] || {};
    if (!force && Number(previous.version || 0) >= USAGE_LEDGER_RECONCILIATION_VERSION) {
      return { ok: true, skipped: true, reason: 'already_reconciled', ...previous };
    }

    const segments = data[USAGE_SEGMENTS_KEY] || {};
    const index = {};
    const rebuiltDaily = {};
    const rebuiltHourly = {};
    const affectedDates = new Set();
    const affectedHours = new Set();
    const pendingIds = [];
    let validSegments = 0;

    for (const segment of Object.values(segments)) {
      if (!segment?.id || !isValidSegmentId(segment.id) || !segment.date) continue;
      validSegments++;
      if (!index[segment.date]) index[segment.date] = [];
      index[segment.date].push(segment.id);
      affectedDates.add(segment.date);
      if (!segment.uploadedAt) pendingIds.push(segment.id);
      if (!rebuiltDaily[segment.date]) rebuiltDaily[segment.date] = makeDailyStatsShell(segment);
      applySegmentToDailyStats(rebuiltDaily[segment.date], segment);
      for (const slice of splitSegmentByLocalHour(segment)) {
        if (!slice.hourKey) continue;
        if (!rebuiltHourly[slice.hourKey]) rebuiltHourly[slice.hourKey] = makeHourlyStatsShell(slice);
        applySegmentToHourlyStats(rebuiltHourly[slice.hourKey], slice);
        affectedHours.add(slice.hourKey);
      }
    }

    const compacted = makeCompactedFactsStore(data[USAGE_COMPACTED_FACTS_KEY]);
    for (const fact of Object.values(compacted.hourly || {})) {
      if (!fact?.date || !fact?.hourKey) continue;
      affectedDates.add(fact.date);
      affectedHours.add(fact.hourKey);
      if (!rebuiltDaily[fact.date]) rebuiltDaily[fact.date] = makeDailyStatsShell({ date: fact.date, timezone: 'Asia/Shanghai' });
      if (!rebuiltHourly[fact.hourKey]) {
        rebuiltHourly[fact.hourKey] = makeHourlyStatsShell({
          hourKey: fact.hourKey,
          date: fact.date,
          hour: Number(String(fact.hourKey).slice(11, 13)),
          timezone: 'Asia/Shanghai',
        });
      }
      applyCompactedFactToStats(rebuiltDaily[fact.date], fact);
      applyCompactedFactToStats(rebuiltHourly[fact.hourKey], fact);
    }
    for (const fact of Object.values(compacted.daily || {})) {
      if (!fact?.date) continue;
      affectedDates.add(fact.date);
      if (!rebuiltDaily[fact.date]) rebuiltDaily[fact.date] = makeDailyStatsShell({ date: fact.date, timezone: 'Asia/Shanghai' });
      applyCompactedFactToStats(rebuiltDaily[fact.date], fact);
    }

    const daily = data[DAILY_STATS_KEY] || {};
    const hourly = data[HOURLY_STATS_KEY] || {};
    // Existing aggregates may include already-uploaded raw segments that local retention has pruned.
    // Reconciliation therefore fills missing materializations only and never replaces a larger
    // historical aggregate with an incomplete local raw subset.
    for (const date of affectedDates) {
      if (!daily[date]) daily[date] = rebuiltDaily[date] || makeDailyStatsShell({ date, timezone: 'Asia/Shanghai' });
    }
    for (const hourKey of affectedHours) {
      if (!hourly[hourKey] && rebuiltHourly[hourKey]) hourly[hourKey] = rebuiltHourly[hourKey];
    }

    const segmentOutbox = data[SEGMENT_OUTBOX_KEY] || { dirtySegmentIds: [], retryCounts: {}, lastErrors: {} };
    segmentOutbox.dirtySegmentIds = addUniqueValues(
      (segmentOutbox.dirtySegmentIds || []).filter((id) => segments[id] && !segments[id].uploadedAt),
      pendingIds
    );
    const statsOutbox = data[STATS_OUTBOX_KEY] || { dirtyDates: [], retryCounts: {}, lastErrors: {} };
    const targetOutbox = data[TARGET_STATS_OUTBOX_KEY] || { dirtyDates: [], retryCounts: {}, lastErrors: {} };
    const hourlyOutbox = data[HOURLY_STATS_OUTBOX_KEY] || { dirtyHourKeys: [], retryCounts: {}, lastErrors: {} };
    const hourlyTargetOutbox = data[HOURLY_TARGET_STATS_OUTBOX_KEY] || { dirtyHourKeys: [], retryCounts: {}, lastErrors: {} };
    statsOutbox.dirtyDates = addUniqueValues(statsOutbox.dirtyDates, [...affectedDates]);
    targetOutbox.dirtyDates = addUniqueValues(targetOutbox.dirtyDates, [...affectedDates]);
    hourlyOutbox.dirtyHourKeys = addUniqueValues(hourlyOutbox.dirtyHourKeys, [...affectedHours]);
    hourlyTargetOutbox.dirtyHourKeys = addUniqueValues(hourlyTargetOutbox.dirtyHourKeys, [...affectedHours]);
    bumpOutboxRevisions(statsOutbox, [...affectedDates]);
    bumpOutboxRevisions(targetOutbox, [...affectedDates]);
    bumpOutboxRevisions(hourlyOutbox, [...affectedHours]);
    bumpOutboxRevisions(hourlyTargetOutbox, [...affectedHours]);
    const reconciliation = {
      version: USAGE_LEDGER_RECONCILIATION_VERSION,
      reconciledAt: Date.now(),
      validSegments,
      pendingSegments: pendingIds.length,
      affectedDates: affectedDates.size,
      affectedHours: affectedHours.size,
    };
    await storage.set({
      [USAGE_SEGMENTS_KEY]: segments,
      [SEGMENT_INDEX_KEY]: index,
      [DAILY_STATS_KEY]: daily,
      [HOURLY_STATS_KEY]: hourly,
      [SEGMENT_OUTBOX_KEY]: segmentOutbox,
      [STATS_OUTBOX_KEY]: statsOutbox,
      [TARGET_STATS_OUTBOX_KEY]: targetOutbox,
      [HOURLY_STATS_OUTBOX_KEY]: hourlyOutbox,
      [HOURLY_TARGET_STATS_OUTBOX_KEY]: hourlyTargetOutbox,
      [USAGE_LEDGER_RECONCILIATION_KEY]: reconciliation,
    }, { priority: 'ledger_ack', source: 'usage_ledger_reconciliation' });
    return { ok: true, skipped: false, ...reconciliation };
  }, { priority: 'ledger_ack', source: 'usage_ledger_reconciliation' });
}
export async function drainUsageSettlementJournal() {
  const data = await chrome.storage.local.get(USAGE_SETTLEMENT_JOURNAL_KEY);
  const entries = Object.values(data[USAGE_SETTLEMENT_JOURNAL_KEY]?.entries || {})
    .filter((entry) => entry?.id && entry?.input)
    .sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
  let replayed = 0;
  for (const entry of entries) {
    try {
      await settleUsageDuration(entry.input);
      await clearUsageSettlementJournal(entry.id);
      replayed++;
    } catch (_) {
      break;
    }
  }
  return { pending: entries.length - replayed, replayed };
}

/**
 * 结算已完成的持续时间 segment。segment、聚合和 outbox 在同一个
 * storage mutation 中提交，避免并发 read-modify-write 覆盖。
 */
export async function settleUsageDuration(input) {
  if (input.sourceState && !isCountedState(input.sourceState)) return 0;
  const durationMs = (input.endMs || 0) - (input.startMs || 0);
  if (durationMs < 0 || (durationMs === 0 && !input.allowZeroDurationSegment)) return 0;

  const channel = input.channel || stateToChannel(input.sourceState);
  if (!channel) return 0;
  const segments = splitSegmentByLocalDate({ ...input, channel });
  if (segments.length === 0) return 0;

  let persistedForDerived = [];
  const appended = await runUsageStorageMutation(async (storage) => {
    const keys = [
      USAGE_SEGMENTS_KEY, SEGMENT_INDEX_KEY, DAILY_STATS_KEY, HOURLY_STATS_KEY,
      SEGMENT_OUTBOX_KEY, STATS_OUTBOX_KEY, HOURLY_STATS_OUTBOX_KEY,
      TARGET_STATS_OUTBOX_KEY, HOURLY_TARGET_STATS_OUTBOX_KEY,
    ];
    const data = await storage.get(keys);
    const allSegments = data[USAGE_SEGMENTS_KEY] || {};
    const index = data[SEGMENT_INDEX_KEY] || {};
    const daily = data[DAILY_STATS_KEY] || {};
    const hourly = data[HOURLY_STATS_KEY] || {};
    const segmentOutbox = data[SEGMENT_OUTBOX_KEY] || { dirtySegmentIds: [], retryCounts: {}, lastErrors: {} };
    const statsOutbox = data[STATS_OUTBOX_KEY] || { dirtyDates: [], retryCounts: {}, lastErrors: {} };
    const hourlyOutbox = data[HOURLY_STATS_OUTBOX_KEY] || { dirtyHourKeys: [], retryCounts: {}, lastErrors: {} };
    const targetOutbox = data[TARGET_STATS_OUTBOX_KEY] || { dirtyDates: [], retryCounts: {}, lastErrors: {} };
    const hourlyTargetOutbox = data[HOURLY_TARGET_STATS_OUTBOX_KEY] || { dirtyHourKeys: [], retryCounts: {}, lastErrors: {} };
    const newIds = [];
    const newSegments = [];
    const dirtyDates = new Set();
    const dirtyHours = new Set();

    for (const rawSegment of segments) {
      const segment = sanitizePersistence(rawSegment);
      if (!segment?.id || !isValidSegmentId(segment.id) || allSegments[segment.id]) continue;
      allSegments[segment.id] = segment;
      if (!index[segment.date]) index[segment.date] = [];
      if (!index[segment.date].includes(segment.id)) index[segment.date].push(segment.id);
      if (!daily[segment.date]) daily[segment.date] = makeDailyStatsShell(segment);
      applySegmentToDailyStats(daily[segment.date], segment);
      dirtyDates.add(segment.date);
      for (const slice of splitSegmentByLocalHour(segment)) {
        if (!slice.hourKey) continue;
        if (!hourly[slice.hourKey]) hourly[slice.hourKey] = makeHourlyStatsShell(slice);
        applySegmentToHourlyStats(hourly[slice.hourKey], slice);
        dirtyHours.add(slice.hourKey);
      }
      newIds.push(segment.id);
      newSegments.push({ ...segment });
    }

    if (newIds.length === 0) return 0;
    segmentOutbox.dirtySegmentIds = addUniqueValues(segmentOutbox.dirtySegmentIds, newIds);
    statsOutbox.dirtyDates = addUniqueValues(statsOutbox.dirtyDates, [...dirtyDates]);
    targetOutbox.dirtyDates = addUniqueValues(targetOutbox.dirtyDates, [...dirtyDates]);
    hourlyOutbox.dirtyHourKeys = addUniqueValues(hourlyOutbox.dirtyHourKeys, [...dirtyHours]);
    hourlyTargetOutbox.dirtyHourKeys = addUniqueValues(hourlyTargetOutbox.dirtyHourKeys, [...dirtyHours]);
    bumpOutboxRevisions(statsOutbox, [...dirtyDates]);
    bumpOutboxRevisions(targetOutbox, [...dirtyDates]);
    bumpOutboxRevisions(hourlyOutbox, [...dirtyHours]);
    bumpOutboxRevisions(hourlyTargetOutbox, [...dirtyHours]);

    await storage.set({
      [USAGE_SEGMENTS_KEY]: allSegments,
      [SEGMENT_INDEX_KEY]: index,
      [DAILY_STATS_KEY]: daily,
      [HOURLY_STATS_KEY]: hourly,
      [SEGMENT_OUTBOX_KEY]: segmentOutbox,
      [STATS_OUTBOX_KEY]: statsOutbox,
      [TARGET_STATS_OUTBOX_KEY]: targetOutbox,
      [HOURLY_STATS_OUTBOX_KEY]: hourlyOutbox,
      [HOURLY_TARGET_STATS_OUTBOX_KEY]: hourlyTargetOutbox,
    }, { priority: 'foreground', source: 'usage_settlement_commit' });
    persistedForDerived = newSegments;
    return newIds.length;
  }, { priority: 'foreground', source: 'usage_settlement_commit' });
  if (appended > 0) {
    for (const observer of derivedSegmentObservers) {
      Promise.resolve().then(() => observer(persistedForDerived)).catch(() => {});
    }
  }
  return appended;
}
