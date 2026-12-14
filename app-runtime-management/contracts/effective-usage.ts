// 云端发布的派生读数。旧账、上传回执和共享策略的版本均独立。
export type Bucket = 'study' | 'composite' | 'rest' | 'other';
export type Decision = 'study' | 'composite' | 'unclassified' | 'game' | 'restricted' | 'other' | 'blocked';
export function resolveEffectiveBucket(classification: Decision, borrowedRest: boolean,
  _legacyPhase?: 'before' | 'confirmedTail' | 'unknown'): Bucket | null {
  switch (classification) {
    case 'study': case 'other': return classification;
    case 'restricted': case 'game': return 'rest';
    case 'composite': case 'unclassified': return typeof borrowedRest !== 'boolean' ? null : borrowedRest ? 'rest' : 'composite';
    case 'blocked': return 'rest';
    default: return null;
  }
}

export interface EffectiveScope {
  source: 'web' | 'application';
  childId: string;
  sourceId: string;
  localUserId: string | null;
  assignmentVersion: number | null;
  weekStart: string;
}
export interface EffectiveChange {
  objectKey: string; segmentId: string | null; hour: number;
  fromBucket: Bucket; toBucket: Bucket; seconds: number;
}
export interface EffectiveInterval {
  segmentId: string; startMs: number; endMs: number; seconds: number; bucket: Bucket;
}
interface Basis { date: string; baseRevision: number; rawFactHash: string }
interface Coverage { complete: boolean; reasonCodes: string[] }
export interface ApplicationHour {
  hour: number; categories: Record<string,number>;
  subjects: {objectKey: string; classifications: string[]}[];
}
export interface EffectiveDay extends Basis, Coverage {
  settledThroughMs: number | null;
  changes: EffectiveChange[];
  buckets: Record<Bucket, number>;
  totalSeconds: number; specialSeconds: number;
  intervals: EffectiveInterval[];
  applicationHours?: ApplicationHour[];
}
export interface EvidenceRequest extends Basis { boundariesMs: number[]; objects: string[] }
export interface EvidenceGroup {
  hour: number; window: number; members: number[]; confirmedTails: number[]; seconds: number;
}
export interface ApplicationEvidence extends EvidenceRequest, Coverage {
  schemaVersion: 1; groups: EvidenceGroup[];
}
export interface EffectiveUsageWeek extends EffectiveScope {
  schemaVersion: 1; revision: number; days: EffectiveDay[]; evidenceRequests?: EvidenceRequest[];
}

const HOUR = 3600000, DAY = 24 * HOUR;
const buckets: Bucket[] = ['study','composite','rest','other'];
const basisKeys = ['date','baseRevision','rawFactHash'];
const scopeKeys = ['source','childId','sourceId','localUserId','assignmentVersion','weekStart'] as const;
const evidenceKeys = [...basisKeys,'boundariesMs','objects'];
function check(value: unknown, reason: string): asserts value {
  if (!value) throw new Error('EFFECTIVE_USAGE_' + reason);
}
function shape(value: unknown, keys: readonly string[]) {
  check(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k)), 'FIELDS');
}
function integer(n: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max;
}
function key(s: unknown): s is string {
  return typeof s === 'string' && !!s && s.trim() === s && !/[\u0000-\u001f\u007f]/.test(s);
}
function ordered<T extends string | number>(a: T[], valid: (item:T) => boolean) {
  return Array.isArray(a) && a.every((item, i) => valid(item) && (!i || a[i-1] < item));
}
function start(date: string) {
  check(typeof date === 'string' && /^\d{4}-\d\d-\d\d$/.test(date), 'DATE');
  const utc = Date.parse(date + 'T00:00:00Z');
  check(Number.isFinite(utc) && new Date(utc).toISOString().slice(0,10) === date, 'DATE');
  return utc - 8 * HOUR;
}
function basis(b: Basis) {
  check(integer(b.baseRevision) && typeof b.rawFactHash === 'string' && /^[0-9a-f]{64}$/.test(b.rawFactHash), 'BASIS');
  return start(b.date);
}
function coverage(c: Coverage) {
  check(typeof c.complete === 'boolean' && Array.isArray(c.reasonCodes)
    && c.reasonCodes.every(code => key(code) && /^[A-Za-z0-9_-]{1,128}$/.test(code))
    && new Set(c.reasonCodes).size === c.reasonCodes.length && c.complete === !c.reasonCodes.length, 'COVERAGE');
}
function validateRequest(r: EvidenceRequest) {
  shape(r, evidenceKeys);
  const day = basis(r);
  check(ordered(r.boundariesMs, n => integer(n, day + 1, day + DAY - 1))
    && ordered(r.objects, key) && r.objects.length > 0, 'REQUEST');
  return day;
}
function unique(seen: Set<string>, keys: unknown[]) {
  const id = JSON.stringify(keys);
  check(!seen.has(id), 'DUPLICATE');
  seen.add(id);
}

