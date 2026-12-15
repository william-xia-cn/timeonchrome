'use strict';
const assert=require('node:assert/strict'),test=require('node:test'),fs=require('node:fs'),vm=require('node:vm');
const View=require('../../pages/computer-usage-view');
const Time=require('../../app-runtime-management/console/app-runtime-time');
const samples=require('../fixtures/usage-view-samples');
const root=require('node:path').resolve(__dirname,'../..');
const main=fs.readFileSync(root+'/pages/index.html','utf8');
const runtime=fs.readFileSync(root+'/app-runtime-management/console/app-runtime.js','utf8');
const date='2026-10-21',start=Date.parse(date+'T00:00:00+08:00');
function pending(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return{promise,resolve,reject};}
function bundle(childId='child-a',from=date,to=date,total=10423){
  const app=structuredClone(samples.application);
  Object.assign(app,{childId,fromDate:from,toDate:to,totalDuration:total,availableTotalDuration:total,revision:'application-'+total});
  app.statistics={settledThroughByDate:[{date:from,settledThroughMs:start+total*1000}]};
  app.days=[{date:from,complete:true,settledThroughMs:start+total*1000}];
  return {...structuredClone(samples.computer),fromDate:from,toDate:to,applicationSnapshot:app,
    sourceVersions:{application:app.revision},totals:{application:total},complete:true};
}
function mainFixture(){
  const requests=[],context={ComputerUsageView:View,URLSearchParams,Date,Error,accountSessionGeneration:1,currentProfileId:'child-a',
    selectedRange:{from:date,to:date},cloudUsageRange(){return context.selectedRange;},
    api(url){const p=pending();requests.push({url,...p});return p.promise;}};
  vm.createContext(context);
  vm.runInContext(main.slice(main.indexOf('function normalizeCloudTargetRows('),main.indexOf('function normalizeCloudDomainRows('))+
    main.slice(main.indexOf('function normalizedWebDisplay('),main.indexOf('async function fetchCloudMediaRows('))+
    main.slice(main.indexOf('const cloudUsageSession='),main.indexOf('const cloudComputerReader=')),context);
  return{context,requests,read:options=>context.readCloudUsageBatch(options)};
}
function runtimeFixture(){
  const requests=[],paints=[],filters={'#machine-filter':'','#user-filter':'','#platform-filter':''};
  const context={ComputerUsageView:View,URLSearchParams,Date,Error,
    state:{usageKind:'application',childId:'child-a'},selectedRange:{from:start,to:start+86400000},
    range(){return context.selectedRange;},embedded:true,assertLive(){},live:()=>true,
    config:{request(url){
      if(url.includes('app-policy'))return Promise.resolve({version:1,nativeApplications:[]});
      if(url.includes('program-instance-usage')){
        const params=new URLSearchParams(url.split('?')[1]);
        if(Number(params.get('toMs'))-Number(params.get('fromMs'))>86400000)
          return Promise.resolve(bundle(params.get('childId'),'2026-10-19','2026-10-25').applicationSnapshot);
      }
      const p=pending();requests.push({url,...p});return p.promise;}},
    usageRequestVersion:0,mock:false,computerReader:{invalidate(){},async load(){}},independentReader:{invalidate(){},async load(){}},
    $:selector=>({value:filters[selector]||''}),renderUsage:()=>paints.push(context.state.usage),
    AppRuntimeTime:Time,AppRuntimeNetwork:{friendlyError:error=>error},showError(){throw Error('stale auth must not redirect');}};
  vm.createContext(context);
  vm.runInContext(runtime.slice(runtime.indexOf('  const applicationReadCache='),runtime.indexOf('  const computerReader='))+
    runtime.slice(runtime.indexOf('  async function runtime('),runtime.indexOf('\n',runtime.indexOf('  async function runtime(')))+
    runtime.slice(runtime.indexOf('  async function loadUsage('),runtime.indexOf('  function renderAll()')),context);
  return{context,requests,filters,paints,read:options=>context.readUsageBatch(options),load:options=>context.loadUsage(options)};
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
for(const [name,fixture]of [['main',mainFixture],['Runtime',runtimeFixture]]){
  test(name+': actual controller shares totals/cutoff, refreshes once and rejects changed scope',async()=>{
    const f=fixture(),a=f.read(),b=f.read();await tick();assert.equal(f.requests.length,1);
    f.requests[0].resolve(bundle());const [computer]=await Promise.all([a,b]);
    const app=await f.read({application:true});assert.equal(f.requests.length,1);
    assert.equal(app.value.totalDuration,computer.value.totals.application);
    assert.equal(JSON.stringify(app.value.statistics),JSON.stringify(computer.value.applicationSnapshot.statistics));
    const refresh=f.read({refresh:true});await tick();f.requests[1].resolve(bundle('child-a',date,date,10913));await refresh;
    assert.equal((await f.read({application:true})).value.totalDuration,10913);assert.equal(f.requests.length,2);
    const old=f.read({refresh:true});await tick();
    if(name==='main')f.context.currentProfileId='child-b';else f.context.state.childId='child-b';
    f.requests[2].resolve(bundle());await assert.rejects(old,error=>name==='main'?error.message==='SELECTION_CHANGED':error.code==='COMPONENT_CONTEXT_CHANGED');
    const next=f.read();await tick();assert.match(f.requests[3].url,/child-b/);f.requests[3].resolve(bundle('child-b'));await next;
    assert(f.requests.every(r=>r.url.includes('durationUnit=seconds')));
  });
}
test('Runtime loadUsage keeps filters independent, rejects late scope results, retains same-range failure and corrections',async()=>{
  const f=runtimeFixture(),initial=f.load();await tick();
  assert.match(f.requests[0].url,/program-instance-usage/);
  f.requests[0].resolve(bundle().applicationSnapshot);await initial;
  assert.equal(f.context.state.usage.totalDurationSeconds,10423);
  f.filters['#machine-filter']='machine-one';const filtered=f.load();await tick();
  assert.equal(f.context.state.usage,null);assert.match(f.requests[1].url,/program-instance-usage.*machineId=machine-one/);
  f.requests[1].resolve(bundle('child-a',date,date,123).applicationSnapshot);await filtered;
  assert.equal(f.context.state.usage.totalDurationSeconds,123);
  f.filters['#machine-filter']='';const warm=f.load();await tick();
  assert.equal(f.context.state.usage.totalDurationSeconds,10423);
  assert.equal(f.context.state.usageReadInfo.cached,true);
  f.requests[2].resolve(bundle().applicationSnapshot);await warm;
  const failure=f.load({refresh:true});await tick();f.requests[3].reject(Error('offline'));await failure;
  assert.equal(f.context.state.usage.totalDurationSeconds,10423);assert.match(f.context.state.usageError,/offline/);
  const late=f.load({refresh:true});await tick();f.context.state.childId='child-b';const newChild=f.load();await tick();
  f.requests[5].resolve(bundle('child-b',date,date,88).applicationSnapshot);await newChild;
  f.requests[4].resolve(bundle('child-a',date,date,999).applicationSnapshot);await late;
  assert.equal(f.context.state.usage.totalDurationSeconds,88);assert(!f.paints.some(p=>p?.totalDurationSeconds===999));
  f.context.selectedRange={from:start-86400000,to:start};const previous=f.load();await tick();assert.equal(f.context.state.usage,null);
  f.requests[6].resolve(bundle('child-b','2026-10-20','2026-10-20',0).applicationSnapshot);await previous;
  assert.equal(f.context.state.usage.totalDurationSeconds,0);
  const abandoned=f.load({refresh:true});await tick();f.context.state.usageKind='web';await f.load();
  f.requests[7].reject(Object.assign(Error('expired'),{code:'AUTH_RECOVERY_FAILED'}));await abandoned;
  assert.equal(f.context.state.usageError,null);
});
test('main application opens alone, shows summary before week and rejects cross-child data',async()=>{
  const f=mainFixture(),previews=[];
  const read=f.read({application:true,preview:r=>previews.push(r.value.totalDuration)});
  await tick();assert.equal(f.requests.length,1);assert.match(f.requests[0].url,/source=application/);
  f.requests[0].resolve(bundle().applicationSnapshot);await read;
  assert.deepEqual(previews,[10423]);
  const invalid=f.read({application:true,refresh:true});
  await tick();f.requests[1].resolve(bundle('another').applicationSnapshot);
  await assert.rejects(invalid,/VERSION_MISMATCH/);
});

test('one combined response supplies web and application previews, device and authorization are isolated',async()=>{
  const f=mainFixture(),first=f.read();await tick();
  const data=bundle();data.sourceVersions.web='web1';
  data.webDisplay={daily:[{date,target_key:'site',duration_seconds:90}],hourly:[],effectiveRevision:2};
  f.requests[0].resolve(data);await first;
  assert.equal((await f.read({web:true})).value.daily[0].duration,90);
  const filtered=f.read({web:true,deviceId:'browser'});await tick();
  assert.match(f.requests[1].url,/deviceId=browser/);
  f.requests[1].reject(Object.assign(new Error('revoked'),{status:403}));
  await assert.rejects(filtered,/revoked/);
  const next=f.read({application:true});await tick();assert.equal(f.requests.length,3);
  f.requests[2].resolve(data.applicationSnapshot);await next;
});
test('week uses published daily breakdown and does not combine mismatched day versions',async()=>{
  const selected=bundle().applicationSnapshot,record=selected.days[0];
  record.display={revision:'v1',applications:selected.applications,applicationUsage:selected.applicationUsage};
  record.totalDuration=selected.totalDuration;
  const week={...selected,fromDate:'2026-10-19',toDate:'2026-10-25'};
  let reads=0;
  const options={readPolicy:async()=>null,readRange:async()=>{reads++;return week;},now:start};
  const result=await View.readApplicationDisplay(week,options);
  assert.equal(reads,0);assert.equal(result.weekDays[2].value.totalDuration,10423);
  assert.equal(result.weekDays[3].future,true);
  week.days=[{...record,display:{...record.display,revision:'v2'}}];
  const changed=await View.readApplicationDisplay(selected,options);
  assert.equal(reads,1);assert.equal(changed.mismatch,true);assert.equal(changed.week,null);
  assert.equal(changed.day,selected);
});

test('两套页面按周快照的秒单位显示每日应用四桶，不补猜未知单位',async()=>{
  for(const view of [View,require('../../app-runtime-management/console/computer-usage-view')]){
    const week=bundle().applicationSnapshot;
    Object.assign(week,{fromDate:'2026-10-19',toDate:'2026-10-25'});
    const record=week.days[0];
    record.totalDuration=week.totalDuration;
    record.display={revision:week.revision,applications:week.applications,applicationUsage:week.applicationUsage};
    const render=async durationUnit=>{
      const snapshot={...week,durationUnit};
      const display=await view.readApplicationDisplay(snapshot,{
        now:start,readPolicy:async()=>null,readRange:async()=>assert.fail('不应逐日补查')
      });
      const day=display.weekDays[2].value;
      assert.equal(day.durationUnit,durationUnit);
      assert.equal(day.totalDuration,record.complete?record.totalDuration:null);
      return {day,display};
    };
    const {day,display}=await render('seconds');
    assert.deepEqual(view.applicationBuckets(day).values,{study:1200,composite:900,rest:900,other:600});
    assert.match(view.independentSummary({...week,applicationDisplay:display}),/10-21 · 学习 20分 0秒/);
    record.complete=false;
    const partial=await render('seconds');
    assert.match(view.independentSummary({...week,applicationDisplay:partial.display}),/10-21 · 学习 [^"]*已知部分/);
    for(const unit of [undefined,'milliseconds']){
      assert.equal(view.applicationBuckets((await render(unit)).day).values,null);
    }
  }
});

test('filtered Runtime refresh never reuses an unfiltered range or skips revalidation',async()=>{
  const f=runtimeFixture();
  f.filters['#platform-filter']='windows';
  const cold=f.load();await tick();
  f.requests[0].resolve(bundle('child-a',date,date,35).applicationSnapshot);await cold;
  const again=f.load();await tick();
  assert.equal(f.context.state.usage.totalDurationSeconds,35);
  assert.equal(f.context.state.usageReadInfo.cached,true);
  assert.match(f.requests[1].url,/platform=windows/);
  f.requests[1].resolve(bundle('child-a',date,date,25).applicationSnapshot);await again;
  assert.equal(f.context.state.usage.totalDurationSeconds,25);
  f.filters['#platform-filter']='macos';
  const other=f.load();await tick();
  assert.equal(f.context.state.usage,null);
  f.requests[2].resolve(bundle('child-a',date,date,0).applicationSnapshot);await other;
  assert.equal(f.context.state.usage.totalDurationSeconds,0);
});
