import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { testPublishedEvidence } from './usage-plan-published-evidence-local.mjs';
import { buildAuditDeviceAccountFromSegments } from '../../extension/core/account-reconciliation-v2.js';
import { hashDeviceAccountValue, splitDeviceAccountRows } from '../../extension/core/device-account-v2.js';
import { createUsagePlanExecution, usagePlanFacts, validateUsagePlanBudgetProof } from '../../extension/core/usage-plan-execution.js';

// 12/24 脱敏回放。已核实前三天休息消费、当日应用分类秒数和额度。
// 不复制生产档案。分段分布、合成首段、补报、超额及测试身份仅用于隔离验收。
const now=Date.parse('2026-12-24T02:49:02+08:00');
const cutoff=Date.parse('2026-12-24T00:48:24+08:00');
const device='browser-fixture';
const accept='application/vnd.timeonchrome.budget-proof-v1+json';

async function emptyBrowser(fixture,params) {
  const {build}=createRequire(import.meta.url)(resolve(process.env.USAGE_PLAN_WORKER_DEPS||'app-runtime-management/backend/node_modules','esbuild'));
  // 仅在内存导出当日同步入口，真实控件队列与 cloudRequest 均指向隔离 Worker。
  const dir=resolve('extension/infra');
  const source=await readFile(resolve(dir,'cloud-sync.js'),'utf8');
  const built=await build({stdin:{contents:source+'\nexport {uploadTodayUsageStatsSnapshotV1};',resolveDir:dir},
    bundle:true,write:false,platform:'browser',format:'iife',globalName:'ext'});
  const scope={apiBase:'https://isolated.invalid',profileId:fixture.childId,deviceId:device};
  const values={};
  const area=data=>({
    async get(keys=null) {
      const names=keys===null?Object.keys(data):[keys].flat();
      return structuredClone(Object.fromEntries(names.filter(k=>k in data).map(k=>[k,data[k]])));
    },
    async set(items){Object.assign(data,structuredClone(items));},
    async remove(keys){for(const key of [keys].flat())delete data[key];},
    async getBytesInUse(){return 0;},
  });
  const calls=[];
  let wall=cutoff-1;
  const ctx=vm.createContext({
    chrome:{storage:{local:area(values),session:area({}),onChanged:{addListener(){}},
      managed:{get:(_keys,cb)=>cb({enabled:true,deploymentMode:'managed',cloudEndpoint:scope.apiBase,managedDeviceToken:'fixture-only'})}},
      runtime:{id:'isolated',getManifest:()=>({version:'1.7.83.1'}),getURL:path=>'chrome-extension://isolated/'+path}},
    crypto,TextEncoder,TextDecoder,URL,URLSearchParams,AbortController,DOMException,setTimeout,clearTimeout,
    console,structuredClone,atob,btoa,queueMicrotask,
    Date:class extends Date {
      constructor(...args){super(...(args.length?args:[wall]));}
      static now(){return wall;}
      getFullYear(){return new Date(this.getTime()+28800000).getUTCFullYear();}
      getMonth(){return new Date(this.getTime()+28800000).getUTCMonth();}
      getDate(){return new Date(this.getTime()+28800000).getUTCDate();}
    },
    fetch:async (url,options)=>{
      if(url==='chrome-extension://isolated/deployment-profile.json')return {ok:true,json:async()=>({mode:'managed'})};
      assert.equal(new URL(url).origin,scope.apiBase);
      const path=url.slice(scope.apiBase.length);
      assert.match(path,/^\/device\/(stats-integrity\/v1\?|accounts\/v2\/)/);
      calls.push(path);
      return fixture.dispatch({...params,path,method:options.method,headers:options.headers,
        body:options.body?JSON.parse(options.body):undefined});
    },
  });
  vm.runInContext(built.outputFiles[0].text,ctx);
  // 从空存储走真实绑定和原段待传检查，禁止预填账本范围绕过新装时的空队列。
  const bound=await ctx.ext.cloudBind(null,{profile_id:scope.profileId,device_id:device,device_token:fixture.browserToken});
  assert.equal(bound.success,true,bound.error);
  assert.deepEqual(values.ledger_binding_scope_v1,scope);
  const pending=await ctx.ext.uploadUsageSegmentsV1({enabled:true});
  assert.equal(pending.failed,0);
  assert.equal(pending.pendingCount,0);
  assert.equal(calls.length,0);
  // 同毫秒事件与旧绑定可能交叠，原有切换保护必须拒绝。同日下一轮才允许发布。
  const cutover=await ctx.ext.uploadTodayUsageStatsSnapshotV1({enabled:true});
  assert.equal(cutover.deviceAccountV2?.reason,'empty_usage_day_not_publishable');
  assert.ok(calls.every(path=>!path.includes('/manifests')));
  wall=cutoff;
  return {sync:()=>ctx.ext.uploadTodayUsageStatsSnapshotV1({enabled:true}),calls,values};
}