// 认证、分配及当前已发布版本由调用方核对。对象下标仅在原请求中有效。
export function validateApplicationEvidence(value: unknown, request: EvidenceRequest): ApplicationEvidence {
  const day = validateRequest(request);
  const e = value as ApplicationEvidence;
  shape(e, [...evidenceKeys,'schemaVersion','complete','reasonCodes','groups']);
  check(e.schemaVersion === 1 && e.date === request.date && e.baseRevision === request.baseRevision
    && e.rawFactHash === request.rawFactHash && JSON.stringify(e.objects) === JSON.stringify(request.objects)
    && JSON.stringify(e.boundariesMs) === JSON.stringify(request.boundariesMs), 'REQUEST_MISMATCH');
  coverage(e);
  check(Array.isArray(e.groups) && (e.complete || e.groups.length === 0), 'GROUPS');
  const cuts = [day,...request.boundariesMs,day + DAY];
  const seen = new Set<string>(), perWindow = new Map<number,number>();
  const hours = Array<number>(24).fill(0);
  for (const g of e.groups) {
    shape(g, ['hour','window','members','confirmedTails','seconds']);
    check(integer(g.hour,0,23) && integer(g.window,0,cuts.length - 2) && integer(g.seconds,1,3600)
      && ordered(g.members, n => integer(n,0,e.objects.length - 1)) && g.members.length > 0
      && ordered(g.confirmedTails, n => integer(n) && g.members.includes(n)), 'GROUP');
    unique(seen,[g.hour,g.window,g.members,g.confirmedTails]);
    const lower = Math.max(day + g.hour * HOUR,cuts[g.window]);
    const upper = Math.min(day + (g.hour + 1) * HOUR,cuts[g.window+1]);
    const index = 24 * g.window + g.hour;
    const used = (perWindow.get(index) ?? 0) + g.seconds;
    check(used <= Math.ceil((upper-lower)/1000) && (hours[g.hour] += g.seconds) <= 3600, 'WINDOW');
    perWindow.set(index,used);
  }
  return e;
}

function validateApplicationHours(d: EffectiveDay) {
  const hours = d.applicationHours;
  const labels = new Set(['study','composite','restrictedEntertainment','unclassified','other','blocked','historicalUnknown']);
  check(Array.isArray(hours) && hours.length <= 24 && !!hours.length === !!d.totalSeconds, 'APPLICATION_HOURS');
  const covered = new Set<string>();
  const totals = new Map<string, number>();
  for (const [i,h] of hours.entries()) {
    shape(h,['hour','categories','subjects']);
    check(integer(h.hour,0,23) && (!i || hours[i-1].hour < h.hour)
      && h.categories && typeof h.categories === 'object' && !Array.isArray(h.categories)
      && Array.isArray(h.subjects) && h.subjects.length, 'APPLICATION_HOUR');
    const used = new Set<string>();
    for (const [index,s] of h.subjects.entries()) {
      shape(s,['objectKey','classifications']);
      check(key(s.objectKey) && (!index || h.subjects[index-1].objectKey < s.objectKey)
        && ordered(s.classifications, name => labels.has(name)) && s.classifications.length, 'APPLICATION_SUBJECT');
      for (const name of s.classifications) used.add(name);
      covered.add(JSON.stringify([s.objectKey,h.hour]));
    }
    check(used.size === Object.keys(h.categories).length, 'APPLICATION_CATEGORIES');
    for (const [name,amount] of Object.entries(h.categories)) {
      const sum = (totals.get(name) ?? 0) + amount;
      check(used.has(name) && integer(amount,1,3600) && sum <= d.totalSeconds, 'APPLICATION_CATEGORY');
      totals.set(name,sum);
    }
  }
  check([...totals.values()].reduce((a,b)=>a+b,0) >= d.totalSeconds
    && d.changes.every(c => covered.has(JSON.stringify([c.objectKey,c.hour]))), 'APPLICATION_COVERAGE');
}

