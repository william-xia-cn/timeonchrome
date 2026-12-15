import {prepareApplicationWeek,readPreparedWeek,sameDecisionOnConflict} from './effectiveApplicationHistory';
import {HttpError} from './http';

const capability='effective-usage-1.60.1';
type Machine={accountId:string;machineId:string;tokenHash:string};
export function beijingWeek(now:number){
  const date=new Date(now+28800000);
  return new Date(Date.UTC(date.getUTCFullYear(),date.getUTCMonth(),date.getUTCDate()-(date.getUTCDay()+6)%7)).toISOString().slice(0,10);
}

// 仅由 Guardian 的内部 Service Binding 调用，此处绝不回调 Guardian。
export async function effectiveConsumers(db:D1Database,input:Record<string,unknown>,now:number){
  const {accountId,childId,week,windows,macos,prepareHistory}=input;
  if(prepareHistory!==undefined&&prepareHistory!==true)throw new HttpError(400,'INVALID_SCOPE','统计准备请求无效。');
  if(![accountId,childId,windows,macos].every(k=>typeof k==='string'&&k.length>0&&k.length<=200)||week!==beijingWeek(now))
    throw new HttpError(400,'INVALID_SCOPE','统计来源范围无效。');
  // 只批读同一授权范围，不能提前准备历史或把待补状态解释为已就绪。
  const [pending,history,clients]=await db.batch([
    db.prepare('SELECT 1 FROM effective_app_safety_pending_v1 WHERE account=? AND child=? AND week=? LIMIT 1')
      .bind(accountId,childId,week),
    db.prepare('SELECT 1 FROM effective_app_week_history_v1 WHERE account=? AND child=? AND week=?')
      .bind(accountId,childId,week),
    db.prepare(`SELECT m.platform,m.service_version,c.adopted,c.client_version,c.revision,
    COALESCE(k.revision,0) AS current_revision,a.effective_at_ms
    FROM runtime_user_assignments_v2 a JOIN runtime_machines_v2 m ON m.id=a.machine_id
    LEFT JOIN effective_app_clock_v1 k ON k.account=m.account_id AND k.child=a.child_id
    LEFT JOIN effective_app_client_v1 c ON c.machine=a.machine_id AND c.local_user=a.local_user_id
      AND c.assignment=a.assignment_version AND c.child=a.child_id AND c.week=?1
    WHERE m.account_id=?2 AND a.child_id=?3 AND m.revoked_at_ms IS NULL AND a.protected=1
    AND NOT EXISTS (SELECT 1 FROM runtime_user_assignments_v2 n WHERE n.machine_id=a.machine_id AND
      n.local_user_id=a.local_user_id AND n.assignment_version>a.assignment_version AND n.effective_at_ms<=?4) LIMIT 129`)
    .bind(week,accountId,childId,now)
  ]);
  if(pending.results.length)return {week,count:0,ok:false,historyReady:false};
  const prepared=history.results.length>0;
  const results=clients.results as {platform:string;service_version:string;adopted:number;client_version:string;
      revision:number;current_revision:number;effective_at_ms:number}[];
  const ready=results.length<=128 && results.every(v=>v.effective_at_ms<=now&&
    v.service_version===(v.platform==='windows'?windows:macos)&&v.client_version===v.service_version
    &&v.adopted<=now&&v.adopted>now-300000&&v.revision===v.current_revision);
  if(ready&&!prepared&&prepareHistory){
    await prepareApplicationWeek(db,accountId as string,childId as string,week,now);
    // Preparation may change the stats revision. Recheck adoption on the next call.
    return {week,count:results.length,ok:false,historyReady:false};
  }
  return {week,count:results.length,ok:ready&&prepared,historyReady:prepared};
}

