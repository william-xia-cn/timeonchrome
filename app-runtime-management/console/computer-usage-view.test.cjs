const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const view=require('./computer-usage-view.js');
assert.equal(fs.readFileSync(path.join(__dirname,'web-usage-buckets.js'),'utf8').replace(/\r\n/g,'\n'),
  fs.readFileSync(path.join(__dirname,'../contracts/web-usage-buckets.cjs'),'utf8').replace(/\r\n/g,'\n'),
  'both cloud Pages must publish the approved shared display mapping, not a stale copy');
const raw=fs.readFileSync(path.join(__dirname,'computer-usage-view.js'),'utf8');
assert.ok(!raw.includes('data-computer-select'),'child summary must not contain a source/computer selector');
const controller=fs.readFileSync(path.join(__dirname,'app-runtime.js'),'utf8');
assert.ok(controller.includes('特殊应用 · 原应用配置：'));
assert.ok(controller.includes("current==='special'?'特殊应用':'普通应用'"));
const directory=controller.match(/function directoryMembers\(category\) \{([\s\S]*?)\n  \}/)[0];
const state={catalog:{items:[{platform:'windows',runtimeIdentity:null,presentationKind:'contentBased',runtimeImplementations:[{platform:'windows',runtimeIdentity:'chrome1'},{platform:'windows',runtimeIdentity:'chrome2'}]}]},records:{pending:[{platform:'windows',runtimeIdentity:'chrome1'},{platform:'windows',runtimeIdentity:'chrome2'},{platform:'windows',runtimeIdentity:'excel'}]}};
const keyOf=item=>item.platform+'|'+item.runtimeIdentity;
state.catalog.items.push({platform:'windows',runtimeIdentity:'excel',classification:'unclassified',catalogKind:'application'});
const members=new Function('state','AppRuntimePolicy','$',directory+';return directoryMembers;')(state,{keyOf},()=>{throw new Error('主要目录不再读取已移除的目录范围控件');});
assert.equal(members('special').length,1);assert.deepEqual(members('unclassified').map(item=>item.runtimeIdentity),['excel']);
assert.equal(raw,fs.readFileSync(path.join(__dirname,'../../pages/computer-usage-view.js'),'utf8').replace("require('../app-runtime-management/console/web-usage-buckets.js')","require('./web-usage-buckets.js')"),'both cloud pages use identical readonly renderer');
const mainPage=fs.readFileSync(path.join(__dirname,'../../pages/index.html'),'utf8');
const applicationRead=mainPage.slice(mainPage.indexOf('const cloudApplicationReader='),mainPage.indexOf('const cloudApplicationReader=')+1200);
assert.ok(applicationRead.includes('readCloudUsageBatch({refresh,application:true})'),'application extracts the same read batch as computer');
assert.ok(mainPage.includes("detail:'summary',durationUnit:'seconds'"),'shared batch explicitly selects seconds');
assert.ok(controller.includes('await readUsageBatch({refresh,application:true})'),'independent Runtime reuses the same unfiltered batch');
const identityHtml=view.independentSummary({model:'program-instance-v1',source:'application',durationUnit:'seconds',
  fromDate:'2026-10-09',toDate:'2026-10-09',complete:true,totalDuration:60,availableTotalDuration:60,
  categories:[],applications:[],buckets:[],productStatus:{complete:false},
  instances:[{subjectKey:'instance:<unsafe>',duration:60},{subjectKey:'instance:second',duration:60}],
  statistics:{producer:'native'}});
