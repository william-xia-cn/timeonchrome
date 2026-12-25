import { readPlanEvidence, reply, type PlanEnv } from '../routes/usagePlan';
import { addDays, clock, PlanError, same } from './usagePlanCalendar.mjs';
import { projectUsagePlanExecution } from './usagePlanExecution.mjs';
import { projectBudgetProof } from './usagePlanEvidence.mjs';
import { usagePlanAllowed, usagePlanExecutionTargets } from './usagePlanTarget';

type MachinePlanEnv=PlanEnv & {USAGE_PLAN_MACHINE_EXECUTION_ENABLED?:string};
type Scope={schemaVersion:1;accountId:string;childId:string;machineId:string;localUserId:string;assignmentVersion:number;bindingId:string};
type PlanHead={profile_id:string;policy_version:number;plan_revision:number|null;templates:string|null};
type WeekRow={week_start:string;revision:number;data_json:string};

const scopeKeys=['schemaVersion','accountId','childId','machineId','localUserId','assignmentVersion','bindingId'];
function validScope(value:Record<string,unknown>):value is Scope {
  return !!value && Object.keys(value).length===scopeKeys.length && scopeKeys.every(key=>Object.hasOwn(value,key)) &&
    value.schemaVersion===1 &&
    ['accountId','childId','machineId'].every(key=>typeof value[key]==='string'&&/^[A-Za-z0-9:_-]{1,128}$/.test(String(value[key]))) &&
    typeof value.localUserId==='string' && /^[A-Za-z0-9_-]{32,128}$/.test(value.localUserId) &&
    typeof value.assignmentVersion==='number' && Number.isSafeInteger(value.assignmentVersion) && value.assignmentVersion>0 &&
    typeof value.bindingId==='string' && /^machine-[a-f0-9]{64}$/.test(value.bindingId);
}

async function readSavedPlan(env:MachinePlanEnv,scope:Scope,week:string) {
  const [head,weeks]=await env.DB.batch([
    env.DB.prepare(`SELECT p.id AS profile_id,p.version AS policy_version,t.revision AS plan_revision,t.data_json AS templates
      FROM profiles p LEFT JOIN usage_plan_templates_v1 t ON t.profile_id=p.id
      WHERE p.id=? AND p.account_id=?`).bind(scope.childId,scope.accountId),
    env.DB.prepare(`SELECT week_start,revision,data_json FROM usage_plan_weeks_v1
      WHERE profile_id=? AND week_start IN (?,?)
      AND EXISTS(SELECT 1 FROM profiles WHERE id=? AND account_id=?) ORDER BY week_start`)
      .bind(scope.childId,week,addDays(week,7),scope.childId,scope.accountId),
  ]);
  return {profile:head.results[0] as PlanHead|undefined, weeks:weeks.results as WeekRow[]};
}

const BUDGET_PROOF_TYPE='application/vnd.timeonchrome.budget-proof-v1+json';
/** 仅由 Runtime 已授权的内部服务绑定调用。机器范围与浏览器设备范围分别签名。 */
export async function readMachineUsagePlanExecution(env:MachinePlanEnv,input:Record<string,unknown>,now=Date.now(),
  deadlineHeader:string|null=null,transport?:AbortSignal,accept:string|null=null) {
  if(env.USAGE_PLAN_MACHINE_EXECUTION_ENABLED!=='true')
    return reply({code:'USAGE_PLAN_EXECUTION_DISABLED'},404);
  if(!validScope(input)) return reply({code:'INVALID_SCOPE'},400);
  // 使用与 Runtime applicationSharedQuotaSourceKey 相同的字节派生。
  const bytes=new TextEncoder().encode(['application',input.machineId,input.localUserId,input.assignmentVersion].join('\n'));
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  const binding='machine-'+Array.from(digest,byte=>byte.toString(16).padStart(2,'0')).join('');
  if(binding!==input.bindingId) return reply({code:'INVALID_SCOPE'},400);
  try {
    const supplied=deadlineHeader===null?now+5000:Number(deadlineHeader);
    if(!Number.isSafeInteger(supplied)||supplied<=now) return reply({code:'PLAN_EVIDENCE_UNAVAILABLE'},503);
    const deadline=Math.min(supplied,now+5000);
    const limit=AbortSignal.timeout(deadline-now);
    const signal=transport?AbortSignal.any([transport,limit]):limit;
    signal.throwIfAborted();
    const time=clock(now);
    const initial=await readSavedPlan(env,input,time.week);
    if(!initial.profile) return reply({code:'USAGE_PLAN_SCOPE_CHANGED'},403);
    const profile=initial.profile;
    if(!usagePlanAllowed(usagePlanExecutionTargets(env),profile.profile_id,profile.templates))
      return reply({code:'USAGE_PLAN_EXECUTION_DISABLED'},404);
    const revision=profile.plan_revision;
    if(revision===null||!profile.templates||initial.weeks.length!==2||
      initial.weeks.some(row=>row.revision<1||row.revision>revision))
      return reply({code:'PLAN_NOT_READY'},503);
    const includeBudgetProof=accept===BUDGET_PROOF_TYPE;
    const evidence=await readPlanEvidence(env,input.accountId,input.childId,time.week,time.today,now,'available',true,
      {signal,deadline},false,includeBudgetProof);
    const state={templates:JSON.parse(profile.templates),
      weeks:Object.fromEntries(initial.weeks.map(row=>[row.week_start,JSON.parse(row.data_json)]))};
    const result=await projectUsagePlanExecution({
      scope:{childId:input.childId,bindingId:binding},
      policyVersion:profile.policy_version,storedRevision:revision,time,evidence,state,
    });
    const proof=includeBudgetProof?await projectBudgetProof(state.weeks[time.week],evidence,result):null;
    signal.throwIfAborted();
    if(!same(initial,await readSavedPlan(env,input,time.week)))
      return reply({code:'USAGE_PLAN_SCOPE_CHANGED'},409);
    signal.throwIfAborted();
    const response=reply(proof?{plan:result,proof}:result);
    response.headers.set('Vary','Accept');
    if(proof) response.headers.set('Content-Type',BUDGET_PROOF_TYPE);
    return response;
  } catch(error) {
    return reply({code:error instanceof PlanError?error.code:'USAGE_PLAN_UNAVAILABLE'},503);
  }
}
