import { readUsagePlanNativeDays } from './applicationStatisticsNative';
import { sha256Hex } from './crypto';
import { HttpError } from './http';

const DAY=86400000, OFFSET=28800000, LIMIT=512;
type ReadScope={accountId:string;childId:string;fromDate:string;toDate:string;webActivated:boolean;basis?:string};
type Head={date:string;machine_id:string;local_user_id:string;assignment_version:number;manifest_id:string;revision:number;manifest_hash:string};
type Assignment={machine_id:string;local_user_id:string;assignment_version:number;starts:number;ends:number|null;
  revoked_at_ms:number|null;first_seen:number|null;last_seen:number|null};

export function usagePlanApplicationScope(input:Record<string,unknown>,now:number):ReadScope {
  const fields=['accountId','childId','fromDate','toDate','webActivated','basis'];
  const iso=(key:unknown)=>{
    if(typeof key!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(key))return NaN;
    const ms=Date.parse(key+'T00:00:00+08:00');
    return Number.isSafeInteger(ms)&&new Date(ms+OFFSET).toISOString().slice(0,10)===key?ms:NaN;
  };
  const from=iso(input?.fromDate),to=iso(input?.toDate);
  if(!input||Object.keys(input).some(key=>!fields.includes(key))||
    ![input.accountId,input.childId].every(id=>typeof id==='string'&&/^[A-Za-z0-9:_-]{1,128}$/.test(id))||
    typeof input.webActivated!=='boolean'||!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||
    new Date(from+OFFSET).getUTCDay()!==1||to<from||to-from>6*DAY||to>now||
    (input.basis!==undefined&&(typeof input.basis!=='string'||!/^[a-f0-9]{64}$/.test(input.basis))))
    throw new HttpError(400,'INVALID_SCOPE','计划占用范围无效。');
  return input as unknown as ReadScope;
}

const sourceKey=(source:Pick<Assignment,'machine_id'|'local_user_id'|'assignment_version'>)=>
  JSON.stringify([source.machine_id,source.local_user_id,source.assignment_version]);
const baseChanged=()=>new HttpError(409,'PLAN_APPLICATION_BASIS_CHANGED','应用发布依据已有变化。');
const beijingDay=(time:number)=>Math.floor((time+OFFSET)/DAY);

function observationDays(first:number|null,last:number|null,now:number) {
  if(first===null||last===null||!Number.isSafeInteger(first)||!Number.isSafeInteger(last)||first<=0||last<first||last>now)
    return null;
  return [beijingDay(first),beijingDay(last)];
}

