'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const {DatabaseSync} = require('node:sqlite');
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
    '../services/effectiveWebUsage':load('workers/src/services/effectiveWebUsage.ts',{}),
    '../config/system-access-config': {...load('workers/src/config/system-access-config.ts',{
      '../../config/site-access-defaults.json':{default:require('../../workers/config/site-access-defaults.json')}
    }),getSystemAccessConfig:async()=>({
      defaultStudySites:[],defaultCompositeSites:[],defaultRestrictedEntertainmentSites:[],defaultBlockedSites:[]
    })},
    '../../../extension/core/quota-config.js':load('extension/core/quota-config.js',{}),
    '../../../pages/downtime-config.js':load('pages/downtime-config.js',{}),
    '@timeonchrome/app-runtime-contracts/shared-access':access,
    '@timeonchrome/app-runtime-contracts/daily-rest-reminder':daily
  });
  // 复用生产配置路由、历史触发器和条件更新，隔离账号和数据。
  const old={restConfig:{weeklyFirstReminderMinutes:840},timeQuota:{accountingVersion:2},
    forcedUsePolicyV1:{reminderIntervalMinutes:45},customBlockedSites:['blocked.test'],
    timeWindows:{daily:{monday:{studyWindows:[]}}},domainQuotas:{'example.test':25},sharedAccessRolloutV1:{stage:'legacy'}};
  const store=new DatabaseSync(':memory:');
  store.exec("CREATE TABLE accounts(id TEXT PRIMARY KEY); INSERT INTO accounts VALUES('parent');"+
    "CREATE TABLE profiles(id TEXT PRIMARY KEY,account_id TEXT,config TEXT,version INTEGER,updated_at INTEGER)");
  store.prepare('INSERT INTO profiles VALUES(?,?,?,?,?)').run('a','parent',JSON.stringify(old),3,123);
  store.exec(fs.readFileSync('workers/migrations/031_profile_config_history_v1.sql','utf8'));
  const db={
    prepare:sql=>({bind:(...args)=>({sql,args,first:async()=>store.prepare(sql).get(...args)})}),
    async batch(statements){
      store.exec('BEGIN');
      try {
        const writes=statements.map(({sql,args})=>({meta:store.prepare(sql).run(...args)}));
        store.exec('COMMIT');
        return writes;
      } catch(error){store.exec('ROLLBACK');throw error;}
    }
  };
  const url='https://guardian.test/profiles/a/config';
  const current=()=>store.prepare('SELECT config,version FROM profiles WHERE id=?').get('a');
  const put=(restConfig,expectedVersion=current().version,sourceAction='daily_rest_reminder_save')=>
    profiles.profilesRouter.handle(new Request(url,{method:'PUT',
      body:JSON.stringify({data:{restConfig},expectedVersion,sourceAction})}),{DB:db});
  async function verify(restConfig,version){
    const response=await profiles.profilesRouter.handle(new Request(url),{DB:db});
    assert.equal(response.status,200);
    const snapshot=await response.json();
    const expected={...old.restConfig,...restConfig};
    assert.equal(snapshot.version,version);
    assert.deepEqual(snapshot.data.restConfig,expected);
    assert.deepEqual(snapshot.data.forcedUsePolicyV1,old.forcedUsePolicyV1);
    assert.deepEqual(JSON.parse(current().config),{...old,restConfig:expected});
  }
  for(const invalid of [{dailyReminderEnabled:1},{dailyReminderEnabled:true},{firstReminderMinutes:0},{repeatReminderMinutes:1.5}])
    assert.equal((await put(invalid)).status,400);
  const enabled={dailyReminderEnabled:true,firstReminderMinutes:90,repeatReminderMinutes:30};
  const saved=await put(enabled);
  assert.equal(saved.status,200,await saved.text());
  await verify(enabled,4);
  assert.equal((await (await put(enabled)).json()).noChange,true);
  assert.equal((await put({dailyReminderEnabled:false},3)).status,409);
  await verify(enabled,4);
  assert.equal((await put({dailyReminderEnabled:false})).status,200);
  const disabled={...enabled,dailyReminderEnabled:false};
  await verify(disabled,5);
  for(const [repeatReminderMinutes,version] of [[60,6],[30,7]]){
    assert.equal((await put({repeatReminderMinutes},version-1,'access_config_import')).status,200);
    await verify({...disabled,repeatReminderMinutes},version);
  }
  const history=store.prepare('SELECT changed_keys_json FROM profile_config_history_v1 WHERE version>3').all();
  assert.equal(history.length,4);
  for(const row of history)assert.deepEqual(JSON.parse(row.changed_keys_json),['restConfig']);
  store.close();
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