export type SafetyWeek={week:string;through_version:number;last_at:number};
async function settleSafetyWeek(env:Env,account:string,child:string,{week,through_version,last_at}:SafetyWeek){
  const db=env.RUNTIME_DB;
  const response=await env.GUARDIAN_COMPUTER_USAGE.fetch(new Request('https://guardian-capability/effectiveGate',{
    method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({accountId:account,childId:child,lookupWeek:week})}));
  if(!response.ok)throw Error();
  const state=await response.json() as {accountId:string;childId:string;week:string;activatedAt:number|null;checkedAt:number};
  const {activatedAt,checkedAt}=state;
  if(state.accountId!==account||state.childId!==child||state.week!==week||
     !Number.isSafeInteger(checkedAt)||checkedAt<last_at||checkedAt>Date.now()||
     (activatedAt!==null&&(!Number.isSafeInteger(activatedAt)||activatedAt>checkedAt||beijingWeek(activatedAt)!==week)))
    throw Error();
  const scope=[account,child,week,through_version];
  const where='account=?1 AND child=?2 AND week=?3 AND version<=?4';
  const batch:D1PreparedStatement[]=[];
  if(activatedAt!==null) {
    batch.push(db.prepare('INSERT OR IGNORE INTO effective_app_week_v1 VALUES(?,?,?)').bind(account,child,week));
    // 并发重试串行执行。后到的事务读不到已消费行，真实键冲突必须回滚，不可吞掉。
    batch.push(db.prepare(`INSERT INTO effective_app_decisions_v1
      (account,child,machine,native_id,classification,at_ms,version)
      SELECT account,child,machine,native_id,classification,at_ms,version
      FROM effective_app_safety_pending_v1 WHERE ${where} AND at_ms>=?5 ORDER BY version,native_id
      ${sameDecisionOnConflict}`)
      .bind(...scope,activatedAt));
  }
  // 若另一请求已核实启用，不用更早的“未启用”答复清除尚未判定的记录。
  const guard=activatedAt===null?' AND NOT EXISTS(SELECT 1 FROM effective_app_week_v1 WHERE account=?1 AND child=?2 AND week=?3)':'';
  batch.push(db.prepare(`DELETE FROM effective_app_safety_pending_v1 WHERE ${where}${guard}`).bind(...scope));
  await db.batch(batch);
}

// 现有定时器兜底，按原周和版本封顶。失败轮转，不能让一个失联范围饿死其他孩子。
export async function retrySafetyWeeks(env:Env,now:number) {
  const db=env.RUNTIME_DB;
  const {results}=await db.prepare(`SELECT account,child,week,MAX(version) AS through_version,MAX(at_ms) AS last_at
    FROM effective_app_safety_pending_v1 GROUP BY account,child,week
    ORDER BY MIN(attempted_at),account,child,week LIMIT 4`)
    .all<SafetyWeek & {account:string;child:string}>();
  await Promise.all(results.map(async row=>{
    const {account,child,week,through_version}=row;
    await db.prepare(`UPDATE effective_app_safety_pending_v1 SET attempted_at=?1
      WHERE account=?2 AND child=?3 AND week=?4 AND version<=?5`)
      .bind(now,account,child,week,through_version).run();
    try{await settleSafetyWeek(env,account,child,row);}
    catch{console.warn('APPLICATION_SAFETY_RETRY_PENDING');}
  }));
}

// 仅在统计消费路径核实待补周。按可见版本封顶，网络往返期间的新保存留给下一轮。
function pendingWeeks(db:D1Database,account:string,child:string,current:string){
  return db.prepare(`SELECT week,MAX(version) AS through_version,MAX(at_ms) AS last_at
    FROM effective_app_safety_pending_v1 WHERE account=?1 AND child=?2
    GROUP BY week ORDER BY (week=?3) DESC,week LIMIT 4`)
    .bind(account,child,current);
}

async function settlePending(env:Env,account:string,child:string,pending:SafetyWeek[]){
  for(const row of pending) {
    try{await settleSafetyWeek(env,account,child,row);}
    catch{
      throw new HttpError(409,'SOURCE_STATISTICS_UNAVAILABLE','黑名单统计决定待核。');
    }
  }
}

async function reconcilePending(env:Env,account:string,child:string,pending:SafetyWeek[]){
  await settlePending(env,account,child,pending);
  if(pending.length && await env.RUNTIME_DB.prepare('SELECT 1 FROM effective_app_safety_pending_v1 WHERE account=? AND child=? LIMIT 1')
    .bind(account,child).first())throw new HttpError(409,'SOURCE_STATISTICS_UNAVAILABLE','统计决定已变更，请重试。');
}

export async function reconcileSafety(env:Env,account:string,child:string,now:number) {
  const pending=await pendingWeeks(env.RUNTIME_DB,account,child,beijingWeek(now)).all<SafetyWeek>();
  await reconcilePending(env,account,child,pending.results);
}