async function readBasis(db:D1Database,scope:ReadScope,now:number) {
  const {accountId,childId,fromDate,toDate}=scope;
  const weekEnd=Date.parse(toDate+'T00:00:00+08:00')+DAY,weekStart=Date.parse(fromDate+'T00:00:00+08:00');
  const sunday=new Date(weekStart+6*DAY+OFFSET).toISOString().slice(0,10);
  const [status,publication,assignment,activity]=await db.batch([
    db.prepare(`SELECT COALESCE((SELECT revision FROM effective_app_clock_v1 WHERE account=?1 AND child=?2),0) AS revision,
      EXISTS(SELECT 1 FROM effective_app_week_v1 WHERE account=?1 AND child=?2 AND week=?3) AS active,
      EXISTS(SELECT 1 FROM effective_app_week_history_v1 WHERE account=?1 AND child=?2 AND week=?3) AS prepared,
      EXISTS(SELECT 1 FROM effective_app_safety_pending_v1 WHERE account=?1 AND child=?2 AND week=?3) AS pending`)
      .bind(accountId,childId,fromDate),
    db.prepare(`SELECT p.date,p.machine_id,p.local_user_id,p.assignment_version,p.manifest_id,p.revision,s.manifest_hash
      FROM runtime_application_account_publications_v1 p
      LEFT JOIN runtime_machines_v2 m ON m.id=p.machine_id AND m.account_id=p.account_id
      LEFT JOIN runtime_application_account_manifests_v1 s ON s.id=p.manifest_id AND s.account_id=p.account_id AND m.id IS NOT NULL
        AND s.child_id=p.child_id AND s.machine_id=p.machine_id AND s.local_user_id=p.local_user_id
        AND s.assignment_version=p.assignment_version AND s.revision=p.revision AND s.date=p.date AND s.state='received'
      WHERE p.account_id=?1 AND p.child_id=?2 AND p.date BETWEEN ?3 AND ?4
      ORDER BY p.date,p.machine_id,p.local_user_id,p.assignment_version LIMIT ?5`).bind(accountId,childId,fromDate,sunday,LIMIT+1),
    db.prepare(`SELECT a.machine_id,a.local_user_id,a.assignment_version,
        MAX(a.effective_at_ms,a.created_at_ms,m.created_at_ms) AS starts,
        (SELECT MIN(MAX(n.effective_at_ms,n.created_at_ms)) FROM runtime_user_assignments_v2 n
         WHERE n.machine_id=a.machine_id AND n.local_user_id=a.local_user_id
           AND n.assignment_version>a.assignment_version) AS ends, m.revoked_at_ms,
        u.first_seen_at_ms AS first_seen, u.last_seen_at_ms AS last_seen
      FROM runtime_user_assignments_v2 a JOIN runtime_machines_v2 m ON m.id=a.machine_id
      LEFT JOIN runtime_machine_users_v2 u ON u.machine_id=a.machine_id AND u.local_user_id=a.local_user_id
      WHERE m.account_id=?1 AND a.child_id=?2 AND a.protected=1 AND MAX(a.effective_at_ms,a.created_at_ms,m.created_at_ms)<?3
        AND (m.revoked_at_ms IS NULL OR m.revoked_at_ms>?4)
      ORDER BY a.machine_id,a.local_user_id,a.assignment_version LIMIT ?5`).bind(accountId,childId,weekEnd,weekStart,LIMIT+1),
    // 只识别尚无对应发布的活动/异常，不在计划读取中统计原段。
    db.prepare(`WITH RECURSIVE days(date,start) AS (
        SELECT ?3,?5 UNION ALL SELECT date(date,'+1 day'), start+86400000 FROM days WHERE date<?4
      ), publications AS (
        SELECT machine_id,local_user_id,assignment_version,date FROM runtime_application_account_publications_v1
        WHERE account_id=?1 AND child_id=?2 AND date BETWEEN ?3 AND ?4
      )
      SELECT day.date FROM days day WHERE
        EXISTS (SELECT 1 FROM runtime_application_account_manifests_v1 m
          WHERE m.account_id=?1 AND m.child_id=?2 AND m.date=day.date AND NOT EXISTS (SELECT 1 FROM publications p
            WHERE p.machine_id=m.machine_id AND p.local_user_id=m.local_user_id
            AND p.assignment_version=m.assignment_version AND p.date=day.date))
        OR EXISTS (SELECT 1 FROM runtime_usage_segments_v2 s JOIN runtime_machines_v2 m ON m.id=s.machine_id
          WHERE m.account_id=?1 AND s.child_id=?2 AND COALESCE(s.start_wall_time_ms,s.start_at_ms)<day.start+86400000
          AND COALESCE(s.end_wall_time_ms,s.end_at_ms)>day.start AND NOT EXISTS (SELECT 1 FROM publications p
            WHERE p.machine_id=s.machine_id AND p.local_user_id=s.local_user_id
            AND p.assignment_version=s.assignment_version AND p.date=day.date))
        OR EXISTS (SELECT 1 FROM runtime_usage_diagnostic_segments_v2 s JOIN runtime_machines_v2 m ON m.id=s.machine_id
          WHERE m.account_id=?1 AND s.child_id=?2 AND s.wall_time_ms>=day.start AND s.wall_time_ms<day.start+86400000
          AND NOT EXISTS (SELECT 1 FROM publications p
            WHERE p.machine_id=s.machine_id AND p.local_user_id=s.local_user_id
            AND p.assignment_version=s.assignment_version AND p.date=day.date))
      ORDER BY day.date`).bind(accountId,childId,fromDate,toDate,weekStart),
  ]);
  const state=status.results[0] as {revision:number;active:number;prepared:number;pending:number};
  const heads=publication.results as Head[], assignments=assignment.results as Assignment[];
  if(!state||!Number.isSafeInteger(state.revision)||state.revision<0||state.pending||
    !!state.active!==scope.webActivated||!!state.prepared!==scope.webActivated||heads.length>LIMIT||assignments.length>LIMIT)
    throw baseChanged();
  const activityDates=activity.results.map(row=>(row as {date:string}).date);
  // 按本次扫描结束的服务端时间检查观察，避免把在途写入的正常心跳当作未来时间。
  const observedAt=Math.max(now,Date.now());
  const stages=assignments.map(({first_seen,last_seen,...source})=>({
    ...source,observedDays:observationDays(first_seen,last_seen,observedAt),
  }));
  return {revision:state.revision,heads,assignments:stages,activityDates,
    basis:await sha256Hex(JSON.stringify([accountId,childId,fromDate,toDate,state,heads,stages,activityDates]))};
}

