import { requireMachine, machineTokenHash } from './auth';
import { applicationSharedQuotaSourceKey } from './applicationSharedQuota';
import { sha256Hex } from './crypto';
import { HttpError, errorResponse, jsonResponse, methodNotAllowed } from './http';
import { isRecord } from './validation';

export const MACHINE_USAGE_PLAN_ROUTE='/v2/machines/usage-plan-execution/v1';
const CONTRACT='usage-plan-execution-v1';
const PROOF_TYPE='application/vnd.timeonchrome.budget-proof-v1+json';
function acceptsProof(request:Request) {
  return request.headers.get('accept')?.split(',').some(entry=>{
    const [media,...params]=entry.trim().toLowerCase().split(';');
    if(media.trim()!==PROOF_TYPE) return false;
    if(!params.length) return true;
    const quality=params[0].trim().match(/^q=(0(?:\.\d{1,3})?|1(?:\.0{1,3})?)$/);
    return params.length===1 && quality!==null && Number(quality[1])>0;
  })??false;
}
const ONLINE_MS=600_000; // 与机器列表的 online 窗口一致。
const MAX_RESPONSE=512*1024;
const GUARDIAN_MAX_MS=5000;
const PLAN_DEADLINE_HEADER='X-Usage-Plan-Deadline-Ms';
const keys=['contract','localUserId','assignmentVersion'];
type MachinePlanEnv=Env & {USAGE_PLAN_MACHINE_EXECUTION_ENABLED?:string};
type Grant={
  child_id:string; assignment_version:number; local_user_id:string; machine_id:string; account_id:string;
  protected:number; assignment_source:string; effective_at_ms:number; created_at_ms:number;
  machine_policy:string; user_policy:string; desired_policy_version:number; session_active:number; last_seen_at_ms:number;
};

function exact(value:unknown, keys:string[]):value is Record<string,unknown> {
  return isRecord(value) && Object.keys(value).length===keys.length && keys.every(key=>Object.hasOwn(value,key));
}
function version(value:unknown,min=0,max=Number.MAX_SAFE_INTEGER):value is number {
  return typeof value==='number' && Number.isSafeInteger(value) && value>=min && value<=max;
}
const limit=(value:unknown,max=Number.MAX_SAFE_INTEGER)=>value===null||version(value,0,max);
function intervals(value:unknown) {
  if(!Array.isArray(value)||!value.length||value.length>720) return false;
  let previous=-1;
  for(const span of value) {
    if(!Array.isArray(span)||span.length!==2||!version(span[0],0,1439)||!version(span[1],1,1440)||
      span[0]<=previous||span[0]>=span[1]) return false;
    previous=span[1];
  }
  return true;
}

async function verifyDigest(value:Record<string,unknown>) {
  const {digest,...signed}=value;
  const canonical=JSON.stringify(signed,(_,item:unknown)=>isRecord(item)?
    Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);
  if(await sha256Hex(canonical)!==digest) throw Error('plan digest');
}

async function verifyProof(proof:unknown,digest:string,balance:Record<string,unknown>,day:Record<string,unknown>) {
  if(!exact(proof,['planDigest','date','dayRestFloorSeconds','weekRestFloorSeconds','compositeFloorSeconds','digest']) ||
    proof.planDigest!==digest || proof.date!==balance.date) throw Error('proof scope');
  const {dayRestFloorSeconds:daily,weekRestFloorSeconds:weekly,compositeFloorSeconds:composite}=proof;
  const consistent=(floor:unknown,cap:unknown,left:unknown,used?:unknown)=>
    floor===null || (version(floor) && (!version(used)||floor<=used) &&
      (!version(cap)||!version(left,1)||floor<=cap-left));
  if(!consistent(daily,day.restSeconds,balance.dayRemainingSeconds,balance.usedRestSeconds) ||
    !consistent(weekly,day.weekRestSeconds,balance.weekRemainingSeconds,balance.weekUsedRestSeconds) ||
    !consistent(composite,day.compositeSeconds,balance.compositeRemainingSeconds) ||
    (version(daily)&&!version(weekly,daily))) throw Error('proof amount');
  await verifyDigest(proof);
}

