import {env} from 'cloudflare:workers';
import {expect,it} from 'vitest';
import {randomToken,sha256Hex} from '../src/crypto';
import {readBlockStatus} from '../src/applicationBlockStatus';
import {routeV2} from '../src/v2Routes';
import {projectAppPolicyForMachine} from '../src/v2Repository';
import {receiveNativeApplicationObjects,readNativeApplicationObjects,readNativeApplicationConfiguration} from '../src/nativeApplicationObjects';
import {getAppPolicy,putAppPolicy,putNativeApplicationChanges,parseAppPolicyUpdate,appPolicyEtag} from '../src/appPolicy';
import {readApplicationIdentityUsage} from '../src/applicationProductProjections';
import {usageAccountDayStart} from '@timeonchrome/app-runtime-contracts/usage-account';
import {verifyNativeApplicationObjectReceipt,type NativeApplicationObjectBatch} from '@timeonchrome/app-runtime-contracts/native-application-identification';
import type {MachineSelfResponse} from '../src/contracts';
const start=usageAccountDayStart('2026-10-15'),now=start+86400000;
it('当前身份局部保存：限额不强迫分类，分类与限额互不覆盖，公共字段及版本隔离保留',async()=>{
 const f=await fixture();await f.send();
 const target={machineId:f.machine.machineId,nativeId:'scan-app'};
 const original=await getAppPolicy(env.RUNTIME_DB,f.machine.accountId,f.childId);
 const patch=(version:number,change:Record<string,unknown>,child:string=f.childId)=>
  putNativeApplicationChanges(env.RUNTIME_DB,f.machine.accountId,child,appPolicyEtag(version),
   {nativeApplicationChanges:[{target,...change}]},now);
 const limited=await patch(original.version,{dailyQuotaMinutes:30});
 expect(limited.nativeApplications?.[0]).toMatchObject({classification:'unclassified',dailyQuotaMinutes:30,specialApplication:false});
 const classified=await patch(limited.version,{classification:'other',specialApplication:true});
 expect(classified.nativeApplications?.[0]).toMatchObject({classification:'other',dailyQuotaMinutes:30,specialApplication:true});
 const cleared=await patch(classified.version,{dailyQuotaMinutes:null});
 expect(cleared.nativeApplications?.[0]).toMatchObject({classification:'other',dailyQuotaMinutes:null,specialApplication:true});
 expect(cleared.quotas).toEqual(original.quotas);
 expect(cleared.timeWindows).toEqual(original.timeWindows);
 expect(cleared.classifications).toEqual(original.classifications);
 await expect(patch(original.version,{dailyQuotaMinutes:10})).rejects.toMatchObject({code:'APP_POLICY_CONFLICT'});
 await expect(patch(0,{dailyQuotaMinutes:10},'another-child')).rejects.toMatchObject({code:'NATIVE_APPLICATION_TARGET_NOT_FOUND'});
 await expect(patch(cleared.version,{classification:'unclassified'})).rejects.toMatchObject({code:'INVALID_NATIVE_APPLICATION_CONFIGURATION'});
});
it('公共时间段序列化顺序差异可触发旧全量保存冲突；局部保存不传递或重排公共字段',async()=>{
 const f=await fixture();await f.send();
 const original=await getAppPolicy(env.RUNTIME_DB,f.machine.accountId,f.childId);
 const timeWindows=Object.fromEntries(Object.entries(original.timeWindows).reverse().map(([day,value])=>[day,
  Object.fromEntries(Object.entries(value).reverse())]));
 const payload=JSON.stringify({...original,timeWindows});
 await env.RUNTIME_DB.prepare(`INSERT INTO runtime_child_app_policy_versions_v1(account_id,child_id,version,payload_json,payload_hash,effective_at_ms,created_at_ms)
 VALUES(?1,?2,1,?3,?4,0,0)`).bind(f.machine.accountId,f.childId,payload,await sha256Hex(payload)).run();
 const current=await getAppPolicy(env.RUNTIME_DB,f.machine.accountId,f.childId);
 const entry={target:{machineId:f.machine.machineId,nativeId:'scan-app'},classification:'other',specialApplication:false,dailyQuotaMinutes:null};
 const normalized=parseAppPolicyUpdate({...current,nativeApplications:[entry]});
 expect(normalized.timeWindows).toEqual(current.timeWindows);
 expect(JSON.stringify(normalized.timeWindows)).not.toBe(JSON.stringify(current.timeWindows));
 await expect(putAppPolicy(env.RUNTIME_DB,f.machine.accountId,f.childId,appPolicyEtag(1),normalized,now))
  .rejects.toMatchObject({code:'SHARED_ACCESS_CONFIG_OWNED_BY_GUARDIAN'});
 const saved=await putNativeApplicationChanges(env.RUNTIME_DB,f.machine.accountId,f.childId,appPolicyEtag(1),
  {nativeApplicationChanges:[{target:entry.target,classification:'other',specialApplication:false}]},now);
 expect(JSON.stringify(saved.timeWindows)).toBe(JSON.stringify(current.timeWindows));
 expect(saved.quotas).toEqual(current.quotas);
});
it('未配置保持未归类；禁止主动设为未归类或删除已归类设置，允许改为其他时间', async()=>{
 const f=await fixture();await f.send();
 const current=await getAppPolicy(env.RUNTIME_DB,f.machine.accountId,f.childId);
 const target={machineId:f.machine.machineId,nativeId:'scan-app'};
 const entry={target,classification:'unclassified',specialApplication:false,dailyQuotaMinutes:null};
 const save=(policy:typeof current,entries:unknown[])=>putAppPolicy(env.RUNTIME_DB,f.machine.accountId,f.childId,
  appPolicyEtag(policy.version),parseAppPolicyUpdate({...policy,nativeApplications:entries}),now);
 await expect(save(current,[entry])).rejects.toMatchObject({code:'APPLICATION_CLASSIFICATION_REQUIRED'});
 const classified=await save(current,[{...entry,classification:'study'}]);
 await expect(save(classified,[entry])).rejects.toMatchObject({code:'APPLICATION_CLASSIFICATION_REQUIRED'});
 await expect(save(classified,[])).rejects.toMatchObject({code:'APPLICATION_CLASSIFICATION_REQUIRED'});
 const other=await save(classified,[{...entry,classification:'other'}]);
 expect(other.nativeApplications?.[0].classification).toBe('other');
 expect(other.quotas).toEqual(current.quotas);
 expect(other.timeWindows).toEqual(current.timeWindows);
});
async function fixture(platform:MachineSelfResponse['platform']='windows'){
 const token=randomToken(''),childId=crypto.randomUUID(),localUserId='u'.repeat(64);
 const machine:MachineSelfResponse={machineId:crypto.randomUUID(),accountId:crypto.randomUUID(),platform,displayName:null,
  defaultChildId:null,desiredPolicyVersion:1,appliedPolicyVersion:0,policyState:'pending',revoked:false};
 await env.RUNTIME_DB.prepare(`INSERT INTO runtime_machines_v2(id,account_id,platform,token_hash,last_seen_at_ms,created_at_ms,updated_at_ms)
 VALUES(?1,?2,?4,?3,0,0,0)`).bind(machine.machineId,machine.accountId,await sha256Hex(token),platform).run();
 await env.RUNTIME_DB.prepare(`INSERT INTO runtime_user_assignments_v2 VALUES(?1,?2,1,?3,1,'override',0,0)`)
 .bind(machine.machineId,localUserId,childId).run();
 const batch={schemaVersion:1,childId,localUserId,assignmentVersion:1,items:[{nativeId:'scan-app',revision:1,observedAtMs:start,
  presentations:[{name:'安装扫描名称',origin:'scan',status:null,evidence:[]}]}]};
 const send=(input:unknown=batch)=>receiveNativeApplicationObjects(env.RUNTIME_DB,machine,input,now);
 const api=(path:string,method='GET',body?:unknown)=>routeV2(new Request('https://runtime.test'+path,{method,
  headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)}),env,now);
 return {machine,childId,localUserId,batch,send,api};
}
it('Mac冻结动态身份通过正式登记路由与回执，重放/同版冲突/孩子和分配隔离保持',async()=>{
 const f=await fixture('macos'),nativeId='macos:'+'a'.repeat(64);
 const input:NativeApplicationObjectBatch={...f.batch,schemaVersion:1,items:[{...f.batch.items[0],nativeId,
  presentations:[{name:'Synthetic Mac app',origin:'runtime',status:'dynamic-process',evidence:['PROCESS_NAME_FALLBACK']}]}]};
 const before=structuredClone(input);
 const post=(body:unknown=input)=>f.api('/v2/machines/applications','POST',body);
 const response=await post();expect(response?.status).toBe(200);
 const ack=await response!.json();
 expect(await verifyNativeApplicationObjectReceipt(ack,input)).toEqual(ack);
 expect(await (await post())!.json()).toEqual(ack);
 const directory=await readNativeApplicationObjects(env.RUNTIME_DB,f.machine.accountId,f.childId);
 expect(directory.items).toHaveLength(1);
 expect(directory.items[0]).toMatchObject({target:{machineId:f.machine.machineId,nativeId},platform:'macos',
  presentations:input.items[0].presentations,configuration:null});
 const config=await f.api(`/v2/machines/applications/config?localUserId=${f.localUserId}&assignmentVersion=1`);
 expect(await config!.json()).toMatchObject({childId:f.childId,applications:[]});
 const item=input.items[0],presentation=item.presentations[0];
 await expect(post({...input,items:[{...item,presentations:[{...presentation,name:'Conflict'}]}]}))
  .rejects.toMatchObject({code:'NATIVE_APPLICATION_REVISION_CONFLICT'});
 for(const changed of [{nativeId:'macos:bad'}, {presentations:[{...presentation,status:'dynamic-registry'}]},
  {presentations:[{...presentation,origin:'scan'}]}])
  await expect(post({...input,items:[{...item,...changed}]})).rejects.toMatchObject({code:'INVALID_NATIVE_APPLICATION_OBJECT'});
 await expect(post({...input,childId:'other'})).rejects.toMatchObject({code:'NATIVE_APPLICATION_SCOPE_CHANGED'});
 expect((await readNativeApplicationObjects(env.RUNTIME_DB,'other-account',f.childId)).items).toEqual([]);
 await env.RUNTIME_DB.prepare(`INSERT INTO runtime_user_assignments_v2 VALUES(?1,?2,2,'new-child',1,'override',1,1)`)
  .bind(f.machine.machineId,f.localUserId).run();
 await expect(post()).rejects.toMatchObject({code:'NATIVE_APPLICATION_SCOPE_CHANGED'});
 expect((await readNativeApplicationObjects(env.RUNTIME_DB,f.machine.accountId,'new-child')).items).toEqual([]);
 expect(input).toEqual(before);
});
it('无实例或capture，扫描和动态身份均可登记；对象、配置与机器消费者使用同一target',async()=>{
 const f=await fixture();const ack=await f.send();expect(ack.items[0]).toMatchObject({nativeId:'scan-app',revision:1});
 expect(await f.send()).toEqual(ack);
 const read=await readNativeApplicationObjects(env.RUNTIME_DB,f.machine.accountId,f.childId);
 expect(read.items).toMatchObject([{target:{machineId:f.machine.machineId,nativeId:'scan-app'},presentations:[{origin:'scan',status:null}],configuration:null}]);
 const current=await getAppPolicy(env.RUNTIME_DB,f.machine.accountId,f.childId);
 const configuration={target:read.items[0].target,classification:'study',specialApplication:false,dailyQuotaMinutes:null};
 const saved=await putAppPolicy(env.RUNTIME_DB,f.machine.accountId,f.childId,appPolicyEtag(current.version),
  parseAppPolicyUpdate({...current,nativeApplications:[configuration]}),now);
 expect((await f.api(`/v2/machines/applications/config?localUserId=${f.localUserId}&assignmentVersion=1`))?.status).toBe(200);
 expect(await readNativeApplicationConfiguration(env.RUNTIME_DB,f.machine,f.localUserId,1)).toMatchObject({childId:f.childId,version:saved.version,applications:[configuration]});
 const legacy=await putAppPolicy(env.RUNTIME_DB,f.machine.accountId,f.childId,appPolicyEtag(saved.version),
  parseAppPolicyUpdate({classifications:saved.classifications,quotas:saved.quotas}),now+1);
 expect(legacy.nativeApplications).toEqual([configuration]);
 expect(projectAppPolicyForMachine(legacy,true,true)).not.toHaveProperty('nativeApplications');
 expect(legacy.nativeApplications).toEqual([configuration]);
 expect((await readNativeApplicationObjects(env.RUNTIME_DB,f.machine.accountId,f.childId)).items[0].configuration).toEqual(configuration);
 expect(await env.RUNTIME_DB.prepare('SELECT COUNT(*) n FROM runtime_program_instances_v1 WHERE machine_id=?').bind(f.machine.machineId).first('n')).toBe(0);
});
it('版本替换、同版冲突、来源/孩子隔离和改绑不会重标旧对象',async()=>{
 const f=await fixture();await f.send();
 await expect(f.send({...f.batch,items:[{...f.batch.items[0],presentations:[{...f.batch.items[0].presentations[0],name:'冲突'}]}]})).rejects.toMatchObject({code:'NATIVE_APPLICATION_REVISION_CONFLICT'});
 await f.send({...f.batch,items:[{...f.batch.items[0],revision:2,presentations:[{...f.batch.items[0].presentations[0],name:'新名称'}]}]});
 expect((await f.send()).items[0].revision).toBe(2);
 await expect(f.send({...f.batch,childId:'other'})).rejects.toMatchObject({code:'NATIVE_APPLICATION_SCOPE_CHANGED'});
 expect((await readNativeApplicationObjects(env.RUNTIME_DB,'other-account',f.childId)).items).toEqual([]);
 await env.RUNTIME_DB.prepare(`INSERT INTO runtime_user_assignments_v2 VALUES(?1,?2,2,'new-child',1,'override',1,1)`).bind(f.machine.machineId,f.localUserId).run();
 await expect(f.send()).rejects.toMatchObject({code:'NATIVE_APPLICATION_SCOPE_CHANGED'});
 expect((await readNativeApplicationObjects(env.RUNTIME_DB,f.machine.accountId,'new-child')).items).toEqual([]);
 expect((await readNativeApplicationObjects(env.RUNTIME_DB,f.machine.accountId,f.childId)).items).toHaveLength(1);
});
it('同名不同ID不合并；跨孩子配置目标拒绝，动态身份并非管理资格门槛',async()=>{
 const f=await fixture();await f.send({...f.batch,items:[...f.batch.items,{...f.batch.items[0],nativeId:'dynamic-local:sample',
  presentations:[{name:'安装扫描名称',origin:'runtime',status:'dynamic-process',evidence:['PROCESS_NAME_FALLBACK']}]}]});
 expect((await readNativeApplicationObjects(env.RUNTIME_DB,f.machine.accountId,f.childId)).items).toHaveLength(2);
 const current=await getAppPolicy(env.RUNTIME_DB,f.machine.accountId,'other-child');
 await expect(putAppPolicy(env.RUNTIME_DB,f.machine.accountId,'other-child',appPolicyEtag(0),parseAppPolicyUpdate({...current,
  nativeApplications:[{target:{machineId:f.machine.machineId,nativeId:'scan-app'},classification:'other',specialApplication:false,dailyQuotaMinutes:null}]}),now))
 .rejects.toMatchObject({code:'NATIVE_APPLICATION_TARGET_NOT_FOUND'});
});
it('同机器同孩子两个受保护用户独立revision1，同target汇成一个管理对象，不覆盖另一来源',async()=>{
 const f=await fixture();await f.send();const second='v'.repeat(64);
 await env.RUNTIME_DB.prepare(`INSERT INTO runtime_user_assignments_v2 VALUES(?1,?2,1,?3,1,'override',0,0)`)
 .bind(f.machine.machineId,second,f.childId).run();
 await f.send({...f.batch,localUserId:second,items:[{...f.batch.items[0],presentations:[{...f.batch.items[0].presentations[0],name:'另一用户名称'}]}]});
 const directory=await readNativeApplicationObjects(env.RUNTIME_DB,f.machine.accountId,f.childId);
 expect(directory.items).toHaveLength(1);expect(directory.items[0].presentations.map(p=>p.name).sort()).toEqual(['另一用户名称','安装扫描名称'].sort());
 expect(await env.RUNTIME_DB.prepare('SELECT COUNT(*) n FROM runtime_native_application_objects_v1 WHERE machine_id=?').bind(f.machine.machineId).first('n')).toBe(2);
 expect((await f.send()).items[0].revision).toBe(1);
});
it('仅新身份配置不重建旧目录/Firefox投影；公共时间段变化仍明确拒绝',async()=>{
 const f=await fixture();await f.send();const empty=await getAppPolicy(env.RUNTIME_DB,f.machine.accountId,f.childId);
 const legacy={classifications:[{platform:'windows',runtimeIdentity:'firefox-existing',displayName:'Firefox',classification:'blocked'}],
  quotas:empty.quotas,timeWindows:empty.timeWindows,
  applicationKnowledge:{schemaVersion:4,version:7,products:[],rules:[],ownershipRules:[],bindings:[]},
  programInstanceExecutionPolicy:{schemaVersion:1,catalogVersion:7,blockedProducts:[{productId:'firefox-existing',suspectedMatchers:[]}]}};
 const payload=JSON.stringify(legacy);
 await env.RUNTIME_DB.prepare(`INSERT INTO runtime_child_app_policy_versions_v1(account_id,child_id,version,payload_json,payload_hash,effective_at_ms,created_at_ms)
 VALUES(?1,?2,1,?3,?4,0,0)`).bind(f.machine.accountId,f.childId,payload,await sha256Hex(payload)).run();
 const current=await getAppPolicy(env.RUNTIME_DB,f.machine.accountId,f.childId);
 const nativeApplications=[{target:{machineId:f.machine.machineId,nativeId:'scan-app'},classification:'study',specialApplication:false,dailyQuotaMinutes:null}];
 const saved=await putAppPolicy(env.RUNTIME_DB,f.machine.accountId,f.childId,appPolicyEtag(1),parseAppPolicyUpdate({
  classifications:current.classifications,quotas:current.quotas,timeWindows:current.timeWindows,nativeApplications}),now);
 expect(saved.classifications).toEqual(current.classifications);
 expect(saved.applicationKnowledge).toEqual(current.applicationKnowledge);expect(saved.programInstanceExecutionPolicy).toEqual(current.programInstanceExecutionPolicy);
 const changed=JSON.parse(JSON.stringify(current.timeWindows));changed.monday.study=[{start:'08:00',end:'12:00'}];
 await expect(putAppPolicy(env.RUNTIME_DB,f.machine.accountId,f.childId,appPolicyEtag(saved.version),parseAppPolicyUpdate({
  classifications:current.classifications,quotas:current.quotas,timeWindows:changed,nativeApplications}),now+1))
 .rejects.toMatchObject({code:'SHARED_ACCESS_CONFIG_OWNED_BY_GUARDIAN'});
});
it('旧投影接收退出但当前扫描身份和配置仍独立可用',async()=>{
 const f=await fixture();await f.send();
 for(const action of ['native-projection','product-projection'])
  await expect(f.api('/v2/machines/application-accounts/manifests/aa1_'+'a'.repeat(64)+'/'+action,'PUT',{})).rejects.toMatchObject({status:404,code:'APPLICATION_ACCOUNT_NOT_FOUND'});
 expect((await readNativeApplicationObjects(env.RUNTIME_DB,f.machine.accountId,f.childId)).items).toMatchObject([
  {target:{machineId:f.machine.machineId,nativeId:'scan-app'},presentations:[{origin:'scan'}]}]);
 const empty=await readApplicationIdentityUsage(env.RUNTIME_DB,f.machine.accountId,f.childId,start,now);
 expect(empty.applications).toEqual([]);expect(empty.instances).toEqual([]);
});

