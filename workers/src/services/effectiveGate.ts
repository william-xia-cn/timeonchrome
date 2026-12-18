import type {Env} from '../db/middleware';
import type {ComputerUsageEnv} from './computerUsage';
import {getBeijingWeekForTimestamp} from './usageAccountingCorrections';

type Gate = {active:boolean; ready:boolean; week:string; preparing?:true};
type Rollout = {childId:string;week:string;web:string;windows:string;macos:string};
const cap = 'effective-usage-1.60.1';
const lifetime = 300_000;
function plan(env:Env,child:string,week:string):Rollout|null {
  try {
    const value=JSON.parse((env as Env & {EFFECTIVE_USAGE_SCOPE?:string}).EFFECTIVE_USAGE_SCOPE || 'null');
    if(value?.childId!==child || value.week!==week ||
      !['web','windows','macos'].every(k=>typeof value[k]==='string'&&/^\d+(\.\d+){2,3}$/.test(value[k])))return null;
    return value;
  }catch{return null;}
}

export const configuredWebUsageRollout=(env:Env,child:string,week:string)=>!!plan(env,child,week);

export async function activeWeb(db:D1Database,child:string,week:string) {
  return !!await db.prepare('SELECT 1 FROM effective_web_week_v1 WHERE profile_id=? AND week=?').bind(child,week).first();
}

// 从绑定清单出发，不能从本周有流量或已发回执的子集出发。
type WebClient={extension_version:string;client_version:string;adopted:number;revision:number;current_revision:number};
const webClients=`SELECT 1 AS present,d.id,c.extension_version,v.client_version,v.adopted,v.revision,
    COALESCE(k.revision,0) AS current_revision FROM devices d
    LEFT JOIN device_account_capabilities_v2 c ON c.profile_id=d.profile_id AND c.device_id=d.id
    LEFT JOIN effective_web_client_v1 v ON v.profile_id=d.profile_id AND v.device_id=d.id AND v.week=?1
    LEFT JOIN effective_web_clock_v1 k ON k.profile_id=d.profile_id
    WHERE d.profile_id=?2 AND COALESCE(d.status,'bound')='bound' AND COALESCE(d.monitoring_enabled,1)<>0`;

async function webStatus(db:D1Database,policy:Rollout,now:number) {
  const rows=await db.prepare(webClients+' LIMIT 129').bind(policy.week,policy.childId).all<WebClient>();
  return checkWebClients(rows.results,policy,now);
}
function checkWebClients(rows:WebClient[],policy:Rollout,now:number){
  return {count:rows.length,ok:rows.length<=128 && rows.every(v=>
    v.extension_version===policy.web&&v.client_version===policy.web&&v.adopted>now-lifetime&&v.adopted<=now&&v.revision===v.current_revision)};
}

export async function webGate(env:ComputerUsageEnv,child:string,now:number,activate=false,account?:string):Promise<Gate>{
  const week=getBeijingWeekForTimestamp(now).weekStart;
  const active=await activeWeb(env.DB,child,week);
  return resolveWebGate(env,child,now,activate,account,week,active);
}

// 仅 Runtime 私有激活请求。归属和周标记在同一读视图内验证，未授权时不调用终端服务。
export async function runtimeActivationGate(env:ComputerUsageEnv,child:string,account:string,now:number){
  const week=getBeijingWeekForTimestamp(now).weekStart;
  const policy=plan(env,child,week);
  // 无归属、无计划或已启用的周不预读设备。LEFT JOIN 的空行不算作设备。
  const {results}=await env.DB.prepare(`WITH owned AS (
    SELECT p.account_id,EXISTS(SELECT 1 FROM effective_web_week_v1 w WHERE w.profile_id=p.id AND w.week=?1) AS active
    FROM profiles p WHERE p.id=?2 AND p.account_id=?3
  ) SELECT owned.*,clients.* FROM owned LEFT JOIN (
    ${webClients} AND ?4=1 AND EXISTS(SELECT 1 FROM owned WHERE active=0) LIMIT 129
  ) clients ON 1`).bind(week,child,account,policy?1:0).all<WebClient&{account_id:string;active:number;present:number|null}>();
  const owned=results[0];
  if(!owned)return null;
  if(policy&&!owned.active&&!checkWebClients(results.filter(r=>r.present===1),policy,now).ok)
    return {active:false,ready:false,week,preparing:true} as Gate;
  return resolveWebGate(env,child,now,true,account,week,!!owned.active,owned.account_id);
}