// GET 补记后将全范围待补复核与周依据放进同一读视图。未消化的周或新保存留到下一次。
export async function readSettledApplicationWeek<T extends {batch:D1PreparedStatement[]}>(
  env:Env,account:string,child:string,week:string,queries:D1PreparedStatement[],
  pending:SafetyWeek[]|undefined,planReads:()=>Promise<T|null>){
  const db=env.RUNTIME_DB;
  const weeks=pending??(await pendingWeeks(db,account,child,week).all<SafetyWeek>()).results;
  // 只有可丢弃的查询计划与补记并行。计划失败仍走正常读取，补记失败不下发。
  const [,plan]=await Promise.all([
    settlePending(env,account,child,weeks),
    weeks.length?planReads().catch(()=>null):null
  ]);
  const [changed,...fresh]=await db.batch([
    db.prepare('SELECT 1 FROM effective_app_safety_pending_v1 WHERE account=? AND child=? LIMIT 1').bind(account,child),
    ...queries,...(plan?.batch??[])
  ]);
  if(changed.results.length)throw new HttpError(409,'SOURCE_STATISTICS_UNAVAILABLE','统计决定已变更，请重试。');
  return {fresh,plan};
}

export async function appGate(env:Env,account:string,child:string,now:number,activate=false){
  return resolveGate(env,account,child,now,activate?'activate':'read');
}

async function resolveGate(env:Env,account:string,child:string,now:number,mode:'read'|'activate'|'ack'){
  const week=beijingWeek(now),activate=mode!=='read',db=env.RUNTIME_DB;
  const marker=()=>db.prepare('SELECT 1 FROM effective_app_week_v1 WHERE account=? AND child=? AND week=?')
    .bind(account,child,week);
  try{
    let sticky:boolean;
    if(mode==='ack'){
      const [pending,marked]=await db.batch([pendingWeeks(db,account,child,week),marker()]);
      // 补记可改周标记和修订。只有无待补周时才复用同一批的启用标记。
      if(pending.results.length){
        await reconcilePending(env,account,child,pending.results as SafetyWeek[]);
        sticky=!!await marker().first();
      }else sticky=marked.results.length>0;
    }else{
      await reconcileSafety(env,account,child,now);
      sticky=!!await marker().first();
    }
    const response=await env.GUARDIAN_COMPUTER_USAGE.fetch(new Request('https://guardian-capability/effectiveGate',{
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({accountId:account,childId:child,activate})}));
    if(!response.ok)throw Error();
    const gate=await response.json() as {active:boolean;ready:boolean;week:string;preparing?:boolean};
    if(gate.week!==week||typeof gate.active!=='boolean'||typeof gate.ready!=='boolean'||
       (gate.preparing!==undefined&&gate.preparing!==true)||(sticky&&!gate.active))throw Error();
    if(gate.active&&!sticky)await env.RUNTIME_DB.prepare('INSERT OR IGNORE INTO effective_app_week_v1 VALUES(?,?,?)').bind(account,child,week).run();
    // ACK 在 Guardian 返回及落标后，将此检查和最终采纳复核放在同一读视图。
    if(mode!=='ack'&&await env.RUNTIME_DB.prepare('SELECT 1 FROM effective_app_safety_pending_v1 WHERE account=? AND child=? AND week=? LIMIT 1')
      .bind(account,child,week).first())throw Error();
    return gate;
  }catch{
    return {active:!!await marker().first(),ready:false,week,unknown:true};
  }
}

export async function appQuotaGuard(env:Env,account:string,child:string,now:number){
  const state=await appGate(env,account,child,now);
  if(('preparing' in state&&state.preparing)||(('unknown' in state||state.active)&&!state.ready)||
     (state.active&&!await readPreparedWeek(env.RUNTIME_DB,account,child,beijingWeek(now))))
    throw new HttpError(409,'SOURCE_STATISTICS_UNAVAILABLE','跨端统计待核。');
}

