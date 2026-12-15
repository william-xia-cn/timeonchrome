import {parseNativeApplicationConfigurations} from '@timeonchrome/app-runtime-contracts/native-application-identification';
import {sha256Hex} from './crypto';

export type PolicyVersion = {version:number;payload_json:string;payload_hash:string;effective_at_ms:number};
type Configuration = ReturnType<typeof parseNativeApplicationConfigurations>[number];
type Decision = {machine:string;native_id:string;classification:string;at_ms:number;version:number};

async function parseVersion(row:PolicyVersion):Promise<Map<string, Configuration>> {
  if(await sha256Hex(row.payload_json)!==row.payload_hash)throw Error('Invalid application policy hash');
  const payload:unknown=JSON.parse(row.payload_json);
  if(!payload||typeof payload!=='object'||Array.isArray(payload))throw Error('Invalid application policy');
  const entries=parseNativeApplicationConfigurations('nativeApplications' in payload ? payload.nativeApplications : []);
  return new Map(entries.map(entry=>[JSON.stringify([entry.target.machineId,entry.target.nativeId]),entry]));
}

export function readPreparedWeek(db:D1Database,account:string,child:string,week:string) {
  return db.prepare('SELECT 1 FROM effective_app_week_history_v1 WHERE account=? AND child=? AND week=?')
    .bind(account,child,week).first();
}

export async function readWeekStartBlocks(db:D1Database,account:string,child:string,machine:string,start:number) {
  return weekStartBlocks(await weekStartQuery(db,account,child,start).first<PolicyVersion>(),machine,start);
}

export function weekStartQuery(db:D1Database,account:string,child:string,start:number){
  return db.prepare(`SELECT version,payload_json,payload_hash,effective_at_ms
    FROM runtime_child_app_policy_versions_v1 WHERE account_id=? AND child_id=? AND effective_at_ms<?
    ORDER BY version DESC LIMIT 1`).bind(account,child,start);
}

export async function weekStartBlocks(baseline:PolicyVersion|null,machine:string,start:number){
  if(!baseline)return [];
  return [...(await parseVersion(baseline)).values()]
    .filter(entry=>entry.target.machineId===machine&&entry.classification==='blocked')
    .map(entry=>({native_id:entry.target.nativeId,classification:entry.classification,at_ms:start,version:baseline.version}));
}

// Sealed policy versions are the source for backfill and live decisions share their key.
// An existing key is accepted only if its classification and original timestamp match.
export const sameDecisionOnConflict=`ON CONFLICT(account,child,machine,version,native_id) DO UPDATE SET
  classification=CASE WHEN classification=excluded.classification AND at_ms=excluded.at_ms
    THEN classification ELSE NULL END`;

export async function prepareApplicationWeek(db:D1Database,account:string,child:string,week:string,now:number):Promise<void> {
  const start=Date.parse(week+'T00:00:00+08:00');
  const end=start+7*86400000;
  // 同一读视图取版本上界、周初基线和首批至多 8 个周内版本。空历史仍返回上界。
  const {results:initial}=await db.prepare(`WITH bounds AS (
    SELECT COALESCE(MAX(version),0) AS head,MIN(CASE WHEN effective_at_ms>=?3 THEN version END) AS first
    FROM runtime_child_app_policy_versions_v1 WHERE account_id=?1 AND child_id=?2
  ) SELECT b.head,b.first,p.version,p.payload_json,p.payload_hash,p.effective_at_ms
    FROM bounds b LEFT JOIN runtime_child_app_policy_versions_v1 p
    ON p.account_id=?1 AND p.child_id=?2 AND p.version>=1
    AND p.version BETWEEN COALESCE(b.first,b.head+1)-1 AND COALESCE(b.first+7,b.head)
    ORDER BY p.version`).bind(account,child,start).all<PolicyVersion&{head:number;first:number|null}>();
  const {head,first}=initial[0]!;
  const firstVersion=first??head+1;
  let previous=new Map<string,Configuration>();
  let previousAt=0;
  const readRange=(from:number,to:number)=>db.prepare(`SELECT version,payload_json,payload_hash,effective_at_ms
    FROM runtime_child_app_policy_versions_v1 WHERE account_id=?1 AND child_id=?2
    AND version BETWEEN ?3 AND ?4 ORDER BY version`).bind(account,child,from,to).all<PolicyVersion>();
  if(firstVersion>1){
    const baseline=initial[0]!;
    if(baseline.version!==firstVersion-1||baseline.effective_at_ms>=start)throw Error('Missing application policy baseline');
    previous=await parseVersion(baseline);
    previousAt=baseline.effective_at_ms;
  }
  if(head-firstVersion+1>512)throw Error('Application policy history requires review');
  const decisions:Decision[]=[];
  for(let page=firstVersion;page<=head;page+=8){
    const last=Math.min(page+7,head);
    const results=page===firstVersion?initial.slice(firstVersion>1?1:0):(await readRange(page,last)).results;
    if(results.length!==last-page+1)throw Error('Application policy history is incomplete');
    for(const [index,row] of results.entries()){
      if(row.version!==page+index||row.effective_at_ms<start||row.effective_at_ms>=end||
         row.effective_at_ms>now||row.effective_at_ms<previousAt)throw Error('Invalid application policy chronology');
      const next=await parseVersion(row);
      for(const [key,old] of previous)if(old.classification!=='unclassified'&&!next.has(key))
        throw Error('Missing explicit application classification change');
      for(const [key,entry] of next){
        if((previous.get(key)?.classification??'unclassified')===entry.classification)continue;
        decisions.push({machine:entry.target.machineId,native_id:entry.target.nativeId,
          classification:entry.classification,at_ms:row.effective_at_ms,version:row.version});
      }
      if(decisions.length>5000)throw Error('Application decisions require review');
      previous=next;
      previousAt=row.effective_at_ms;
    }
  }

  // A concurrent policy save serializes either before this check or after the
  // marker. In the former case retry; in the latter case the save logs its decision.
  const preparationId=crypto.randomUUID();
  const statements=[db.prepare(`INSERT INTO effective_app_week_history_v1(account,child,week,through_version,preparation_id)
    SELECT ?1,?2,?3,?4,?5 WHERE COALESCE((SELECT MAX(version) FROM runtime_child_app_policy_versions_v1
      WHERE account_id=?1 AND child_id=?2),0)=?4
    ON CONFLICT(account,child,week) DO NOTHING`).bind(account,child,week,head,preparationId)];
  for(let i=0;i<decisions.length;i+=100){
    statements.push(db.prepare(`INSERT INTO effective_app_decisions_v1(account,child,machine,native_id,classification,at_ms,version)
      SELECT ?1,?2,json_extract(value,'$.machine'),json_extract(value,'$.native_id'),json_extract(value,'$.classification'),
        json_extract(value,'$.at_ms'),json_extract(value,'$.version')
      FROM json_each(?3) WHERE EXISTS(SELECT 1 FROM effective_app_week_history_v1
        WHERE account=?1 AND child=?2 AND week=?4 AND preparation_id=?5)
      ${sameDecisionOnConflict}`).bind(account,child,JSON.stringify(decisions.slice(i,i+100)),week,preparationId));
  }
  await db.batch(statements);
}
