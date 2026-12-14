import { APPLICATION_BLOCK_CONTROL_CAPABILITY as capability, parseApplicationBlockSnapshot,
  type ApplicationBlockSnapshot } from '@timeonchrome/app-runtime-contracts';
import { canonicalUsageAccountJson } from '@timeonchrome/app-runtime-contracts/usage-account';
import type { MachineSelfResponse } from './contracts';
import { HttpError } from './http';

export async function blockStatusReady(db:D1Database) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_application_block_status_v1'").first());
}

type ReportUser=ApplicationBlockSnapshot['users'][number];
type Status=ReportUser & {receivedAtMs:number;currentState:'reported'|'pending'|'unknown'};
type Row={machine_id:string;child_id:string;local_user_id:string;assignment_version:number;version:number;
  received_at_ms:number|null;last_seen_at_ms:number;payload_json:string|null;capabilities_json:string|null};
const currentAssignments=`SELECT a.* FROM runtime_user_assignments_v2 a
  WHERE a.protected=1 AND a.child_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM runtime_user_assignments_v2 n WHERE n.machine_id=a.machine_id
    AND n.local_user_id=a.local_user_id AND n.assignment_version>a.assignment_version)`;

export function validateBlockStatus(input:unknown):ApplicationBlockSnapshot {
  try {return parseApplicationBlockSnapshot(input);}
  catch {throw new HttpError(400,'INVALID_APPLICATION_BLOCK_STATUS','Invalid application control report.');}
}

export async function receiveBlockStatus(db:D1Database,machine:MachineSelfResponse,snapshot:ApplicationBlockSnapshot,now:number) {
  if(!await blockStatusReady(db))throw new HttpError(503,'APPLICATION_BLOCK_STATUS_UNAVAILABLE','Storage not ready.');
  const payload=canonicalUsageAccountJson(snapshot);
  // 在同一条写语句内校验机器授权、全部分配、目标、版本和序号。撤销仅指应用来源。
  const write=await db.prepare(`WITH active AS (
    SELECT a.*, COALESCE((SELECT MAX(version) FROM runtime_child_app_policy_versions_v1 p
      WHERE p.account_id=?2 AND p.child_id=a.child_id),0) AS version
    FROM (${currentAssignments}) a WHERE a.machine_id=?1
  ), reports AS (
    SELECT json_extract(j.value,'$.localUserId') AS uid,json_extract(j.value,'$.assignmentVersion') AS av,
      json_extract(j.value,'$.configurationVersion') AS cv,json_extract(j.value,'$.items') AS items
    FROM json_each(?3,'$.users') j
  ), targets AS (
    SELECT a.local_user_id AS uid,a.assignment_version AS av,
      json_extract(t.value,'$.target.nativeId') AS native_id,json_extract(t.value,'$.classification') AS classification
    FROM active a JOIN runtime_child_app_policy_versions_v1 p ON p.account_id=?2 AND p.child_id=a.child_id
      AND p.version=a.version JOIN json_each(p.payload_json,'$.nativeApplications') t
    WHERE json_extract(t.value,'$.target.machineId')=?1
  )
  INSERT INTO runtime_application_block_status_v1(machine_id,sequence,payload_json,received_at_ms)
  SELECT ?1,?4,?3,?5 WHERE EXISTS(
    SELECT 1 FROM runtime_machines_v2 m,json_each(m.capabilities_json) c WHERE m.account_id=?2
    AND m.id=?1 AND m.revoked_at_ms IS NULL AND c.value=?6)
  AND (SELECT COUNT(*) FROM reports)=(SELECT COUNT(*) FROM active)
  AND NOT EXISTS(SELECT 1 FROM reports r LEFT JOIN active a ON a.local_user_id=r.uid AND a.assignment_version=r.av
    WHERE a.child_id IS NULL OR (r.cv<>0 AND r.cv<>a.version))
  AND NOT EXISTS(
    SELECT 1 FROM reports r JOIN active a ON a.local_user_id=r.uid JOIN json_each(r.items) i
    LEFT JOIN targets t ON t.uid=r.uid AND t.av=r.av AND t.native_id=json_extract(i.value,'$.nativeId')
    LEFT JOIN runtime_native_application_objects_v1 o ON o.machine_id=?1 AND o.local_user_id=r.uid
      AND o.child_id=a.child_id AND o.assignment_version=r.av AND o.native_id=t.native_id
    WHERE t.native_id IS NULL OR (t.classification='blocked')=(json_extract(i.value,'$.state')='revoked')
      OR (o.native_id IS NULL AND json_extract(i.value,'$.state') NOT IN ('unlinked','conflict','revoked'))
      OR (json_extract(i.value,'$.state')='revoked' AND NOT EXISTS (
        SELECT 1 FROM runtime_child_app_policy_versions_v1 h, json_each(h.payload_json,'$.nativeApplications') b
        WHERE h.account_id=?2 AND h.child_id=a.child_id AND h.version<r.cv
          AND json_extract(b.value,'$.target.machineId')=?1 AND json_extract(b.value,'$.target.nativeId')=t.native_id
          AND json_extract(b.value,'$.classification')='blocked')))
  ON CONFLICT(machine_id) DO UPDATE SET sequence=excluded.sequence,payload_json=excluded.payload_json,
    received_at_ms=excluded.received_at_ms
  WHERE excluded.sequence>runtime_application_block_status_v1.sequence OR
    (excluded.sequence=runtime_application_block_status_v1.sequence
      AND excluded.payload_json=runtime_application_block_status_v1.payload_json
      AND excluded.received_at_ms>=runtime_application_block_status_v1.received_at_ms)`)
    .bind(machine.machineId,machine.accountId,payload,snapshot.sequence,now,capability).run();
  if(!write.meta.changes)throw new HttpError(409,'APPLICATION_BLOCK_STATUS_CONFLICT','Report not current or scope changed.');
}