async function readProjectedPlan(response:Response,childId:string,bindingId:string,now:number,wantsProof:boolean,signal:AbortSignal) {
  const reader=response.body?.getReader();
  if(!reader) throw Error('empty plan');
  let length=0;
  const parts:Uint8Array[]=[];
  const cancel=()=>{void reader.cancel().catch(()=>{});};
  signal?.addEventListener('abort',cancel,{once:true});
  try {
    for (;;) {
      signal?.throwIfAborted();
      const {done,value}=await reader.read();
      if(done) break;
      length+=value.byteLength;
      if(length>MAX_RESPONSE) {await reader.cancel();throw Error('oversize plan');}
      parts.push(value);
    }
  } finally {
    signal?.removeEventListener('abort',cancel);
    reader.releaseLock();
  }
  signal?.throwIfAborted();
  const bytes=new Uint8Array(length);
  let start=0;
  for(const part of parts) {bytes.set(part,start);start+=part.byteLength;}
  const raw:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  const hasProof=response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()===PROOF_TYPE;
  const envelope=hasProof && wantsProof && exact(raw,['plan','proof'])?raw:null;
  if(hasProof && !envelope) throw Error('unexpected proof');
  const value:unknown=envelope?envelope.plan:raw;
  if (!exact(value,['schemaVersion','childId','bindingId','policyVersion','revision','usageRevision',
    'digest','weekStart','days','fallback','balance']) || value.schemaVersion!==1 || value.childId!==childId ||
    value.bindingId!==bindingId || !version(value.policyVersion,1) || !version(value.revision,1) ||
    !version(value.usageRevision) || typeof value.digest!=='string' || !/^[a-f0-9]{64}$/.test(value.digest))
    throw Error('plan scope');
  const beijing=new Date(now+8*3600000), index=(beijing.getUTCDay()+6)%7;
  const monday=new Date(Date.UTC(beijing.getUTCFullYear(),beijing.getUTCMonth(),beijing.getUTCDate()-index))
    .toISOString().slice(0,10);
  if(value.weekStart!==monday||!Array.isArray(value.days)||value.days.length!==14||
    !Array.isArray(value.fallback)||value.fallback.length!==7) throw Error('plan week');
  for(const day of [...value.days,...value.fallback]){
    if(!exact(day,['composite','rest','compositeSeconds','restSeconds','weekRestSeconds'])||
      !intervals(day.composite)||!intervals(day.rest)||!limit(day.compositeSeconds,86400)||
      !limit(day.restSeconds,86400)||!limit(day.weekRestSeconds,7*86400)) throw Error('plan day');
  }
  const balance=value.balance;
  const amounts=['compositeRemainingSeconds','dayRemainingSeconds','weekRemainingSeconds','usedRestSeconds','weekUsedRestSeconds'];
  if(!exact(balance,['date','confirmed',...amounts])||balance.date!==beijing.toISOString().slice(0,10) ||
    typeof balance.confirmed!=='boolean'||amounts.some(key=>!limit(balance[key]))||
    (!balance.confirmed&&amounts.some(key=>balance[key]!==null))) throw Error('plan balance');
  if(balance.confirmed) {
    const {restSeconds,weekRestSeconds,compositeSeconds}=value.days[index];
    const {usedRestSeconds,weekUsedRestSeconds,dayRemainingSeconds,weekRemainingSeconds,compositeRemainingSeconds}=balance;
    const provenExhausted=weekRestSeconds!==null&&weekUsedRestSeconds===null&&weekRemainingSeconds===0;
    if(!version(usedRestSeconds)||
      dayRemainingSeconds!==(restSeconds===null?null:Math.max(0,restSeconds-usedRestSeconds))||
      (compositeSeconds===null?compositeRemainingSeconds!==null:!version(compositeRemainingSeconds,0,compositeSeconds))||
      (weekUsedRestSeconds!==null&&!version(weekUsedRestSeconds,usedRestSeconds))||
      (!provenExhausted&&weekRemainingSeconds!==(weekRestSeconds===null||weekUsedRestSeconds===null?null:Math.max(0,weekRestSeconds-weekUsedRestSeconds))))
      throw Error('plan balance mismatch');
  }
  await verifyDigest(value);
  if(envelope) await verifyProof(envelope.proof,value.digest,balance,value.days[index]);
  return envelope??value;
}

function online(grant:Grant,at:number) {
  return grant.machine_policy!=='offline' && grant.user_policy!=='offline' &&
    version(grant.last_seen_at_ms,0,at) && at-grant.last_seen_at_ms<=ONLINE_MS;
}
function sameGrant(before:Grant,after:Grant) {
  const {last_seen_at_ms:_lastSeen,...left}=before;
  const {last_seen_at_ms:_currentSeen,...right}=after;
  return Object.keys(left).every(key=>left[key as keyof typeof left]===right[key as keyof typeof right]);
}
const scopeChanged=()=>new HttpError(409,'USAGE_PLAN_SCOPE_CHANGED','机器或当前受保护分配已变化。');

