import type {Env} from '../db/middleware';
import type {DeviceAccountManifestV2} from './profileAccountsV2';
import {correctionHourSlices,type UsageAccountingCorrection} from './usageAccountingCorrections';
import {readRawSegments} from './accountReconciliationV2';
import {splitSegmentByLocalHour} from '../../../extension/core/usage-segments.js';
import {hashUsageSegmentContent} from '../../../extension/core/usage-segment-integrity.js';
import {hashDeviceAccountValue} from '../../../extension/core/device-account-v2.js';

type Rows={daily:any[];hourly:any[]};
type Part={seconds:number;count:number;first:number;last:number};
const key=(period:string,subject:string,channel:string,mode:string,bucket:string|null)=>
  JSON.stringify([period,subject,channel,mode,bucket]);
const known=new Set(['study','composite','pending_composite','restricted','rest','rejected','blocked','other']);

// 只给展示行补分类。原账、配额和整周门禁各自使用原有证据，不接受这里的结果。
export async function webDisplayClassification(env:Env,account:DeviceAccountManifestV2,rows:Rows,
  changes:UsageAccountingCorrection[],budget:{left:number}):Promise<Rows>{
  // projectWeb 已单独验证更正。展示证据不可用时只保留这些明确的分类，
  // 同单元剩余秒数仍为缺失，不能把最后一个更正的标签套给整格。
  function pending():Rows{
    const verified=new Map<string,Map<string,{seconds:number;count:number}>>();
    for(const c of changes){
      if(c.channel!=='active')continue;
      for(const slice of [{hourKey:c.date,seconds:c.durationSeconds},...(rows.hourly.length?correctionHourSlices(c):[])]){
        const id=key(slice.hourKey,c.managedTargetId||'fallback:domain:'+c.domain,c.channel,c.effectiveMode,c.effectiveQuotaBucket);
        const parts=verified.get(id)??new Map();
        const part=parts.get(c.effectiveTargetClassification)??{seconds:0,count:0};
        part.seconds+=slice.seconds;part.count++;
        parts.set(c.effectiveTargetClassification,part);verified.set(id,parts);
      }
    }
    function keep(row:any){
      const id=key(row.hour_key||row.date,row.target_key,row.channel,row.mode,row.quota_bucket);
      const groups=verified.get(id);
      const out=[];
      let left=row.duration_seconds,count=row.segments_count;
      for(const [cls,p] of groups??[]){
        if(!p.seconds)continue;
        left-=p.seconds;count-=p.count;
        out.push({...row,target_classification_at_time:cls,duration_seconds:p.seconds,segments_count:p.count});
      }
      if(left<0||!groups)return [{...row,target_classification_at_time:null}];
      if(left)out.push({...row,target_classification_at_time:null,duration_seconds:left,segments_count:Math.max(0,count)});
      return out;
    }
    return {daily:rows.daily.flatMap(keep),hourly:rows.hourly.flatMap(keep)};
  }
  if(!rows.daily.length)return rows;
  const {profileId,deviceId,date,revision,manifestId,generatedAt,committedAt,rawFactCount,rawFactHash,statsHash}=account;
  if(!account.complete||account.lossCount||!Number.isSafeInteger(rawFactCount)||rawFactCount<=0||
    rawFactCount>budget.left||!manifestId||!rawFactHash||!statsHash)return pending();
  budget.left-=rawFactCount;
  try{
    // 原段可以在发布后到齐。先核实仍为同一发布指针及入库时间，再核销清单成员。
    const guard=await env.DB.prepare(`SELECT COUNT(*) AS n,
        COUNT(CASE WHEN typeof(s.uploaded_at)='integer' AND s.uploaded_at BETWEEN 1 AND ? THEN 1 END) AS received
      FROM device_account_heads_v2 h JOIN usage_segments_v1 s ON s.profile_id=h.profile_id
        AND s.device_id=h.device_id AND s.date=h.date AND s.created_at<=h.generated_at
      WHERE h.profile_id=? AND h.device_id=? AND h.date=? AND h.manifest_id=? AND h.revision=?
        AND h.generated_at=? AND h.committed_at=? AND h.raw_fact_hash=? AND h.stats_hash=?`)
      .bind(Date.now(),profileId,deviceId,date,manifestId,revision,generatedAt,committedAt,rawFactHash,statsHash)
      .first<{n:number;received:number}>();
    if(!guard||guard.n!==rawFactCount||guard.received!==rawFactCount)return pending();
    const raw=await readRawSegments(env,profileId,deviceId,date,generatedAt);
    if(raw.length!==rawFactCount||new Set(raw.map(s=>s.id)).size!==rawFactCount)return pending();
    const facts=await Promise.all(raw.map(async s=>({id:s.id,contentHash:await hashUsageSegmentContent(s)})));
    facts.sort((a,b)=>a.id.localeCompare(b.id));
    if(await hashDeviceAccountValue(facts)!==rawFactHash)return pending();

    // readManifestAccountV2 已校验原分块与 statsHash。重建后的元数据可能不同，
    // 逐一核销日/小时的域名与目标秒数，禁止仅用总秒数或小时分类推断。
    const cells=new Map<string,number>();
    for(const r of account.rows){
      const target=r.kind.endsWith('_target');
      const k=key(r.periodKey,target?r.targetKey:r.domain,r.channel,r.mode,target?r.quotaBucket:null);
      if(cells.has(k))return pending();
      cells.set(k,r.durationSeconds);
    }
    const byId=new Map(changes.map(c=>[c.segmentId,c]));
    const split=new Map<string,Map<string,Part>>();
    const start=Date.parse(date+'T00:00:00+08:00');
    for(const s of raw){
      if(!s.id||s.date!==date||!Number.isSafeInteger(s.durationSeconds)||s.durationSeconds<0||
        s.startMs<start||s.endMs>Math.min(generatedAt,start+86400000)||s.endMs<s.startMs)return pending();
      if(!s.durationSeconds)continue;
      const target=s.managedTargetId?.trim()||'fallback:domain:'+s.domain;
      const bucket=s.quotaBucketAtTime||s.mode;
      const c=byId.get(s.id);
      if(c){
        if(c.profileId!==profileId||c.deviceId!==deviceId||c.date!==date||c.channel!==s.channel||
          c.domain!==s.domain||c.durationSeconds!==s.durationSeconds||c.startMs!==s.startMs||c.endMs!==s.endMs||
          c.originalMode!==s.mode||(c.originalQuotaBucket||c.originalMode)!==bucket||
          (c.managedTargetId||'fallback:domain:'+c.domain)!==target)return pending();
        byId.delete(s.id);
      }
      const label=c?.effectiveTargetClassification??s.targetClassificationAtTime;
      const cls=known.has(label)?label:'unknown';
      for(const slice of [s,...splitSegmentByLocalHour(s)]){
        const period=slice.hourKey||date,n=slice.durationSeconds;
        if(!n)continue;
        for(const cell of [key(period,s.domain,s.channel,s.mode,null),key(period,target,s.channel,s.mode,bucket)]){
          const left=(cells.get(cell)??0)-n;
          if(left<0)return pending();
          if(left)cells.set(cell,left);else cells.delete(cell);
        }
        if(s.channel!=='active'||(slice.hourKey&&!rows.hourly.length))continue;
        const id=key(period,target,s.channel,c?.effectiveMode??s.mode,c?.effectiveQuotaBucket??bucket);
        const parts=split.get(id)??new Map<string,Part>();
        const part=parts.get(cls)??{seconds:0,count:0,first:slice.startMs,last:slice.endMs};
        part.seconds+=n;part.count++;
        part.first=Math.min(part.first,slice.startMs);part.last=Math.max(part.last,slice.endMs);
        parts.set(cls,part);split.set(id,parts);
      }
    }
    if(cells.size||byId.size)return pending();
    // 再与既有更正适配器输出逐单元核对，原对象、通道、模式和实际扣费桶不变。
    function expand(source:any[]){
      return source.flatMap(row=>{
        const id=key(row.hour_key||row.date,row.target_key,row.channel,row.mode,row.quota_bucket);
        const parts=split.get(id);
        if(!parts||[...parts.values()].reduce((n,p)=>n+p.seconds,0)!==row.duration_seconds)
          throw new Error('WEB_DISPLAY_CELL_MISMATCH');
        split.delete(id);
        return [...parts].map(([cls,p])=>({...row,target_classification_at_time:cls==='unknown'?null:cls,
          duration_seconds:p.seconds,segments_count:p.count,first_seen_at:p.first,last_seen_at:p.last}));
      });
    }
    const result={daily:expand(rows.daily),hourly:expand(rows.hourly)};
    return split.size?pending():result;
  }catch{return pending();}
}
