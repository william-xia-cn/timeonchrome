import { json,verifyAccountToken } from '../db/middleware';
import { readComputerWebStatisticsSeconds,readComputerUsage,readIndependentUsage,readComputerUsageStatisticsSummarySeconds,type ComputerUsageEnv } from '../services/computerUsage';
import { computerUsageReadPage } from '@timeonchrome/app-runtime-contracts/computer-usage';

export async function handleComputerUsage(request:Request,env:ComputerUsageEnv,childId:string):Promise<Response> {
  if(request.method!=='GET')return json({code:'METHOD_NOT_ALLOWED'},405);
  const accountId=await verifyAccountToken(request,env.JWT_SECRET);
  if(!accountId)return json({code:'UNAUTHORIZED'},401);
  const url=new URL(request.url);
  try {
    const unit=url.searchParams.get('durationUnit');
    if(unit!==null&&!['seconds','milliseconds'].includes(unit))return json({code:'INVALID_DURATION_UNIT'},400);
    const source=url.searchParams.get('source');
    const model=url.searchParams.get('model');
    if(model!==null&&(model!=='program-instance-v1'||source!=='application'||unit!=='seconds'))
      return json({code:'INVALID_APPLICATION_MODEL'},400);
    if(source==='web'&&unit==='seconds'&&url.searchParams.get('view')==='display'){
      const owned=await env.DB.prepare('SELECT id FROM profiles WHERE id=? AND account_id=?').bind(childId,accountId).first();
      if(!owned)return json({code:'CHILD_NOT_FOUND'},404);
      const from=url.searchParams.get('from')||'',to=url.searchParams.get('to')||'';
      const web=await readComputerWebStatisticsSeconds(env,accountId,childId,from,to,url.searchParams.get('deviceId')||undefined);
      if(!web.complete)return json({code:'WEB_STATISTICS_UNAVAILABLE'},503);
      return json({...web.targets,fromDate:from,toDate:to,revision:web.revision,complete:true});
    }
    if(source&&unit==='seconds'&&source!=='application')return json({code:'INVALID_SOURCE'},400);
    if(source)return json(await readIndependentUsage(env,accountId,childId,url.searchParams.get('from')||'',url.searchParams.get('to')||'',source,unit==='seconds',model==='program-instance-v1'));
    const expected=url.searchParams.get('revision');
    const offset=Number(url.searchParams.get('offset')||0),limit=Number(url.searchParams.get('limit')||100);
    if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>100)return json({code:'INVALID_CURSOR'},400);
    const detail=url.searchParams.get('detail')||'summary';
    if(!['summary','timeline','products'].includes(detail)||detail!=='summary'&&!expected||offset>0&&!expected)return json({code:'INVALID_CURSOR'},400);
    const product=url.searchParams.get('product');
    const revisionPattern=unit==='seconds'?/^computer-v2:[a-f0-9]{64}$/:/^computer-v1:[a-f0-9]{64}$/;
    if(expected&&!revisionPattern.test(expected)||product&&detail!=='timeline')return json({code:'INVALID_CURSOR'},400);
    if(unit==='seconds'){
      const snapshot=await readComputerUsageStatisticsSummarySeconds(env,accountId,childId,url.searchParams.get('from')||'',url.searchParams.get('to')||'',url.searchParams.get('view')==='display');
      if(expected&&expected!==snapshot.revision)return json({code:'COMPUTER_USAGE_VERSION_CHANGED'},409);
      if(detail!=='summary'||offset!==0)return json({code:'COMPUTER_USAGE_DETAIL_NOT_READY'},503);
      return json(snapshot);
    }
    const snapshot=await readComputerUsage(env,accountId,childId,url.searchParams.get('from')||'',url.searchParams.get('to')||'',url.searchParams.get('computer')||undefined,detail==='summary');
    if(expected&&expected!==snapshot.revision)return json({code:'COMPUTER_USAGE_VERSION_CHANGED'},409);
    return json(computerUsageReadPage(snapshot,detail as 'summary'|'timeline'|'products',expected||undefined,offset,limit,product||undefined));
  }catch(error){
    const code=error instanceof Error?error.message:'COMPUTER_USAGE_UNAVAILABLE';
    const invalid=['INVALID_RANGE','INVALID_SOURCE','INVALID_PRODUCT','INVALID_PRODUCT_DETAIL','INVALID_PAGINATION'].includes(code);
    const publicCode=invalid||['CHILD_NOT_FOUND','COMPUTER_NOT_FOUND','COMPUTER_USAGE_SOURCE_LIMIT','APPLICATION_RPC_UNAVAILABLE','APPLICATION_SERVICE_UNAVAILABLE','APPLICATION_DATABASE_MEMORY_LIMIT','APPLICATION_SCHEMA_UNAVAILABLE','APPLICATION_SCOPE_UNAVAILABLE','APPLICATION_SOURCE_UNAVAILABLE','WEB_STATISTICS_UNAVAILABLE'].includes(code)
      ||/^APPLICATION_STATISTICS_(CHUNKS_MISSING|HASH_MISMATCH|INVALID_PUBLICATION|SOURCE_UNAVAILABLE|SOURCE_LIMIT|ROW_LIMIT|DURATION_OVERFLOW)$/.test(code)
      ?code:'COMPUTER_USAGE_UNAVAILABLE';
    return json({code:publicCode},invalid?400:['CHILD_NOT_FOUND','COMPUTER_NOT_FOUND'].includes(code)?404:503);
  }
}