async function exactBlockFixture() {
 const f=await fixture('macos'),db=env.RUNTIME_DB;
 const {accountId,machineId}=f.machine;
 const token=randomToken('');
 await db.prepare(`INSERT INTO runtime_browser_sessions_v1
  (token_hash,account_id,children_json,created_at_ms,expires_at_ms,revoked_at_ms,last_used_at_ms)
  VALUES(?1,?2,?3,0,?4,NULL,0)`).bind(await sha256Hex(token),accountId,JSON.stringify([{id:f.childId,name:'child'}]),now+60000).run();
 await db.prepare(`INSERT INTO runtime_machine_users_v2
  (machine_id,local_user_id,display_name,first_seen_at_ms,last_seen_at_ms) VALUES(?1,?2,'user',0,0)`).bind(machineId,f.localUserId).run();
 const old=await getAppPolicy(db,accountId,f.childId);
 const previous={platform:'windows',runtimeIdentity:'prior',displayName:'prior',classification:'study'};
 const current={classifications:[previous],quotas:old.quotas,
  timeWindows:Object.fromEntries(Object.entries(old.timeWindows).reverse()),
  resolvedApplications:[{...previous,runtimeIdentity:'component',classification:'composite'}],
  weekReclassification:{fromMs:0,toMs:604800000,applications:[previous]},
  applicationKnowledge:{schemaVersion:2,version:9,products:[],rules:[],bindings:[]},
  nativeApplications:[{target:{machineId,nativeId:'existing'},classification:'blocked',specialApplication:false,dailyQuotaMinutes:30}]};
 const payload=JSON.stringify(current);
 await db.prepare(`INSERT INTO runtime_child_app_policy_versions_v1
  (account_id,child_id,version,payload_json,payload_hash,effective_at_ms,created_at_ms)
  VALUES(?1,?2,1,?3,?4,0,0)`).bind(accountId,f.childId,payload,await sha256Hex(payload)).run();
 const entries=['a','b','c'].map(d=>({platform:'macos',runtimeIdentity:'macos:'+d.repeat(64),displayName:'Same',classification:'blocked'}));
 for(const [i,entry] of entries.entries()){
  const binaryHash=(i===2?'e':'d').repeat(64);
  const evidence={...entry,values:{binaryHash},verifiedFields:['binaryHash'],discovery:{role:'application'}};
  await db.prepare(`INSERT INTO runtime_application_inventory_v1
   (machine_id,local_user_id,platform,runtime_identity,display_name,evidence_json,status,first_seen_at_ms,last_seen_at_ms)
   VALUES(?1,?2,'macos',?3,'Same',?4,'runtimeObserved',0,0)`).bind(machineId,f.localUserId,entry.runtimeIdentity,JSON.stringify(evidence)).run();
  if(i===1)continue;
  await db.prepare(`INSERT INTO runtime_program_instances_v1(machine_id,instance_id,descriptor_json,evidence_revision,evidence_json,evidence_hash,updated_at_ms)
   VALUES(?1,?2,'{}',1,?3,'hash',0)`).bind(machineId,binaryHash,JSON.stringify({verified:{binaryHash}})).run();
  await db.prepare('INSERT INTO runtime_program_instance_scopes_v1 VALUES(?1,?2,?3,?4,1)')
   .bind(f.childId,machineId,binaryHash,f.localUserId).run();
 }
 const body={classifications:[previous,...entries.slice(0,2)],quotas:old.quotas,timeWindows:old.timeWindows};
 const put=(value:unknown=body,child=f.childId)=>routeV2(new Request('https://runtime.test/v2/module/app-policy?childId='+child,
  {method:'PUT',headers:{authorization:'RuntimeSession '+token,'content-type':'application/json','If-Match':appPolicyEtag(1)},body:JSON.stringify(value)}),env,now);
 return {f,db,entries,current,body,put,accountId,machineId};
}
it('精确黑名单只追加已核验的同一文件身份，保留非目标字段并通过机器策略下发',async()=>{
 const {put,db,f,accountId,current,body}=await exactBlockFixture();
 const response=await put();
 expect(response?.status).toBe(200);
 expect(response?.headers.get('etag')).toBe(appPolicyEtag(2));
 const saved=await getAppPolicy(db,accountId,f.childId);
 expect(saved).toEqual({...current,version:2,effectiveAtMs:now,classifications:body.classifications});
 expect(JSON.stringify(saved.timeWindows)).toBe(JSON.stringify(current.timeWindows));
 const machine=await f.api('/v2/machines/policy');
 expect(await machine!.json()).toMatchObject({appPolicies:[{childId:f.childId,policy:{version:2,classifications:body.classifications}}]});
 await expect(put()).rejects.toMatchObject({code:'APP_POLICY_CONFLICT'});
});
it('同名异文件、其他孩子、时段与配额变更、过期分配均不能提交局部规则',async()=>{
 const {put,db,body,entries,accountId,machineId,f}=await exactBlockFixture();
 await expect(put({...body,classifications:[...body.classifications,entries[2]]})).rejects.toMatchObject({code:'APP_POLICY_BLOCK_SCOPE_CONFLICT'});
 await expect(put(body,crypto.randomUUID())).rejects.toMatchObject({code:'CHILD_NOT_FOUND'});
 const changed=structuredClone(body);
 changed.timeWindows.monday.study=[{start:'08:00',end:'09:00'}];
 await expect(put(changed)).rejects.toMatchObject({code:'SHARED_ACCESS_CONFIG_OWNED_BY_GUARDIAN'});
 await expect(put({...body,quotas:{...body.quotas,weeklyRestrictedEntertainmentMinutes:23}}))
  .rejects.toMatchObject({code:'SHARED_ACCESS_CONFIG_OWNED_BY_GUARDIAN'});
 await db.prepare(`INSERT INTO runtime_user_assignments_v2 VALUES(?1,?2,2,?3,1,'override',0,0)`).bind(machineId,f.localUserId,'another').run();
 await expect(put()).rejects.toMatchObject({code:'APP_POLICY_BLOCK_SCOPE_CONFLICT'});
 expect((await getAppPolicy(db,accountId,f.childId)).version).toBe(1);
});