async function resolveWebGate(env:ComputerUsageEnv,child:string,now:number,activate:boolean,
  account:string|undefined,week:string,active:boolean,verifiedOwner?:string):Promise<Gate>{
  const policy=plan(env,child,week);
  const unavailable={active,ready:false,week};
  if(!policy)return unavailable;
  const preparing:Gate=active?unavailable:{...unavailable,preparing:true};
  try{
    const owner=verifiedOwner??await env.DB.prepare('SELECT account_id FROM profiles WHERE id=?').bind(child).first<string>('account_id');
    if(!owner || account!==undefined&&owner!==account || !env.RUNTIME_COMPUTER_USAGE?.fetch)return preparing;
    if(activate&&!active&&verifiedOwner===undefined&&!(await webStatus(env.DB,policy,now)).ok)return preparing;
    const response=await env.RUNTIME_COMPUTER_USAGE.fetch(new Request('https://runtime-capability/effectiveConsumers',{
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({accountId:owner,childId:child,week,
        windows:policy.windows,macos:policy.macos,...(activate?{prepareHistory:true}:{})})}));
    if(!response.ok)return preparing;
    const app=await response.json() as {ok:boolean;count:number;week:string;historyReady?:boolean};
    if(app.week!==week||app.ok!==true||app.historyReady!==true||!Number.isSafeInteger(app.count)||app.count<0||app.count>128)return preparing;
    const web=await webStatus(env.DB,policy,now);
    if(!web.ok || web.count+app.count===0 || getBeijingWeekForTimestamp(Date.now()).weekStart!==week)return preparing;
    if(!active && activate)await env.DB.prepare('INSERT OR IGNORE INTO effective_web_week_v1 VALUES(?,?,?)').bind(child,week,now).run();
    return {active:active||activate,ready:true,week,...(!active&&!activate?{preparing:true as const}:{})};
  }catch{return preparing;}
}

export async function webWrites(env:Env,child:string,now:number) {
  return activeWeb(env.DB,child,getBeijingWeekForTimestamp(now).weekStart);
}

export async function webOffer(env:Env,child:string,device:string,week:string,revision:number,request:Request,now:number) {
  const version=request.headers.get('X-TimeOnChrome-Version');
  const policy=plan(env,child,week);
  if(!policy || policy.web!==version || request.headers.get('X-Effective-Consumer')!==cap)
    return await activeWeb(env.DB,child,week)?'pending':'legacy';
  const id=crypto.randomUUID();
  const res=await env.DB.prepare(`INSERT INTO effective_web_client_v1
    SELECT d.profile_id,d.id,?3,?4,?5,?6,?7,NULL FROM devices d
      JOIN device_account_capabilities_v2 c ON c.device_id=d.id AND c.profile_id=d.profile_id
      WHERE d.profile_id=?1 AND d.id=?2 AND COALESCE(d.status,'bound')='bound' AND COALESCE(d.monitoring_enabled,1)<>0
      AND c.extension_version=?4 AND COALESCE((SELECT revision FROM effective_web_clock_v1 WHERE profile_id=?1),0)=?5
    ON CONFLICT(profile_id,device_id) DO UPDATE SET week=excluded.week,client_version=excluded.client_version,
      revision=excluded.revision,challenge=excluded.challenge,issued=excluded.issued,
      adopted=CASE WHEN week=excluded.week AND client_version=excluded.client_version AND revision=excluded.revision THEN adopted END`)
    .bind(child,device,week,version,revision,id,now).run();
  return res.meta.changes===1?id:await activeWeb(env.DB,child,week)?'pending':'legacy';
}

