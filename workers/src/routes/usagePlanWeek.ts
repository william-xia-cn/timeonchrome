import { verifyDeviceTokenFromRequest } from './deviceIdentity';
import { readBody, readPlanEvidence, reply } from './usagePlan';
import { readScope, saveBoundWeek, type Binding, type ExecutionEnv, usagePlanTransport } from './usagePlanExecution';
import { addDays, clock, monday, PlanError, requirePlan, same } from '../services/usagePlanCalendar.mjs';
import { dayRules } from '../services/usagePlan.mjs';
import { budgetDisplayBounds, budgetOverview, canonicalHash, validSeconds } from '../services/usagePlanEvidence.mjs';
import { CONTRACT, projectUsagePlanExecution } from '../services/usagePlanExecution.mjs';
import { usagePlanAllowed, usagePlanExecutionTargets } from '../services/usagePlanTarget';
import { adjustUsagePlanWeek } from '../services/usagePlanWeek.mjs';

export const USAGE_PLAN_WEEK_ROUTE='/device/usage-plan-week/v1';
const conflicts=new Set(['PLAN_SCOPE_CHANGED','PLAN_PREVIEW_CHANGED','PLAN_REVISION_CHANGED']);

export async function handleUsagePlanWeek(request:Request,env:ExecutionEnv,now=Date.now()) {
  const url=new URL(request.url);
  const transport=usagePlanTransport(url,env);
  if(!transport) return reply({code:'PLAN_EXECUTION_DISABLED'},404);
  if(!['GET','POST','PUT'].includes(request.method)) return reply({code:'METHOD_NOT_ALLOWED'},405);
  if(url.searchParams.get('contract')!==CONTRACT) return reply({code:'PLAN_CONTRACT_UNSUPPORTED'},400);
  try {
    const query=url.searchParams;
    requirePlan([...query.keys()].every(key=>key==='contract'||key==='weekStart')&&
      query.getAll('contract').length===1&&query.getAll('weekStart').length<=1,'INVALID_WEEK_REQUEST');
    const identity=await verifyDeviceTokenFromRequest(request,env);
    if(!identity) return reply({code:'UNAUTHORIZED'},401);
    if(identity.unbound||!identity.deviceId) return reply({code:'PLAN_SCOPE_UNAVAILABLE'},403);
    const targets=usagePlanExecutionTargets(env);
    const binding:Binding={profileId:identity.profileId,deviceId:identity.deviceId,token:request.headers.get('Authorization')!.slice(7)};
    const time=clock(now), nextWeek=addDays(time.week,7);
    const defaultScope=usagePlanAllowed(targets,binding.profileId)?undefined:await readScope(env,binding,time.week);
    if(!usagePlanAllowed(targets,binding.profileId,defaultScope?.owner.templates))
      return reply({code:'PLAN_EXECUTION_DISABLED'},404);
    const body=request.method==='GET'?null:await readBody(request);
    const queriedWeek=query.get('weekStart');
    const weekStart=queriedWeek??(body?body.weekStart:time.week);
    requirePlan(typeof weekStart==='string'&&monday(weekStart)===weekStart&&weekStart<=nextWeek,'INVALID_WEEK_START');
    if(body) {
      requirePlan(body.weekStart===weekStart&&body.expected&&Object.keys(body)
        .every(key=>['expected','weekStart','operations','proof'].includes(key))&&
        Array.isArray(body.operations)&&body.operations.length>0&&body.operations.length<=48,'INVALID_PLAN_OPERATIONS');
      requirePlan(weekStart>=time.week,'PLAN_WEEK_READ_ONLY');
    }
    // 首次读取已包含本周和下周，历史周才需另取。
    const initial=weekStart>=time.week&&defaultScope!==undefined?defaultScope:await readScope(env,binding,time.week,weekStart);
    if(!initial) return reply({code:'PLAN_SCOPE_UNAVAILABLE'},403);
    const {owner,rows}=initial;
    if(!usagePlanAllowed(targets,binding.profileId,owner.templates)) return reply({code:'PLAN_EXECUTION_DISABLED'},404);
    if(owner.plan_revision===null) return reply({code:'PLAN_SCOPE_UNAVAILABLE'},403);
    const persisted=rows.find(row=>row.week_start===weekStart);
    if(!persisted&&weekStart<time.week) return reply({code:'WEEK_NOT_STORED'},404);
    requirePlan(persisted&&rows.every(row=>row.revision>0&&row.revision<=owner.plan_revision),'PLAN_NOT_READY');
    const state={templates:JSON.parse(owner.templates),
      weeks:Object.fromEntries(rows.map(row=>[row.week_start,JSON.parse(row.data_json)]))};
    const source=transport==='https'?'published':'available';
    const evidenceFor=(key:string,display=false,displayBounds=false)=>readPlanEvidence(env,owner.account_id,binding.profileId,key,time.today,now,
      source,false,undefined,display,displayBounds);
    const evidence=await evidenceFor(weekStart,true,request.method==='GET');
    const currentEvidence=weekStart===time.week?evidence:await evidenceFor(time.week);
    const identityScope={childId:binding.profileId,bindingId:binding.deviceId};
    const basis=(input: typeof evidence)=>[input.fingerprint,input.executionSequence??null,input.writeGuard??null];
    const getCursor=async (revision:number,week:typeof state.weeks[string])=>({
      ...identityScope,weekStart,today:time.today,policyVersion:owner.policy_version,revision,
      usageRevision:currentEvidence.executionSequence??null,
      digest:await canonicalHash([time.today,identityScope,owner.policy_version,revision,week,
        basis(evidence),basis(currentEvidence)]),
    });
    const cursor=await getCursor(owner.plan_revision,state.weeks[weekStart]);
    const snapshot=async (next:typeof state,rev:number,viewCursor:typeof cursor)=>{
      const week=next.weeks[weekStart];
      const occupancy=budgetOverview(week,evidence,time.today);
      const days=week.days.map((day:any)=>{
        const use=occupancy.days[day.date];
        return {...day,...dayRules(next.templates,day),usedRestSeconds:use.actualRestSeconds??null,
          budgetUsedSeconds:use.restSeconds??null};
      });
      const execution=next.weeks[time.week]&&next.weeks[nextWeek]&&
        validSeconds(currentEvidence.executionSequence)&&currentEvidence.fingerprint?
        await projectUsagePlanExecution({scope:identityScope,policyVersion:owner.policy_version,storedRevision:rev,
          state:next,time,evidence:currentEvidence}):null;
      return {cursor:viewCursor,today:time.today,minute:time.minute,weekStart,week:{...week,days},days,
        defaultRoutine:days[0].defaultRoutine,
        occupancy:body?occupancy:{...occupancy,displayBounds:budgetDisplayBounds(week,evidence,time.today)},
        balance:execution?.balance??null,
        executionRevision:body&&request.method==='POST'?null:execution?.revision??null,usage:evidence.displayUsage??{}};
    };
    const readAgain=()=>readScope(env,binding,time.week,weekStart);
    requirePlan(same(initial,await readAgain()),'PLAN_SCOPE_CHANGED');
    if(!body) return reply(await snapshot(state,owner.plan_revision,cursor));
    requirePlan(await canonicalHash(body.expected)===await canonicalHash(cursor),'PLAN_PREVIEW_CHANGED');
    const {next,notices,blockers}=adjustUsagePlanWeek(state,weekStart,body.operations,time,evidence);
    const revised=next.weeks[weekStart];
    const proof=await canonicalHash({cursor,operations:body.operations,revised,blockers,notices});
    const details={proof,blockers,notifications:notices,canSave:!blockers.length};
    if(request.method==='POST') return reply({...await snapshot(next,owner.plan_revision,cursor),...details});
    requirePlan(body.proof===proof,'PLAN_PREVIEW_CHANGED');
    if(blockers.length) return reply({code:'PLAN_NOT_SAVABLE',...details},422);
    if(same(state.weeks[weekStart],revised)) return reply({...await snapshot(state,owner.plan_revision,cursor),...details,noChange:true});

    const [freshEvidence,freshCurrent]=await Promise.all([evidenceFor(weekStart),weekStart===time.week?null:evidenceFor(time.week)]);
    requirePlan(same(basis(evidence),basis(freshEvidence))&&(!freshCurrent||same(basis(currentEvidence),basis(freshCurrent))),
      'PLAN_PREVIEW_CHANGED');
    if(transport==='https') {
      const latest=clock(Date.now());
      requirePlan(latest.today===time.today,'PLAN_PREVIEW_CHANGED');
      if(latest.minute!==time.minute) {
        const rechecked=adjustUsagePlanWeek(state,weekStart,body.operations,latest,freshEvidence);
        requirePlan(same(rechecked.next,next)&&same(rechecked.blockers,blockers),'PLAN_PREVIEW_CHANGED');
      }
    }
    const revision=owner.plan_revision+1;
    const response=await snapshot(next,revision,await getCursor(revision,revised));
    await saveBoundWeek(env,binding,owner,persisted!,revised,now,(freshCurrent??freshEvidence).writeGuard);
    return reply({...response,...details});
  } catch(error) {
    if(error instanceof PlanError) return reply({code:error.code,...error.context},conflicts.has(error.code)?409:
      error.code==='PLAN_NOT_READY'?503:error.code==='PLAN_INPUT_TOO_LARGE'?413:422);
    console.error('usage-plan week unavailable',error instanceof Error?error.name:'error');
    return reply({code:'PLAN_WEEK_UNAVAILABLE'},503);
  }
}