// 使用真实认证路由与隔离 D1，禁止把统计版本或机器 ACK 作为程序执行证明。
async function expectBlockConflict(result:Promise<Response|null|undefined>) {
 const response=await result;
 expect(response?.status).toBe(200);
 expect(await response!.json()).toMatchObject({success:true,nativeApplicationControlAccepted:false,
   nativeApplicationControlError:'APPLICATION_BLOCK_STATUS_CONFLICT'});
}
async function blockFixture(platform:MachineSelfResponse['platform']) {
 const f=await fixture(platform),db=env.RUNTIME_DB,{machineId,accountId}=f.machine,token=randomToken('');
 await f.send();
 await db.prepare(`INSERT INTO runtime_browser_sessions_v1
  (token_hash,account_id,children_json,created_at_ms,expires_at_ms,last_used_at_ms)
  VALUES(?1,?2,?3,0,?4,0)`).bind(await sha256Hex(token),accountId,JSON.stringify([{id:f.childId,name:'child'}]),now+1500000).run();
 await db.prepare(`INSERT INTO runtime_machine_users_v2
  (machine_id,local_user_id,display_name,first_seen_at_ms,last_seen_at_ms) VALUES(?1,?2,'user',0,0)`).bind(machineId,f.localUserId).run();
 const session={authorization:'RuntimeSession '+token,'content-type':'application/json'};
 const target={machineId,nativeId:'scan-app'};
 const edit=(version:number,change:object)=>routeV2(new Request('https://runtime.test/v2/module/app-policy?childId='+f.childId,
  {method:'PUT',headers:{...session,'if-match':appPolicyEtag(version)},body:JSON.stringify({nativeApplicationChanges:[{target,...change}]})}),env,now);
 const get=async(path:string,time=now)=>(await routeV2(new Request('https://runtime.test/v2/module/'+path,
   {headers:session}),env,time))!.json();
 const devices=(time=now)=>get('machines/'+machineId+'/users',time);
 const objects=(time=now)=>get('applications?childId='+f.childId,time);
 const caps=['native-application-control-status-v1','native-application-control-v2'];
 const heartbeat=(extra:object={})=>f.api('/v2/machines/heartbeat','POST',{
   serviceVersion:'test',...(platform==='windows'?{windowsVersion:'10'}:{osVersion:'15.0'}),
   architecture:'x64',tamperCount:0,policyState:'applied',capabilities:caps,...extra});
 const application=(sequence:number,configurationVersion:number,state:string)=>({schemaVersion:3,sequence,users:[
  {localUserId:f.localUserId,assignmentVersion:1,configurationVersion,items:[{nativeId:'scan-app',state,
   resultId:['terminated','exit_unconfirmed','failed'].includes(state)?'e'.repeat(32):null}]}]});
 const report=(sequence:number,configurationVersion:number,state:string)=>heartbeat({nativeApplicationControl:application(sequence,configurationVersion,state)});
 return {...f,edit,devices,objects,heartbeat,application,report,caps,target};
}
for(const platform of ['windows','macos'] as const)it(platform+' 黑名单局部保存、协商、采用、复判、撤销与旧目录状态并存',async()=>{
 const f=await blockFixture(platform);
 const before=await f.api('/v2/machines/policy');
 expect((await before!.json() as {capabilities:string[]}).capabilities).not.toContain(f.caps[1]);
 expect((await f.heartbeat())?.status).toBe(200);
 const after=await f.api('/v2/machines/policy');
 expect(after!.headers.get('etag')).not.toBe(before!.headers.get('etag'));
 expect(await after!.json()).toMatchObject({capabilities:expect.arrayContaining(f.caps)});
 expect((await f.edit(0,{classification:'blocked',specialApplication:true,dailyQuotaMinutes:35}))?.status).toBe(200);
 await expect(f.edit(0,{classification:'study'})).rejects.toMatchObject({status:412});
 const config=async()=>(await f.api('/v2/machines/applications/config?localUserId='+f.localUserId+'&assignmentVersion=1'))!.json();
 expect(await config()).toMatchObject({version:1,applications:[{target:f.target,classification:'blocked'}]});
 expect(await f.devices()).toMatchObject({users:[{nativeApplicationControl:null}]});
 const legacy={schemaVersion:1,users:[{localUserId:f.localUserId,assignmentVersion:1,state:'pending',catalogVersion:null}]};
 expect((await f.heartbeat({programInstancePolicy:legacy,nativeApplicationControl:f.application(1,1,'ready')}))?.status).toBe(200);
 expect(await f.devices()).toMatchObject({users:[{programInstancePolicy:{state:'pending'},nativeApplicationControl:{
   currentState:'reported',configurationVersion:1,items:[{state:'ready',resultId:null}]}}]});
 expect((await f.report(2,1,'terminated'))?.status).toBe(200);
 expect((await f.report(2,1,'terminated'))?.status).toBe(200);
 for(const seq of [1,2])await expectBlockConflict(f.report(seq,1,'failed'));
 expect(await f.objects()).toMatchObject({items:[{control:{policyVersion:1,users:[{currentState:'reported',state:'terminated'}]}}]});
 expect(JSON.stringify(await f.objects())).not.toContain(f.localUserId);
 expect(await f.objects(now+600001)).toMatchObject({items:[{control:{users:[{currentState:'unknown',state:null}]}}]});
 expect((await f.edit(1,{classification:'other'}))?.status).toBe(200);
 expect(await config()).toMatchObject({version:2,applications:[{classification:'other',dailyQuotaMinutes:35,specialApplication:true}]});
 expect(await f.objects()).toMatchObject({items:[{control:{users:[{currentState:'pending',state:null}]}}]});
 await expectBlockConflict(f.report(3,1,'terminated'));
 await expectBlockConflict(f.report(3,2,'terminated'));
 expect((await f.report(3,2,'revoked'))?.status).toBe(200);
 expect(await f.objects()).toMatchObject({items:[{control:{users:[{currentState:'reported',state:'revoked'}]}}]});
 expect(await f.devices()).toMatchObject({users:[{programInstancePolicy:{state:'pending'},nativeApplicationControl:{items:[{state:'revoked'}]}}]});
});
it('应用状态不接受冒用、过期分配、缺项、错版、过期执行或不支持的客户端',async()=>{
 const f=await blockFixture('windows');
 await f.edit(0,{classification:'blocked'});
 await expectBlockConflict(f.report(1,1,'ready'));
 await f.heartbeat();
 const v=f.application(1,1,'ready');
 await expect(f.heartbeat({capabilities:[],nativeApplicationControl:v})).rejects.toMatchObject({status:400});
 await expectBlockConflict(f.heartbeat({nativeApplicationControl:{...v,users:[]}}));
 await expectBlockConflict(f.report(1,1,'revoked'));
 for(const patch of [{localUserId:'z'.repeat(64)},{assignmentVersion:2},{configurationVersion:2},
    {items:[{nativeId:'same-name',state:'ready',resultId:null}]}]){
  await expectBlockConflict(f.heartbeat({nativeApplicationControl:{...v,users:[{...v.users[0],...patch}]}}));
 }
 await f.report(1,1,'conflict');
 expect(await f.objects()).toMatchObject({items:[{control:{users:[{state:'conflict'}]}}]});
 await env.RUNTIME_DB.prepare('INSERT INTO runtime_user_assignments_v2 VALUES(?1,?2,2,?3,1,\'override\',0,0)')
  .bind(f.machine.machineId,f.localUserId,crypto.randomUUID()).run();
 await expectBlockConflict(f.report(2,1,'terminated'));
 expect(await f.objects()).toMatchObject({items:[{control:{users:[]}}]});
 expect(await f.devices()).toMatchObject({users:[{nativeApplicationControl:null}]});
});

