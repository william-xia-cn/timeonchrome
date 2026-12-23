import {effectiveConsumers,appQuotaGuard,reconcileSafety} from './effectiveGate';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { readComputerApplicationEvidence } from './computerUsageEvidence';
import { HttpError, jsonResponse, readJsonBody } from './http';
import { sha256Hex } from './crypto';
import { createNativeApplicationQuotaReads, readNativeApplicationStatisticsRangeSeconds } from './applicationStatisticsNative';
import { effectiveRevision } from './effectiveApplication';
import { verifySharedWebSourceAssignment, verifySharedWebSourceScope, resolveSharedWebSourceScope } from './sharedWebSourceBinding';
import { validateQuotaBucketsQuery,validateQuotaBucketsSnapshot,type QuotaBucketsSources } from '@timeonchrome/app-runtime-contracts/source-statistics';
import { readApplicationQuotaBuckets,readApplicationQuotaBucketsSources } from './sourceStatistics';
import { readApplicationIdentityUsage } from './applicationProductProjections';
import { readUsagePlanApplication, usagePlanApplicationScope } from './usagePlanApplication';

const statisticsRequestId=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const statisticsPublicCodes=new Set([
  'SOURCE_STATISTICS_INVALID','SOURCE_STATISTICS_UNAVAILABLE','INVALID_SCOPE','CHILD_NOT_FOUND','EFFECTIVE_SCOPE_CHANGED',
  'APPLICATION_SOURCE_UNAVAILABLE','APPLICATION_DATABASE_MEMORY_LIMIT','APPLICATION_SCHEMA_UNAVAILABLE',
  'APPLICATION_SCOPE_UNAVAILABLE','APPLICATION_STATISTICS_SOURCE_UNAVAILABLE','APPLICATION_STATISTICS_SOURCE_LIMIT',
  'APPLICATION_STATISTICS_ROW_LIMIT','APPLICATION_STATISTICS_DURATION_OVERFLOW','APPLICATION_ACCOUNT_CHILD_SCOPE_MISMATCH',
  'APPLICATION_STATISTICS_INVALID_PUBLICATION','APPLICATION_STATISTICS_CHUNKS_MISSING','APPLICATION_STATISTICS_HASH_MISMATCH',
]);

function statisticsFailureCause(error:unknown,message:string){
  if(error instanceof HttpError){
    if(error.status===409)return 'scope_changed_or_pending';
    if(error.status===400||error.status===404)return 'authorization_or_request';
    if(/_(SOURCE_LIMIT|ROW_LIMIT|DURATION_OVERFLOW)$/.test(error.code))return 'read_limit';
    if(/(PUBLICATION|CHUNKS|HASH|CHILD_SCOPE_MISMATCH)/.test(error.code))return 'publication_validation';
    return 'application_read_rejected';
  }
  if(/SQLITE_NOMEM|out of memory/i.test(message))return 'database_memory_limit';
  if(/no such (table|column)/i.test(message))return 'schema_unavailable';
  if(/timeout|timed out|deadline/i.test(message))return 'upstream_timeout';
  if(/SQLITE_BUSY|SQLITE_LOCKED/i.test(message))return 'database_busy';
  if(/D1_ERROR|SQLITE_/i.test(message))return 'database_failure';
  return 'unclassified';
}