// 机器 all 读取前后复核同一份采用记录。旧端没有协商头和登记行时仍走原门禁。
// 不延长 adopted，不能把缺记录、过期或换修订的已协商客户端降级为旧端。
export async function quotaAdoption(db:D1Database,m:Machine,user:string,assignment:number,child:string,request:Request,now:number){
  const consumer=request.headers.get('X-Effective-Consumer'),version=request.headers.get('X-Effective-Version');
  const week=beijingWeek(now);
  const row=await db.prepare(`SELECT c.machine AS registered,c.adopted,c.client_version,c.revision,
    COALESCE(k.revision,0) AS current_revision,
    c.assignment=?3 AND c.child=?4 AND c.week=?5 AND c.client_version=m.service_version
      AND c.adopted<=?6 AND c.adopted>?6-300000 AS valid
    FROM runtime_machines_v2 m JOIN runtime_user_assignments_v2 a ON a.machine_id=m.id
    LEFT JOIN effective_app_client_v1 c ON c.machine=m.id AND c.local_user=a.local_user_id
    LEFT JOIN effective_app_clock_v1 k ON k.account=m.account_id AND k.child=a.child_id
    WHERE m.id=?1 AND m.account_id=?7 AND m.token_hash=?8 AND m.revoked_at_ms IS NULL
      AND a.local_user_id=?2 AND a.assignment_version=?3 AND a.child_id=?4 AND a.protected=1 AND a.effective_at_ms<=?6
      AND NOT EXISTS(SELECT 1 FROM runtime_user_assignments_v2 n WHERE n.machine_id=m.id AND n.local_user_id=?2 AND n.assignment_version>?3)
      AND NOT EXISTS(SELECT 1 FROM effective_app_safety_pending_v1 WHERE account=?7 AND child=?4 AND week=?5)`)
    .bind(m.machineId,user,assignment,child,week,now,m.accountId,m.tokenHash)
    .first<{registered:string|null;adopted:number;client_version:string;revision:number;current_revision:number;valid:number}>();
  const negotiated=consumer!==null||version!==null;
  if(row&&!row.registered&&!negotiated)return null;
  if(!row?.valid||row.revision!==row.current_revision||negotiated&&(consumer!==capability||version!==row.client_version))
    throw new HttpError(409,'SOURCE_STATISTICS_UNAVAILABLE','当前应用修订待确认。');
  return JSON.stringify([row.client_version,row.revision,row.adopted]);
}

export async function appOffer(env:Env,m:Machine,child:string,user:string,assignment:number,revision:number,request:Request,now:number){
  const version=request.headers.get('X-Effective-Version'),week=beijingWeek(now);
  if(request.headers.get('X-Effective-Consumer')!==capability||!version||!/^\d+(\.\d+){2,3}$/.test(version))return 'pending';
  const challenge=crypto.randomUUID();
  const result=await env.RUNTIME_DB.prepare(`INSERT INTO effective_app_client_v1
    SELECT m.id,?2,?3,?4,?5,?6,?7,?8,?9,NULL FROM runtime_machines_v2 m
    JOIN runtime_user_assignments_v2 a ON a.machine_id=m.id
    WHERE NOT EXISTS(SELECT 1 FROM effective_app_safety_pending_v1 WHERE account=?10 AND child=?4 AND week=?5)
      AND m.id=?1 AND m.service_version=?6 AND m.account_id=?10 AND m.revoked_at_ms IS NULL AND m.token_hash=?11
      AND a.local_user_id=?2 AND a.assignment_version=?3 AND a.protected=1 AND a.child_id=?4 AND a.effective_at_ms<=?9
      AND NOT EXISTS(SELECT 1 FROM runtime_user_assignments_v2 n WHERE n.machine_id=m.id AND n.local_user_id=?2 AND n.assignment_version>?3)
      AND COALESCE((SELECT revision FROM effective_app_clock_v1 WHERE account=?10 AND child=?4),0)=?7
    ON CONFLICT(machine,local_user) DO UPDATE SET assignment=excluded.assignment,child=excluded.child,
      week=excluded.week,client_version=excluded.client_version,revision=excluded.revision,
      challenge=excluded.challenge,issued=excluded.issued,adopted=CASE WHEN week=excluded.week AND child=excluded.child
        AND assignment=excluded.assignment AND client_version=excluded.client_version AND revision=excluded.revision THEN adopted END`)
    .bind(m.machineId,user,assignment,child,week,version,revision,challenge,now,m.accountId,m.tokenHash).run();
  if(result.meta.changes!==1)return 'pending';
  return challenge;
}

