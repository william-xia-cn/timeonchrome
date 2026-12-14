import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateEffectiveUsageWeek as week, validateApplicationEvidence as evidence,
  compareEffectiveUsage as compare, resolveEffectiveBucket as bucket } from './dist/effective-usage.js';
const {web,app,ab,ac} = JSON.parse(readFileSync(new URL('./effective-usage.vectors.json',import.meta.url)));
const next = (value, mutate) => { const copy = structuredClone(value); mutate(copy); return copy; };
const [r] = app.evidenceRequests;
assert.deepEqual(week(web,web),web);
assert.deepEqual(week(app,app),app);
const projected = {...app, evidenceRequests:[], days:[{...app.days[0], complete:true, reasonCodes:[],
  buckets:{study:60,composite:0,rest:60,other:0},
  changes:['A','B'].map(objectKey=>({objectKey,segmentId:null,hour:10,fromBucket:'study',toBucket:'rest',seconds:60})),
  applicationHours:[{hour:10,categories:{blocked:60,study:60},
    subjects:r.objects.map(objectKey=>({objectKey,classifications:[objectKey==='C'?'study':'blocked']}))}]}]};
assert.deepEqual(week(projected),projected);
// 120 秒主量中 60 秒为特殊独占。其余 60 秒可同时贡献给多个桶。
const limit = next(projected,w=>w.days[0].specialSeconds=60);
assert.deepEqual(week(limit),limit);
assert.throws(()=>week(next(limit,w=>w.days[0].specialSeconds++)),/SPECIAL_OVERLAP/);
for(const key of Object.keys(limit.days[0].buckets)) {
  assert.throws(()=>week(next(limit,w=>w.days[0].buckets[key]=61)),/SPECIAL_OVERLAP/);
}
const onlySpecial = next(limit,w=>{
  const d=w.days[0];
  d.changes=[];delete d.applicationHours;
  d.specialSeconds=d.totalSeconds;
  d.buckets={study:0,composite:0,rest:0,other:0};
});
assert.deepEqual(week(onlySpecial),onlySpecial);
assert.throws(()=>week(next(onlySpecial,w=>w.days[0].buckets.other++)),/SPECIAL_OVERLAP/);
for(const change of [d=>delete d.applicationHours,d=>d.applicationHours.push(d.applicationHours[0]),
  d=>d.applicationHours[0].categories.study--,d=>d.applicationHours[0].subjects.reverse(),
  d=>d.applicationHours[0].subjects[0].classifications=['invented'],d=>d.changes[0].objectKey='absent',
  d=>d.applicationHours[0].categories.study=121,d=>d.applicationHours[0].hour=11])
  assert.throws(()=>week(next(projected,w=>change(w.days[0]))));
for(const w of [web,app]) assert.throws(()=>week(next(w,c=>c.days[0].applicationHours=[])));

assert.equal(compare(web,{...web,days:structuredClone(web.days)}),'same');
assert.equal(compare(web,{...web,revision:10,days:[]}),'replace');
for (const patch of [{revision:8},{days:[]},{childId:'other'},{sourceId:'elsewhere'},
  {weekStart:'2026-12-21'},{assignmentVersion:1},{schemaVersion:2},{extra:true}])
  assert.throws(()=>compare(web,{...web,...patch}));
for (const patch of [{date:'2026-12-21'},{date:'2026-02-30'},{complete:false},
  {totalSeconds:119},{specialSeconds:1},{intervals:[]},{rawFactHash:'x'},{baseRevision:-1}])
  assert.throws(()=>week(next(web,w=>Object.assign(w.days[0],patch))));
for (const change of [d=>d.changes.push(d.changes[0]),d=>d.changes[0].hour++,
  d=>d.intervals[1].startMs--,d=>d.intervals[0].seconds++,d=>d.intervals[0].bucket='other',
  d=>d.changes[0].objectKey='',d=>d.settledThroughMs--])
  assert.throws(()=>week(next(web,w=>change(w.days[0]))));
assert.throws(()=>week(next(app,w=>w.evidenceRequests[0].objects.reverse())));
assert.throws(()=>week(next(app,w=>w.evidenceRequests[0].baseRevision++)));
assert.throws(()=>week(next(app,w=>w.days.push(w.days[0]))));
for(const change of [e=>e.groups[0].members.reverse(),e=>e.groups[0].members.push(1),
  e=>e.groups[0].confirmedTails.push(2),e=>e.groups[0].members.push(3),e=>e.groups[0].seconds++,
  e=>e.groups[1].hour--,e=>e.groups.push(e.groups[1]),e=>e.groups[0].title='extra',
  e=>e.rawFactHash='b'.repeat(64),e=>e.objects.reverse(),e=>e.boundariesMs[0]++,e=>e.complete=false])
  assert.throws(()=>evidence(next(ab,change),r));
for(const [input,expected] of [[ab,60],[ac,120]]) {
  const g=evidence(input,r).groups;
  assert.deepEqual(r.objects.map((_,i)=>g.filter(x=>x.members.includes(i)).reduce((s,x)=>s+x.seconds,0)),[60,60,60]);
  assert.equal(g.filter(x=>x.members.some(i=>i===0||i===1)).reduce((s,x)=>s+x.seconds,0),expected);
}
assert.deepEqual(['study','composite','game','restricted','other','unclassified','blocked'].map(k=>bucket(k,false,'before')),
  ['study','composite','rest','rest','other','composite','rest']);
assert.equal(bucket('blocked',false,'confirmedTail'),'rest');
assert.equal(bucket('blocked',false,'unknown'),'rest');
assert.equal(bucket('unclassified',true,'before'),'rest');
assert.equal(bucket('composite',true,'before'),'rest');
assert.equal(bucket('unresolved',false,'before'),null);
console.log('PASS effective-usage scope revision intervals groups and decisions');