function validateDay(d: EffectiveDay, web: boolean, week: number) {
  const byHour = !web && d?.complete && Object.hasOwn(d,'applicationHours');
  shape(d, [...(byHour ? ['applicationHours'] : []),...basisKeys,'settledThroughMs','complete','reasonCodes','changes','buckets','totalSeconds','specialSeconds','intervals']);
  const day = basis(d);
  coverage(d);
  shape(d.buckets,buckets);
  check(day >= week && day < week + 7 * DAY
    && (d.settledThroughMs === null || integer(d.settledThroughMs,day,day + DAY))
    && integer(d.totalSeconds,0,86400) && integer(d.specialSeconds,0,web ? 0 : d.totalSeconds)
    && buckets.every(b => integer(d.buckets[b],0,d.totalSeconds)), 'DAY');
  if (!web && d.complete) check(buckets.every(b => d.buckets[b] <= d.totalSeconds - d.specialSeconds), 'SPECIAL_OVERLAP');
  const sum = buckets.reduce((s,b) => s + d.buckets[b],0);
  check(Array.isArray(d.intervals) && Array.isArray(d.changes)
    && (d.complete ? (web ? sum === d.totalSeconds : sum + d.specialSeconds >= d.totalSeconds)
      : !d.intervals.length && !d.changes.length), 'CONSERVATION');
  check(web || d.intervals.length === 0, 'APPLICATION_INTERVAL');
  const keys = new Set<string>(), segments = new Map<string,string>();
  const required = new Map<string,number>(), available = new Map<string,number>();
  const perObject = new Map<string,number>();
  for (const c of d.changes) {
    shape(c,['objectKey','segmentId','hour','fromBucket','toBucket','seconds']);
    check(key(c.objectKey) && (web ? key(c.segmentId) : c.segmentId === null)
      && integer(c.hour,0,23) && buckets.includes(c.fromBucket) && buckets.includes(c.toBucket)
      && integer(c.seconds,1,3600) && c.seconds <= d.buckets[c.toBucket], 'CHANGE');
    unique(keys,[c.objectKey,c.segmentId,c.hour,c.fromBucket,c.toBucket]);
    const objHour = JSON.stringify([c.objectKey,c.hour]);
    const moved = (perObject.get(objHour) ?? 0) + c.seconds;
    check(moved <= 3600, 'HOUR_CAP');
    perObject.set(objHour,moved);
    if (c.segmentId !== null) {
      check(!segments.has(c.segmentId) || segments.get(c.segmentId) === c.objectKey, 'OBJECT');
      segments.set(c.segmentId,c.objectKey);
      const id = JSON.stringify([c.segmentId,c.hour,c.toBucket]);
      required.set(id,(required.get(id) ?? 0) + c.seconds);
    }
  }
  if (byHour || (!web && d.complete && d.changes.length)) validateApplicationHours(d);
  const last = new Map<string,number>();
  const totals = {study:0,composite:0,rest:0,other:0};
  for (const p of [...d.intervals].sort((a,b) => a?.startMs - b?.startMs)) {
    shape(p,['segmentId','startMs','endMs','seconds','bucket']);
    const hour = Math.floor((p.startMs-day)/HOUR);
    check(segments.has(p.segmentId) && buckets.includes(p.bucket)
      && integer(p.startMs,day,day+DAY-1) && integer(p.endMs,p.startMs+1,day+(hour+1)*HOUR)
      && (d.settledThroughMs === null || p.endMs <= d.settledThroughMs)
      && integer(p.seconds,1,Math.ceil((p.endMs-p.startMs)/1000))
      && (!last.has(p.segmentId) || last.get(p.segmentId) === p.startMs), 'INTERVAL');
    check((totals[p.bucket] += p.seconds) <= d.buckets[p.bucket], 'INTERVAL_TOTAL');
    last.set(p.segmentId,p.endMs);
    const id = JSON.stringify([p.segmentId,hour,p.bucket]);
    available.set(id,(available.get(id) ?? 0) + p.seconds);
  }
  for (const [id,seconds] of required) check((available.get(id) ?? 0) >= seconds,'MISSING_INTERVAL');
}

export function validateEffectiveUsageWeek(value: unknown, expected?: EffectiveScope): EffectiveUsageWeek {
  const w = value as EffectiveUsageWeek;
  const requests = w?.source === 'application' && Object.hasOwn(w,'evidenceRequests');
  shape(w,[...scopeKeys,'schemaVersion','revision','days',...(requests ? ['evidenceRequests'] : [])]);
  const week = start(w.weekStart);
  const web = w.source === 'web';
  check(w.schemaVersion === 1 && integer(w.revision) && key(w.childId) && key(w.sourceId)
    && (web ? w.localUserId === null && w.assignmentVersion === null
      : w.source === 'application' && key(w.localUserId) && integer(w.assignmentVersion))
    && new Date(week + 8 * HOUR).getUTCDay() === 1
    && (!expected || scopeKeys.every(k => expected[k] === w[k])), 'SCOPE');
  check(Array.isArray(w.days) && w.days.length <= 7, 'DAYS');
  for (const [i,d] of w.days.entries()) {
    validateDay(d,web,week);
    check(!i || w.days[i-1].date < d.date,'DAY_ORDER');
  }
  if (requests) {
    const list = w.evidenceRequests;
    check(Array.isArray(list) && list.length <= 7, 'REQUESTS');
    for (const [i,r] of list.entries()) {
      validateRequest(r);
      const d = w.days.find(x => x.date === r.date);
      check(d && !d.complete && d.baseRevision === r.baseRevision && d.rawFactHash === r.rawFactHash
        && (!i || list[i-1].date < r.date), 'REQUEST_DAY');
    }
  }
  return w;
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (!v || typeof v !== 'object') return JSON.stringify(v);
  return '{' + Object.keys(v).sort().map(k => JSON.stringify(k)+':'+canonical((v as Record<string,unknown>)[k])).join(',') + '}';
}

// 只判断同范围版本；调用端仍须核实原账及本地新增的互斥覆盖。
export function compareEffectiveUsage(previous: EffectiveUsageWeek, next: unknown): 'same' | 'replace' {
  validateEffectiveUsageWeek(previous);
  const current = validateEffectiveUsageWeek(next,previous);
  check(current.revision >= previous.revision,'STALE');
  if (current.revision > previous.revision) return 'replace';
  check(canonical(current) === canonical(previous),'REVISION_CONFLICT');
  return 'same';
}
