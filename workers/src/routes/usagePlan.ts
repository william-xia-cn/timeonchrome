import { json, verifyAccountToken, type Env } from '../db/middleware';
import { migrateLegacyTimeWindows } from './profiles';
import { initialTemplates, clock, addDays, monday, generatedWeek, legacyComparison, applies, PlanError, requirePlan, same } from '../services/usagePlanCalendar.mjs';
import { assessBudgets, dayRules, materialize, planOperation, templateLibrary } from '../services/usagePlan.mjs';
import { budgetDisplayBounds, budgetOverview, canonicalHash, normalizeUsageEvidence, unavailable } from '../services/usagePlanEvidence.mjs';
import { applyBudgetDayEnd, decideBudgetRequest } from '../services/usagePlanLifecycle.mjs';

import { readPublishedUsagePlanEvidence, type PublishedEvidenceEnv } from '../services/usagePlanPublishedEvidence';
import { usagePlanAllowed, usagePlanPreviewTargets, usagePlanExecutionTargets, type UsagePlanTargetEnv } from '../services/usagePlanTarget';
import { displayUsageForWeek } from '../services/usagePlanDisplay.mjs';

export type PlanEnv = PublishedEvidenceEnv & UsagePlanTargetEnv & {
  USAGE_PLAN_PREVIEW_ENABLED?: string;
  USAGE_PLAN_BUDGET_PREVIEW_ENABLED?: string;
  USAGE_PLAN_EVIDENCE?: Fetcher;
};
const BUDGET_COMMANDS = ['day-end','decide-next-week-request'];
const PARENT_EDIT_OPERATIONS = new Set([
  'save-template','routine-template','actual-routines','insert-routine','edit-routine','remove-routine',
  'budget-template','actual-budget','actual-week',
]);

export async function readPlanEvidence(env: PlanEnv, accountId: string, profileId: string, weekStart: string, today: string, now: number,
  source:'available'|'published'='available',forExecution=false,limits?:{signal:AbortSignal;deadline:number},includeDisplay=false,
  includeBudgetProof=false) {
  const injected=source==='available'?env.USAGE_PLAN_EVIDENCE:undefined;
  if ((!injected && env.USAGE_PLAN_PUBLISHED_EVIDENCE_ENABLED!=='true') || weekStart>today) return unavailable();
  const through=[addDays(weekStart,6),today].sort()[0];
  const scope={accountId,profileId,weekStart,through};
  try {
    if(!injected){
      const input=await readPublishedUsagePlanEvidence(env,scope,now,forExecution,limits,includeDisplay,includeBudgetProof);
      const verified=await normalizeUsageEvidence(input,scope,now,true,includeBudgetProof);
      return {...verified,executionSequence:input.executionSequence,writeGuard:input.writeGuard,
        ...(includeDisplay?{displayUsage:displayUsageForWeek(input,verified)}:{})};
    }
    const url=new URL('https://usage-plan-evidence.internal/v1/confirmed');
    for (const [key,value] of Object.entries(scope)) url.searchParams.set(key,value);
    const response=await injected.fetch(new Request(url,{signal:AbortSignal.timeout(5000)}));
    if(!response.ok) return unavailable();
    const input=await response.json<{executionSequence?:unknown}>();
    const verified=await normalizeUsageEvidence(input,scope,now,false,includeBudgetProof);
    const executionSequence=typeof input?.executionSequence==='number' &&
      Number.isSafeInteger(input.executionSequence) && input.executionSequence>=0 ? input.executionSequence : null;
    return {...verified,executionSequence,...(includeDisplay?{displayUsage:displayUsageForWeek(input,verified)}:{})};
  } catch {
    return unavailable();
  }
}

const MAX_BODY = 192 * 1024;
const MAX_OPERATIONS = 15;

export function reply(data: unknown, status = 200) {
  const response = json(data,status);
  response.headers.set('Cache-Control','no-store');
  return response;
}

