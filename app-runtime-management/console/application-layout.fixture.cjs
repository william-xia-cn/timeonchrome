// Isolated visual fixture: serve real Pages/controllers, replace network with synthetic responses only.
const http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'../..');
const today=()=>new Date(Date.now()+28800000).toISOString().slice(0,10);
function application(params){
  const from=params.get('from')||new Date(Number(params.get('fromMs'))+28800000).toISOString().slice(0,10),to=params.get('to')||new Date(Number(params.get('toMs'))-1+28800000).toISOString().slice(0,10);
  const start=Date.parse(from+'T00:00:00+08:00'),day=86400000,hour=3600000,week=from!==to;
  const durations=week?[1800,3600,2400,1200,6900,0,0]:Array.from({length:24},(_,i)=>({8:900,9:2400,10:1200,14:1800,15:600}[i]||0));
  const total=durations.reduce((a,b)=>a+b,0);
  return {model:'program-instance-v1',source:'application',childId:params.get('childId')||'fixture-child',durationUnit:'seconds',fromDate:from,toDate:to,
    complete:true,totalDuration:total,availableTotalDuration:total,revision:'fixture-app-1',
    days:Array.from({length:week?7:1},(_,i)=>({date:new Date(start+i*day+28800000).toISOString().slice(0,10),complete:true,settledThroughMs:start+i*day+16*hour,reasonCodes:[]})),
    statistics:{producer:'native',stale:false,settledThroughByDate:[{date:from,settledThroughMs:start+16*hour}]},
    buckets:durations.map((duration,i)=>({startAtMs:start+i*(week?day:hour),duration})),
    categories:[{classification:'study',duration:3000},{classification:'composite',duration:2400},{classification:'other',duration:900}],
    instances:[],productStatus:{complete:true,reasonCodes:[]},
    applicationUsage:{complete:true,nonSpecialTotal:6300,specialTotal:600,nonSpecialCategories:{study:3000,composite:2400,restrictedEntertainment:0,other:900},reasonCodes:[]},
    applications:[{subjectKey:'fixture:a',displayName:'Visual Studio Code',duration:3000,classifications:['study']},{subjectKey:'fixture:b',displayName:'视频课堂',duration:2400,classifications:['composite']},{subjectKey:'fixture:c',displayName:'浏览器',duration:600,classifications:['other']},{subjectKey:'fixture:d',displayName:'浏览器',duration:500,classifications:['other']},{subjectKey:'fixture:long',displayName:'名称很长的应用 · 同名对象保留独立身份与现有使用明细',duration:400,classifications:['unclassified']}]
  };
}
function response(url){
  const p=url.searchParams,pathname=url.pathname;
  if(pathname.includes('computer-usage')){
    const app=application(p);
    return {schemaVersion:2,durationUnit:'seconds',fromDate:app.fromDate,toDate:app.toDate,revision:'fixture-batch',complete:true,sourceVersions:{web:'fixture-web',application:app.revision},applicationSnapshot:app,
      totals:{computer:app.totalDuration,application:app.totalDuration,web:0,specialIncluded:0},sourceStatus:{web:'complete',application:'complete'},categories:{},sourceCategories:{web:{},application:{}},reasonCodes:[]};
  }
  if(pathname.includes('program-instance-usage'))return application(p);
  if(pathname==='/profiles')return {profiles:[{id:'fixture-child',name:'布局演示',avatar_color:'#168d72'},{id:'fixture-child-b',name:'另一孩子',avatar_color:'#168d72'}]};
  if(pathname.endsWith('/config'))return {config:{},version:1};
  if(pathname.endsWith('/machines'))return {machines:[{id:'fixture-machine',displayName:'演示电脑',platform:'windows',status:'online',defaultChildId:'fixture-child'}]};
  if(pathname.endsWith('/users'))return {users:[{localUserId:'fixture-user',displayName:'演示用户',childId:'fixture-child',protected:true}]};
  if(pathname.includes('devices'))return {devices:[]};
  if(pathname.includes('usage-segments')){
    const date=p.get('date')||p.get('from')||today(),start=Date.parse(date+'T00:00:00+08:00');
    return {segments:[8,9,10,14,15].map((hour,i)=>({id:'fixture-'+i,date,deviceId:'fixture-device',startMs:start+hour*3600000,endMs:start+hour*3600000+1800000,durationSeconds:1800,channel:'active',quotaBucket:i%2?'composite':'study',targetKey:'domain:example.test',domain:'example.test'})),hasMore:false,nextCursor:null};
  }
  if(pathname.includes('stats'))return {stats:[{date:p.get('from')||today(),hour:9,channel:'active',mode:'study',quota_bucket:'study',target_key:'domain:example.test',target_classification_at_time:'study',duration_seconds:6900,managed_target_label_at_time:'演示学习网站',domain:'example.test'}]};
  return {};
}
const bootstrap=`<script>
Date.now=()=>new Date(new Date(new Date().getTime()+28800000).toISOString().slice(0,10)+'T16:00:00+08:00').getTime();
localStorage.setItem('toc_session',JSON.stringify({token:'isolated-fixture',email:'demo@example.invalid'}));
sessionStorage.setItem('timeonchrome_runtime_browser_session_v1',JSON.stringify({token:'isolated-fixture',expiresAt:Date.now()+3600000,children:[{id:'fixture-child',name:'布局演示'},{id:'fixture-child-b',name:'另一孩子'}]}));
window.fixtureRequests=[];window.fixtureFail=false;const localFetch=fetch.bind(window);
window.fixtureApi=async path=>{fixtureRequests.push(path);if(window.fixtureFail&&/usage/.test(path))throw Object.assign(Error('隔离读取失败'),{status:503,code:'FIXTURE_UNAVAILABLE'});return (await localFetch('/fixture-api?path='+encodeURIComponent(path))).json();};
window.fetch=(input,options)=>{const u=new URL(typeof input==='string'?input:input.url,location.href);if(u.origin!==location.origin){if(u.hostname.endsWith('workers.dev'))return window.fixtureApi(u.pathname+u.search).then(value=>new Response(JSON.stringify(value),{headers:{'Content-Type':'application/json'}}));return Promise.reject(Error('EXTERNAL_NETWORK_BLOCKED'));}return localFetch(input,options);};
</script>`;
http.createServer((req,res)=>{
  const url=new URL(req.url,'http://127.0.0.1');
  if(url.pathname==='/fixture-api'){res.setHeader('Content-Type','application/json');res.end(JSON.stringify(response(new URL(url.searchParams.get('path'),'http://fixture'))));return;}
  const file=url.pathname==='/pages/runtime-management-component/web-usage-buckets.js'?path.join(__dirname,'web-usage-buckets.js'):path.resolve(root,'.'+url.pathname);
  if(![path.join(root,'pages')+path.sep,path.join(root,'app-runtime-management','console')+path.sep].some(prefix=>file.startsWith(prefix))||!['.html','.css','.js','.svg','.png','.ico'].includes(path.extname(file))||!fs.existsSync(file)){res.writeHead(404);res.end();return;}
  let body=fs.readFileSync(file);
  if(file.endsWith('index.html'))body=String(body).replace('<head>','<head>'+bootstrap);
  if(file===path.join(root,'pages/index.html'))body=String(body).replace("async function api(path, method='GET', body=null, conditionalHeaders=null) {","async function api(path, method='GET', body=null, conditionalHeaders=null) { return window.fixtureApi(path);");
  res.setHeader('Content-Type',file.endsWith('.html')?'text/html; charset=utf-8':file.endsWith('.js')?'text/javascript; charset=utf-8':file.endsWith('.css')?'text/css':file.endsWith('.png')?'image/png':'image/svg+xml');res.end(body);
}).listen(47639,'127.0.0.1',()=>console.log('Isolated actual Pages fixture: http://127.0.0.1:47639/pages/index.html'));
