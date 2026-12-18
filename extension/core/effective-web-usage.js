// 仅作用于读副本。禁止把输出写回原始日账、小时账或上传队列。
import { hashDeviceAccountValue, canonicalDeviceAccountJson } from './device-account-v2.js';
import { hashUsageSegmentContent } from './usage-segment-integrity.js';
import { splitSegmentByLocalHour } from './usage-segments.js';

const buckets = ['study', 'composite', 'rest', 'other'];
const positive = value => Number.isSafeInteger(value) && value > 0;
const ensure = ok => { if (!ok) throw Error('effective_usage_unproven'); };
const dateAt = ms => new Date(ms + 28800000).toISOString().slice(0,10);
const hourAt = ms => new Date(ms + 28800000).getUTCHours();
const bucketOf = s => s.quotaBucketAtTime || s.mode;
const objectOf = s => s.managedTargetId?.trim() || 'fallback:domain:' + s.domain;
const sum = values => values.reduce((a,v) => a + v,0);
const total = rows => sum(Object.values(rows || {}).map(row => row.activeSeconds ?? 0));
const zeros = () => ({ study:0, composite:0, rest:0, other:0 });
const byBucket = targets => {
  const totals = zeros();
  for (const row of Object.values(targets)) {
    for (const [key,value] of Object.entries(row.activeByQuotaBucket || {})) {
      ensure(buckets.includes(key) && Number.isSafeInteger(value) && value >= 0);
      totals[key] += value;
    }
    ensure(sum(Object.values(row.activeByQuotaBucket || {})) === (row.activeSeconds ?? 0));
  }
  return totals;
};

export function checkWebWeek(w, { childId, sourceId, weekStart }, previous) {
  ensure(w?.schemaVersion === 1 && w.source === 'web' && w.childId === childId && childId
    && w.sourceId === sourceId && sourceId && w.weekStart === weekStart && w.localUserId === null
    && w.assignmentVersion === null && Number.isSafeInteger(w.revision) && w.revision >= 0
    && Array.isArray(w.days) && w.days.length <= 7 && !Object.hasOwn(w,'evidenceRequests'));
  const start = Date.parse(weekStart + 'T00:00:00Z');
  ensure(new Date(start).getUTCDay() === 1);
  for (const [i,d] of w.days.entries()) {
    const t = Date.parse(d.date + 'T00:00:00Z');
    ensure(t >= start && t < start + 7 * 86400000 && dateAt(t) === d.date
      && (!i || w.days[i-1].date < d.date) && typeof d.complete === 'boolean'
      && Array.isArray(d.reasonCodes) && !d.reasonCodes.length === d.complete
      && Number.isSafeInteger(d.baseRevision) && d.baseRevision >= 0 && /^[a-f0-9]{64}$/.test(d.rawFactHash)
      && Array.isArray(d.changes) && Array.isArray(d.intervals) && d.specialSeconds === 0
      && Number.isSafeInteger(d.totalSeconds) && d.totalSeconds >= 0 && d.totalSeconds <= 86400
      && (d.settledThroughMs === null || Number.isSafeInteger(d.settledThroughMs)
        && d.settledThroughMs >= t - 28800000 && d.settledThroughMs <= t + 57600000)
      && buckets.every(b => Number.isSafeInteger(d.buckets[b]) && d.buckets[b] >= 0)
      && (d.complete ? sum(buckets.map(b => d.buckets[b])) === d.totalSeconds : !d.changes.length && !d.intervals.length));
  }
  if (previous && previous.weekStart === weekStart && previous.childId === childId && previous.sourceId === sourceId) {
    ensure(w.revision > previous.revision || w.revision === previous.revision
      && canonicalDeviceAccountJson(w) === canonicalDeviceAccountJson(previous));
  }
  return w;
}