assert.ok(identityHtml.includes('<strong>1分 0秒</strong>'),'base total is not summed from overlapping instances');
assert.ok(identityHtml.includes('应用明细尚不完整'));assert.ok(identityHtml.includes('基础程序实例（2）'));
assert.ok(identityHtml.includes('instance:&lt;unsafe&gt;'));assert.ok(!identityHtml.includes('<unsafe>'));
for(const available of [null,0,12]){
  const missing=view.independentSummary({model:'program-instance-v1',source:'application',durationUnit:'seconds',
    complete:false,totalDuration:null,availableTotalDuration:available,instances:[],categories:[],applications:[],buckets:[],
    productStatus:{complete:false},statistics:{producer:'native',stale:true},
    days:[{reasonCodes:['APPLICATION_INSTANCE_STATISTICS_SOURCE_NOT_ADAPTED','<unsafe>']}]});
  assert.equal(missing.includes('基础用量仍有效'),available!==null);
  assert.equal(missing.includes('基础用量尚不可用'),available===null);
  assert.equal(missing.includes('更新中，保留已有有效读数'),available!==null);
  if(available===null){assert(missing.includes('APPLICATION_INSTANCE_STATISTICS_SOURCE_NOT_ADAPTED'));assert(missing.includes('&lt;unsafe&gt;'));}
}
for(const file of ['app-runtime.yml','app-runtime-main-console.yml']){
  const workflow=fs.readFileSync(path.join(__dirname,'../../.github/workflows',file),'utf8');
  assert.ok(workflow.includes('node app-runtime-management/console/computer-usage-view.test.cjs'),'renderer regression must run in '+file);
}
const snapshot={schemaVersion:1,revision:'r1',fromDate:'2026-10-01',toDate:'2026-10-01',complete:false,reasons:['APPLICATION_SOURCE_UNAVAILABLE'],totals:{computerMs:null,webMs:1501,applicationMs:null,overlapMs:null},categoriesMs:{study:null},devices:[{key:'child',name:'该孩子的全部设备',complete:false,totalMs:null,webMs:1501,applicationMs:null,chromeUnexplainedMs:null}],sourceVersions:[{kind:'web',settledAtMs:null}]};
const html=view.summary(snapshot);assert.ok(html.includes('网页与应用'));assert.ok(!html.includes('网页设备与电脑之间缺少可信关联'));assert.ok(html.includes('1秒 501毫秒'));assert.ok(html.includes('不可用'));assert.ok(!html.includes('usage-stack-chart'));
assert.equal(view.duration(null),'不可用');assert.equal(view.duration(0),'0分 0秒');assert.equal(view.duration(1501),'0分 1秒 501毫秒');
const products=view.detailRows('products',[{key:'opaque-product',name:'<script>x</script>',source:'application',special:true,durationMs:1501,classification:['study'],chromeContent:{complete:false,explainedMs:null,unexplainedMs:null,categoriesMs:{study:null}}}]);
assert.ok(products.includes('&lt;script&gt;'));assert.ok(!products.includes('<script>'));assert.ok(products.includes('data-computer-chrome="opaque-product"'));assert.ok(products.includes('网页统计有缺失'));
assert.ok(products.includes('原应用历史归类，仅用于原口径；不贡献统一分类'));
const childContent=view.detailRows('products',[{key:'child-chrome',name:'Chrome',source:'application',special:true,durationMs:1501,classification:['composite'],chromeContent:{scope:'child',webMs:3000,complete:true,explainedMs:null,unexplainedMs:null,categoriesMs:{study:3000}}}]);
assert.ok(childContent.includes('该孩子的网页内容'));assert.ok(childContent.includes('不代表全部发生在该 Chrome 容器内'));assert.ok(!childContent.includes('网页解释'));
const statusHtml=view.summary({...snapshot,sourceStatus:{web:'complete',application:'partial'},historyStatus:'bestEffort',overlapStatus:'unconfirmed',categoryBasis:'sourceCumulative',categoriesMs:{study:1501},sourceCategoriesMs:{web:{study:1501},application:{composite:3001}}});
assert.ok(statusHtml.includes('电脑使用＝网页＋应用－应用总量中 Chrome 的贡献'));
assert.ok(statusHtml.includes('不是完整合计'));assert.ok(statusHtml.includes('独立权威分类'));assert.ok(statusHtml.includes('历史数据，尽力还原'));
assert.match(statusHtml,/<details(?: class="usage-secondary-details")?><summary>来源状态与诊断详情<\/summary>/);
for(const [file,attribute] of [['index.html','data-usage-kind'],['../../pages/index.html','data-cloud-usage-ledger']]){
const page=fs.readFileSync(path.join(__dirname,file),'utf8');
const tabs=[...page.matchAll(new RegExp(attribute+'="([^"]+)"[^>]*>([^<]+)<','g'))].map(match=>[match[1],match[2]]);
assert.deepEqual(tabs,[['web','网页使用'],['application','应用使用'],['computer','电脑使用'],['media','网页媒体使用']]);
assert.ok(page.includes(`class="active" ${attribute}="web">网页使用</button>`),'web tab is initially active');
assert.ok(page.includes('.computer-view[hidden]'),'hidden root beats display:grid');
}
assert.ok(controller.includes("state.usageKind='web'"),'independent console defaults to web usage');
const independent=view.independentSummary({source:'web',fromDate:'2026-10-01',toDate:'2026-10-01',totalDurationMs:5134000,categories:[{classification:'study',durationMs:5134000}],buckets:[],applications:[]});
assert.ok(independent.includes('1小时 25分 34秒'));assert.ok(!independent.includes('电脑总用量'));
assert.ok(independent.includes('时间桶明细不完整'),'旧响应缺少桶时不从分类猜配');
const webSnapshot={source:'web',fromDate:'2026-10-21',toDate:'2026-10-21',totalDurationMs:349000,
 quotaRows:[{quotaBucket:'study',duration:60},{quotaBucket:'composite',duration:120},{quotaBucket:'rest',duration:30},{quotaBucket:'other',duration:40},{quotaBucket:'unknown',duration:99}],
 categories:[{classification:'unclassified',durationMs:349000}],buckets:[],applications:[]};