/** Capability-bound entrypoint; this is never exposed by the public fetch router. */
export class RuntimeComputerUsageService extends WorkerEntrypoint<Env> {
  private async requireChildScope(accountId:string,childId:string,signal?:AbortSignal):Promise<void> {
    // Guardian owns the child lifecycle; v2 never populates the legacy registry.
    let owned:boolean;
    try {
      const response=await this.env.GUARDIAN_COMPUTER_USAGE.fetch(new Request('https://guardian-capability/verifyChildAccess',{
        method:'POST',headers:{'content-type':'application/json'},signal,body:JSON.stringify({accountId,childId})
      }));
      const value=await response.json() as {owned?:unknown};
      if(!response.ok||typeof value.owned!=='boolean')throw new Error('scope unavailable');
      owned=value.owned;
    }catch{throw new HttpError(503,'APPLICATION_SCOPE_UNAVAILABLE','Child ownership verification is unavailable.');}
    if(!owned)throw new HttpError(404,'CHILD_NOT_FOUND','Child was not found.');
  }
  // Only this named service capability exposes the transport, never the public
  // default fetch router. A bounded JSON response owns its request lifetime.
  async fetch(request:Request):Promise<Response> {
    const operation=new URL(request.url).pathname.slice(1);
    const started=performance.now();
    const suppliedId=operation==='getApplicationSourceStatistics'?request.headers.get('X-TimeOnChrome-Request-Id'):null;
    const requestId=suppliedId&&statisticsRequestId.test(suppliedId)?suppliedId:null;
    let statsStage='request',hasProof=false;
    const observe=(stage:string,code:string,status:number,from=started,cause?:string)=>{
      if(requestId){
        try {console.info({event:'source_statistics_runtime',requestId,source:'application',hasProof,
          stage,code,httpStatus:status,durationMs:Math.round(performance.now()-from),...(cause?{cause}:{})});}
        catch { /* 诊断异常不影响接口结果。 */ }
      }
    };
    if(request.method!=='POST'||!['effectiveConsumers','applicationEvidenceRevision','readApplicationEvidence','getApplicationUsage','getApplicationIdentityUsage',
      'verifySharedWebSourceAssignment','verifySharedWebSourceScope','getApplicationSourceStatistics','readUsagePlanApplication'].includes(operation))
      return jsonResponse({code:'METHOD_NOT_ALLOWED'},{status:405});
    try {
      const input=await readJsonBody(request,2048) as Record<string,unknown>;
      if(operation==='effectiveConsumers')return jsonResponse(await effectiveConsumers(this.env.RUNTIME_DB,input,Date.now()));
      if(operation==='verifySharedWebSourceAssignment')return jsonResponse({owned:await verifySharedWebSourceAssignment(this.env.RUNTIME_DB,input)});
      if(operation==='verifySharedWebSourceScope')return jsonResponse({owned:await verifySharedWebSourceScope(this.env.RUNTIME_DB,input)});
      if(operation==='readUsagePlanApplication') {
        if((this.env as Env & {USAGE_PLAN_PUBLISHED_EVIDENCE_ENABLED?:string}).USAGE_PLAN_PUBLISHED_EVIDENCE_ENABLED!=='true')
          return jsonResponse({code:'PLAN_PUBLISHED_EVIDENCE_DISABLED'},{status:404});
        const now=Date.now(),scope=usagePlanApplicationScope(input,now);
        const bound=request.headers.get('X-Usage-Plan-Deadline-Ms');
        const deadline=bound===null?now+5000:Number(bound);
        if(!Number.isSafeInteger(deadline)||deadline<=now)
          throw new HttpError(503,'PLAN_APPLICATION_BASIS_UNAVAILABLE','应用发布读取预算已用完。');
        const signal=AbortSignal.any([request.signal,AbortSignal.timeout(Math.min(5000,deadline-now))]);
        await this.requireChildScope(scope.accountId,scope.childId,signal);
        signal.throwIfAborted();
        const result=await readUsagePlanApplication(this.env.RUNTIME_DB,scope,now,signal,
          request.headers.get('X-Usage-Plan-Display')==='1',
          request.headers.get('X-Usage-Plan-Budget-Proof')==='1');
        await this.requireChildScope(scope.accountId,scope.childId,signal);
        signal.throwIfAborted();
        return jsonResponse(result);
      }
      if(operation==='getApplicationSourceStatistics') {
        if(typeof input.accountId!=='string'||typeof input.childId!=='string')throw new HttpError(400,'INVALID_SCOPE','统计范围无效。');
        let query;
        try{query=validateQuotaBucketsQuery(input.query);}
        catch{throw new HttpError(400,'SOURCE_STATISTICS_INVALID','统计查询无效。');}
        if(query.source!=='application'||query.scope!=='all')throw new HttpError(400,'INVALID_SCOPE','该内部入口仅提供全应用统计。');
        if(input.includeSources!==undefined&&(input.includeSources!==true||!('schemaVersion' in query)))
          throw new HttpError(400,'INVALID_SCOPE','来源分项仅支持应用配额桶。');
        const {accountId,childId}=input;
        const selector=input.applicationScope as Record<string,unknown>|undefined;
        hasProof=selector!==undefined;
        statsStage='authorization';
        const authorizedAt=performance.now();
        await this.requireChildScope(accountId,childId);
        await appQuotaGuard(this.env,accountId,childId,Date.now());
        observe(statsStage,'OK',200,authorizedAt);

        statsStage='aggregate';
        const aggregateAt=performance.now(),db=this.env.RUNTIME_DB;
        const expectedRevision=await effectiveRevision(db,accountId,childId);
        const readDay=createNativeApplicationQuotaReads(db,accountId,childId,input.includeSources===true&&!!selector);
        const snapshot=await readApplicationQuotaBuckets(db,accountId,childId,query,undefined,Date.now(),{readDay,expectedRevision});
        observe(statsStage,'OK',200,aggregateAt);
        if(input.includeSources!==true||!('schemaVersion' in query))return jsonResponse(snapshot);

        statsStage='details';
        type OptionalSources={value:QuotaBucketsSources|null;code:string};
        const missing=(code:string):OptionalSources=>({value:null,code});
        let details=missing('OPTIONAL_SCOPE_ABSENT');
        const detailsAt=performance.now();
        const budget=Math.min(1000,12000-(detailsAt-started));
        if(selector&&budget>0){
          const cancel=new AbortController();
          const signal=AbortSignal.any([cancel.signal,request.signal]);
          let timer:ReturnType<typeof setTimeout>|undefined;
          const limit=new Promise<OptionalSources>(resolve=>{
            timer=setTimeout(()=>{cancel.abort();resolve(missing('OPTIONAL_TIMEOUT'));},budget);
          });
          const run=async():Promise<OptionalSources>=>{
            const scope={accountId,childId,applicationSourceKey:selector.applicationSourceKey,assignmentVersion:selector.assignmentVersion};
            const own=await resolveSharedWebSourceScope(db,scope,signal);
            signal.throwIfAborted();
            if(!own)return missing('OPTIONAL_SCOPE_UNAVAILABLE');
            const sources=await readApplicationQuotaBucketsSources(db,accountId,childId,query,own,Date.now(),
              {signal,readDay,expectedRevision});
            signal.throwIfAborted();
            const current=await resolveSharedWebSourceScope(db,scope,signal);
            signal.throwIfAborted();
            if(!current||current.machineId!==own.machineId||current.localUserId!==own.localUserId
              ||current.assignmentVersion!==own.assignmentVersion)return missing('OPTIONAL_SCOPE_CHANGED');
            if(expectedRevision!==await effectiveRevision(db,accountId,childId))return missing('OPTIONAL_REVISION_CHANGED');
            signal.throwIfAborted();
            const consistent=sources.local!==null&&snapshot.days.every((day,index)=>
              (['study','composite','rest'] as const).every(bucket=>day.bucketsSeconds[bucket]
                ===sources.local!.days[index]!.bucketsSeconds[bucket]+(sources.other?.days[index]?.bucketsSeconds[bucket]??0)));
            return consistent?{value:sources,code:'OK'}:missing('OPTIONAL_TOTAL_MISMATCH');
          };
          try {
            details=await Promise.race([limit,run().catch(error=>missing(cancel.signal.aborted?'OPTIONAL_TIMEOUT'
              :request.signal.aborted?'OPTIONAL_CANCELED'
              :error instanceof HttpError&&error.code==='EFFECTIVE_SCOPE_CHANGED'?'OPTIONAL_REVISION_CHANGED'
              :error instanceof Error&&error.message==='APPLICATION_SOURCE_DETAIL_LIMIT'?'OPTIONAL_MATERIAL_LIMIT'
              :'OPTIONAL_UNAVAILABLE'))]);
          }finally{clearTimeout(timer);}
        }else if(selector)details=missing('OPTIONAL_TIMEOUT');
        observe(statsStage,details.code,200,detailsAt);
        return jsonResponse({snapshot,applicationSources:details.value});
      }
      if(!input||['accountId','childId','fromDate','toDate'].some(key=>typeof input[key]!=='string'||String(input[key]).length>200))
        throw new HttpError(400,'INVALID_SCOPE','Read scope is invalid.');
      const args=[input.accountId,input.childId,input.fromDate,input.toDate] as [string,string,string,string];
      if(input.secondsOnly!==undefined&&(operation!=='getApplicationUsage'||typeof input.secondsOnly!=='boolean'))
        throw new HttpError(400,'INVALID_SCOPE','Read mode is invalid.');
      const value=operation==='applicationEvidenceRevision'?await this.applicationEvidenceRevision(...args)
        :operation==='readApplicationEvidence'?await this.readApplicationEvidence(...args)
            :operation==='getApplicationIdentityUsage'?await this.getApplicationIdentityUsage(...args)
            :await this.getApplicationUsage(...args,input.secondsOnly===true);
      return jsonResponse(value);
    }catch(error){
      const message=error instanceof Error?error.message:'';
      const code=error instanceof HttpError?error.code
        :/SQLITE_NOMEM|out of memory/i.test(message)?'APPLICATION_DATABASE_MEMORY_LIMIT'
        :/no such (table|column)/i.test(message)?'APPLICATION_SCHEMA_UNAVAILABLE':'APPLICATION_SOURCE_UNAVAILABLE';
      console.error(JSON.stringify({event:'computer_application_capability_failed',code}));
      const status=error instanceof HttpError?error.status:503;
      if(operation==='getApplicationSourceStatistics')observe(statsStage,
        statisticsPublicCodes.has(code)?code:'APPLICATION_SOURCE_UNAVAILABLE',status,started,statisticsFailureCause(error,message));
      return jsonResponse({code},{status});
    }
  }
  async getApplicationIdentityUsage(accountId:string,childId:string,fromDate:string,toDate:string) {
    await this.requireChildScope(accountId,childId);
    const from=Date.parse(`${fromDate}T00:00:00+08:00`),to=Date.parse(`${toDate}T00:00:00+08:00`)+86400000;
    if(!/^\d{4}-\d{2}-\d{2}$/.test(fromDate)||!/^\d{4}-\d{2}-\d{2}$/.test(toDate)
      ||!Number.isSafeInteger(from)||!Number.isSafeInteger(to)
      ||new Date(from+28800000).toISOString().slice(0,10)!==fromDate
      ||new Date(to-86400000+28800000).toISOString().slice(0,10)!==toDate)
      throw new HttpError(400,'INVALID_RANGE','日期范围无效。');
    await reconcileSafety(this.env,accountId,childId,Date.now());
    return readApplicationIdentityUsage(this.env.RUNTIME_DB,accountId,childId,from,to);
  }
  async getApplicationUsage(accountId:string,childId:string,fromDate:string,toDate:string,secondsOnly=false) {
    await this.requireChildScope(accountId,childId);
    const from=Date.parse(`${fromDate}T00:00:00+08:00`),to=Date.parse(`${toDate}T00:00:00+08:00`)+86400000;
    if(!/^\d{4}-\d{2}-\d{2}$/.test(fromDate)||!/^\d{4}-\d{2}-\d{2}$/.test(toDate)||!Number.isFinite(from)||!Number.isFinite(to)||to<=from||to-from>7*86400000
      ||new Date(from+8*3600000).toISOString().slice(0,10)!==fromDate||new Date(to-86400000+8*3600000).toISOString().slice(0,10)!==toDate)throw new HttpError(400,'INVALID_RANGE','日期范围最多七天。');
    await reconcileSafety(this.env,accountId,childId,Date.now());
    const seconds=await readNativeApplicationStatisticsRangeSeconds(this.env.RUNTIME_DB,accountId,childId,from,to,
      {emptyAsZero:true,fixedIdentityOnly:true});
    {
      const snapshot={source:'application',fromDate,toDate,durationUnit:'seconds',
      complete:seconds.complete,totalDuration:seconds.totalDuration,availableTotalDuration:seconds.availableTotalDuration,
      days:seconds.days,
      applicationUsage:seconds.applicationUsage,
      categories:seconds.categories.map(row=>({classification:row.category,duration:row.duration})),
      applications:seconds.products.map(row=>({displayName:row.displayName,duration:row.duration,classifications:row.classifications})),
      buckets:seconds.days.flatMap(day=>fromDate===toDate?day.hours.filter(row=>row.kind==='total').map(row=>({
        startAtMs:Date.parse(`${day.date}T00:00:00+08:00`)+row.hour!*3600000,duration:row.duration}))
        :[{startAtMs:Date.parse(`${day.date}T00:00:00+08:00`),duration:day.totalDuration}]),
      statistics:{producer:'native',revision:seconds.revision,stale:!seconds.complete,
        settledThroughByDate:seconds.days.map(day=>({date:day.date,settledThroughMs:day.settledThroughMs})),
        missingDates:seconds.days.filter(day=>!day.complete).map(day=>day.date)}};
      if(secondsOnly)return snapshot;
      // Wire compatibility only: preserve old consumers' field names without
      // rebuilding the ledger or keeping a second persisted statistics model.
      const milliseconds=(duration:number|null)=>duration===null?null:duration*1000;
      return {source:'application',fromDate,toDate,durationUnit:'milliseconds',
        complete:snapshot.complete,days:snapshot.days,totalDurationMs:milliseconds(snapshot.totalDuration),
        availableTotalDurationMs:milliseconds(snapshot.availableTotalDuration),statistics:snapshot.statistics,
        categories:snapshot.categories.map(({classification,duration})=>({classification,durationMs:milliseconds(duration)})),
        applications:snapshot.applications.map(({displayName,classifications,duration})=>({displayName,classifications,
          classification:classifications?.length===1?classifications[0]:'historicalUnknown',durationMs:milliseconds(duration)})),
        buckets:snapshot.buckets.map(({startAtMs,duration})=>({startAtMs,durationMs:milliseconds(duration)}))};
    }
  }

