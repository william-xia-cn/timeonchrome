import { verifyDeviceTokenFromRequest } from './deviceIdentity';
import { readBody, readPlanEvidence, reply, type PlanEnv } from './usagePlan';
import { clock, addDays, END, minuteAmount, PlanError, requirePlan, same } from '../services/usagePlanCalendar.mjs';
import { planOperation } from '../services/usagePlan.mjs';
import { validSeconds } from '../services/usagePlanEvidence.mjs';
import { usagePlanTargetProfile } from '../services/usagePlanTarget';
import { CONTRACT, checkUsagePlanCursor, projectUsagePlanExecution } from '../services/usagePlanExecution.mjs';

export const USAGE_PLAN_DEVICE_ROUTE = '/device/usage-plan-execution/v1';
const GUARDIAN_EXECUTION_ORIGIN = 'https://guardian-api.william-xia-cn.workers.dev';
type ExecutionEnv = PlanEnv & {
  USAGE_PLAN_EXECUTION_ENABLED?:string;
  USAGE_PLAN_EXECUTION_TRANSPORT?:string;
  GUARDIAN_PUBLIC_BASE_URL?:string;
};
type Binding = {profileId:string;deviceId:string;token:string};
type ScopeRow = {account_id:string;policy_version:number;plan_revision:number;templates:string};
type WeekRow = {week_start:string;revision:number;data_json:string};

function shape(value: unknown, allowed: string[]) {
  return value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).every(key=>allowed.includes(key));
}
function childOperation(input: any) {
  requirePlan(input && typeof input.date==='string','PLAN_INTENT_INVALID');
  if(input.kind==='budget') {
    requirePlan(shape(input,['kind','date','category','standardSeconds','link']) &&
      ['composite','rest'].includes(input.category) && validSeconds(input.standardSeconds) &&
      input.standardSeconds<=END*60 && typeof input.link==='boolean','PLAN_INTENT_INVALID');
    return {type:'simulate-child-budget',date:input.date,category:input.category,
      standard:minuteAmount(input.standardSeconds),link:input.link};
  }
  if(input.kind==='insert-routine') {
    requirePlan(shape(input,['kind','date','routine']) && shape(input.routine,
      ['id','name','icon','color','open','start','end']),'PLAN_INTENT_INVALID');
    return {type:'simulate-child-insert',date:input.date,routine:{...input.routine,adjustable:false}};
  }
  requirePlan(input.kind==='cancel-routine' && shape(input,['kind','date','id']) &&
    typeof input.id==='string' && /^[a-zA-Z0-9_-]{1,48}$/.test(input.id),'PLAN_INTENT_INVALID');
  return {type:'simulate-child-cancel',date:input.date,id:input.id};
}

async function readScope(env: ExecutionEnv,binding:Binding,weekStart:string) {
  const next=addDays(weekStart,7);
  const [profile,weeks]=await env.DB.batch([
    env.DB.prepare(`SELECT p.account_id,p.version AS policy_version,t.revision AS plan_revision,t.data_json AS templates
      FROM profiles p JOIN devices d ON d.profile_id=p.id
      JOIN usage_plan_templates_v1 t ON t.profile_id=p.id
      WHERE p.id=? AND d.id=? AND d.device_token=? AND d.status='bound' AND COALESCE(d.monitoring_enabled,1)=1`)
      .bind(binding.profileId,binding.deviceId,binding.token),
    env.DB.prepare(`SELECT week_start,revision,data_json FROM usage_plan_weeks_v1 WHERE profile_id=?
      AND week_start IN (?,?) AND EXISTS(SELECT 1 FROM devices WHERE profile_id=? AND id=? AND device_token=? AND status='bound'
      AND COALESCE(monitoring_enabled,1)=1) ORDER BY week_start`)
      .bind(binding.profileId,weekStart,next,binding.profileId,binding.deviceId,binding.token),
  ]);
  const owner=profile.results[0] as ScopeRow|undefined;
  const rows=weeks.results as WeekRow[];
  return owner ? {owner,rows} : null;
}

function cursorFromQuery(query: URLSearchParams) {
  const keys=['childId','bindingId','policyVersion','revision','usageRevision','digest'];
  requirePlan([...query.keys()].every(key=>key==='contract'||keys.includes(key)) &&
    query.getAll('contract').length===1,'PLAN_CURSOR_INVALID');
  if(keys.every(key=>!query.has(key))) return null;
  requirePlan(keys.every(key=>query.getAll(key).length===1),'PLAN_CURSOR_INVALID');
  const number=(key:string)=>{
    const raw=query.get(key)!;
    requirePlan(/^\d+$/.test(raw),'PLAN_CURSOR_INVALID');
    return Number(raw);
  };
  return {childId:query.get('childId'),bindingId:query.get('bindingId'),
    policyVersion:number('policyVersion'),revision:number('revision'),usageRevision:number('usageRevision'),digest:query.get('digest')};
}