const webBefore=JSON.stringify(webSnapshot),webHtml=view.independentSummary(webSnapshot);
for(const [label,time] of [['学习','1分 0秒'],['复合','2分 0秒'],['休息','0分 30秒'],['其他','0分 40秒']])assert.ok(webHtml.includes('<b>'+label+'</b><br>'+time));
assert.ok(webHtml.includes('5分 49秒'));assert.ok(webHtml.includes('时间桶明细不完整'));assert.ok(!webHtml.includes('<b>未归类</b>'));assert.equal(JSON.stringify(webSnapshot),webBefore);
assert.ok(view.independentSummary({...webSnapshot,source:'media'}).includes('分类明细'),'媒体不改变展示口径');
const appSnapshot={source:'application',fromDate:'2026-10-04',toDate:'2026-10-04',totalDurationMs:51125,categories:[{classification:'unclassified',durationMs:51125}],buckets:[],applications:[],statistics:{producer:'native',stale:true,computedAtMs:1791100800000,settledThroughByDate:[{date:'2026-10-04',settledThroughMs:1791100700000}]}};
assert.ok(view.independentSummary(appSnapshot).includes('Service 已发布持久化统计'));
assert.ok(view.independentSummary(appSnapshot).includes('结算截止'));
assert.ok(view.independentSummary(appSnapshot).includes('更新中，保留已有有效读数'));
assert.ok(view.independentSummary({...appSnapshot,statistics:{producer:'legacy-server'}}).includes('非最新 Service 统计'));
const noNew=view.independentSummary({...appSnapshot,durationUnit:'seconds',complete:false,totalDuration:null,
  availableTotalDuration:null,categories:[],applications:[],days:[{date:'2026-10-01',reasonCodes:['APPLICATION_V3_RECORDS_NOT_AVAILABLE']}]});
assert.ok(noNew.includes('无新版应用记录：2026-10-01'));assert.ok(noNew.includes('空白不代表零用量'));
assert.ok(noNew.includes('尚无已发布记录'));assert.ok(!noNew.includes('部分统计可用'));
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
// Cloud layout: use the reported slot only; never fabricate minute positions or bucket parts.
const slotStart=Date.parse('2026-12-10T00:00:00+08:00');
const slotData={source:'application',durationUnit:'seconds',fromDate:'2026-12-10',toDate:'2026-12-10',
  totalDuration:7260,complete:true,buckets:[{startAtMs:slotStart,duration:0},{startAtMs:slotStart+3600000,duration:7200},{startAtMs:slotStart+7200000,duration:60}],
  applications:[{subjectKey:'b',displayName:'同名',duration:60,classifications:['unclassified']},{subjectKey:'a',displayName:'同名',duration:60,classifications:['other']}],categories:[],instances:[]};
const slotBefore=JSON.stringify(slotData),slotHtml=view.applicationDistribution(slotData,slotStart+4*3600000);
assert.equal((slotHtml.match(/data-time-slot=/g)||[]).length,24);
assert.ok(slotHtml.includes('app-usage-overflow'));assert.ok(slotHtml.includes('01时 · 2小时 0分 0秒'));
assert.ok(slotHtml.includes('00时 · 0分 0秒'));assert.ok(slotHtml.includes('03时 · 数据缺失'));
assert.ok(slotHtml.includes('05时 · 尚未到来'));assert.ok(!slotHtml.includes('bar-part'));
assert.ok(view.applicationDistribution({...slotData,buckets:[{startAtMs:slotStart+5*3600000,duration:0}]},slotStart).includes('05时 · 尚未到来'),'future zero placeholder is not elapsed zero usage');
assert.equal((view.applicationDistribution({...slotData,toDate:'2026-12-16'},slotStart).match(/data-week-date=/g)||[]).length,7);
assert.deepEqual(view.applicationRows(slotData).map(row=>row.item.subjectKey),['a','b']);
assert.equal(view.applicationRows(slotData,'不匹配').length,0);
view.independentSummary(slotData);assert.equal(JSON.stringify(slotData),slotBefore,'presentation must not mutate statistics input');
const target=id=>({machineId:'machine',nativeId:id});
const subjects=[
  ['study',['study'],1800],['same',['unclassified','composite'],900],['mixed',['study','other'],600],
  ['special',['study'],900],['rest',['restrictedEntertainment'],300],['blocked',['blocked'],60],
].map(([id,classifications,duration])=>({kind:'subject',hour:1,subjectKey:JSON.stringify(['machine',id]),
  displayName:id==='same'||id==='mixed'?'同名':id,target:target(id),classifications,duration}));