// 挑战未消费时仍要区分凭据失效、范围变化与过期回执。成功时由同一条条件查询核实。
async function rejectedAck(db:D1Database,m:Machine){
  const owner=await db.prepare('SELECT id,account_id FROM runtime_machines_v2 WHERE token_hash=? AND revoked_at_ms IS NULL')
    .bind(m.tokenHash).first<{id:string;account_id:string}>();
  if(!owner)throw new HttpError(401,'UNAUTHORIZED','Runtime machine authentication failed.');
  if(owner.id!==m.machineId||owner.account_id!==m.accountId)
    throw new HttpError(409,'EFFECTIVE_SCOPE_CHANGED','授权已变更。');
  return null;
}

export async function appAck(env:Env,m:Machine,child:string,user:string,assignment:number,input:unknown,now:number){
  const v=input as Record<string,unknown>,week=beijingWeek(now);
  if(!v||Object.keys(v).sort().join()!=='capability,challenge,revision,version,weekStart'||v.capability!==capability||
     v.weekStart!==week||typeof v.version!=='string'||typeof v.challenge!=='string'||!/^[0-9a-f-]{36}$/.test(v.challenge)
     ||!Number.isSafeInteger(v.revision))return rejectedAck(env.RUNTIME_DB,m);
  const result=await env.RUNTIME_DB.prepare(`UPDATE effective_app_client_v1 SET adopted=?1,challenge=NULL
    WHERE machine=?2 AND local_user=?3 AND assignment=?4 AND child=?5 AND week=?6 AND revision=?7 AND client_version=?8
    AND issued BETWEEN ?1-60000 AND ?1 AND challenge=?9
    AND EXISTS(SELECT 1 FROM runtime_machines_v2 m JOIN runtime_user_assignments_v2 a ON m.id=a.machine_id
      WHERE m.account_id=?10 AND m.id=?2 AND m.token_hash=?11 AND m.revoked_at_ms IS NULL AND m.service_version=?8 AND a.child_id=?5
        AND a.protected=1 AND a.local_user_id=?3 AND a.assignment_version=?4 AND a.effective_at_ms<=?1
        AND NOT EXISTS(SELECT 1 FROM runtime_user_assignments_v2 n WHERE n.machine_id=?2 AND n.local_user_id=?3 AND n.assignment_version>?4))
    AND revision=COALESCE((SELECT revision FROM effective_app_clock_v1 WHERE account=?10 AND child=?5),0)`)
    .bind(now,m.machineId,user,assignment,child,week,v.revision,v.version,v.challenge,m.accountId,m.tokenHash).run();
  if(result.meta.changes!==1)return rejectedAck(env.RUNTIME_DB,m);
  const gate=await resolveGate(env,m.accountId,child,now,'ack');
  // Guardian 可能反向准备历史并推进修订。此处必须在返回后读取，不得沿用消费挑战时的值。
  // 保留原门禁的短路行为。未启用或未就绪时不依赖历史表，门禁失败只能待核。
  const pending='unknown' in gate?'1':
    'EXISTS(SELECT 1 FROM effective_app_safety_pending_v1 WHERE account=?9 AND child=?4 AND week=?5)';
  const prepared=gate.active&&gate.ready
    ?'EXISTS(SELECT 1 FROM effective_app_week_history_v1 WHERE account=?9 AND child=?4 AND week=?5)':'0';
  const final=await env.RUNTIME_DB.prepare(`SELECT ${pending} AS pending, ${prepared} AS prepared
    FROM effective_app_client_v1
    WHERE machine=?1 AND local_user=?2 AND assignment=?3 AND child=?4 AND week=?5
      AND revision=?6 AND client_version=?7 AND adopted=?8
      AND revision=COALESCE((SELECT revision FROM effective_app_clock_v1 WHERE account=?9 AND child=?4),0)`)
    .bind(m.machineId,user,assignment,child,week,v.revision,v.version,now,m.accountId)
    .first<{pending:number;prepared:number}>();
  if(!final)return null;
  let state='pending';
  if(!('unknown' in gate)&&!final.pending){
    if(final.prepared)state='active';
    else if(!gate.preparing&&!gate.active)state='legacy';
  }
  return {state,weekStart:week,revision:v.revision};
}
