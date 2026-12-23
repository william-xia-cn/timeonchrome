import { addDays, dateMs, amountSeconds } from './usagePlanCalendar.mjs';

const HASH = /^[a-f0-9]{64}$/;
const KEY = /^[a-zA-Z0-9:_-]{1,128}$/;
const CATEGORIES = ['study','composite','unclassified','rest','blocked','other'];
const BUCKETS = ['study','composite','unclassified','rest','other'];
export const WEB_PLAN_TOLERANCE_SECONDS=180;
const composite = kind => kind === 'composite' || kind === 'unclassified';
export const validSeconds = n => Number.isSafeInteger(n) && n >= 0;

export async function canonicalHash(value) {
  const json = JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key,item[key]])) : item);
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(json)))]
    .map(n => n.toString(16).padStart(2,'0')).join('');
}
const sourceKey = ({kind,source}) => kind + ':' + source;
const validSource = source => source && ['web','application'].includes(source.kind) &&
  KEY.test(source.source ?? '') && KEY.test(source.manifestId ?? '') && validSeconds(source.revision) && source.revision > 0 &&
  HASH.test(source.rawHash ?? '') && validSeconds(source.factCount) && HASH.test(source.projectionHash ?? '') &&
  validSeconds(source.evidenceCutoffMs);
const sourceIdentity = value => [value.kind,value.source,value.manifestId,value.revision,value.rawHash,
  value.factCount,value.projectionHash,value.evidenceCutoffMs];

export const unavailable = () => ({complete:false,days:{},fingerprint:null});
const invalidDay = code => ({status:'unconfirmed',code});