const primary={...slotData,totalDuration:3000,availableTotalDuration:3000,applications:subjects,
  days:[{date:slotData.fromDate,complete:true,hours:[{kind:'total',hour:1,duration:3000},...subjects]}],
  applicationUsage:{nonSpecialTotal:2700,nonSpecialCategories:{study:1800,composite:900},specialTotal:300,complete:true}};
const primaryBefore=JSON.stringify(primary);
async function checkApplicationDisplay(){
  const requests=[];
  const result=await view.readApplicationDisplay(primary,{
    now:slotStart+2*3600000,
    readRange:async(fromDate,toDate)=>{
      requests.push([fromDate,toDate]);if(fromDate==='2026-12-08'&&fromDate===toDate)throw Error('offline');
      return {...primary,fromDate,toDate,applications:fromDate===toDate?[]:[{...subjects[2],duration:7000}]};
    },
    readPolicy:async()=>({version:12,nativeApplications:[
      {target:target('special'),specialApplication:true,dailyQuotaMinutes:0},
      {target:target('mixed'),specialApplication:false,dailyQuotaMinutes:null},
    ]}),
  });
  assert.deepEqual(new Set(requests.map(row=>row.join('/'))),new Set([
    '2026-12-07/2026-12-13','2026-12-07/2026-12-07','2026-12-08/2026-12-08','2026-12-09/2026-12-09',
  ]),'reuse selected day and avoid future requests');
  assert.equal(requests.length,4);
  assert.equal(result.weekDays.find(day=>day.date==='2026-12-08').value,null);
  assert.equal(result.weekDays.find(day=>day.date==='2026-12-11').future,true);
  const snapshot={...primary,applicationDisplay:result};
  const hours=view.applicationDistribution(snapshot,slotStart+2*3600000);
  for(const color of ['study','composite','rest','other','neutral','special'])assert.ok(hours.includes('app-usage-mark '+color));
  assert.match(hours,/分类无法拆分/);
  assert.match(hours,/超出 16分 0秒/);
  assert.equal(view.applicationRows(snapshot,'同名','week')[0].item.subjectKey,subjects[2].subjectKey);
  const rendered=view.independentSummary(snapshot);
  for(const expected of ['50分 0秒','当前设置','0 分钟','不设单应用限额','四桶暂不可用','今日时间','本周时间'])assert.ok(rendered.includes(expected));
  assert.equal(JSON.stringify(primary),primaryBefore);
  const failed=await view.readApplicationDisplay(primary,{now:slotStart,readRange:async()=>{throw Error('offline');},
    readPolicy:async()=>{throw Error('offline');}});
  assert.equal(failed.policy,null);assert.equal(failed.week,null);
  assert.match(view.applicationDistribution({...snapshot,applicationDisplay:failed},slotStart),/特殊状态未知/);
  let current=true,finish;
  const pendingPolicy=new Promise(resolve=>{finish=resolve;});
  const stale=view.readApplicationDisplay(primary,{now:slotStart,isCurrent:()=>current,readRange:async()=>null,
    readPolicy:()=>{current=false;return pendingPolicy;}});
  finish({version:0});
  await assert.rejects(stale,/SELECTION_CHANGED/);
}
assert.ok(controller.includes('ComputerUsageView.createApplicationPresentation'));
assert.ok(!controller.slice(controller.indexOf('function renderSecondsUsage'),controller.indexOf('function observedApps')).includes('usage-chart'));
const pending=deferred(),events={},host={innerHTML:'',classList:{add(){}},addEventListener(name,fn){events[name]=fn;},querySelector(){return null;}};
const reader=view.create(host,()=>pending.promise);const work=reader.load();reader.invalidate();pending.resolve(snapshot);
work.then(async()=>{
await checkApplicationDisplay();
const selectionRequests=[],selectionHost={...host,innerHTML:''};
const selectionReader=view.createIndependent(selectionHost,()=>new Promise((resolve,reject)=>selectionRequests.push({resolve,reject})));
const oldSelection=selectionReader.load();selectionReader.invalidate();const newSelection=selectionReader.load();
const currentIdentity={model:'program-instance-v1',source:'application',durationUnit:'seconds',
  fromDate:'2026-10-09',toDate:'2026-10-09',complete:true,totalDuration:60,availableTotalDuration:60,
  categories:[],applications:[],buckets:[],instances:[],productStatus:{complete:false},statistics:{producer:'native'}};
selectionRequests[1].resolve(currentIdentity);await newSelection;
const selectedMarkup=selectionHost.innerHTML;
selectionRequests[0].resolve({...currentIdentity,totalDuration:999});await oldSelection;
assert.equal(selectionHost.innerHTML,selectedMarkup,'late previous-scope success cannot replace current identity statistics');
const oldError=selectionReader.load();selectionReader.invalidate();const nextSelection=selectionReader.load();
selectionRequests[3].resolve(currentIdentity);await nextSelection;
selectionRequests[2].reject(Object.assign(Error('old failure'),{code:'OLD_SCOPE_ERROR'}));await oldError;
assert.equal(selectionHost.innerHTML,selectedMarkup,'late previous-scope error cannot erase current statistics');
const refreshFailure=selectionReader.load(true);
selectionRequests[4].reject(Object.assign(Error('offline'),{code:'CURRENT_OFFLINE'}));await refreshFailure;
assert(selectionHost.innerHTML.includes('1分 0秒'));assert(selectionHost.innerHTML.includes('上次有效统计'));
selectionReader.invalidate();const emptyScope=selectionReader.load();
selectionRequests[5].reject(Error('no current data'));await emptyScope;
assert(!selectionHost.innerHTML.includes('1分 0秒'),'another child or period cannot inherit last valid statistics');
let unavailable=false;
const independentHost={...host,innerHTML:''},independentReader=view.createIndependent(independentHost,async()=>{if(unavailable)throw Object.assign(Error('pending'),{code:'APPLICATION_STATISTICS_PENDING'});return appSnapshot;});
await independentReader.load();unavailable=true;await independentReader.load(true);
assert.ok(independentHost.innerHTML.includes('51秒 125毫秒'),'failure preserves previous valid value, never fake zero');
assert.ok(independentHost.innerHTML.includes('上次有效统计'));
independentReader.invalidate();await independentReader.load();
assert.ok(!independentHost.innerHTML.includes('51秒 125毫秒'),'selection invalidation must not retain another scope');
assert.equal(host.innerHTML,'','invalidated selection clears old data and late response cannot paint');
let clock=0,calls=0;const cache=view.createReadCache({now:()=>clock,maxEntries:2,ttlMs:30}),loader=async()=>({total:++calls});
const first=await cache.read('child-a|day',loader);assert.equal(first.cached,false);
assert.equal((await cache.read('child-a|day',loader)).cached,true);assert.equal(calls,1);
await cache.read('child-b|day',loader);assert.equal(calls,2);
await cache.read('child-a|day',loader,{refresh:true});assert.equal(calls,3);
clock=31;await cache.read('child-a|day',loader);assert.equal(calls,4);
const delayed=deferred();const one=cache.read('pending',()=>delayed.promise),two=cache.read('pending',loader);
delayed.resolve({total:5});assert.deepEqual(await one,await two);assert.equal(calls,4);
const forgotten=deferred();const previous=cache.read('forgotten',()=>forgotten.promise);cache.clear();forgotten.resolve({total:1});await previous;
assert.equal((await cache.read('forgotten',loader)).cached,false);
await assert.rejects(cache.read('error',async()=>{throw Error('offline');}));assert.equal((await cache.read('error',loader)).cached,false);
await cache.read('one',loader);await cache.read('two',loader);assert.equal((await cache.read('forgotten',loader)).cached,false);
const queries=[],cleanHost={...host,innerHTML:''};await view.create(cleanHost,async(query)=>{queries.push(query);return snapshot;}).load();
assert.deepEqual(queries,[{detail:'summary',durationUnit:'seconds'}]);assert.ok(!cleanHost.innerHTML.includes('<select'));
let currentScope='child-a|day',viewCalls=0;
const successfulSnapshot={...snapshot,reasons:[]};
const batchCache=view.createReadCache();
const cachedReader=view.create(cleanHost,async(query,options)=>{
  return (await batchCache.read(currentScope,async()=>{viewCalls++;return successfulSnapshot;},options)).value;
},null,()=>currentScope);
await cachedReader.load();cachedReader.invalidate();await cachedReader.load();assert.equal(viewCalls,1,'switching back uses the same generated summary');
await cachedReader.load({refresh:true});assert.equal(viewCalls,2,'manual refresh bypasses memory cache');
currentScope='child-b|day';await cachedReader.load();assert.equal(viewCalls,3,'child changes never reuse another child snapshot');
currentScope='child-a|week';await cachedReader.load();assert.equal(viewCalls,4,'dates belong to the memory cache key');
assert.ok(controller.includes('computerReader.load({refresh})'),'outer refresh passes through to summary reader');
let failedCalls=0;const failedReader=view.create(cleanHost,async()=>{failedCalls++;return {...snapshot,reasons:['APPLICATION_SOURCE_UNAVAILABLE']};});
await failedReader.load();await failedReader.load();assert.equal(failedCalls,2,'partial source failures do not become successful memory cache entries');
const productMarkup=view.independentSummary({source:'application',fromDate:'2026-10-04',toDate:'2026-10-04',
  totalDurationMs:51125,categories:[],buckets:[],applications:[{displayName:'同一产品',classification:'historicalUnknown',
    classifications:['study','composite'],durationMs:51125}],statistics:{producer:'native'}});
assert.ok(productMarkup.includes('学习／复合'));
assert.ok(productMarkup.includes('51秒 125毫秒')||productMarkup.includes('51秒')||productMarkup.includes('51秒'));
const secondsMarkup=view.independentSummary({source:'application',fromDate:'2026-10-05',toDate:'2026-10-06',durationUnit:'seconds',complete:false,
  totalDuration:null,availableTotalDuration:51,categories:[{classification:'study',duration:51}],buckets:[{startAtMs:1,duration:51},{startAtMs:2,duration:null}],
  applications:[{displayName:'测试产品',classifications:['study','other'],duration:51}],statistics:{producer:'native',missingDates:['2026-10-06']}});
assert.ok(secondsMarkup.includes('0分 51秒'));assert.ok(secondsMarkup.includes('部分统计可用'));assert.ok(secondsMarkup.includes('2026-10-06'));
assert.ok(secondsMarkup.includes('学习／其他'));assert.ok(secondsMarkup.includes('不可用'));assert.ok(!secondsMarkup.includes('毫秒'));
assert.throws(()=>view.independentSummary({source:'application',durationUnit:'seconds',totalDuration:1.5,categories:[],applications:[],buckets:[]}),/INVALID_STATISTICS_SECONDS/);
const computerSeconds={schemaVersion:2,durationUnit:'seconds',revision:'computer-v2:test',fromDate:'2026-10-05',toDate:'2026-10-05',complete:true,
  sourceStatus:{web:'complete',application:'complete'},sourceVersions:{web:'web-revision',application:'app-revision'},
  totals:{computer:13,web:3,application:15,specialIncluded:5},categories:{study:13,other:2},
  sourceCategories:{web:{study:3},application:{study:10,other:5}},reasonCodes:[]};
const computerSecondsHtml=view.summary(computerSeconds);
assert.ok(computerSecondsHtml.includes('0分 13秒'));assert.ok(computerSecondsHtml.includes('0分 15秒'));
assert.ok(computerSecondsHtml.includes('特殊应用 容器扣除'));assert.ok(computerSecondsHtml.includes('0分 5秒'));
assert.ok(computerSecondsHtml.includes('权威来源整数秒统计'));assert.ok(!computerSecondsHtml.includes('毫秒'));
assert.ok(computerSecondsHtml.includes('查看产品'));assert.ok(computerSecondsHtml.includes('查看时间线'));
assert.ok(!computerSecondsHtml.includes('<select'));
const partialSecondsHtml=view.summary({...computerSeconds,complete:false,sourceStatus:{web:'complete',application:'unavailable'},
  totals:{computer:null,web:3,application:null,specialIncluded:null},reasonCodes:['APPLICATION_STATISTICS_UNAVAILABLE']});
assert.ok(partialSecondsHtml.includes('0分 3秒'));assert.ok(partialSecondsHtml.includes('当前仅显示可用部分'));
assert.ok(partialSecondsHtml.includes('APPLICATION_STATISTICS_UNAVAILABLE'));
assert.throws(()=>view.summary({...computerSeconds,totals:{...computerSeconds.totals,computer:13.1}}),/INVALID_STATISTICS_SECONDS/);
assert.throws(()=>view.summary({...computerSeconds,durationUnit:'milliseconds'}),/INVALID_STATISTICS_SECONDS/);
const secondQueries=[],secondsHost={...host,innerHTML:''};
await view.create(secondsHost,async query=>{secondQueries.push(query);return computerSeconds;}).load();
assert.deepEqual(secondQueries,[{detail:'summary',durationUnit:'seconds'}]);assert.ok(secondsHost.innerHTML.includes('0分 13秒'));
let secondsFailureCalls=0;
const secondsFailureReader=view.create(secondsHost,async()=>{secondsFailureCalls++;return {...computerSeconds,reasonCodes:['APPLICATION_STATISTICS_UNAVAILABLE']};});
await secondsFailureReader.load();await secondsFailureReader.load();
assert.equal(secondsFailureCalls,2,'seconds source failures are not cached as a current success');
// 主站与独立 Runtime 均消费对象小时拆分，保留管理标签、主量及网页框。
// The source parity assertion above also covers the main console renderer.
{
  const renderer=view;
  const date=computerSeconds.fromDate,start=Date.parse(date+'T00:00:00+08:00');
  const row=(id,duration,rest,other,specialSeconds=0)=>({kind:'subject',hour:1,
    subjectKey:id,target:target(id),displayName:id,classifications:['blocked'],duration,
    effectiveUsage:{buckets:{study:0,composite:0,rest,other},specialSeconds}});
  const rows=[row('a',60,30,30),row('b',50,0,0,50),row('c',20,10,0,10)];
  const policy={version:3,nativeApplications:[{target:target('a'),specialApplication:true}]};
  function batchFor(hours){
    return {...computerSeconds,totals:{computer:63,web:3,application:80,specialIncluded:20},
      applicationSnapshot:{complete:true,fromDate:date,toDate:date,days:[{date,hours}],
        applications:hours.map(({target,subjectKey,displayName,classifications,duration})=>
          ({target,subjectKey,displayName,classifications,duration}))}};
  }
  const options=batch=>({now:start+4*3600000,isCurrent:()=>true,
    readPolicy:async()=>policy,readRange:async(fromDate,toDate)=>({...batch,fromDate,toDate}),
    readWeb:async()=>({daily:[],hourly:[]})});
  const batch=batchFor(rows),before=JSON.stringify(batch);
  const html=renderer.applicationDistribution({...batch.applicationSnapshot,
    applicationDisplay:{policy:new Map([[JSON.stringify(['machine','a']),policy.nativeApplications[0]]])}},start+4*3600000);
  assert.equal((html.match(/data-app-hour-object="a"/g)||[]).length,2);
  assert.match(html,/app-usage-mark rest[^>]*a · 0分 30秒 · 休息/);
  assert.match(html,/app-usage-mark other[^>]*a · 0分 30秒 · 其他/);
  assert.match(html,/app-usage-mark special[^>]*b · 0分 50秒 · 特殊应用（已核实）/);
  const appNotes=async application=>{
    const snapshot={...slotData,...application};
    const applicationDisplay=await renderer.readApplicationDisplay(snapshot,{...options(batch),
      readRange:async(fromDate,toDate)=>({...snapshot,fromDate,toDate})});
    return renderer.independentSummary({...snapshot,applicationDisplay});
  };
  const notes=await appNotes(batch.applicationSnapshot);
  for(const label of ['已核实普通用量','已核实特殊用量','含已核实的普通和特殊用量'])
    assert.ok(notes.includes(label));
  assert.doesNotMatch(notes,/特殊应用（当前）/);
  const model=await renderer.readComputerDisplay(batch,options(batch));
  const summary=renderer.summary({...batch,computerDisplay:model});
  assert.match(summary,/明细展示普通应用和网页/);assert.doesNotMatch(summary,/小时按当前特殊设置展示/);
  assert.deepEqual(model.slots[1].marks.map(m=>[m.key,m.seconds,m.color]),
    [['app:a',30,'rest'],['app:a',30,'other'],['app:c',10,'rest']]);
  assert.deepEqual(model.applications.map(x=>[x.subjectKey,x.duration,x.classifications]),
    [['app:a',60,['blocked']],['app:c',10,['blocked']]]);
  assert.equal(model.totalDuration,63);
  assert.equal(model.slots[1].total,70);
  const missingPolicy=await renderer.readComputerDisplay(batch,{...options(batch),readPolicy:async()=>null});
  assert.deepEqual(missingPolicy.applications,model.applications);
  assert.equal(JSON.stringify(batch),before);
  for(const invalid of [null,row('a',60,31,30).effectiveUsage,row('a',60,-1,61).effectiveUsage,
    row('a',60,29.5,30.5).effectiveUsage,{buckets:{study:60},specialSeconds:0}]){
    const bad=batchFor([{...rows[0],effectiveUsage:invalid}]);
    assert.match(renderer.applicationDistribution(bad.applicationSnapshot,start+4*3600000),
      /app-usage-mark neutral[^>]*a · 1分 0秒 · 有效用量待核实/);
    const pending=await appNotes(bad.applicationSnapshot);
    assert.match(pending,/data-label="用量说明"><span>有效用量待核实/);
    assert.doesNotMatch(pending,/特殊应用（当前）/);
    const incomplete=await renderer.readComputerDisplay(bad,{...options(bad),readPolicy:async()=>({version:3,nativeApplications:[]})});
    assert.equal(incomplete.partial,true);
    assert.deepEqual(incomplete.applications,[]);
    assert.equal(incomplete.slots[1].marks.length,0);
    assert.equal(incomplete.totalDuration,63);
  }
}
// 同日相同名称不提供关联依据。日总量、小时明细和容器扣除分别读取。
{
  const date='2026-10-05',start=Date.parse(date+'T00:00:00+08:00');
  const target=nativeId=>({machineId:'fixture',nativeId});
  const apps=['editor','browser'].map((subjectKey,i)=>({subjectKey,displayName:'同名',target:target(subjectKey),
    duration:i?5:10,classifications:['study']}));
  const batch={...computerSeconds,applicationSnapshot:{complete:true,applications:apps,
    days:[{date,hours:[...apps.map(row=>({...row,hour:10,kind:'subject'})),{kind:'total',hour:11,duration:0}]}]},
    displayBuckets:{values:{study:10,rest:3,other:0,composite:0},complete:true}};
  const rows=['editor','site2'].map((targetKey,i)=>({targetKey,label:'同名',channel:'active',hour:10,date,
    quotaBucket:'rest',mode:'study',duration:i+1}));
  const opts={now:start+12*3600000,isCurrent:()=>true,
    readRange:async(fromDate,toDate)=>({...batch,fromDate,toDate}),
    readPolicy:async()=>({version:1,nativeApplications:[{target:target('browser'),specialApplication:true}]}),
    readWeb:async()=>({daily:rows,hourly:[...rows,{...rows[0],channel:'background'}]})};
  const before=JSON.stringify(batch);
  const model=await view.readComputerDisplay(batch,opts);
  assert.deepEqual(model.slots[10].marks.map(m=>[m.key,m.color,m.seconds]),
    [['app:editor','study',10],['site:editor','rest',1],['site:site2','rest',2]]);
  assert.equal(model.slots[11].reported,0);assert.equal(model.slots[9].reported,null);
  assert.equal(model.slots[15].future,true);
  const markup=view.summary({...batch,computerDisplay:model});
  assert.equal((markup.match(/class="website-frame tiny"/g)||[]).length,1);
  assert.equal((markup.match(/data-time-slot=/g)||[]).length,24);
  assert.ok(markup.includes('查看时间线')&&markup.includes('来源明细'));
  const independent=await view.readComputerDisplay(batch,{...opts,readWeb:async(fromDate,toDate)=>({
    source:'web',fromDate,toDate,buckets:[{startAtMs:start+10*3600000,durationMs:3000}],
    applications:rows.map(r=>({displayName:r.label,durationMs:r.duration*1000,classification:r.mode}))})});
  const site=independent.slots[10].marks.at(-1);
  assert.deepEqual([site.key,site.color,site.seconds],[null,'neutral',3]);
  assert.equal(independent.applications.filter(r=>r.unlinked).length,2);
  const unknown=await view.readComputerDisplay(batch,{...opts,readPolicy:async()=>null,readWeb:async()=>{throw {status:503};}});
  assert.equal(unknown.slots[10].marks.length,0);assert.equal(unknown.totalDuration,13);
  assert.ok(unknown.partial&&unknown.webHoursIncomplete);
  const large=await view.readComputerDisplay(batch,{...opts,readWeb:async()=>({daily:rows,hourly:[{...rows[0],duration:3890}]})});
  assert.equal(large.slots[10].total,3900);assert.equal(large.totalDuration,13);
  assert.match(view.summary({...batch,computerDisplay:large}),/超出 5分 0秒/);
  const week=await view.readComputerDisplay({...batch,toDate:'2026-10-11'},opts);
  const weekly=view.summary({...batch,toDate:'2026-10-11',computerDisplay:week});
  assert.equal((weekly.match(/data-week-date=/g)||[]).length,7);
  assert.doesNotMatch(weekly,/data-time-slot=/);
  await assert.rejects(view.readComputerDisplay(batch,{...opts,isCurrent:()=>false}),/SELECTION_CHANGED/);
  await assert.rejects(view.readComputerDisplay(batch,{...opts,readWeb:async()=>{throw {status:401};}}),e=>e.status===401);
  assert.equal(JSON.stringify(batch),before);
}
console.log('PASS renderer/cache: child summary, precision, source isolation, TTL, refresh, single-flight, eviction, failure, stale response');
}).catch(error=>{console.error(error);process.exitCode=1;});
