import assert from 'node:assert/strict';
import { canonicalHash, normalizeUsageEvidence, projectBudgetProof } from '../../workers/src/services/usagePlanEvidence.mjs';

const first='2026-12-21', today='2026-12-22';
const now=Date.parse(today+'T13:00:00+08:00');
const scope={accountId:'parent',profileId:'child',weekStart:first,through:today};
const effectiveRevision='published:fixture';
const plan={digest:'d'.repeat(64),balance:{date:today}};
const dayPlan=(date,composite=60)=>({date,budgets:{composite:{standard:composite},rest:{standard:30}}});
const week={weekStart:first,weekRest:900,days:[dayPlan(first),dayPlan(today)]};
const row=(id,seconds,category,quotaBucket=category,originalCategory=category)=>
  ({id,seconds,category,quotaBucket,originalCategory,duplicateWeb:false});

async function manifest(date,source,input,{kind='web',excluded,webOverlapVerified=false}={}){
  const evidenceCutoffMs=Date.parse(date+'T12:00:00+08:00');
  const rows=input.map(fields=>({...fields,endMs:evidenceCutoffMs})).sort((a,b)=>a.id.localeCompare(b.id));
  return {kind,source,manifestId:'manifest:'+source,revision:1,rawHash:'f'.repeat(64),factCount:rows.length,
    profileId:scope.profileId,accountId:scope.accountId,date,published:true,originalVerified:true,complete:true,
    nonSpecialUnion:kind==='application',webOverlapVerified,effectiveRevision,evidenceCutoffMs,rows,
    ...(excluded?{excluded}:{}),
    projectionHash:await canonicalHash({effectiveRevision,rows,...(excluded?{excluded}:{})})};
}
const sourceDay=(date,manifests,options={})=>({date,coverageComplete:false,expected:[...new Set(manifests)],
  manifests,...options});
const normal=(days,includeBudgetProof=true)=>normalizeUsageEvidence({...scope,effectiveRevision,days},scope,now,true,includeBudgetProof);
const project=async (days,currentWeek=week)=>{
  const evidence=await normal(days);
  const legacy=await normal(days,false);
  assert.equal(evidence.fingerprint,legacy.fingerprint);
  assert.deepEqual(evidence.days,legacy.days);
  const {digest,...proof}=await projectBudgetProof(currentWeek,evidence,plan);
  assert.equal(digest,await canonicalHash(proof));
  assert.equal(proof.planDigest,plan.digest);
  assert.equal(proof.date,today);
  return [proof.dayRestFloorSeconds,proof.weekRestFloorSeconds,proof.compositeFloorSeconds];
};

const web=await manifest(today,'device',[row('c',7955,'composite'),row('r',1531,'rest')]);
const app=await manifest(today,'application-all',[row('a',6,'composite')],{kind:'application'});
assert.deepEqual(await project([sourceDay(today,[web,web])]),[5886,5886,7955]);
assert.deepEqual(await project([sourceDay(today,[web],{partialApplication:app})]),[5892,5892,7961]);
assert.deepEqual(await project([sourceDay(today,[web,app],{coverageComplete:true})]),[5892,5892,7961]);
const corrected=await manifest(today,'device',[row('c',1112,'composite'),row('r',1531,'rest'),
  row('corrected',6843,'rest','rest','composite')]);
assert.deepEqual(await project([sourceDay(today,[corrected],{partialApplication:app})]),[8374,8374,1118]);

const combined=await manifest(today,'explicit',[row('bucket',7200,null,'composite'),row('rest',122,'rest')]);
const prior=await manifest(first,'previous',[row('c',1800,'composite'),row('r',40,'rest')]);
assert.deepEqual(await project([sourceDay(first,[prior]),sourceDay(today,[combined])]),[122,162,7200]);
const priorHeavy=await manifest(first,'previous',[row('c',53999,'rest')]);
assert.deepEqual(await project([sourceDay(first,[priorHeavy]),sourceDay(today,[])]),[null,53999,null]);
assert.deepEqual(await project([sourceDay(first,[priorHeavy]),sourceDay(today,[combined])]),[122,54121,7200]);
const priorAtLimit=await manifest(first,'previous',[row('c',54000,'rest')]);
assert.deepEqual(await project([sourceDay(first,[priorAtLimit]),sourceDay(today,[])]),[null,54000,null]);
assert.deepEqual(await project([sourceDay(first,[]),sourceDay(today,[])]),[null,null,null]);
assert.deepEqual(await project([sourceDay(today,[],{coverageComplete:true,emptyKinds:['web','application']})]),[0,0,0]);
for(const seconds of [1799,1800,1801]){
  const nearLimit=await manifest(today,'device',[row('c',3600,'composite'),row('r',seconds,'rest')]);
  assert.deepEqual(await project([sourceDay(today,[nearLimit])]),[seconds,seconds,3600]);
}

const dedupedApp=await manifest(today,'application-all',[{...row('dupe',6,'composite'),duplicateWeb:true}],
  {kind:'application',webOverlapVerified:true});
assert.deepEqual(await project([sourceDay(today,[web],{partialApplication:dedupedApp})]),[5886,5886,7955]);
assert.deepEqual(await project([sourceDay(today,[web],{partialApplication:{...app,accountId:'elsewhere'}})]),
  [null,null,null]);
assert.deepEqual(await project([sourceDay(today,[web],{partialApplication:combined})]),[null,null,null]);
assert.deepEqual(await project([sourceDay(today,[web,app],{partialApplication:app})]),[null,null,null]);
const conflicts=sourceDay(today,[web]);
conflicts.manifests=[{...web,projectionHash:'a'.repeat(64)}];
assert.deepEqual(await project([conflicts]),[null,null,null]);

const tolerance=await manifest(today,'tolerated',[row('composite',7200,'composite')],
  {excluded:{id:'excluded',seconds:180}});
assert.deepEqual(await project([sourceDay(today,[combined,tolerance])]),[3722,3722,14400]);
const moreTolerance=await manifest(first,'previous',[row('r',400,'rest')],{excluded:{id:'excluded',seconds:1}});
assert.deepEqual(await project([sourceDay(first,[moreTolerance]),sourceDay(today,[combined,tolerance])]),[122,122,7200]);
assert.deepEqual(await project([sourceDay(first,[moreTolerance]),sourceDay(today,[tolerance],{partialApplication:app})]),[0,0,6]);
assert.deepEqual(await project([sourceDay(today,[web])],{...week,days:[dayPlan(first),dayPlan(today,0)]}),[9486,9486,7955]);
assert.deepEqual(await project([sourceDay(today,[web])],{...week,days:[dayPlan(first),dayPlan(today,null)]}),[1531,1531,7955]);

console.log('usage-plan budget proof PASS · 现场数字、修正、周逐日、源去重、容差、缺证、旧指纹');