async function summarizeDay(day, scope, basis, now, published) {
  const complete=day?.coverageComplete===true;
  if (!day || (!complete&&!published) || !Array.isArray(day.expected) || !Array.isArray(day.manifests) ||
    day.expected.length > 128 || day.manifests.length > 256) return invalidDay('SOURCE_COVERAGE_UNKNOWN');
  const start = dateMs(day.date)-8*3600000, end = start+86400000;
  const expected = new Map();
  let applicationSources=0;
  for (const source of day.expected) {
    const key = sourceKey(source ?? {});
    if (!validSource(source) || expected.has(key) || source.evidenceCutoffMs < start ||
      source.evidenceCutoffMs > now) return invalidDay('SOURCE_SCOPE_MISMATCH');
    if(source.kind==='application' && ++applicationSources>1) return invalidDay('APPLICATION_UNION_AMBIGUOUS');
    expected.set(key,source);
  }
  const emptyKinds=day.emptyKinds??[];
  if(!Array.isArray(emptyKinds) || new Set(emptyKinds).size!==emptyKinds.length ||
    emptyKinds.some(kind=>!['web','application'].includes(kind))) return invalidDay('SOURCE_COVERAGE_UNKNOWN');
  for(const kind of ['web','application']) {
    const sources=[...expected.values()].some(source=>source.kind===kind);
    if((complete&&!sources&&!emptyKinds.includes(kind))||(sources&&emptyKinds.includes(kind))) return invalidDay('SOURCE_COVERAGE_UNKNOWN');
  }
  const seen = new Map();
  let actualCompositeSeconds=0, actualRestSeconds=0, legacyBorrowSeconds=0;
  let explicitCompositeSeconds=0, strictRestSeconds=0, toleranceSeconds=0;
  let strictCompositeSeconds=0, strictBorrowableSeconds=0, strictSources=0;
  for (const manifest of day.manifests) {
    const key = sourceKey(manifest ?? {});
    if (!validSource(manifest) || !expected.has(key) ||
      JSON.stringify(sourceIdentity(expected.get(key))) !== JSON.stringify(sourceIdentity(manifest)) ||
      manifest.accountId !== scope.accountId || manifest.profileId !== scope.profileId || manifest.date !== day.date ||
      manifest.effectiveRevision !== basis || manifest.published !== true || manifest.originalVerified !== true ||
      manifest.complete !== true || !Array.isArray(manifest.rows) ||
      (manifest.kind==='web' && manifest.rows.length !== manifest.factCount) ||
      (manifest.kind==='application' && manifest.nonSpecialUnion !== true) ||
      manifest.rows.length > 20000) return invalidDay('PUBLISHED_BASIS_MISMATCH');
    // 此哈希保护只读证据服务返回的投影。原发布原段的对账由服务证明。
    const rows = [...manifest.rows].sort((a,b) => String(a?.id).localeCompare(String(b?.id)));
    const excluded=manifest.excluded;
    if(excluded!==undefined&&(!published||manifest.kind!=='web'||!excluded||
      Object.keys(excluded).length!==2||typeof excluded.id!=='string'||!KEY.test(excluded.id)||
      !validSeconds(excluded.seconds)||excluded.seconds===0||excluded.seconds>WEB_PLAN_TOLERANCE_SECONDS))
      return invalidDay('FACT_SCOPE_MISMATCH');
    const projection = await canonicalHash({effectiveRevision:basis,rows,...(excluded?{excluded}:{})});
    if (manifest.projectionHash !== projection) return invalidDay('FACT_PROJECTION_MISMATCH');
    const duplicate=seen.has(key);
    seen.set(key,sourceIdentity(manifest));
    const ids = new Set();
    const sourceTolerance=excluded?.seconds??0;
    const compositeBefore=actualCompositeSeconds, explicitBefore=explicitCompositeSeconds;
    let sourceRest=0;
    for (const row of rows) {
      const unknown=published&&manifest.kind==='web'&&row?.originalCategory===null&&
        validSeconds(row.seconds)&&row.seconds>0&&
        ['study','rest','composite','other'].includes(row.quotaBucket);
      if (!row || !KEY.test(row.id ?? '') || row.id===excluded?.id || ids.has(row.id) || !validSeconds(row.seconds) || row.seconds > 86400*(manifest.kind==='application'?128:1) ||
        !validSeconds(row.endMs) || row.endMs < start || row.endMs > Math.min(end,manifest.evidenceCutoffMs) ||
        (!CATEGORIES.includes(row.category)&&!(unknown&&row.category===null)) ||
        (!CATEGORIES.includes(row.originalCategory)&&!unknown) ||
        !BUCKETS.includes(row.quotaBucket) || typeof row.duplicateWeb !== 'boolean' ||
        row.duplicateWeb && (manifest.kind !== 'application' || manifest.webOverlapVerified !== true))
        return invalidDay('FACT_SCOPE_MISMATCH');
      ids.add(row.id);
      if (duplicate || row.duplicateWeb) continue;
      if(unknown&&row.category===null){
        if(row.quotaBucket==='rest')sourceRest+=row.seconds;
        if(row.quotaBucket==='composite'){
          explicitCompositeSeconds+=row.seconds;
          actualCompositeSeconds+=row.seconds;
        }
      }else if (composite(row.category)) {
        actualCompositeSeconds += row.seconds;
        if (manifest.kind === 'web' && row.quotaBucket === 'rest' && composite(row.originalCategory))
          legacyBorrowSeconds += row.seconds;
      } else if (row.category === 'rest' || row.category === 'blocked') sourceRest+=row.seconds;
    }
    if(!duplicate){
      actualRestSeconds+=sourceRest;
      toleranceSeconds+=sourceTolerance;
      if(!sourceTolerance){
        const sourceComposite=actualCompositeSeconds-compositeBefore;
        strictSources++;
        strictRestSeconds+=sourceRest;
        strictCompositeSeconds+=sourceComposite;
        strictBorrowableSeconds+=sourceComposite-(explicitCompositeSeconds-explicitBefore);
      }
    }
  }
  if (seen.size !== expected.size) return invalidDay('SOURCE_MISSING');
  const sourceBasis=await canonicalHash({basis,sources:[...seen].sort(([a],[b])=>a.localeCompare(b))});
  const reading=complete?{status:'confirmed',actualCompositeSeconds,actualRestSeconds,legacyBorrowSeconds,
    ...(explicitCompositeSeconds?{explicitCompositeSeconds}:{}),basis:sourceBasis}:
    {...invalidDay('SOURCE_COVERAGE_UNKNOWN'),observedRestSeconds:actualRestSeconds,basis:sourceBasis};
  return {reading,toleranceSeconds,strictRestSeconds,
    partial:seen.size?{actualRestSeconds,actualCompositeSeconds,
      borrowableSeconds:actualCompositeSeconds-explicitCompositeSeconds}:null,
    strictPartial:strictSources?{actualRestSeconds:strictRestSeconds,actualCompositeSeconds:strictCompositeSeconds,
      borrowableSeconds:strictBorrowableSeconds}:null};
}