const conflicts=new Set(['PLAN_VERSION_ROLLBACK','PLAN_DIGEST_CONFLICT','PLAN_SCOPE_CHANGED','PLAN_PREVIEW_CHANGED','PLAN_REVISION_CHANGED']);
export async function handleUsagePlanExecution(request:Request,env:ExecutionEnv,now=Date.now()) {
  const url=new URL(request.url);
  const transport=env.USAGE_PLAN_EXECUTION_TRANSPORT;
  const allowed=transport==='https'
    ? url.protocol==='https:' && url.origin===GUARDIAN_EXECUTION_ORIGIN && env.GUARDIAN_PUBLIC_BASE_URL===GUARDIAN_EXECUTION_ORIGIN
    : transport==='loopback' && ['http:','https:'].includes(url.protocol) && ['127.0.0.1','localhost','[::1]'].includes(url.hostname);
  if(env.USAGE_PLAN_EXECUTION_ENABLED!=='true'||!allowed) return reply({code:'PLAN_EXECUTION_DISABLED'},404);
  if(!['GET','POST'].includes(request.method)) return reply({code:'METHOD_NOT_ALLOWED'},405);
  const query=url.searchParams;
  if(query.get('contract')!==CONTRACT) return reply({code:'PLAN_CONTRACT_UNSUPPORTED'},400);
  try {
    const identity=await verifyDeviceTokenFromRequest(request,env);
    if(!identity) return reply({code:'UNAUTHORIZED'},401);
    if(identity.unbound || !identity.deviceId) return reply({code:'PLAN_SCOPE_UNAVAILABLE'},403);
    if(identity.profileId!==usagePlanTargetProfile(env)) return reply({code:'PLAN_EXECUTION_DISABLED'},404);
    const binding={profileId:identity.profileId,deviceId:identity.deviceId,token:request.headers.get('Authorization')!.slice(7)};
    const time=clock(now);
    const initial=await readScope(env,binding,time.week);
    if(!initial) return reply({code:'PLAN_SCOPE_UNAVAILABLE'},403);
    const {owner,rows}=initial;
    requirePlan(rows.length===2 && rows.every(row=>row.revision>0 && row.revision<=owner.plan_revision),'PLAN_NOT_READY');
    const state={templates:JSON.parse(owner.templates),weeks:Object.fromEntries(rows.map(row=>[row.week_start,JSON.parse(row.data_json)]))};
    const cursor=cursorFromQuery(query);
    const body=request.method==='POST'?await readBody(request):null;
    const evidence=await readPlanEvidence(env,owner.account_id,binding.profileId,time.week,time.today,now,
      transport==='https'?'published':'available',true);
    const params={scope:{childId:binding.profileId,bindingId:binding.deviceId},
      policyVersion:owner.policy_version,storedRevision:owner.plan_revision,state,time,evidence};
    const current=await projectUsagePlanExecution(params);

    // 读取证据期间换绑、配置修订或计划变化时，旧快照不得流向端上。
    requirePlan(same(initial,await readScope(env,binding,time.week)),'PLAN_SCOPE_CHANGED');
    if(request.method==='GET') {
      checkUsagePlanCursor(current,cursor);
      return reply(current);
    }
    requirePlan(cursor===null,'PLAN_INTENT_INVALID');
    requirePlan(shape(body,['expected','intent']) && body.expected && body.intent,'PLAN_INTENT_INVALID');
    checkUsagePlanCursor(current,body.expected);
    requirePlan(body.expected.policyVersion===current.policyVersion && body.expected.revision===current.revision &&
      body.expected.usageRevision===current.usageRevision && body.expected.digest===current.digest,'PLAN_PREVIEW_CHANGED');

    const outcome=planOperation(state,childOperation(body.intent),time,{[time.week]:evidence});
    if(outcome.blockers.length) return reply({code:'PLAN_INTENT_BLOCKED',blockers:outcome.blockers},422);
    const revised=outcome.next.weeks[time.week];
    if(same(state.weeks[time.week],revised)) return reply(current);
    const revision=owner.plan_revision+1, mutation=crypto.randomUUID();
    const response=await projectUsagePlanExecution({...params,storedRevision:revision,state:outcome.next});
    const beforeWeekRevision=rows.find(row=>row.week_start===time.week)!.revision;
    const results=await env.DB.batch([
      env.DB.prepare(`UPDATE usage_plan_templates_v1 SET revision=?1, mutation_id=?2, updated_at=?3
        WHERE profile_id=?4 AND revision=?5 AND EXISTS (SELECT 1 FROM profiles p JOIN devices d ON d.profile_id=p.id
          WHERE p.id=?4 AND p.account_id=?6 AND p.version=?7 AND d.id=?8 AND d.device_token=?9
          AND d.status='bound' AND COALESCE(d.monitoring_enabled,1)=1)
        AND EXISTS(SELECT 1 FROM usage_plan_weeks_v1 WHERE profile_id=?4 AND week_start=?10 AND revision=?11)`)
        .bind(revision,mutation,now,binding.profileId,owner.plan_revision,owner.account_id,owner.policy_version,binding.deviceId,
          binding.token,time.week,beforeWeekRevision),
      env.DB.prepare(`UPDATE usage_plan_weeks_v1 SET revision=?1,data_json=?2,updated_at=?3
        WHERE profile_id=?4 AND week_start=?5 AND revision=?6
          AND EXISTS(SELECT 1 FROM usage_plan_templates_v1 WHERE profile_id=?4 AND revision=?1 AND mutation_id=?7)`)
        .bind(revision,JSON.stringify(revised),now,binding.profileId,time.week,beforeWeekRevision,mutation),
    ]);
    requirePlan(results.every(row=>row.meta.changes===1),'PLAN_REVISION_CHANGED');
    return reply(response);
  } catch(error) {
    if(error instanceof PlanError) {
      const status=conflicts.has(error.code)?409:error.code==='PLAN_INPUT_TOO_LARGE'?413:
        error.code==='PLAN_EVIDENCE_UNAVAILABLE'||error.code==='PLAN_NOT_READY'?503:422;
      return reply({code:error.code,...error.context},status);
    }
    console.error('usage-plan execution unavailable',error instanceof Error?error.name:'error');
    return reply({code:'PLAN_EXECUTION_UNAVAILABLE'},503);
  }
}
