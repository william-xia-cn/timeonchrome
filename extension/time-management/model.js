'use strict';

const dateAt = (date, offset = 0) =>
  new Date(Date.parse(date + 'T00:00:00Z') + offset * 86400000).toISOString().slice(0, 10);
const weekOf = date => dateAt(date, -((new Date(date + 'T00:00:00Z').getUTCDay() + 6) % 7));
const minutesText = value => value === null ? '不限' : Number.isInteger(value) ? String(value) :
  Math.floor(value) + ' 分 ' + Math.round(60 * (value % 1)) + ' 秒';
const escapePlanText = value => String(value ?? '').replace(/[&<>"']/g, character =>
  ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[character]));

class RoutineModel {
  static rowMinutes = 1;
  static colorKind({open, purpose}) {
    if (open.includes('休息')) return 'free-time';
    if (open.includes('复合')) return purpose === 'default' ? 'default-routine' : 'learning-time';
    return purpose === 'overnight' ? 'overnight-rest' : 'focus-time';
  }

  constructor(snapshot, day) {
    this.data = snapshot;
    this.week = Math.round((Date.parse(snapshot.weekStart) - Date.parse(weekOf(snapshot.today))) / 604800000);
    this.today = snapshot.days.findIndex(row => row.date === snapshot.today);
    this.day = Number.isInteger(day) && day >= 0 && day < 7 ? day : Math.max(0, this.today);
    this.nowMinutes = snapshot.minute;
    this.draft = null;
    this.history = [];
    this.days = snapshot.days.map(row => this.expand(row.routines, row.allow));
    this.templates = snapshot.days.map(row => this.expand(row.templateRoutines, row.allow));
  }

  visual(row, grant) {
    const labels = list => list.map(key => ({composite:'复合', rest:'休息'})[key]).filter(Boolean);
    const flexibleOpen = labels(grant?.open ?? []);
    return {
      id: row.id, name: row.name, open: labels(row.open), flexible: row.adjustable === true &&
        (flexibleOpen.length > 0 || row.source === 'child'), flexibleOpen, child: row.source === 'child',
      purpose: row.templateId === 'daily' ? 'default' : row.name === '睡觉时间' ? 'overnight' : '',
      grantStart: grant?.start, sourceOpen: row.open.includes('rest') && row.adjustable === true,
    };
  }

  expand(routines, permissions) {
    const rows = [];
    for (const row of routines) {
      const anchor = {start:row.start, end:row.end};
      let previous, lastGrant;
      for (let minute = row.start; minute < row.end; minute++) {
        const grant = permissions.find(rule => rule.start <= minute && minute < rule.end);
        if (!previous || lastGrant !== grant) previous = {...this.visual(row, grant),anchor};
        rows.push(previous);
        lastGrant = grant;
      }
    }
    return rows;
  }