// 直接使用两套 Native 真实 HeartbeatOnceAsync 的合成输出，包括未取得配置的第二分配。
import nativeSamples from './fixtures/native-block-snapshots.json';
for(const heartbeat of nativeSamples)it((heartbeat.windowsVersion?'Windows':'Mac')+' Native 原样序列化快照→Runtime→两种读取',async()=>{
 const db=env.RUNTIME_DB,f=await fixture(heartbeat.windowsVersion?'windows':'macos');
 const {machineId,accountId}=f.machine;
 const [primary,secondary]=heartbeat.nativeApplicationControl.users;
 const target={machineId,nativeId:primary.items[0].nativeId};
 await db.prepare('UPDATE runtime_user_assignments_v2 SET local_user_id=?1 WHERE machine_id=?2')
   .bind(primary.localUserId,machineId).run();
 await db.prepare("INSERT INTO runtime_user_assignments_v2 VALUES(?1,?2,?3,?4,1,'override',0,0)")
   .bind(machineId,secondary.localUserId,secondary.assignmentVersion,crypto.randomUUID()).run();
 await f.send({...f.batch,localUserId:primary.localUserId,items:[{...f.batch.items[0],nativeId:target.nativeId}]});
 await putNativeApplicationChanges(db,accountId,f.childId,appPolicyEtag(0),{nativeApplicationChanges:[{target,classification:'blocked'}]},now);
 const {nativeApplicationControl,...base}=heartbeat;
 const beat=(data:object)=>f.api('/v2/machines/heartbeat','POST',data);
 await beat(base);
 const policy=await f.api('/v2/machines/policy');
 expect(await policy!.json()).toMatchObject({capabilities:expect.arrayContaining(['native-application-control-v2'])});
 for(const attempt of [1,2])expect(await (await beat(heartbeat))!.json(),String(attempt)).toMatchObject({nativeApplicationControlAccepted:true});
 const view=await readBlockStatus(db,accountId,[machineId],now);
 expect(view.get(machineId)?.get(primary.localUserId)).toMatchObject({...primary,currentState:'reported'});
 expect(view.get(machineId)?.get(secondary.localUserId)).toMatchObject({...secondary,currentState:'pending'});
 const items=(await readNativeApplicationObjects(db,accountId,f.childId,0,now)).items;
 expect(items).toMatchObject([{target,control:{users:[{currentState:'reported',state:primary.items[0].state}]}}]);
 expect(JSON.stringify(items)).not.toContain(secondary.localUserId);
 expect((await readBlockStatus(db,'another',[machineId],now)).size).toBe(0);
 expect((await readBlockStatus(db,accountId,[machineId],now,'another-child')).size).toBe(0);
});
it('同机同孩多分配只在有实际登记的范围确认执行，解除后不等同其他来源解除',async()=>{
 const f=await blockFixture('windows'),db=env.RUNTIME_DB,second='x'.repeat(64);
 await db.prepare("INSERT INTO runtime_user_assignments_v2 VALUES(?1,?2,2,?3,1,'override',0,0)")
  .bind(f.machine.machineId,second,f.childId).run();
 await f.heartbeat();
 await f.edit(0,{classification:'blocked'});
 const report=f.application(1,1,'ready');
 report.users.push({...report.users[0],localUserId:second,assignmentVersion:2});
 await expectBlockConflict(f.heartbeat({nativeApplicationControl:report}));
 report.users[1].items=[{nativeId:'scan-app',state:'unlinked',resultId:null}];
 await f.heartbeat({nativeApplicationControl:report});
 expect(await f.objects()).toMatchObject({items:[{control:{users:[{state:'ready'}]}}]});
 await f.send({...f.batch,localUserId:second,assignmentVersion:2});
 const current=await f.objects() as {items:{control:{users:{state:string}[]}}[]};
 expect(current.items[0].control.users.map(u=>u.state).sort()).toEqual(['ready','unlinked']);
 await f.edit(1,{classification:'other'});
 expect(await f.objects()).toMatchObject({items:[{control:{users:[{state:null},{state:null}]}}]});
});

