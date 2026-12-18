import { readNativeApplicationStatisticsSeconds } from './applicationStatisticsNative';
import { sha256Hex } from './crypto';
import { HttpError } from './http';

const DAY=86400000, OFFSET=28800000, LIMIT=512;
type ReadScope={accountId:string;childId:string;fromDate:string;toDate:string;webActivated:boolean;basis?:string};
type Head={date:string;machine_id:string;local_user_id:string;assignment_version:number;manifest_id:string;revision:number;manifest_hash:string};
type Assignment={machine_id:string;local_user_id:string;assignment_version:number;starts:number;ends:number|null;revoked_at_ms:number|null};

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

async function readBasis(db:D1Database,scope:ReadScope) {
  const {accountId,childId,fromDate,toDate}=scope;
  const weekEnd=Date.parse(toDate+'T00:00:00+08:00')+DAY,weekStart=Date.parse(fromDate+'T00:00:00+08:00');
  const [status,publication,assignment]=await db.batch([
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
      ORDER BY p.date,p.machine_id,p.local_user_id,p.assignment_version LIMIT ?5`).bind(accountId,childId,fromDate,toDate,LIMIT+1),
    db.prepare(`SELECT a.machine_id,a.local_user_id,a.assignment_version,
        MAX(a.effective_at_ms,a.created_at_ms,m.created_at_ms) AS starts,
        (SELECT MIN(MAX(n.effective_at_ms,n.created_at_ms)) FROM runtime_user_assignments_v2 n
         WHERE n.machine_id=a.machine_id AND n.local_user_id=a.local_user_id
           AND n.assignment_version>a.assignment_version) AS ends, m.revoked_at_ms
      FROM runtime_user_assignments_v2 a JOIN runtime_machines_v2 m ON m.id=a.machine_id
      WHERE m.account_id=?1 AND a.child_id=?2 AND a.protected=1 AND MAX(a.effective_at_ms,a.created_at_ms,m.created_at_ms)<?3
        AND (m.revoked_at_ms IS NULL OR m.revoked_at_ms>?4)
      ORDER BY a.machine_id,a.local_user_id,a.assignment_version LIMIT ?5`).bind(accountId,childId,weekEnd,weekStart,LIMIT+1),
  ]);
  const state=status.results[0] as {revision:number;active:number;prepared:number;pending:number};
  const heads=publication.results as Head[], assignments=assignment.results as Assignment[];
  if(!state||!Number.isSafeInteger(state.revision)||state.revision<0||state.pending||
    !!state.active!==scope.webActivated||!!state.prepared!==scope.webActivated||heads.length>LIMIT||assignments.length>LIMIT)
    throw baseChanged();
  return {revision:state.revision,heads,assignments,
    basis:await sha256Hex(JSON.stringify([accountId,childId,fromDate,toDate,state,heads,assignments]))};
}

export async function readUsagePlanApplication(db:D1Database,scope:ReadScope,now:number) {
  const initial=await readBasis(db,scope);
  if(scope.basis!==undefined) {
    if(scope.basis!==initial.basis)throw baseChanged();
    return {accountId:scope.accountId,childId:scope.childId,fromDate:scope.fromDate,toDate:scope.toDate,
      basis:initial.basis,revision:initial.revision};
  }
  const days=[];
  const groupStatus=new Map<string,boolean>();
  for(let start=Date.parse(scope.fromDate+'T00:00:00+08:00');start<=Date.parse(scope.toDate+'T00:00:00+08:00');start+=DAY){
    const date=new Date(start+OFFSET).toISOString().slice(0,10);
    const heads=initial.heads.filter(head=>head.date===date);
    let snapshot=null;
    if(heads.some(head=>!head.manifest_hash))throw baseChanged();
    if(heads.length){
      const value=await readNativeApplicationStatisticsSeconds(db,scope.accountId,scope.childId,date,
        {quotaRead:true,rejectReadFailure:true,fixedIdentityOnly:true,groupStatus});
      if(value?.complete&&value.applicationUsage?.complete&&value.references.length===heads.length&&
        new Set(value.references.map(ref=>ref.manifestId)).size===heads.length&&value.references.every(ref=>
          heads.some(head=>head.manifest_id===ref.manifestId&&head.manifest_hash===ref.hash&&head.revision===ref.revision)&&
          ref.settledThroughMs!==null&&Number.isSafeInteger(ref.settledThroughMs)&&
          ref.settledThroughMs>=start&&ref.settledThroughMs<=Math.min(now,start+DAY))){
        const through=Math.max(...value.references.map(ref=>ref.settledThroughMs!));
        const published=new Set(heads.map(sourceKey));
        if(initial.assignments.every(row=>row.starts<through&&(row.ends===null||row.ends>start)&&
          (row.revoked_at_ms===null||row.revoked_at_ms>start)?published.has(sourceKey(row)):true)){
          const {complete,reasonCodes,references,applicationUsage}=value;
          snapshot={complete,reasonCodes,references,applicationUsage};
        }
      }
    }
    days.push({date,snapshot});
  }
  if(initial.basis!==(await readBasis(db,scope)).basis)throw baseChanged();
  return {accountId:scope.accountId,childId:scope.childId,fromDate:scope.fromDate,toDate:scope.toDate,
    basis:initial.basis,revision:initial.revision,days};
}