// 只传分类合计。无法从小时统计中独立排除特殊应用或重叠时，不分摊日值。
export function applicationDisplayHours(rows:ReadonlyArray<{kind:string;hour:number|null;category:string|null;duration:number}>,
  daily:Record<string,number>) {
  const hours=Array.from({length:24},(_,hour)=>({hour,compositeSeconds:0,restSeconds:0}));
  const sums:Record<string,number>={};
  for(const row of rows){
    const key=row.category;
    if(row.kind!=='category'||row.hour===null||!key||!['composite','unclassified','restrictedEntertainment','blocked'].includes(key))continue;
    if(!hours[row.hour]||!Number.isSafeInteger(row.duration)||row.duration<0)return null;
    sums[key]=(sums[key]??0)+row.duration;
    hours[row.hour][key==='composite'||key==='unclassified'?'compositeSeconds':'restSeconds']+=row.duration;
  }
  if(['composite','unclassified','restrictedEntertainment','blocked'].some(k=>(sums[k]??0)!==(daily[k]??0)))return null;
  return hours.filter(row=>row.compositeSeconds||row.restSeconds);
}

export async function readUsagePlanApplication(db:D1Database,scope:ReadScope,now:number,signal?:AbortSignal,display=false,includeBudgetProof=false) {
  signal?.throwIfAborted();
  const initial=await readBasis(db,scope,now);
  if(scope.basis!==undefined) {
    if(scope.basis!==initial.basis)throw baseChanged();
    return {accountId:scope.accountId,childId:scope.childId,fromDate:scope.fromDate,toDate:scope.toDate,
      basis:initial.basis,revision:initial.revision};
  }
  const days=[];
  if(initial.heads.some(head=>!head.manifest_hash))throw baseChanged();
  const native=await readUsagePlanNativeDays(db,scope.accountId,scope.childId,scope.fromDate,scope.toDate,scope.webActivated,signal);
  if(native.heads.length!==initial.heads.length||native.heads.some((head,index)=>{
    const expected=initial.heads[index];
    return head.manifest_id!==expected.manifest_id||head.manifest_hash!==expected.manifest_hash||
      head.revision!==expected.revision||head.date!==expected.date||sourceKey(head)!==sourceKey(expected);
  })) throw baseChanged();
  const startWeek=Date.parse(scope.fromDate+'T00:00:00+08:00');
  for(let start=startWeek;start<=Date.parse(scope.toDate+'T00:00:00+08:00');start+=DAY){
    const date=new Date(start+OFFSET).toISOString().slice(0,10);
    const heads=initial.heads.filter(head=>head.date===date);
    let snapshot=null, lowerBoundSnapshot=null;
    const pendingActivity=initial.activityDates.includes(date);
    if(heads.length&&(!pendingActivity||includeBudgetProof)){
      const value=native.days.get(date);
      if(value?.complete&&value.applicationUsage?.complete&&value.references.length===heads.length&&
        new Set(value.references.map(ref=>ref.manifestId)).size===heads.length&&value.references.every(ref=>
          heads.some(head=>head.manifest_id===ref.manifestId&&head.manifest_hash===ref.hash&&head.revision===ref.revision)&&
          ref.settledThroughMs!==null&&Number.isSafeInteger(ref.settledThroughMs)&&
          ref.settledThroughMs>=start&&ref.settledThroughMs<=Math.min(now,start+DAY))){
        const through=Math.max(...value.references.map(ref=>ref.settledThroughMs!));
        const published=new Set(heads.map(sourceKey));
        const {complete,reasonCodes,references,applicationUsage}=value;
        const verified={complete,reasonCodes,references,applicationUsage};
        if(!pendingActivity&&initial.assignments.every(row=>{
          const key=sourceKey(row);
          if(published.has(key))return true;
          if(row.starts>=through||(row.ends!==null&&row.ends<=start)||
            (row.revoked_at_ms!==null&&row.revoked_at_ms<=start))return true;
          // 仅排除当日无发布、无观察、无其他现有活动证据的来源。
          return row.observedDays!==null&&!row.observedDays.includes(beijingDay(start));
        })){
          snapshot={...verified,
            ...(display?{displayHours:applicationDisplayHours(value.rows,applicationUsage.nonSpecialCategories)}:{})};
        }else if(includeBudgetProof){
          // 只允许缺其他来源。上方已核实这一组发布的成员、修订、摘要、范围和结算水位。
          lowerBoundSnapshot=verified;
        }
      }
    }
    days.push({date,snapshot,...(lowerBoundSnapshot?{lowerBoundSnapshot}:{})});
  }
  signal?.throwIfAborted();
  if(initial.basis!==(await readBasis(db,scope,now)).basis)throw baseChanged();
  return {accountId:scope.accountId,childId:scope.childId,fromDate:scope.fromDate,toDate:scope.toDate,
    basis:initial.basis,revision:initial.revision,days};
}