it('明确撤销需要同机同孩此前拉黑，未登记的同孩账户不占用另一账户的动作结果',async()=>{
 const f=await blockFixture('macos'),second='x'.repeat(64);
 await env.RUNTIME_DB.prepare("INSERT INTO runtime_user_assignments_v2 VALUES(?1,?2,2,?3,1,'override',0,0)")
   .bind(f.machine.machineId,second,f.childId).run();
 await f.heartbeat();
 const revoked=(version:number)=>{
  const ctl=f.application(version,version,'revoked');
  ctl.users.push({...ctl.users[0],localUserId:second,assignmentVersion:2});
  return f.heartbeat({nativeApplicationControl:ctl});
 };
 await f.edit(0,{classification:'other'});
 await expectBlockConflict(revoked(1));
 await f.edit(1,{classification:'blocked'});
 await f.edit(2,{classification:'other'});
 expect(await (await revoked(3))!.json()).toMatchObject({nativeApplicationControlAccepted:true});
 expect(await f.objects()).toMatchObject({items:[{control:{users:[{state:'revoked'}]}}]});
});
it('诊断表尚未迁移时不宣告新能力，旧客户端和基础心跳正常工作',async()=>{
 const f=await blockFixture('windows');
 await env.RUNTIME_DB.prepare('DROP TABLE runtime_application_block_status_v1').run();
 expect((await f.heartbeat())?.status).toBe(200);
 const policy=await (await f.api('/v2/machines/policy'))!.json() as {capabilities:string[]};
 expect(policy.capabilities).not.toContain(f.caps[1]);
 expect(await (await f.report(1,1,'ready'))!.json()).toMatchObject({
  success:true,nativeApplicationControlAccepted:false,nativeApplicationControlError:'APPLICATION_BLOCK_STATUS_UNAVAILABLE'});
 expect(await f.devices()).toMatchObject({users:[{nativeApplicationControl:null}]});
});