export async function routeMachineUsagePlan(request:Request,env:MachinePlanEnv,now:number):Promise<Response> {
  if(env.USAGE_PLAN_MACHINE_EXECUTION_ENABLED!=='true')
    return errorResponse(404,'USAGE_PLAN_EXECUTION_DISABLED','机器使用计划读取尚未启用。');
  if(request.method!=='GET') return methodNotAllowed('GET');
  const started=performance.now();
  const currentTime=()=>now+Math.max(0,Math.floor(performance.now()-started));
  const machine=await requireMachine(request,env.RUNTIME_DB,now,false);
  const search=new URL(request.url).searchParams;
  const localUserId=search.get('localUserId')??'', generation=search.get('assignmentVersion')??'';
  const assignmentVersion=Number(generation);
  if([...search.keys()].length!==keys.length || keys.some(key=>search.getAll(key).length!==1) ||
    search.get('contract')!==CONTRACT || !/^[A-Za-z0-9_-]{32,128}$/.test(localUserId) ||
    !/^[1-9]\d*$/.test(generation) || !version(assignmentVersion,1))
    throw new HttpError(400,'USAGE_PLAN_INVALID_QUERY','机器计划请求范围无效。');

  const tokenHash=await machineTokenHash(request);
  // 同一次读中重新绑定本次令牌、机器所有权和当前分配，无须刷新活动状态。
  const readGrant=(at:number)=>env.RUNTIME_DB.prepare(`SELECT a.child_id,a.assignment_version,a.local_user_id,a.machine_id,
    m.account_id,a.protected,a.assignment_source,a.effective_at_ms,a.created_at_ms,m.policy_state AS machine_policy,
    u.policy_state AS user_policy,m.desired_policy_version,u.session_active,m.last_seen_at_ms
    FROM runtime_machines_v2 m JOIN runtime_user_assignments_v2 a ON a.machine_id=m.id
    JOIN runtime_machine_users_v2 u ON u.machine_id=a.machine_id AND u.local_user_id=a.local_user_id
    WHERE m.id=?1 AND m.account_id=?2 AND m.token_hash=?3 AND m.revoked_at_ms IS NULL
    AND a.local_user_id=?4 AND a.assignment_version=?5 AND a.effective_at_ms<=?6 AND a.protected=1 AND a.child_id IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM runtime_user_assignments_v2 newer
      WHERE newer.machine_id=a.machine_id AND newer.local_user_id=a.local_user_id AND newer.assignment_version>a.assignment_version)`)
    .bind(machine.machineId,machine.accountId,tokenHash,localUserId,assignmentVersion,at).first<Grant>();
  const before=await readGrant(now);
  if(!before) throw new HttpError(403,'SHARED_ACCESS_ASSIGNMENT_UNAVAILABLE','当前用户没有有效孩子分配。');
  if(!online(before,now)) throw new HttpError(403,'USAGE_PLAN_MACHINE_OFFLINE','机器或本机会话已失联。');
  const bindingId='machine-'+await applicationSharedQuotaSourceKey(machine.machineId,localUserId,assignmentVersion);
  const capability=env.GUARDIAN_COMPUTER_USAGE;
  if(!capability) throw new HttpError(503,'USAGE_PLAN_UNAVAILABLE','机器使用计划服务暂不可用。');
  let plan:Record<string,unknown>|undefined,capabilityStatus=0;
  let stage='guardian_fetch';
  const signal=AbortSignal.timeout(GUARDIAN_MAX_MS);
  const wantsProof=acceptsProof(request);
  try {
    const read=async()=>{
      const response=await capability.fetch(new Request('https://guardian-capability/readMachineUsagePlanExecution',{
        method:'POST',headers:{'content-type':'application/json',[PLAN_DEADLINE_HEADER]:String(currentTime()+GUARDIAN_MAX_MS),
          ...(wantsProof?{accept:PROOF_TYPE}:{})},signal,
        body:JSON.stringify({schemaVersion:1,accountId:machine.accountId,childId:before.child_id,machineId:machine.machineId,
          localUserId,assignmentVersion,bindingId}),
      }));
      signal.throwIfAborted();
      capabilityStatus=response.status;
      if(!response.ok){stage='guardian_status';await response.body?.cancel();return;}
      stage='guardian_decode';
      return await readProjectedPlan(response,before.child_id,bindingId,currentTime(),wantsProof,signal);
    };
    // 进到响应体读取时仍受同一预算约束。取消不会省略最后的分配复核。
    let rejectAbort:()=>void=()=>{};
    const aborted=new Promise<never>((_,reject)=>{
      rejectAbort=()=>reject(signal.reason);
      signal.addEventListener('abort',rejectAbort,{once:true});
    });
    try{plan=await Promise.race([read(),aborted]);}
    finally{signal.removeEventListener('abort',rejectAbort);}
  } catch {
    stage=signal.aborted?'guardian_timeout':stage;
  }
  const unavailable=(reason:string)=>{
    try{console.warn(JSON.stringify({event:'machine_usage_plan_read',stage:reason,
      status:capabilityStatus,durationMs:Math.round(performance.now()-started)}));}catch{}
  };
  const after=await readGrant(currentTime());
  if(!after || !online(after,currentTime()) || !sameGrant(before,after)){
    unavailable('assignment_recheck');
    throw scopeChanged();
  }
  if(capabilityStatus===403||capabilityStatus===409){unavailable('guardian_scope');throw scopeChanged();}
  if(capabilityStatus===404) return errorResponse(404,'USAGE_PLAN_EXECUTION_DISABLED','计划读取能力尚未启用。');
  if(!plan){unavailable(stage);throw new HttpError(503,'USAGE_PLAN_UNAVAILABLE','机器使用计划服务暂不可用。');}
  if(new Date(now+28800000).toISOString().slice(0,10)!==new Date(currentTime()+28800000).toISOString().slice(0,10))
    throw new HttpError(503,'USAGE_PLAN_UNAVAILABLE','机器使用计划服务暂不可用。');
  const response=jsonResponse(plan,{headers:{'cache-control':'no-store','vary':'Accept'}});
  if(Object.hasOwn(plan,'proof')) response.headers.set('content-type',PROOF_TYPE);
  return response;
}