// 只接受已完整发布、原段整日正常清理后的历史日。清理不证明覆盖，仍需设备发布头和逐对象原桶。
function retainedDay(data, d, published) {
  const day = data.daily_usage_stats_v1?.[d.date];
  const start = Date.parse(d.date+'T00:00:00+08:00'), end = start + 86400000;
  const now = Date.now();
  ensure(now >= end && now < Date.parse(data.effective_web_usage_v1.week.weekStart+'T00:00:00+08:00') + 7*86400000
    && day?.date === d.date && day.dayStartMs === start && day.dayEndMs === end-1
    && positive(day.uploadedAt || day.lastUploadedAt) && !day.compactedByChannel?.active
    && published.lossCount === 0 && positive(published.rawFactCount) && day.segmentsCount === published.rawFactCount
    && positive(published.publishedAt) && positive(published.generatedAt)
    && d.settledThroughMs === Math.min(published.generatedAt,end)
    && d.settledThroughMs > start && total(day.domains) === d.totalSeconds
    && total(day.targets) === d.totalSeconds && data.usage_segments_v1 && data.usage_segments_index_v1);
  const raw = data.usage_segments_v1;
  ensure(!Object.values(raw).some(s => s?.date === d.date));
  const pending = [...(data.segment_sync_outbox_v1?.dirtySegmentIds || []),
    ...(data.browser_bridge_v2_state_v1?.pendingIds || [])];
  ensure(pending.every(id => raw[id]?.date && raw[id].date !== d.date));
  for (const outbox of [data.stats_sync_outbox_v1, data.target_stats_sync_outbox_v1])
    ensure(!outbox?.dirtyDates?.includes(d.date));
  for (const outbox of [data.hourly_stats_sync_outbox_v1, data.hourly_target_stats_sync_outbox_v1])
    ensure(!outbox?.dirtyHourKeys?.some(key => key.startsWith(d.date+'T')));
  for (const store of [data.usage_compacted_facts_v1?.daily, data.usage_compacted_facts_v1?.hourly])
    ensure(!Object.values(store || {}).some(row => row.date === d.date));
  ensure(!Object.values(data.usage_settlement_journal_v1?.entries || {}).some(row =>
    !(row.input?.endMs <= start || row.input?.startMs >= end)));
  byBucket(day.targets);
  for (const records of [day.domains,day.targets]) {
    let count = 0;
    for (const record of Object.values(records)) {
      const rows = Object.values(record.rows || {});
      ensure(positive(record.firstSeenAt) && positive(record.lastSeenAt) && record.firstSeenAt >= start
        && record.firstSeenAt < record.lastSeenAt && record.lastSeenAt <= d.settledThroughMs
        && rows.every(r=>positive(r.segmentsCount) && Number.isSafeInteger(r.durationSeconds) && r.durationSeconds >= 0)
        && sum(rows.filter(r=>r.channel==='active').map(r=>r.durationSeconds)) === record.activeSeconds);
      count += sum(rows.map(r=>r.segmentsCount));
    }
    ensure(count === day.segmentsCount);
  }
  for (const [key,target] of Object.entries(day.targets)) {
    ensure(target.targetKey === key && (target.managedTargetId || 'fallback:domain:'+target.fallbackDomain) === key
      && Object.hasOwn(day.domains,target.fallbackDomain));
    const rows = Object.values(target.rows || {}).filter(row => row.channel === 'active');
    ensure(buckets.every(b => sum(rows.filter(row => row.quotaBucket === b).map(row => row.durationSeconds))
      === (target.activeByQuotaBucket?.[b] || 0)));
  }

  // 变更段完整切片仅能证明变更本身。不得借用同域其他对象的秒数或把这些片段当作全天区间。
  const sources = new Map(), expected = new Map(), lastEnd = new Map();
  for (const c of d.changes) {
    const target = day.targets[c.objectKey];
    ensure(target?.targetKey === c.objectKey && typeof c.segmentId === 'string' && c.segmentId.length
      && buckets.includes(c.fromBucket) && buckets.includes(c.toBucket) && c.fromBucket !== c.toBucket
      && positive(c.seconds) && Number.isInteger(c.hour) && c.hour >= 0 && c.hour <= 23);
    const prior = sources.get(c.segmentId);
    ensure(!prior || prior.objectKey === c.objectKey && prior.fromBucket === c.fromBucket && prior.toBucket === c.toBucket);
    sources.set(c.segmentId,c);
    const key = JSON.stringify([c.segmentId,c.hour,c.toBucket]);
    ensure(!expected.has(key));
    expected.set(key,c.seconds);
  }
  let cursor = start;
  for (const piece of [...d.intervals].sort((a,b) => a.startMs-b.startMs)) {
    const source = sources.get(piece.segmentId);
    ensure(source && positive(piece.startMs) && positive(piece.endMs) && piece.startMs >= cursor
      && piece.endMs > piece.startMs && piece.endMs <= d.settledThroughMs
      && hourAt(piece.startMs) === hourAt(piece.endMs-1) && positive(piece.seconds)
      && piece.seconds <= Math.ceil((piece.endMs-piece.startMs)/1000));
    const target = day.targets[source.objectKey];
    ensure(piece.startMs >= target.firstSeenAt && piece.endMs <= target.lastSeenAt
      && (!lastEnd.has(piece.segmentId) || lastEnd.get(piece.segmentId) === piece.startMs));
    lastEnd.set(piece.segmentId,piece.endMs);
    cursor = piece.endMs;
    ensure(piece.bucket === source.toBucket);
    const key = JSON.stringify([piece.segmentId,hourAt(piece.startMs),piece.bucket]);
    ensure(expected.get(key) === piece.seconds);
    expected.set(key,expected.get(key)-piece.seconds);
  }
  ensure(sources.size <= published.rawFactCount && [...expected.values()].every(v => v === 0));
}