it('独立应用拉黑及撤销避免改动同文件两条临时精确规则、目录、周更正和其他应用',async()=>{
 const {f,db,put,accountId,machineId,body}=await exactBlockFixture();
 await f.send({...f.batch,items:['existing','target'].map(nativeId=>({...f.batch.items[0],nativeId}))});
 expect((await put())?.status).toBe(200);
 const before=await getAppPolicy(db,accountId,f.childId);
 const target={machineId,nativeId:'target'};
 for(const [version,classification] of [[2,'blocked'],[3,'other']] as const) {
  const saved=await putNativeApplicationChanges(db,accountId,f.childId,appPolicyEtag(version),
    {nativeApplicationChanges:[{target,classification}]},now+version);
  const expected={...before,version:version+1,effectiveAtMs:now+version,
    nativeApplications:[...before.nativeApplications!,{target,classification,specialApplication:false,dailyQuotaMinutes:null}]};
  expect(saved).toEqual(expected);
  expect(await getAppPolicy(db,accountId,f.childId)).toEqual(expected);
  const machine=await (await f.api('/v2/machines/policy'))!.json() as {appPolicies:{policy:object}[]};
  expect(machine.appPolicies[0].policy).toMatchObject({version:version+1,classifications:body.classifications});
  expect(machine.appPolicies[0].policy).not.toHaveProperty('nativeApplications');
  const config=await f.api('/v2/machines/applications/config?localUserId='+f.localUserId+'&assignmentVersion=1');
  expect(await config!.json()).toMatchObject({version:version+1,applications:expected.nativeApplications});
 }
});

it('并存报告任一结构非法不部分写入，基础字段及总长分别受限',async()=>{
 const f=await blockFixture('macos');
 await f.heartbeat();
 await f.edit(0,{classification:'blocked'});
 const nativeApplicationControl=f.application(1,1,'terminated');
 const programInstancePolicy={schemaVersion:1,users:[{localUserId:f.localUserId,assignmentVersion:1,state:'pending',catalogVersion:null}]};
 await expect(f.heartbeat({programInstancePolicy,nativeApplicationControl:{...nativeApplicationControl,sequence:0}})).rejects.toMatchObject({status:400});
 await expect(f.heartbeat({programInstancePolicy:{},nativeApplicationControl})).rejects.toMatchObject({status:400});
 await expect(f.heartbeat({padding:'x'.repeat(16384),nativeApplicationControl})).rejects.toMatchObject({status:413});
 await expect(f.heartbeat({nativeApplicationControl:'x'.repeat(1048576)})).rejects.toMatchObject({status:413});
 expect(await f.devices()).toMatchObject({users:[{nativeApplicationControl:null,programInstancePolicy:null}]});
});