// 按机器读取一份完整快照；旧版本、过期及改绑后的动作不得显示为已执行。
export async function readBlockStatus(db:D1Database,accountId:string,machines:string[],now:number,childId?:string) {
  const byMachine=new Map<string,Map<string,Status>>();
  if(!machines.length||!await blockStatusReady(db))return byMachine;
  const rows=await db.prepare(`SELECT m.id machine_id,a.child_id,a.local_user_id,a.assignment_version,
    IFNULL((SELECT MAX(p.version) FROM runtime_child_app_policy_versions_v1 p
      WHERE p.account_id=m.account_id AND p.child_id=a.child_id),0) version,
    m.last_seen_at_ms,m.capabilities_json,s.received_at_ms,
    (SELECT u.value FROM json_each(s.payload_json,'$.users') u
     WHERE json_extract(u.value,'$.localUserId')=a.local_user_id
       AND json_extract(u.value,'$.assignmentVersion')=a.assignment_version) payload_json
    FROM runtime_machines_v2 m JOIN (${currentAssignments}) a ON a.machine_id=m.id
    JOIN runtime_application_block_status_v1 s ON s.machine_id=m.id
    WHERE m.account_id=?1 AND m.revoked_at_ms IS NULL AND m.id IN (SELECT value FROM json_each(?2))
      AND (?3 IS NULL OR a.child_id=?3)`).bind(accountId,JSON.stringify(machines),childId??null).all<Row>();
  for(const row of rows.results) {
    if(!row.payload_json||row.received_at_ms===null)continue;
    const [user]=parseApplicationBlockSnapshot({schemaVersion:3,sequence:1,users:[JSON.parse(row.payload_json)]}).users;
    if(!user)continue;
    const fresh=[row.received_at_ms,row.last_seen_at_ms].every(t=>t<=now&&now-t<=600000)
      && JSON.parse(row.capabilities_json??'[]').includes(capability);
    const currentState=!fresh?'unknown':user.configurationVersion!==row.version||!row.version?'pending':'reported';
    if(!byMachine.has(row.machine_id))byMachine.set(row.machine_id,new Map());
    byMachine.get(row.machine_id)!.set(row.local_user_id,{...user,currentState,receivedAtMs:row.received_at_ms,
      items:currentState==='reported'?user.items:[]});
  }
  return byMachine;
}