await testPublishedEvidence({formalDeviceEndpoint:true,
  fixtureOptions:{weekStart:'2026-12-21',now,dayRestMinutes:120,weekRestMinutes:900,parentPreview:true},
  coverage:async({fixture,browserParams,appPublish,webRaw,webPublish,exec,dates,snapshot,inactiveUser})=>{
    const {gd,rd,childId,machineId}=fixture;
    const today=dates.at(-1);
    assert.equal(today,'2026-12-24');
    await exec(gd,'ALTER TABLE devices ADD COLUMN last_recovered_at INTEGER');
    await exec(gd,'DROP TABLE device_access_audit_v1');
    for (const name of ['005_stats_v1','011_hourly_stats_v1','013_managed_target_stats_v1','017_device_access_audit_v1','025_account_reconciliation_v2']){
      const sql=await readFile(new URL('../../workers/migrations/'+name+'.sql',import.meta.url),'utf8');
      const create=sql.replace(/--[^\n]*/g,'').split(';').map(s=>s.trim()).filter(s=>s.startsWith('CREATE TABLE'));
      await gd.batch(create.map(s=>gd.prepare(s)));
    }
    const history=[12448,8374,784];
    for(const [i,seconds] of history.entries()){
      await webPublish(dates[i],2,[await webRaw(seconds,1,dates[i])]);
      await appPublish(dates[i],2);
    }
    // 去掉通用夹具预填的空发布，模拟当天从无网页账开始。
    for(const table of ['device_account_heads_v2','device_account_manifests_v2'])
      await exec(gd,'DELETE FROM '+table+' WHERE profile_id=? AND date=?',childId,today);
    await appPublish(today,2,{special:18,study:4});
    const raw=async()=> (await gd.prepare('SELECT * FROM usage_segments_v1 ORDER BY id').all()).results;
    const beforeRaw=await raw();
    const heads=async()=>gd.prepare('SELECT revision,raw_fact_count FROM device_account_manifests_v2 WHERE id IN (SELECT manifest_id FROM device_account_heads_v2 WHERE date=?)').bind(today).first();
    const read=async()=>{
      // 独立的请求审计允许异步追加，比较其余业务表。原段另作逐行核对。
      const business=async()=>{
        const [state,...published]=await snapshot();
        const audit=state.guardian.splice(5,1)[0];
        assert.ok(audit.every(row=>row.device_id===device));
        return [state,...published];
      };
      const before=await business();
      const parent=await fixture.manage();
      const child=await fixture.read({...browserParams,path:'/device/usage-plan-week/v1?contract=usage-plan-execution-v1'});
      assert.equal(parent.status,200,JSON.stringify(parent.data));
      assert.equal(child.status,200,JSON.stringify(child.data));
      const view=parent.data.occupancy;
      assert.deepEqual(parent.data.occupancyByWeek[dates[0]],view);
      assert.deepEqual(child.data.occupancy.displayBounds,view.displayBounds);
      assert.deepEqual(child.data.occupancy.days,view.days);
      assert.deepEqual(history.map((_,i)=>view.days[dates[i]].restSeconds),history);
      assert.deepEqual(await business(),before);
      return view;
    };
    const scope={childId,bindingId:device,policyVersion:1};
    const engine=createUsagePlanExecution({readScope:async()=>scope});
    const control=async(reasons,confirmed)=>{
      const res=await fixture.read({...browserParams,headers:{Accept:accept}});
      assert.equal(res.status,200,JSON.stringify(res.data));
      const {plan,proof}=res.data;
      assert.equal(plan.balance.confirmed,confirmed);
      assert.equal('displayBounds' in plan.balance,false);
      assert.deepEqual((await fixture.read(browserParams)).data,plan);
      assert.ok(await validateUsagePlanBudgetProof(proof,plan));
      const machine=await fixture.read({headers:{Accept:accept}});
      assert.equal(machine.status,200,JSON.stringify(machine.data));
      assert.deepEqual(machine.data.plan.balance,plan.balance);
      const native=await validateUsagePlanBudgetProof(machine.data.proof,machine.data.plan);
      assert.ok(native);
      for(const field of ['dayRestFloorSeconds','weekRestFloorSeconds','compositeFloorSeconds'])
        assert.equal(native[field],proof[field],field);
      assert.ok(['adopted','unchanged'].includes(await engine.adoptAuthenticated(plan,scope)));
      const selection={...engine.select(now,scope),proof};
      assert.deepEqual(usagePlanFacts(selection,'rest').reasons,reasons);
      assert.deepEqual(usagePlanFacts(selection,'study').reasons,[]);
      return plan.balance;
    };
    const partial=await read();
    assert.equal(partial.weekRemainingSeconds,null);
    assert.equal(partial.days[today].status,'unconfirmed');
    assert.equal(partial.displayBounds.weekUsedSecondsLowerBound,21606);
    assert.equal(partial.displayBounds.weekRemainingSecondsUpperBound,32394);
    assert.equal(partial.displayBounds.todayAvailableSecondsUpperBound,7200);
    assert.equal((await control([],false)).dayRemainingSeconds,null);
    const browser=await emptyBrowser(fixture,browserParams);
    const result=await browser.sync();
    assert.equal(result.deviceAccountV2?.published,true,JSON.stringify({result,calls:browser.calls}));
    assert.equal(result.deviceAccountV2.reconciliationStatus,'matched');
    assert.deepEqual(await heads(),{revision:1,raw_fact_count:0});
    assert.equal(browser.values.device_account_v2_state.byDate[today].status,'published');
    const calls=browser.calls.length;
    await browser.sync();
    assert.equal(browser.calls.length,calls);
    const empty=await read();
    assert.equal(empty.days[today].restSeconds,0);
    assert.equal(empty.todayAvailableSeconds,7200);
    assert.equal(empty.weekRemainingSeconds,32394);
    assert.equal((await control([],true)).dayRemainingSeconds,7200);
    assert.deepEqual(await raw(),beforeRaw);
    console.log('PASS missing → published zero: 21606 used, 32394 weekly, 7200 daily, no fake raw or duplicate upload');

    const first=await webRaw(9,1,today);
    const withFirst=await raw();
    assert.equal((await read()).days[today].status,'unconfirmed');
    await control([],false);
    const send=async(revision,segments)=>{
      const {rows,rowCount,statsHash,rawFactCount,rawFactHash}=await buildAuditDeviceAccountFromSegments(today,segments);
      const chunks=await splitDeviceAccountRows(rows);
      const manifest={schemaVersion:2,date:today,revision,generatedAt:now-60000,rowCount,chunkCount:chunks.length,
        rawFactCount,rawFactHash,statsHash,complete:true,lossCount:0};
      const call=async(suffix,body,method='POST')=>{
        const reply=await fixture.read({...browserParams,path:'/device/accounts/v2/manifests'+suffix,method,body});
        assert.equal(reply.status,200,JSON.stringify(reply.data));
        return reply.data;
      };
      const {manifestId}=await call('',{...manifest,manifestHash:await hashDeviceAccountValue(manifest)});
      for(const chunk of chunks)await call('/'+manifestId+'/chunks/'+chunk.chunkIndex,
        {rowCount:chunk.rowCount,chunkHash:chunk.chunkHash,rows:chunk.rows},'PUT');
      return call('/'+manifestId+'/commit',{});
    };
    assert.equal((await send(2,[first])).publishedRevision,2);
    const recovered=await read();
    assert.equal(recovered.weekUsedSeconds,21615);
    assert.equal(recovered.todayAvailableSeconds,7191);
    assert.equal((await control([],true)).weekRemainingSeconds,32385);
    const conflict=await send(3,[]);
    assert.equal(conflict.publishStatus,'received_not_published');
    assert.equal(conflict.publishError,'DEVICE_ACCOUNT_ZERO_CONFLICT');
    assert.deepEqual(await heads(),{revision:2,raw_fact_count:1});
    assert.deepEqual(await read(),recovered);
    console.log('PASS late raw → pending → 9s once, newer empty cannot erase a positive account');

    const seen=value=>exec(rd,'UPDATE runtime_machine_users_v2 SET last_seen_at_ms=? WHERE machine_id=? AND local_user_id=?',
      value,machineId,inactiveUser);
    await seen(now-1000);
    for(const [revision,rest,reasons] of [[3,7190,[]],[4,7191,['dailyRest']]]){
      await appPublish(today,revision,{rest,study:4,special:18});
      const incomplete=await read();
      assert.equal(incomplete.days[today].status,'unconfirmed');
      assert.equal(incomplete.displayBounds.days[today].usedSecondsLowerBound,rest+9);
      assert.equal(incomplete.displayBounds.weekRemainingSecondsUpperBound,32394-rest-9);
      await control(reasons,false);
    }
    await seen(Date.parse(dates[0]+'T00:00:00+08:00')-1);
    const full=await read();
    assert.equal(full.days[today].restSeconds,7200);
    assert.equal(full.weekUsedSeconds,28806);
    assert.equal(full.todayAvailableSeconds,0);
    await control(['dailyRest'],true);
    assert.deepEqual(await raw(),withFirst);
    console.log('PASS partial 7199 → 7200 triggers daily limit only at cap, complete 28806 once, study unaffected');
    // 假设早几天还有其他普通应用消费，独立核对日未耗尽、周刚好到限。
    await appPublish(today,5,{study:4,special:18});
    await seen(now-1000);
    for(const [revision,extra,reasons] of [[3,32384,[]],[4,32385,['weeklyRest']]]){
      await appPublish(dates[0],revision,{rest:extra});
      const v=(await fixture.manage()).data.occupancy;
      assert.equal(v.displayBounds.weekUsedSecondsLowerBound,21615+extra);
      assert.equal(v.displayBounds.weekRemainingSecondsUpperBound,32385-extra);
      assert.equal(v.displayBounds.todayAvailableSecondsUpperBound,32385-extra);
      await control(reasons,false);
    }
    assert.deepEqual(await raw(),withFirst);
    console.log('PASS partial 53999 → 54000 triggers weekly limit independently');
  }});