/** 内部服务固定到当前档案授权。缺证时已核验的休息秒数只作为下界。 */
export async function normalizeUsageEvidence(input, scope, now, published=false, includeBudgetProof=false) {
  const {accountId,profileId,weekStart,through}=scope;
  if (!input || input.accountId !== accountId || input.profileId !== profileId ||
    input.weekStart !== weekStart || input.through !== through ||
    !KEY.test(input.effectiveRevision ?? '') || !Array.isArray(input.days) || input.days.length > 7) return unavailable();
  const days = new Map();
  const results = {}, partialDays={}, tolerances=[];
  let usedTolerance=0;
  for (const day of input.days) {
    if (typeof day?.date !== 'string' || day.date < weekStart || day.date > through || days.has(day.date))
      return unavailable();
    days.set(day.date,day);
  }
  for (let i=0;i<7;i++) {
    const date=addDays(weekStart,i);
    if (date > through) break;
    const day=days.get(date);
    const summary=await summarizeDay(day,scope,input.effectiveRevision,now,published);
    results[date]=summary.reading??summary;
    let proofSummary=summary;
    const app=day?.partialApplication;
    if(includeBudgetProof&&published&&app!=null&&summary.reading?.status==='unconfirmed'){
      proofSummary=app.kind==='application'
        ? await summarizeDay({...day,expected:[...day.expected,app],manifests:[...day.manifests,app]},
          scope,input.effectiveRevision,now,published)
        : invalidDay('SOURCE_SCOPE_MISMATCH');
    }
    if(includeBudgetProof) partialDays[date]=proofSummary.partial??null;
    if(summary.toleranceSeconds){
      tolerances.push({date,summary,proofSummary});
      usedTolerance+=summary.toleranceSeconds;
    }
  }
  if(usedTolerance>WEB_PLAN_TOLERANCE_SECONDS){
    for(const {date,summary,proofSummary} of tolerances){
      results[date]={...invalidDay('WEB_PLAN_TOLERANCE_EXCEEDED'),
        observedRestSeconds:summary.strictRestSeconds,basis:summary.reading.basis};
      if(includeBudgetProof) partialDays[date]=proofSummary.strictPartial??null;
    }
  }
  if (Object.keys(results).length < days.size) return unavailable();
  return {complete:Object.values(results).every(row=>row.status==='confirmed'),days:results,
    ...(includeBudgetProof?{partialDays}:{}),
    ...(usedTolerance?{webToleranceSeconds:usedTolerance}:{}),
    fingerprint:await canonicalHash({weekStart,through,effectiveRevision:input.effectiveRevision,days:results})};
}

export function occupancy(day, usage) {
  if (usage?.status !== 'confirmed') return null;
  const borrowable=usage.actualCompositeSeconds-(usage.explicitCompositeSeconds??0);
  const borrowedSeconds=Math.max(0,borrowable-amountSeconds(day.budgets.composite.standard));
  const restSeconds=usage.actualRestSeconds+borrowedSeconds;
  return {actualCompositeSeconds:usage.actualCompositeSeconds,actualRestSeconds:usage.actualRestSeconds,
    legacyBorrowSeconds:usage.legacyBorrowSeconds,borrowedSeconds,restSeconds,
    dailyRemainingSeconds:day.budgets.rest.standard===null
      ? null : Math.max(0,amountSeconds(day.budgets.rest.standard)-restSeconds)};
}

function verifiedBudgetConsumption(day,evidence) {
  const confirmed=occupancy(day,evidence?.days?.[day.date]);
  if(confirmed) return {restSeconds:confirmed.restSeconds,compositeSeconds:confirmed.actualCompositeSeconds};
  const partial=evidence?.partialDays?.[day.date];
  if(!partial) return null;
  return {
    restSeconds:partial.actualRestSeconds+Math.max(0,partial.borrowableSeconds-amountSeconds(day.budgets.composite.standard)),
    compositeSeconds:partial.actualCompositeSeconds,
  };
}