  get editing() { return this.draft !== null; }
  get dirty() { return [...(this.draft ?? [])].some(([day, rows]) => rows.some((row,minute) => {
    const original = this.days[day][minute];
    return row.name !== original.name || row.child !== original.child || row.open.join() !== original.open.join();
  })); }
  get cutoffMinutes() { return this.day === this.today ? this.nowMinutes : 0; }
  editable(day = this.day) {
    return day >= 0 && day < 7 && (this.week === 1 || this.week === 0 && day >= this.today);
  }
  selectDay(day) { this.day = day; }
  begin() {
    if (!this.editable() || this.editing) return false;
    this.draft = new Map();
    return true;
  }
  cancel() { this.draft = null; this.history = []; }
  undo() {
    const entry = this.history.pop();
    if (!entry) return;
    this.day = entry.day;
    if (entry.rows) this.draft.set(entry.day, entry.rows);
    else this.draft.delete(entry.day);
  }
  rows(day = this.day) { return this.draft?.get(day) ?? this.days[day]; }
  segments(day = this.day, rows = this.rows(day)) {
    const segments = [];
    for (let start = 0; start < rows.length;) {
      const row = rows[start];
      let end = start + 1;
      while (rows[end] === row) end++;
      segments.push({...row, start, end});
      start = end;
    }
    return segments;
  }
  capacity(day = this.day) {
    const limit = this.data.days[day].maxAdded;
    const used = this.rows(day).filter(row => row.child).length;
    return {limit, used, remaining: Math.max(0, limit - used)};
  }
  sources() {
    if (!this.editing || !this.editable()) return [];
    const remaining = this.capacity().remaining;
    const result = [];
    // Unsplit actual or draft rows keep source blocks anchored to the real
    // routine start, even when a permission changes inside that routine.
    const segments = this.segments().reduce((list, row) => {
      const prior = list.at(-1);
      if (prior?.anchor === row.anchor) prior.end = row.end;
      else list.push(row);
      return list;
    }, []);
    for (const {start, end, child, sourceOpen, open} of segments) {
      if (end <= this.cutoffMinutes) continue;
      if (child && open.includes('休息') && start >= this.cutoffMinutes &&
          end-start <= 30 && this.restGrant(start,end).length) {
        result.push({start, end, child});
      }
      else if (!child && sourceOpen && remaining) {
        for (let slot = start; slot < end; slot += 30) {
          const first = Math.max(slot, this.cutoffMinutes);
          const last = Math.min(slot + 30, end, first + remaining);
          if (first < last && this.restGrant(first,last).length) result.push({start:first, end:last, child});
        }
      }
    }
    return result;
  }
  restGrant(start,end) {
    const grants = this.data.days[this.day].allow.filter(row=>row.start < end && row.end > start);
    if (!grants.length || grants[0].start > start || grants.at(-1).end < end ||
        grants.some((row,i)=>!row.open.includes('rest') || i && grants[i-1].end !== row.start)) return [];
    return [ ['composite','复合'], ['rest','休息'] ].flatMap(([key,label]) =>
      grants.every(row=>row.open.includes(key)) ? [label] : []);
  }
  targets(source) {
    if (!source || !this.sources().some(row => row.start === source.start && row.end === source.end)) return [];
    const duration = source.end - source.start;
    const targets = [];
    const segments = this.segments();
    for (const [i,row] of segments.entries()) {
      if (!row.flexible || row.child || !row.flexibleOpen.includes('休息')) continue;
      const start = Math.max(this.cutoffMinutes, row.start);
      let first = i, last = i;
      while (segments[first-1]?.anchor === row.anchor) first--;
      while (segments[last+1]?.anchor === row.anchor) last++;
      const actualEnd = segments[last].end;
      for (let slot = start; slot < row.end && slot + duration <= actualEnd; slot++) {
        if (slot % 15 !== 0 && slot !== row.grantStart && slot !== segments[first].start) continue;
        if ((slot >= source.end || slot + duration <= source.start) && this.restGrant(slot,slot+duration).length) targets.push(slot);
      }
    }
    return targets;
  }
  move(source, target) {
    if (!this.targets(source).includes(target)) return false;
    const {start, end} = source;
    const duration = end - start;
    const rows = this.rows().slice();
    const restore = rows[start].original || this.templates[this.day].slice(start, end);
    const grant = this.restGrant(target,target+duration);
    const operation = {kind:'move', date:this.data.days[this.day].date, start, end, target};
    this.history.push({day:this.day, rows:this.draft.get(this.day), operation});
    if (source.child) rows.splice(start, duration, ...restore);
    else rows.splice(start, duration, ...this.expand(
      [{...this.data.days[this.day].defaultRoutine, templateId:'daily', start, end}],
      this.data.days[this.day].allow
    ));
    const child = {id:'draft-' + target, name:'自由时间', open:grant, flexible:true, flexibleOpen:grant,
      child:true, purpose:'', anchor:{start:target,end:target+duration}, original:rows.slice(target, target + duration)};
    rows.fill(child, target, target + duration);
    this.draft.set(this.day, rows);
    return true;
  }
}