export async function webAck(env:Env,child:string,device:string,input:any,now:number){
  const week=getBeijingWeekForTimestamp(now).weekStart;
  if(!input || Object.keys(input).sort().join()!=='capability,challenge,revision,version,weekStart' ||
      input.capability!==cap || input.weekStart!==week || !Number.isSafeInteger(input.revision) || input.revision<0 ||
      typeof input.challenge!=='string'|| !/^[0-9a-f-]{36}$/.test(input.challenge) ||
      typeof input.version!=='string'||plan(env,child,week)?.web!==input.version)return null;
  const res=await env.DB.prepare(`UPDATE effective_web_client_v1 SET adopted=?1,challenge=NULL
     WHERE profile_id=?2 AND device_id=?3 AND week=?4 AND revision=?5 AND challenge=?6 AND client_version=?7
     AND issued BETWEEN ?1-60000 AND ?1 AND revision=COALESCE((SELECT revision FROM effective_web_clock_v1 WHERE profile_id=?2),0)
     AND EXISTS(SELECT 1 FROM devices d JOIN device_account_capabilities_v2 c ON c.profile_id=d.profile_id AND c.device_id=d.id
       WHERE d.id=?3 AND d.profile_id=?2 AND COALESCE(d.status,'bound')='bound' AND COALESCE(d.monitoring_enabled,1)<>0 AND c.extension_version=?7)`)
    .bind(now,child,device,week,input.revision,input.challenge,input.version).run();
  if(res.meta.changes!==1)return null;
  const gate=await webGate(env,child,now,true);
  const clock=await env.DB.prepare('SELECT revision FROM effective_web_clock_v1 WHERE profile_id=?').bind(child).first<number>('revision');
  if((clock??0)!==input.revision)return null;
  return {state:gate.preparing?'pending':!gate.active?'legacy':gate.ready?'active':'pending',revision:input.revision,weekStart:week};
}

// 紧随本次审核的 UPDATE。同批 CAS 失败、返回待定或只改旧审核表均不生成本周决定。
export function reviewWrite(db:D1Database,child:string,ids:string[],now:number,version:number) {
  return db.prepare(`INSERT INTO effective_web_decisions_v1(profile_id,profile_version,host,request_id,client_id,decision,at_ms)
    SELECT profile_id,?4,NULL,id,client_request_id,CASE decision WHEN 'reject' THEN 'restricted' ELSE decision END,decided_at
    FROM site_classification_requests_v1 WHERE profile_id=?1 AND id IN(SELECT value FROM json_each(?2))
      AND changes()>0 AND decided_at=?3 AND decision IN ('study','composite','other','blocked','reject','restricted')
      AND EXISTS(SELECT 1 FROM profiles WHERE id=?1 AND version=?4)`).bind(child,JSON.stringify(ids),now,version);
}

export async function webPending(env:Env,child:string,now=Date.now()){
  const week=getBeijingWeekForTimestamp(now).weekStart;
  if(!await activeWeb(env.DB,child,week))return !!plan(env,child,week);
  return !(await webGate(env,child,now)).ready;
}

// 仅供既有 Guardian 服务绑定读取历史启用边界。此路径绝不触发启用或回调 Runtime。
export async function lookupApplicationWeek(db:D1Database,account:string,child:string,week:unknown,now:number) {
  const start=typeof week==='string'?Date.parse(week+'T00:00:00+08:00'):NaN;
  if(!Number.isSafeInteger(start)||start>now||getBeijingWeekForTimestamp(start).weekStart!==week)
    return Response.json({code:'INVALID_SCOPE'},{status:400});
  const row=await db.prepare(`SELECT w.activated_at FROM profiles p LEFT JOIN effective_web_week_v1 w
    ON w.profile_id=p.id AND w.week=?3 WHERE p.id=?1 AND p.account_id=?2`)
    .bind(child,account,week).first<{activated_at:number|null}>();
  if(!row)return Response.json({code:'CHILD_NOT_FOUND'},{status:404});
  return Response.json({accountId:account,childId:child,week,activatedAt:row.activated_at,checkedAt:now},
    {headers:{'cache-control':'no-store'}});
}