export async function projectBudgetProof(week, evidence, plan) {
  const date=plan.balance.date;
  let dayRestFloorSeconds=null, weekRestFloorSeconds=null, compositeFloorSeconds=null;
  for (const day of week.days) {
    if(day.date>date) break;
    const verified=verifiedBudgetConsumption(day,evidence);
    if(!verified) continue;
    weekRestFloorSeconds=(weekRestFloorSeconds??0)+verified.restSeconds;
    if(day.date===date){
      dayRestFloorSeconds=verified.restSeconds;
      compositeFloorSeconds=verified.compositeSeconds;
    }
  }
  const proof={planDigest:plan.digest,date,dayRestFloorSeconds,weekRestFloorSeconds,compositeFloorSeconds};
  return {...proof,digest:await canonicalHash(proof)};
}

export function budgetDisplayBounds(week,evidence,today) {
  const days={};
  let weekUsedSecondsLowerBound=null;
  const remainingUpperBound=(cap,used)=>cap===null||used===null?null:Math.max(0,amountSeconds(cap)-used);
  for(const day of week.days){
    if(day.date>today) break;
    const usedSecondsLowerBound=verifiedBudgetConsumption(day,evidence)?.restSeconds??null;
    days[day.date]={usedSecondsLowerBound,
      remainingSecondsUpperBound:remainingUpperBound(day.budgets.rest.standard,usedSecondsLowerBound)};
    if(usedSecondsLowerBound!==null) weekUsedSecondsLowerBound=(weekUsedSecondsLowerBound??0)+usedSecondsLowerBound;
  }
  const weekRemainingSecondsUpperBound=remainingUpperBound(week.weekRest,weekUsedSecondsLowerBound);
  const todayUpperBound=days[today]?.remainingSecondsUpperBound??null;
  const todayUnlimited=week.days.find(day=>day.date===today)?.budgets.rest.standard===null;
  const combined=Math.min(todayUpperBound??Infinity,weekRemainingSecondsUpperBound??Infinity);
  return {days,weekUsedSecondsLowerBound,weekRemainingSecondsUpperBound,
    todayAvailableSecondsUpperBound:days[today]&&Number.isFinite(combined)&&
      (todayUpperBound!==null||todayUnlimited||combined===0)?combined:null};
}

export function budgetOverview(week, evidence, today, readOnlyExhaustion=false) {
  const days={};
  let used=0,observed=0;
  let complete=true;
  for (const day of week.days) {
    if(day.date>today) {days[day.date]={status:'future'};continue;}
    const effective=occupancy(day,evidence?.days?.[day.date]);
    const source=evidence?.days?.[day.date];
    if(!effective) {
      days[day.date]={status:'unconfirmed',code:source?.code ?? 'SOURCE_COVERAGE_UNKNOWN'};
      if(validSeconds(source?.observedRestSeconds))observed+=source.observedRestSeconds;
      complete=false;
    } else {
      days[day.date]={status:'confirmed',...effective};
      used+=effective.restSeconds;
    }
  }
  if(today<week.weekStart) return {status:'future',days,weekUsedSeconds:null,weekRemainingSeconds:null,weekUnlimited:week.weekRest===null,todayAvailableSeconds:null};
  const cap=amountSeconds(week.weekRest);
  const exhausted=readOnlyExhaustion&&!complete&&Number.isFinite(cap)&&used+observed>=cap;
  const remaining=complete?Math.max(0,cap-used):exhausted?0:null;
  const active=days[today];
  const dailyRest=active?.status==='confirmed' ? active.dailyRemainingSeconds ?? Infinity : null;
  const effective=dailyRest!==null&&remaining!==null ? Math.min(dailyRest,remaining) : null;
  return {status:complete?'confirmed':'unconfirmed',days,weekUsedSeconds:complete?used:null,
    weekRemainingSeconds:Number.isFinite(remaining)?remaining:null,weekUnlimited:week.weekRest===null,
    todayAvailableSeconds:Number.isFinite(effective)?effective:null};
}