export async function readBody(request: Request) {
  requirePlan(request.headers.get('Content-Type')?.split(';')[0] === 'application/json', 'INVALID_CONTENT_TYPE');
  const stream = request.body?.getReader();
  requirePlan(stream, 'INVALID_BODY');
  let size = 0;
  const decoder = new TextDecoder('utf-8',{fatal:true});
  let body = '';
  try {
    for (;;) {
      const {done,value} = await stream!.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) {
        await stream!.cancel();
        throw new PlanError('PLAN_INPUT_TOO_LARGE');
      }
      body += decoder.decode(value,{stream:true});
    }
    body += decoder.decode();
    const parsed = JSON.parse(body);
    requirePlan(parsed && typeof parsed === 'object' && !Array.isArray(parsed),'INVALID_BODY');
    return parsed;
  } catch (error) {
    if (error instanceof PlanError) throw error;
    throw new PlanError('INVALID_BODY');
  } finally {
    stream!.releaseLock();
  }
}

export async function handleUsagePlan(request: Request, env: PlanEnv, profileId: string,
  now = Date.now()) {
  if (env.USAGE_PLAN_PREVIEW_ENABLED !== 'true') return reply({code:'PLAN_PREVIEW_DISABLED'},404);
  const accountId = await verifyAccountToken(request,env.JWT_SECRET);
  if (!accountId) return reply({code:'UNAUTHORIZED'},401);
  if (!['GET','POST','PUT'].includes(request.method)) return reply({code:'METHOD_NOT_ALLOWED'},405);

  try {
    const time = clock(now);
    const query = new URL(request.url).searchParams;
    const requestedWeek = query.get('weekStart');
    if (requestedWeek !== null) requirePlan(monday(requestedWeek) === requestedWeek,'INVALID_WEEK_START');
    const nextWeek = addDays(time.week,7);
    const [owner,templatesResult,weeksResult] = await env.DB.batch([
      env.DB.prepare('SELECT id,config,version FROM profiles WHERE id=? AND account_id=?').bind(profileId,accountId),
      env.DB.prepare(`SELECT data_json,revision FROM usage_plan_templates_v1
        WHERE profile_id=? AND EXISTS (SELECT 1 FROM profiles WHERE id=? AND account_id=?)`)
        .bind(profileId,profileId,accountId),
      env.DB.prepare(`SELECT week_start, data_json, revision FROM usage_plan_weeks_v1
        WHERE profile_id=? AND week_start IN (?,?,?)
          AND EXISTS (SELECT 1 FROM profiles WHERE id=? AND account_id=?)`)
        .bind(profileId,time.week,nextWeek,requestedWeek,profileId,accountId),
    ]);
    const profile=owner.results[0] as {id:string;config:string;version:number|null}|undefined;
    const templatesRow = templatesResult.results[0] as {data_json:string;revision:number}|undefined;
    if(!usagePlanAllowed(usagePlanPreviewTargets(env),profileId,templatesRow?.data_json))
      return reply({code:'PLAN_PREVIEW_DISABLED'},404);
    if(!profile) return reply({code:'PROFILE_NOT_FOUND'},404);
    const config = JSON.parse(profile.config);
    migrateLegacyTimeWindows(config);
    const revision = Number(templatesRow?.revision ?? 0);
    const weeks = weeksResult.results as Array<{week_start:string;data_json:string;revision:number}>;
    const storedWeeks = Object.fromEntries(weeks.map(row => [row.week_start,JSON.parse(row.data_json)]));
    const initial = materialize(templatesRow ? JSON.parse(String(templatesRow.data_json)) : initialTemplates(config,time.week),storedWeeks,time);
    const weekKey = requestedWeek ?? time.week;
    const budgetPreview=env.USAGE_PLAN_BUDGET_PREVIEW_ENABLED==='true';
    if (!initial.weeks[weekKey]) return reply({code:'WEEK_NOT_STORED'},404);
    const evidence: Record<string,Awaited<ReturnType<typeof readPlanEvidence>>>={};
    if(budgetPreview) {
      const keys=request.method==='GET'&&weekKey<time.week?[time.week,weekKey]:[time.week];
      await Promise.all(keys.map(async key=>{
        evidence[key]=await readPlanEvidence(env,accountId,profileId,key,time.today,now,
          'available',false,undefined,false,request.method==='GET');
      }));
    }
    const snapshot = (state: typeof initial, rev: number, persisted: boolean) => {
      const decorate=(week: typeof initial.weeks[string])=>({...week,days:week.days.map(day=>({...day,...dayRules(state.templates,day)}))});
      const occupancyFor=(key:string)=>({
        ...budgetOverview(state.weeks[key],evidence[key],time.today,request.method==='GET'),
        ...(request.method==='GET'?{displayBounds:budgetDisplayBounds(state.weeks[key],evidence[key],time.today)}:{}),
      });
      return ({
      revision:rev, today:time.today, minute:time.minute, weekStart:time.week, selectedWeek:weekKey,
      week:decorate(state.weeks[weekKey]), weeks:[time.week,nextWeek].map(key => decorate(state.weeks[key])),
      persisted, previewOnly:true,
      templates:{routines:state.templates.routines,budgets:state.templates.budgets,library:templateLibrary(state.templates,time)},
      routineTemplate:applies(state.templates.routines,time.today),
      budgetTemplate:applies(state.templates.budgets,time.week),
      legacy:state.weeks[weekKey] ? legacyComparison(state.weeks[weekKey],config) : null,
      occupancy:budgetPreview?occupancyFor(weekKey):'unconfirmed',
      occupancyByWeek:budgetPreview?Object.fromEntries([...new Set([time.week,nextWeek,weekKey])].map(key=>
        [key,occupancyFor(key)])):undefined,
      budgetPreview,
      });
    };
    if (request.method === 'GET') {
      return reply(snapshot(initial,revision,Boolean(storedWeeks[weekKey])));
    }
    const body = await readBody(request);
    if (body.expectedRevision !== revision) return reply({code:'PLAN_REVISION_CHANGED',revision},409);
    requirePlan(Array.isArray(body.operations) && body.operations.length > 0 && body.operations.length <= MAX_OPERATIONS &&
      body.operations.every(op => op && typeof op === 'object' && typeof op.type === 'string'), 'INVALID_PLAN_OPERATIONS');
    requirePlan(weekKey === time.week || weekKey === nextWeek,'WEEK_OUTSIDE_PREVIEW');

    // 本次读取的可信证据同时用于计划前后投影。客户端用量和申请内容不进入读数。
    let state = initial;
    const notifications = [], blockers = [];
    let simulated = false;
    const operations = body.operations as Array<Record<string,unknown>>;
    requirePlan(!operations.some(op => String(op.type).startsWith('simulate')) || operations.length === 1,
      'SIMULATION_MUST_BE_SEPARATE');
    for (const op of operations) {
      if (BUDGET_COMMANDS.includes(String(op.type))) {
        if(!budgetPreview) return reply({code:'PLAN_BUDGET_PREVIEW_DISABLED'},404);
        state=structuredClone(state);
        if(op.type==='day-end') {
          requirePlan(typeof op.date==='string','INVALID_DATE');
          const result=applyBudgetDayEnd(state.weeks[time.week],String(op.date),time,evidence[time.week]);
          if(result.blocker) blockers.push(result.blocker);
          else notifications.push({code:'DAY_END_PREVIEW',date:op.date,...result.record,replayed:result.replayed});
        } else {
          notifications.push({code:'NEXT_WEEK_DECISION',...decideBudgetRequest(state,op,time)});
        }
        continue;
      }
      const result = planOperation(state,op,time,evidence,false);
      state = result.next;
      notifications.push(...result.notices);
      blockers.push(...result.blockers);
      simulated ||= result.simulated;
    }
    // 只对本周实际休息预算开放待核确认。混合指令、模板和孩子操作保留原校验。
    const parentRestOnly=budgetPreview && weekKey===time.week && operations.every(op=>
      (op.type==='actual-week' && op.weekStart===time.week) ||
      (op.type==='actual-budget' && op.category==='rest' && typeof op.date==='string' &&
        op.date>=time.today && op.date<nextWeek));
    blockers.push(...assessBudgets(initial,state,time,evidence,parentRestOnly?notifications:undefined));
    const parentEdit=operations.every(op=>PARENT_EDIT_OPERATIONS.has(String(op.type)));
    let basis: unknown;
    if (parentEdit) {
      const before=initial.weeks[time.week];
      const after=state.weeks[time.week];
      const budgetChanged=before.weekRest!==after.weekRest ||
        before.days.some((day,index)=>!same(day.budgets,after.days[index].budgets));
      // 普通编辑只核对实际用于本周预算预览的占用与余额。
      basis={today:time.today,occupancy:budgetChanged?[
        budgetOverview(before,evidence[time.week],time.today),
        budgetOverview(after,evidence[time.week],time.today),
      ]:null};
    } else {
      basis=Object.fromEntries(Object.entries(evidence).map(([key,value])=>[key,value.fingerprint]));
    }
    const proof = await canonicalHash({profileId,profileVersion:profile.version,revision,weekKey,state,notifications,blockers,simulated,basis});
    if (request.method === 'POST')
      return reply({...snapshot(state,revision,Boolean(storedWeeks[weekKey])),
        priorOccupancyByWeek:snapshot(initial,revision,Boolean(storedWeeks[weekKey])).occupancyByWeek,notifications,blockers,proof,
        simulated,canSave:!simulated && !blockers.length});
    if (proof !== body.proof) return reply({code:'PLAN_PREVIEW_CHANGED',revision},409);
    if (simulated || blockers.length)
      return reply({code:'PLAN_NOT_SAVABLE',notifications,blockers},422);

    const changed = Object.entries(state.weeks).filter(([key,week]) => !same(storedWeeks[key],week));
    if (templatesRow && !changed.length && same(state.templates,initial.templates))
      return reply({...snapshot(state,revision,true),noChange:true,notifications});
    const nextRevision = revision + 1, mutation = crypto.randomUUID();
    const writes = [
      env.DB.prepare(`INSERT INTO usage_plan_templates_v1 (profile_id,revision,data_json,mutation_id,updated_at)
        SELECT ?1,?2,?3,?4,?5 WHERE EXISTS (SELECT 1 FROM profiles WHERE id=?1 AND account_id=?6 AND version IS ?7)
        AND (?8=0 OR EXISTS (SELECT 1 FROM usage_plan_templates_v1 WHERE profile_id=?1 AND revision=?8))
        ON CONFLICT(profile_id) DO UPDATE SET revision=excluded.revision,data_json=excluded.data_json,
          mutation_id=excluded.mutation_id,updated_at=excluded.updated_at WHERE usage_plan_templates_v1.revision=?8`)
        .bind(profileId,nextRevision,JSON.stringify(state.templates),mutation,now,accountId,profile.version ?? null,revision),
      ...changed.map(([key,week]) => env.DB.prepare(`INSERT INTO usage_plan_weeks_v1 (profile_id,week_start,revision,data_json,updated_at)
        SELECT ?1,?2,?3,?4,?5 WHERE EXISTS
          (SELECT 1 FROM usage_plan_templates_v1 WHERE profile_id=?1 AND revision=?3 AND mutation_id=?6)
        ON CONFLICT(profile_id,week_start) DO UPDATE SET revision=excluded.revision,data_json=excluded.data_json,updated_at=excluded.updated_at`)
        .bind(profileId,key,nextRevision,JSON.stringify(week),now,mutation)),
    ];
    const result = await env.DB.batch(writes);
    if (result[0].meta.changes !== 1) return reply({code:'PLAN_REVISION_CHANGED'},409);
    return reply({...snapshot(state,nextRevision,true),notifications});
  } catch (error) {
    if (error instanceof PlanError) return reply({code:error.code,...error.context},error.code === 'PLAN_INPUT_TOO_LARGE' ? 413 : 422);
    console.error('usage-plan preview unavailable', error instanceof Error ? error.name : 'error');
    return reply({code:'PLAN_PREVIEW_UNAVAILABLE'},503);
  }
}

