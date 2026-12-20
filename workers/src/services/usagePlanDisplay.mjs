import { splitSegmentByLocalHour } from '../../../extension/core/usage-segments.js';

const empty = hour => ({hour, compositeSeconds:0, restSeconds:0});
const valid = n => Number.isSafeInteger(n) && n >= 0;
const sum = (hours,key) => hours.reduce((n,row)=>n+row[key],0);
function checked(hours,expected) {
  if (!Array.isArray(hours) || hours.length>24 || new Set(hours.map(r=>r.hour)).size!==hours.length ||
    hours.some(r=>!valid(r.hour)||r.hour>=24||!valid(r.compositeSeconds)||!valid(r.restSeconds)) ||
    sum(hours,'restSeconds')!==expected.restSeconds || sum(hours,'compositeSeconds')!==expected.compositeSeconds) return null;
  return hours.filter(r=>r.restSeconds||r.compositeSeconds)
    .map(({hour,compositeSeconds,restSeconds})=>({hour,compositeSeconds,restSeconds}));
}

function project(day,confirmed) {
  const totals={web:empty(),application:empty()};
  const web=Array.from({length:24},(_,h)=>empty(h));
  let study=0,complete=true;
  const seen=new Set();
  for(const manifest of day.manifests){
    const key=JSON.stringify([manifest.kind,manifest.source]);
    if(seen.has(key))continue;
    seen.add(key);
    const members=new Map((day.members?.get(manifest.manifestId)??[]).map(row=>[row.id,row]));
    for(const row of manifest.rows) {
      if(row.duplicateWeb||!row.seconds)continue;
      const category=row.category??row.quotaBucket;
      if(category==='study')study+=row.seconds;
      if(!['rest','blocked','composite','unclassified'].includes(category))continue;
      const field=['rest','blocked'].includes(category)?'restSeconds':'compositeSeconds';
      totals[manifest.kind][field]+=row.seconds;
      if(manifest.kind!=='web')continue;
      const original=members.get(row.id);
      if(!original || !valid(original.startMs) || original.endMs!==row.endMs || original.durationSeconds!==row.seconds ||
        row.endMs<=original.startMs || row.endMs-original.startMs>86400000){complete=false;continue;}
      for(const slice of splitSegmentByLocalHour({...original,timezone:'Asia/Shanghai'})) {
        if(slice.date!==day.date)complete=false;
        else web[slice.hour][field]+=slice.durationSeconds;
      }
    }
  }
  if(totals.web.restSeconds+totals.application.restSeconds!==confirmed.actualRestSeconds ||
     totals.web.compositeSeconds+totals.application.compositeSeconds!==confirmed.actualCompositeSeconds)return null;
  return {web:complete?checked(web,totals.web):null, application:checked(day.applicationHours,totals.application),
    computerStudySeconds:study, restSeconds:confirmed.actualRestSeconds, compositeSeconds:confirmed.actualCompositeSeconds};
}

export function displayUsageForWeek(input,verified){
  const result={};
  for(const day of input?.days??[]){
    const reading=verified?.days?.[day.date];
    if(reading?.status!=='confirmed')continue;
    try {
      const value=project(day,reading);
      if(value)result[day.date]=value;
    } catch { /* 展示投影缺证不改变执行读数。 */ }
  }
  return result;
}