function publishedHeader(data, d) {
  const published = data.device_account_v2_state?.byDate?.[d.date];
  ensure(published?.status === 'published' && published.complete === true
    && published.revision === d.baseRevision && published.rawFactHash === d.rawFactHash);
  return published;
}

// 分页返回时仅核对所恢复的历史日。其他日期新产生的上传或统计不影响这一日。
export function retainedDayStillCurrent(data, previous, d) {
  try {
    const current = data.effective_web_usage_v1;
    ensure(current?.apiBase === previous.effective_web_usage_v1.apiBase
      && canonicalDeviceAccountJson(data.ledger_binding_scope_v1) === canonicalDeviceAccountJson(previous.ledger_binding_scope_v1)
      && canonicalDeviceAccountJson(current.week.days.find(row=>row.date === d.date)) === canonicalDeviceAccountJson(d)
      && canonicalDeviceAccountJson(data.daily_usage_stats_v1?.[d.date]) === canonicalDeviceAccountJson(previous.daily_usage_stats_v1[d.date])
      && !data.usage_segments_index_v1?.[d.date]?.length);
    retainedDay(data,d,publishedHeader(data,d));
    return true;
  } catch { return false; }
}

// 有原段时仍须核对全部发布指纹。新增只接受仍在本地待上传、且与已覆盖区间互斥的分段。
async function basis(data, d) {
  const published = publishedHeader(data,d);
  const ids = data.usage_segments_index_v1?.[d.date] || [];
  ensure(Array.isArray(ids) && new Set(ids).size === ids.length);
  if (ids.length === 0 && published.rawFactCount > 0) {
    retainedDay(data,d,published);
    return { retained:true, increments:zeros() };
  }
  const pending = new Set(data.segment_sync_outbox_v1?.dirtySegmentIds || []);
  const segments = ids.map(id => {
    const s = data.usage_segments_v1?.[id];
    ensure(s?.id === id && s.date === d.date && (!s.deviceId || s.deviceId === data.cloud_device_id)
      && (!s.profileId || s.profileId === data.cloud_profile_id));
    return s;
  });
  const extra = segments.length > published.rawFactCount ? segments.filter(s => pending.has(s.id)) : [];
  const covered = new Set(ids);
  for (const s of extra) covered.delete(s.id);
  ensure(covered.size === published.rawFactCount);
  const facts = await Promise.all(segments.filter(s => covered.has(s.id)).map(async s =>
    ({ id:s.id, contentHash:await hashUsageSegmentContent(s) })));
  ensure(await hashDeviceAccountValue(facts.sort((a,b)=>a.id.localeCompare(b.id))) === d.rawFactHash);
  const increments = zeros();
  let end = 0, base = 0;
  for (const s of segments.filter(s => s.channel === 'active' && s.durationSeconds > 0).sort((a,b)=>a.startMs-b.startMs)) {
    ensure(positive(s.durationSeconds) && s.startMs >= end && s.endMs > s.startMs && dateAt(s.startMs) === d.date
      && dateAt(s.endMs-1) === d.date && buckets.includes(bucketOf(s)));
    end = s.endMs;
    if (covered.has(s.id)) base += s.durationSeconds;
    else increments[bucketOf(s)] += s.durationSeconds;
  }
  ensure(base === d.totalSeconds);
  return { covered, increments };
}

function checkSlices(d, data, covered) {
  const parts = new Map(), expected = new Map(), seen = new Set();
  for (const p of d.intervals) {
    ensure(covered.has(p.segmentId) && positive(p.startMs) && positive(p.endMs) && p.endMs > p.startMs
      && positive(p.seconds) && p.seconds <= Math.ceil((p.endMs-p.startMs)/1000) && buckets.includes(p.bucket)
      && (d.settledThroughMs === null || p.endMs <= d.settledThroughMs));
    if (!parts.has(p.segmentId)) parts.set(p.segmentId,[]);
    parts.get(p.segmentId).push(p);
  }
  for (const [id, pieces] of parts) {
    const s = data.usage_segments_v1[id];
    ensure(s.channel === 'active' && !s.diagnostic);
    pieces.sort((a,b)=>a.startMs-b.startMs);
    let i = 0;
    for (const slice of splitSegmentByLocalHour(s)) {
      let cursor = slice.startMs, amount = 0;
      while (i < pieces.length && pieces[i].startMs < slice.endMs) {
        const p = pieces[i++];
        ensure(p.startMs === cursor && p.endMs <= slice.endMs && slice.date === d.date
          && hourAt(p.startMs) === slice.hour && hourAt(p.endMs-1) === slice.hour);
        cursor = p.endMs;
        amount += p.seconds;
        if (p.bucket !== bucketOf(s)) {
          const k = JSON.stringify([id,slice.hour,p.bucket]);
          expected.set(k,(expected.get(k)||0)+p.seconds);
        }
      }
      ensure(cursor === slice.endMs && amount === slice.durationSeconds);
    }
    ensure(i === pieces.length);
  }
  for (const c of d.changes) {
    const s = data.usage_segments_v1[c.segmentId];
    ensure(parts.has(c.segmentId) && c.objectKey === objectOf(s) && c.fromBucket === bucketOf(s)
      && positive(c.seconds) && Number.isInteger(c.hour) && c.hour >= 0 && c.hour < 24);
    const k = JSON.stringify([c.segmentId,c.hour,c.toBucket]);
    ensure(!seen.has(k) && expected.get(k) === c.seconds);
    seen.add(k);
  }
  ensure(seen.size === expected.size && new Set(d.changes.map(c=>c.segmentId)).size === parts.size);
  return parts;
}

