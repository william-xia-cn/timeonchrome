'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
function load(path,deps){
  const module={exports:{}};
  const code=ts.transpileModule(fs.readFileSync(path,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
  new Function('require','module','exports',code)(id=>deps[id]||{},module,module.exports);
  return module.exports;
}
(async()=>{
  const access=await import('@timeonchrome/app-runtime-contracts/shared-access');
  const daily=await import('@timeonchrome/app-runtime-contracts/daily-rest-reminder');
  const profiles=load('workers/src/routes/profiles.ts',{
    '../db/middleware': {verifyAccountToken:async()=> 'parent',json:(data,status=200)=>Response.json(data,{status})},
    '../config/system-access-config': {getSystemAccessConfig:async()=>({
      defaultStudySites:[],defaultCompositeSites:[],defaultRestrictedEntertainmentSites:[],defaultBlockedSites:[]
    }),mergeWithDefaults:()=>[]},
    '../../../extension/core/quota-config.js':load('extension/core/quota-config.js',{}),
    '../../../pages/downtime-config.js':load('pages/downtime-config.js',{}),
    '@timeonchrome/app-runtime-contracts/shared-access':access,
    '@timeonchrome/app-runtime-contracts/daily-rest-reminder':daily
  });
  // 走真实 PUT 逻辑，数据库只记录模拟条件写入和审计参数。
  const old={restConfig:{weeklyFirstReminderMinutes:840},timeQuota:{accountingVersion:2},
    timeWindows:{daily:{monday:{studyWindows:[]}}},domainQuotas:{'example.test':25},sharedAccessRolloutV1:{stage:'legacy'}};
  let stored=JSON.stringify(old), version=3;
  const db={prepare:sql=>({bind:(...args)=>({args,first:async()=>sql.startsWith('SELECT id')
    ? {id:'a'} : {config:stored,version,updated_at:123}})}),batch:async([write,audit])=>{
      assert.equal(write.args[4],version);
      assert.deepEqual(JSON.parse(audit.args[6]),['restConfig']);
      stored=write.args[0];version=write.args[1];
      return [{meta:{changes:1}}];
  }};
  const put=async(restConfig,expectedVersion=version)=>profiles.profilesRouter.handle(new Request(
    'https://guardian.test/profiles/a/config',{method:'PUT',body:JSON.stringify({data:{restConfig},expectedVersion})}),{DB:db});
  for(const invalid of [{dailyReminderEnabled:1},{dailyReminderEnabled:true},{firstReminderMinutes:0},{repeatReminderMinutes:1.5}])
    assert.equal((await put(invalid)).status,400);
  const enabled={dailyReminderEnabled:true,firstReminderMinutes:90,repeatReminderMinutes:30};
  const saved=await put(enabled);
  assert.equal(saved.status,200,await saved.text());
  assert.deepEqual(JSON.parse(stored),{...old,restConfig:{...old.restConfig,...enabled}});
  assert.equal((await put({dailyReminderEnabled:false},3)).status,409);
  assert.equal((await put({dailyReminderEnabled:false})).status,200);
  assert.deepEqual(JSON.parse(stored),{...old,restConfig:{...old.restConfig,...enabled,dailyReminderEnabled:false}});
  const {ComputerUsageService}=load('workers/src/services/computerUsage.ts',{
    'cloudflare:workers':{WorkerEntrypoint:class {}},'../routes/profiles':profiles
  });
  const service=new ComputerUsageService();
  const cfg={restConfig:{firstReminderMinutes:90,repeatReminderMinutes:30,weeklyFirstReminderMinutes:840}};
  let n=0;
  service.env={DB:{prepare(sql){
    assert.match(sql,/^SELECT config, version, updated_at FROM profiles WHERE id = . AND account_id = ./);
    return {bind:(child,owner)=>({first:async()=>{n++;
      return child==='a'&&owner==='parent'?{config:JSON.stringify(cfg),version:45,updated_at:123}:null;
    }})};
  }}};
  const request=(data={})=>service.fetch(new Request('https://guardian-capability/readDailyRestReminder',{
    method:'POST',body:JSON.stringify({accountId:'parent',childId:'a',schemaVersion:1,...data})
  }));
  assert.equal((await request({schemaVersion:2})).status,400);
  assert.equal(n,0);
  assert.equal((await request({accountId:'other'})).status,404);
  assert.equal((await (await request()).json()).reminder.enabled,false);
  cfg.restConfig.dailyReminderEnabled=true;
  const before=n;
  const result=await request();
  assert.equal(result.status,200);
  assert.equal(result.headers.get('cache-control'),'no-store');
  assert.equal(n,before+1);
  const {reminder}=await result.json();
  const v2=await profiles.readSharedAccessPolicyV2ForChild(service.env.DB,'parent','a',false);
  daily.validateDailyRestReminderV1(reminder,await access.createSharedAccessPolicyIdentityV2(v2));
  assert.deepEqual([reminder.firstReminderMinutes,reminder.repeatReminderMinutes],[90,30]);
  assert.equal('restConfig' in v2,false);
  cfg.restConfig.firstReminderMinutes=null;
  assert.equal((await (await request()).json()).reminder.enabled,false);
  cfg.restConfig.dailyReminderEnabled='true';
  assert.equal((await request()).status,503);
  console.log('Guardian 档案归属、单快照、开关与严格读回通过');
})().catch(error=>{console.error(error);process.exitCode=1;});