  async applicationEvidenceRevision(accountId:string,childId:string,fromDate:string,toDate:string) {
    await this.requireChildScope(accountId,childId);
    const from=Date.parse(`${fromDate}T00:00:00+08:00`),to=Date.parse(`${toDate}T00:00:00+08:00`)+86400000;
    if(!/^\d{4}-\d{2}-\d{2}$/.test(fromDate)||!/^\d{4}-\d{2}-\d{2}$/.test(toDate)||!Number.isFinite(from)||!Number.isFinite(to)||to<=from||to-from>7*86400000
      ||new Date(from+8*3600000).toISOString().slice(0,10)!==fromDate||new Date(to-86400000+8*3600000).toISOString().slice(0,10)!==toDate)
      throw new HttpError(400,'INVALID_RANGE','日期范围最多七天。');
    await reconcileSafety(this.env,accountId,childId,Date.now());
    const current=await readNativeApplicationStatisticsRangeSeconds(this.env.RUNTIME_DB,accountId,childId,from,to,{fixedIdentityOnly:true});
    return sha256Hex(JSON.stringify({model:'application-current-seconds',revision:current.revision}));
  }

  async readApplicationEvidence(accountId:string,childId:string,fromDate:string,toDate:string) {
    await this.requireChildScope(accountId,childId);
    const from=Date.parse(`${fromDate}T00:00:00+08:00`),to=Date.parse(`${toDate}T00:00:00+08:00`);
    if(!/^\d{4}-\d{2}-\d{2}$/.test(fromDate)||!/^\d{4}-\d{2}-\d{2}$/.test(toDate)
      ||!Number.isFinite(from)||!Number.isFinite(to)||to<from||to-from>6*86400000
      ||new Date(from+8*3600000).toISOString().slice(0,10)!==fromDate||new Date(to+8*3600000).toISOString().slice(0,10)!==toDate)
      throw new HttpError(400,'INVALID_RANGE','日期范围最多七天。');
    await reconcileSafety(this.env,accountId,childId,Date.now());
    return readComputerApplicationEvidence(this.env.RUNTIME_DB,accountId,childId,fromDate,toDate,work=>this.ctx.waitUntil(work));
  }
}