function move(targets, changes) {
  const debits = new Map();
  for (const c of changes) {
    ensure(Object.hasOwn(targets,c.objectKey));
    const row = targets[c.objectKey];
    const from = row.activeByQuotaBucket;
    const k = JSON.stringify([c.objectKey,c.fromBucket]);
    debits.set(k,(debits.get(k)||0) + c.seconds);
    ensure(positive(from[c.fromBucket]) && from[c.fromBucket] >= debits.get(k));
  }
  for (const c of changes) {
    const row = targets[c.objectKey];
    const map = row.activeByQuotaBucket;
    row.originalRestSeconds ??= map.rest || 0;
    map[c.fromBucket] -= c.seconds;
    map[c.toBucket] = (map[c.toBucket] || 0) + c.seconds;
  }
}

export async function effectiveWebView(data, weekStart) {
  const cache = data.effective_web_usage_v1;
  const week = cache?.week, binding = data.ledger_binding_scope_v1;
  const raw = data.daily_usage_stats_v1 || {};
  const daily = { ...raw }, hourly = { ...data.hourly_usage_stats_v1 };
  const issues = [], coveredDates = new Set(), intervals = new Map();
  const legacy = data.guardian_config?.usageAccountingCorrectionsV1 || [];
  const result = { daily, hourly, issues, intervals, corrections:legacy, coveredDates, retainedDays:new Map() };
  if (!week || week.weekStart !== weekStart || week.childId !== data.cloud_profile_id
    || week.sourceId !== data.cloud_device_id) return result;
  result.revision = week.revision;
  const valid = binding && binding.apiBase === cache.apiBase && binding.profileId === week.childId
    && binding.deviceId === week.sourceId;
  const scope = { weekStart, childId:data.cloud_profile_id, sourceId:data.cloud_device_id };
  try { checkWebWeek(week,scope); } catch { result.invalid = true; }
  if (!valid) result.invalid = true;
  for (const d of Array.isArray(week.days) ? week.days : []) {
    if (!d || typeof d.date !== 'string') continue;
    coveredDates.add(d.date);
    try {
      ensure(valid && !result.invalid && d.complete);
      const {covered,increments,retained} = await basis(data,d);
      const slices = retained ? [] : checkSlices(d,data,covered);
      const day = structuredClone(raw[d.date]);
      ensure(day && total(day.domains) === d.totalSeconds + sum(Object.values(increments)));
      move(day.targets,d.changes);
      const counts = byBucket(day.targets);
      ensure(buckets.every(b=>counts[b] === d.buckets[b] + increments[b]));
      for (const row of Object.values(day.targets)) row.effectiveUsage = true;
      const replaced = {};
      const hours = Object.keys(hourly).filter(k=>k.startsWith(d.date+'T'));
      if (hours.length) {
        for (const c of d.changes) {
          const name = d.date+'T'+String(c.hour).padStart(2,'0');
          ensure(hourly[name]);
          if (!replaced[name]) {
            const hour = structuredClone(hourly[name]);
            move(hour.targets,d.changes.filter(x=>x.hour===c.hour));
            byBucket(hour.targets);
            replaced[name] = hour;
          }
        }
      }
      Object.assign(hourly,replaced);
      daily[d.date] = day;
      if (retained) result.retainedDays.set(d.date,d);
      for (const [id,pieces] of slices) intervals.set(id,pieces);
    } catch {
      issues.push({ date:d.date, reason:'effective_usage_incomplete' });
    }
  }
  const now = Date.now();
  const clientVersion = globalThis.chrome?.runtime?.getManifest?.()?.version;
  if (cache.failed || !clientVersion || cache.version !== clientVersion || !Number.isSafeInteger(cache.validUntil)
    || cache.validUntil <= now || cache.validUntil > now + 240000) {
    result.invalid = true;
    result.offline = !!valid && !cache.unverified;
  }
  result.corrections = legacy.filter(c=>!coveredDates.has(c.date));
  return result;
}