type MaintenanceEnv = Env & UsagePlanTargetEnv & {
  USAGE_PLAN_PREVIEW_ENABLED?:string;
  USAGE_PLAN_EXECUTION_ENABLED?:string;
  USAGE_PLAN_MACHINE_EXECUTION_ENABLED?:string;
};

/** 仅补缺周。无模板的存量档案须先被选中执行，不能因可预览就落库。 */
export async function maintainUsagePlanPreview(env: MaintenanceEnv, now=Date.now()) {
  const preview=env.USAGE_PLAN_PREVIEW_ENABLED==='true';
  const execute=env.USAGE_PLAN_EXECUTION_ENABLED==='true'||env.USAGE_PLAN_MACHINE_EXECUTION_ENABLED==='true';
  if(!preview&&!execute) return 0;
  const previewIds=preview?usagePlanPreviewTargets(env):[];
  const executionIds=execute?usagePlanExecutionTargets(env):[];
  const time=clock(now), next=addDays(time.week,7);
  // 按档案分页，完整两周的档案不传回模板。未初始化时才读取旧配置。
  type Candidate={id:string;version:number|null;config:string|null;revision:number|null;data_json:string|null;
    has_current:number;has_next:number};
  let cursor='', count=0;
  const pageSize=16;
  while(true) {
    const {results}=await env.DB.prepare(`SELECT p.id,p.version,CASE WHEN t.profile_id IS NULL THEN p.config END AS config,
      t.revision,t.data_json,w.profile_id IS NOT NULL AS has_current,n.profile_id IS NOT NULL AS has_next
      FROM profiles p LEFT JOIN usage_plan_templates_v1 t ON t.profile_id=p.id
      LEFT JOIN usage_plan_weeks_v1 w ON w.profile_id=p.id AND w.week_start=?1
      LEFT JOIN usage_plan_weeks_v1 n ON n.profile_id=p.id AND n.week_start=?2
      WHERE p.id>?3 AND (w.profile_id IS NULL OR n.profile_id IS NULL)
        AND (t.profile_id IS NOT NULL OR ?4=1 OR p.id IN (SELECT value FROM json_each(?5)))
      ORDER BY p.id LIMIT ?6`).bind(time.week,next,cursor,executionIds==='*'?1:0,
        JSON.stringify(executionIds==='*'?[]:executionIds),pageSize).all<Candidate>();
    for(const row of results) {
      if(!usagePlanAllowed(previewIds,row.id,row.data_json)&&!usagePlanAllowed(executionIds,row.id,row.data_json)) continue;
      const fresh=row.revision===null;
      const revision=row.revision??1;
      const mutation=fresh?crypto.randomUUID():null;
      const writes:D1PreparedStatement[]=[];
      try {
        let templates;
        if(fresh) {
          const config=JSON.parse(row.config!);
          migrateLegacyTimeWindows(config);
          templates=initialTemplates(config,time.week);
          writes.push(env.DB.prepare(`INSERT INTO usage_plan_templates_v1(profile_id,revision,data_json,mutation_id,updated_at)
            SELECT id,1,?1,?2,?3 FROM profiles WHERE id=?4 AND version IS ?5
            ON CONFLICT(profile_id) DO NOTHING`).bind(JSON.stringify(templates),mutation,now,row.id,row.version));
        } else templates=JSON.parse(row.data_json!);
        for(const week of [time.week,next]) {
          if(week===time.week?row.has_current:row.has_next) continue;
          const plan=generatedWeek(templates,week);
          writes.push(env.DB.prepare(`INSERT INTO usage_plan_weeks_v1(profile_id,week_start,revision,data_json,updated_at)
            SELECT ?1,?2,?3,?4,?5 WHERE EXISTS (SELECT 1 FROM usage_plan_templates_v1
              WHERE profile_id=?1 AND revision=?3 AND (?6 IS NULL OR mutation_id=?6))
            ON CONFLICT(profile_id,week_start) DO NOTHING`)
            .bind(row.id,week,revision,JSON.stringify(plan),now,mutation));
        }
      } catch(error) {
        if(!(error instanceof SyntaxError || error instanceof PlanError || error instanceof TypeError)) throw error;
        console.warn('USAGE_PLAN_PREPARATION_INVALID_SOURCE');
        continue;
      }
      const saved=await env.DB.batch(writes);
      count+=saved.slice(fresh?1:0).reduce((sum,result)=>sum+result.meta.changes,0);
    }
    if(results.length<pageSize) return count;
    cursor=results[results.length-1].id;
  }
}
