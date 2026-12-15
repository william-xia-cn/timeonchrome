'use strict';
const assert=require('node:assert/strict'),test=require('node:test'),fs=require('node:fs');
const view=require('../../pages/computer-usage-view');
const samples=require('../fixtures/usage-view-samples');
const clone=value=>JSON.parse(JSON.stringify(value));
test('same batch binds application seconds, cutoff and version; refresh can decrease corrected usage',async()=>{
  let now=0;
  const session=view.createUsageReadSession({now:()=>now}),scope={childId:'isolated-child',from:'2026-10-21',to:'2026-10-21'};
  let reads=0,seconds=10423,cutoff=1792524655722;
  const loader=async()=>{reads++;const applicationSnapshot={...scope,childId:scope.childId,fromDate:scope.from,toDate:scope.to,
    model:'program-instance-v1',complete:true,durationUnit:'seconds',revision:'rev-'+seconds,totalDuration:seconds,statistics:{settledThroughByDate:[{date:scope.from,settledThroughMs:cutoff}]}};
    return {fromDate:scope.from,toDate:scope.to,complete:true,sourceVersions:{application:applicationSnapshot.revision},applicationSnapshot,totals:{application:seconds}};};
  const computer=await session.read(scope,loader),application=await session.read(scope,loader,{application:true});
  assert.equal(reads,1);assert.equal(computer.value.totals.application,application.value.totalDuration);
  assert.equal(application.value.statistics.settledThroughByDate[0].settledThroughMs,1792524655722);
  seconds=10913;cutoff=1792525145724;
  now=60000;
  const standalone=async()=>(await loader()).applicationSnapshot;
  const previews=[];
  const next=await session.read(scope,standalone,{application:true,preview:entry=>previews.push(entry.value.totalDuration)});
  assert.deepEqual(previews,[10423]);
  assert.equal(next.value.totalDuration-application.value.totalDuration,490);
  assert.equal((await session.read(scope,loader)).value.totals.application,10913);
  seconds=10000;assert.equal((await session.read(scope,standalone,{refresh:true,application:true})).value.totalDuration,10000);
  session.clear();
  await assert.rejects(session.read(scope,async()=>({...computer.value,applicationSnapshot:{...application.value,childId:'other'}})),/VERSION_MISMATCH/);
  assert.equal((await session.read(scope,loader)).value.totals.application,10000,'invalid response did not poison cache');
});
test('computer display combines explicit web buckets and non-special application buckets without source mutation',()=>{
  const buckets=require('../../app-runtime-management/console/web-usage-buckets');
  const web=buckets.rowsResult([{quotaBucket:'other',duration:3},{quotaBucket:'pending_composite',duration:2}]);
  const app=buckets.application(clone(samples.application));
  assert.deepEqual(buckets.combine(web,app),{values:{study:1200,composite:902,rest:900,other:603},complete:true});
  assert.equal(buckets.combine(null,app).complete,false);
  assert.equal(buckets.rowsResult([{quotaBucket:'unknown',duration:9}]).values,null);
});
function host(){
  const events={},list={innerHTML:''},nodes=new Map([['[data-application-list]',list]]);
  return {innerHTML:'',classList:{add(){}},events,list,
    addEventListener(name,handler){events[name]=handler;},
    querySelector(selector){if(!nodes.has(selector))nodes.set(selector,{innerHTML:'',value:'',insertAdjacentHTML(){}});return nodes.get(selector);}};
}
test('four buckets use non-special input only; other retained, unclassified not a fifth bucket',()=>{
  const sample=clone(samples.application),before=JSON.stringify(sample);
  assert.deepEqual(view.applicationBuckets(sample),{values:{study:1200,composite:900,rest:900,other:600},complete:true});
  const html=view.independentSummary(sample);
  assert.equal((html.match(/data-display-bucket=/g)||[]).length,4);
  assert.match(html,/应用使用时间/);assert.match(html,/1小时 30分 0秒/);
  assert.match(html,/特殊应用：30分 0秒/);
  assert.equal(JSON.stringify(sample),before,'no source mutation, total or quota recomputation');
  sample.applicationUsage.nonSpecialCategories.unknown=55;
  assert.equal(view.applicationBuckets(sample).complete,false);
  delete sample.applicationUsage;assert.equal(view.applicationBuckets(sample).values,null);
  assert.match(view.independentSummary(sample),/桶用量暂不可用/);
});
test('zero and unavailable differ; invalid and overflowing seconds never become zero',()=>{
  const sample=clone(samples.application);
  sample.applicationUsage.nonSpecialCategories={};
  assert.deepEqual(view.applicationBuckets(sample).values,{study:0,composite:0,rest:0,other:0});
  sample.applicationUsage.nonSpecialCategories={study:null};
  assert.equal(view.applicationBuckets(sample).values,null);
  sample.applicationUsage.nonSpecialCategories={composite:Number.MAX_SAFE_INTEGER,unclassified:1};
  assert.equal(view.applicationBuckets(sample).values,null);
});
test('hour bars preserve positions, known zeros and missing hours; week uses daily values',()=>{
  const sample=clone(samples.application);sample.buckets[3].duration=null;
  const html=view.timeDistribution(sample);
  assert.equal((html.match(/class="usage-time-column"/g)||[]).length,24);
  assert.equal((html.match(/usage-bar-track is-missing/g)||[]).length,1);
  assert.match(html,/03.*统计缺失/);assert.match(html,/00.*0分 0秒/);
  assert.match(view.timeDistribution({...sample,toDate:'2026-10-27',buckets:[sample.buckets[0]]}),/每日使用/);
  assert.match(html,/总用量（不分桶）/);
  assert.match(view.usageStyle(),/\.usage-bar-fill\{[^}]*background:#64748b/);
  assert.doesNotMatch(view.usageStyle(),/background:#00998e/);
  const changed=clone(sample);
  changed.applicationUsage.nonSpecialCategories={other:3600};
  assert.equal(view.timeDistribution(changed),html,'daily classification cannot recolor hourly totals');
});
test('same-name objects retained, duration descending, stable keys and search without mutation',()=>{
  const sample=clone(samples.application),before=JSON.stringify(sample);
  assert.deepEqual(view.applicationRows(sample).map(row=>row.item.subjectKey),
    ['fixture:browser','fixture:machine-a:editor','fixture:machine-b:editor','fixture:long']);
  assert.equal(view.applicationRows(sample,'编辑器').length,2);
  assert.equal(view.applicationRows(sample,'不存在').length,0);
  assert.equal(JSON.stringify(sample),before);
});
test('computer retains totals and source detail, never treats categories as four buckets or fabricates hours',()=>{
  const sample=clone(samples.computer),before=JSON.stringify(sample),html=view.summary(sample);
  assert.match(html,/1小时 10分 0秒/);assert.match(html,/分类归集（不是时间桶）/);
  assert.match(html,/桶用量暂不可用/);assert.doesNotMatch(html,/usage-time-column" title=/);
  assert.match(html,/data-computer-detail="products"/);assert.match(html,/data-computer-detail="timeline"/);
  const headings=['电脑使用时间','时间桶用量','来源明细','分类归集（不是时间桶）','来源状态与诊断详情'];
  const positions=headings.map(text=>html.indexOf(text));
  assert.ok(positions.every((pos,index)=>pos>=0&&(index===0||pos>positions[index-1])));
  assert.equal((html.match(/<section class="usage-analysis-card">/g)||[]).length,2);
  assert.match(html,/<div class="usage-card-head">/);
  assert.match(html,/<div class="usage-date-nav computer-toolbar">/);
  assert.match(html,/<div class="usage-bucket-summary">/,'four buckets inside overview, not a third card');
  assert.match(html,/<details class="usage-secondary-details"><summary>分类归集/);
  assert.doesNotMatch(html,/<article class="computer-metric">/);
  assert.match(html,/网页主用量<\/td><td>10分 0秒/);
  assert.match(html,/应用主用量<\/td><td>1小时 30分 0秒/);
  assert.match(html,/特殊应用 容器扣除<\/td><td>30分 0秒/);
  assert.equal(JSON.stringify(sample),before);
});
test('application uses web overview and table hierarchy while preserving identities and source values',()=>{
  const sample=clone(samples.application),before=JSON.stringify(sample);
  const html=view.independentSummary(sample);
  assert.equal((html.match(/<section class="usage-analysis-card">/g)||[]).length,2);
  assert.match(html,/<div class="usage-date-nav computer-toolbar">/);
  const grid=html.indexOf('class="app-usage-grid"');
  assert.ok(grid>html.indexOf('class="app-usage-week"')&&grid<html.indexOf('<div class="usage-bucket-summary">'));
  assert.match(html,/\.computer-view \.usage-distribution\{min-width:0\}/);
  assert.deepEqual([...html.matchAll(/<th scope="col">([^<]+)<\/th>/g)].map(match=>match[1]),
    ['管理对象','分类','今日时间','本周时间','单应用日限额','用量说明']);
  assert.match(html,/data-application-detail/);
  assert.match(html,/data-application-select="fixture:machine-a:editor"/);
  assert.match(html,/fixture:machine-a:editor/);
  assert.match(html,/fixture:machine-b:editor/);
  assert.match(html,/data-application-search/);
  assert.match(html,/data-independent-retry/);
  assert.equal(JSON.stringify(sample),before);
});
test('application retains same-scope success on failure, clears on range and authorization changes',async()=>{
  let scope='child|day|device-a',failure=false;
  const target=host(),reader=view.createIndependent(target,async()=>{if(failure)throw {status:503};return samples.application;},null,()=>scope);
  await reader.load();failure=true;await reader.load(true);assert.match(target.innerHTML,/上次有效统计/);
  scope='child|day|device-b';await reader.load();assert.doesNotMatch(target.innerHTML,/编辑器|上次有效统计/);
});
test('late application responses, including failure, cannot replace a new scope; input filters current snapshot',async()=>{
  let scope='a',resolve,reject;
  const target=host();
  let read=()=>new Promise((yes,no)=>{resolve=yes;reject=no;});
  const reader=view.createIndependent(target,()=>read(),null,()=>scope);
  const old=reader.load();scope='b';read=async()=>({...samples.application,applications:[]});
  await reader.load();resolve(samples.application);await old;assert.doesNotMatch(target.innerHTML,/管理对象：fixture/);
  read=()=>new Promise((yes,no)=>{reject=no;});const failing=reader.load();
  scope='c';read=async()=>samples.application;await reader.load();reject({status:401});await failing;
  assert.match(target.innerHTML,/编辑器/);
  target.events.input({target:{matches:()=>true,value:'编辑器'}});
  assert.match(target.list.innerHTML,/machine-a:editor/);assert.doesNotMatch(target.list.innerHTML,/fixture:browser/);
  reader.invalidate();assert.equal(target.innerHTML,'');
});
test('both distributed views are the same implementation except the local require path',()=>{
  const main=fs.readFileSync('pages/computer-usage-view.js','utf8');
  const runtime=fs.readFileSync('app-runtime-management/console/computer-usage-view.js','utf8');
  assert.equal(runtime,main.replace("require('../app-runtime-management/console/web-usage-buckets.js')","require('./web-usage-buckets.js')"));
});
test('page refresh preserves the active reader, while inactive readers are invalidated',()=>{
  const main=fs.readFileSync('pages/index.html','utf8');
  assert.match(main,/if\(!computer\)cloudComputerReader\.invalidate\(\)/);
  assert.match(main,/if\(!application\)cloudApplicationReader\.invalidate\(\)/);
  const runtime=fs.readFileSync('app-runtime-management/console/app-runtime.js','utf8');
  assert.match(runtime,/if\(state\.usageKind!=='computer'\)computerReader\.invalidate\(\)/);
  assert.match(runtime,/onDetail:index=>openUsageDetail\('app',String\(index\)\)/);
  assert.match(runtime,/ComputerUsageView\.createApplicationPresentation/);
  const html=fs.readFileSync('app-runtime-management/console/index.html','utf8');
  assert.match(html,/data-independent-app-usage class="computer-view"/);
  assert.match(html,/id="app-ranking"/);
  assert.doesNotMatch(html,/<div class="summary-grid">/);
});
