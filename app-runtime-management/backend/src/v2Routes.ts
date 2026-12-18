import {appOffer,appAck,appQuotaGuard,quotaAdoption,reconcileSafety,beijingWeek} from './effectiveGate';
import { requireAccountModule, requireMachine, requireEffectiveSource, machineTokenHash } from './auth';
import { MACHINE_USAGE_PLAN_ROUTE, routeMachineUsagePlan } from './usagePlanMachine';
import {readNativeApplicationStatisticsSeconds as effectiveStats,readEffectiveSourceWeek} from './applicationStatisticsNative';
import {effectiveRevision,pendingGroup,type Projection} from './effectiveApplication';
import {validateEffectiveUsageWeek,type ApplicationEvidence} from '@timeonchrome/app-runtime-contracts/effective-usage';
import { parseMachineUserRegistration, registerMachineUser } from './machineUserRegistration';
import {receiveNativeApplicationObjects,readNativeApplicationObjects,readNativeApplicationConfiguration,
 nativeApplicationObjectStorageReady,NATIVE_APPLICATION_MANAGEMENT_CAPABILITY} from './nativeApplicationObjects';
import {receiveProgramInstallationLinks,programInstallationStorageReady} from './programInstallationLinks';
import {PROGRAM_INSTALLATION_LINK_CAPABILITY} from '@timeonchrome/app-runtime-contracts/classification';
import { listChildProgramInstances, readProgramInstanceCatalog, previewProgramInstanceCatalog, saveProgramInstanceCatalog,readChildProgramDirectory } from './programInstances';
import { routeApplicationAccounts } from './applicationAccounts';
import {receiveBlockStatus,readBlockStatus,validateBlockStatus} from './applicationBlockStatus';
import {APPLICATION_BLOCK_CONTROL_CAPABILITY} from '@timeonchrome/app-runtime-contracts';
import {receiveProgramPolicyStatus,readProgramPolicyStatus} from './programPolicyStatus';
import { registerProgramInstances, readProgramInstanceMappings, programInstanceStorageReady, PROGRAM_INSTANCE_REGISTRATION_CAPABILITY, matchRegisteredProgramInstances, readChildProgramIdentityProjection, readProgramInstanceProjectionContext } from './programInstances';
import { computerUsageReadPage } from '@timeonchrome/app-runtime-contracts/computer-usage';
import { validateDailyRestReminderV1 } from '@timeonchrome/app-runtime-contracts/daily-rest-reminder';
import { canonicalSharedAccessPolicyV2 } from '@timeonchrome/app-runtime-contracts/shared-access';
import { resolveRuntimeOsVersion } from '@timeonchrome/app-runtime-contracts';
import { routeSharedWebSourceBinding } from './sharedWebSourceBinding';
import { commitUninstallOperation, readUninstallReceipt } from './uninstallOperations';
import { machineUsageCorrections } from './applicationUsageCorrections';
import { readNativeApplicationStatisticsRangeSeconds } from './applicationStatisticsNative';
import { receiveNativeApplicationIdentifications, nativeApplicationIdentificationStorageReady,
  NATIVE_APPLICATION_IDENTIFICATION_CAPABILITY } from './nativeApplicationIdentifications';
import { readApplicationIdentityUsage } from './applicationProductProjections';
import { requireApplicationLegacyEnabled, readApplicationLedgerRetirement } from './applicationLedgerRetirement';
import { validateQuotaBucketsQuery,validateQuotaBucketsSnapshot } from '@timeonchrome/app-runtime-contracts/source-statistics';
import { readApplicationQuotaBucketsWithState } from './sourceStatistics';
import { APPLICATION_QUOTA_SOURCE_STATE_HEADER } from '@timeonchrome/app-runtime-contracts/source-statistics';
import { getApplicationKnowledge, effectiveApplicationKnowledge, knowledgeEtag, listApplicationInventory, parseKnowledge,
  putApplicationKnowledge, syncApplicationInventory, knowledgeImportPreview, approveKnowledgeImport,
  applyKnowledgeOperation } from './applicationKnowledge';
import { errorResponse, HttpError, jsonResponse, methodNotAllowed, readJsonBody } from './http';
import { retireLegacyDevice } from './repository';
import {
  acknowledgePolicy,
  authorizeUninstall,
  createMachinePairingCode,
  createUninstallCode,
  enrollMachine,
  getMachinePolicy,
  listAccountMachines,
  listMachineUsers,
  persistMachineSegments,
  persistAccountingUsageSegments,
  persistAccountingMediaSegments,
  queryAccounting,
  queryAccountUsage,
  recordMachineHeartbeat,
  revokeMachine,
  syncMachineUsers,
  updateDefaultAssignment,
  updateUserAssignment,
} from './v2Repository';
import {
  isRecord,
  parseEnrollDevice,
  parseMachinePairing,
  parseMachineUpload,
  parseMachineMediaUpload,
  parseMachineUsers,
} from './validation';
import {
  appPolicyEtag,
  getAppPolicy,
  parseAppPolicyUpdate,
  putNativeApplicationChanges,
  parseCursor,
  putAppPolicy,
  queryAppCatalog,
  queryClassificationRecords,
  queryRuntimeLogs,
  querySegmentDetails,
} from './appPolicy';
import {
  getLoggingPolicy,
  loggingPolicyEtag,
  parseLoggingPolicyUpdate,
  parseTerminalLogs,
  persistTerminalLogs,
  putLoggingPolicy,
  runtimeLogCategories,
} from './terminalLogging';

const policyStates = new Set(['pending', 'cached', 'applied', 'failed', 'offline']);

async function readDailyRestReminder(env: Env, accountId: string, childId: string) {
  try {
    const response = await env.GUARDIAN_COMPUTER_USAGE?.fetch(new Request('https://guardian-capability/readDailyRestReminder', {
      method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({accountId,childId,schemaVersion:1}),
    }));
    if (!response?.ok) throw new Error();
    const {reminder} = await response.json() as {reminder: unknown};
    validateDailyRestReminderV1(reminder);
    return {reminder};
  } catch {
    throw new HttpError(503, 'DAILY_REST_REMINDER_UNAVAILABLE', '当日累计提醒暂不可用。');
  }
}

async function readSharedAccessPolicy(env: Env, accountId: string, childId: string, schemaVersion: 2 = 2): Promise<Record<string, unknown>> {
  if (!env.GUARDIAN_COMPUTER_USAGE) {
    throw new HttpError(503, 'SHARED_ACCESS_POLICY_UNAVAILABLE', '统一访问配置服务暂不可用。');
  }
  let response: Response;
  try {
    response = await env.GUARDIAN_COMPUTER_USAGE.fetch(new Request('https://guardian-capability/readSharedAccessPolicy', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ accountId, childId, schemaVersion }),
    }));
  } catch {
    throw new HttpError(503, 'SHARED_ACCESS_POLICY_UNAVAILABLE', '统一访问配置服务暂不可用。');
  }
  if (!response.ok) throw new HttpError(response.status === 404 ? 404 : 503,
    response.status === 404 ? 'CHILD_NOT_FOUND' : 'SHARED_ACCESS_POLICY_UNAVAILABLE', '统一访问配置服务暂不可用。');
  let result: { policy?: Record<string, unknown> };
  try { result = await response.json() as typeof result; }
  catch { throw new HttpError(503, 'SHARED_ACCESS_POLICY_UNAVAILABLE', '统一访问配置响应无效。'); }
  const policy = result.policy;
  if (!policy || policy.schemaVersion !== schemaVersion || typeof policy.revision !== 'string'
    || !Number.isSafeInteger(policy.effectiveAtMs)
    || !['legacy', 'shadow', 'shared'].includes(String(policy.stage))
    || !isRecord(policy.dailyMinutes) || !isRecord(policy.timeWindows) || !isRecord(policy.autonomy)) {
    throw new HttpError(503, 'SHARED_ACCESS_POLICY_UNAVAILABLE', '统一访问配置响应无效。');
  }
  if (schemaVersion === 2) {
    try { canonicalSharedAccessPolicyV2(policy); }
    catch { throw new HttpError(503, 'SHARED_ACCESS_POLICY_UNAVAILABLE', '统一访问配置响应无效。'); }
  }
  return policy;
}

export async function routeV2(request: Request, env: Env, nowMs: number, defer?:(work:Promise<unknown>)=>void): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/v2/') && url.pathname !== '/v1/devices/self/retire') return null;
  if (url.pathname===MACHINE_USAGE_PLAN_ROUTE) return routeMachineUsagePlan(request,env,nowMs);

  if (url.pathname === '/v1/devices/self/retire') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    const { requireDevice } = await import('./auth');
    const device = await requireDevice(request, env.RUNTIME_DB, nowMs);
    await retireLegacyDevice(env.RUNTIME_DB, device.deviceId, nowMs);
    return jsonResponse({ success: true });
  }

  if (url.pathname.startsWith('/v2/module/')) {
    const claims = await requireAccountModule(request, env, nowMs);
    if(url.pathname==='/v2/module/program-instance-directory') {
      if(request.method!=='GET')return methodNotAllowed('GET');
      const childId=url.searchParams.get('childId')??'';
      if(!claims.children.some(child=>child.id===childId))throw new HttpError(404,'CHILD_NOT_FOUND','Child was not found.');
      return jsonResponse(await readChildProgramDirectory(env.RUNTIME_DB,claims.account_id,childId,nowMs),
        {headers:{'cache-control':'no-store'}});
    }
    if(url.pathname === '/v2/module/program-instance-catalog/preview') {
      if(request.method!=='POST')return methodNotAllowed('POST');
      return jsonResponse(await previewProgramInstanceCatalog(env.RUNTIME_DB,claims.account_id,claims.children.map(child=>child.id),
        url.searchParams.get('childId')??'',request.headers.get('if-match'),await readJsonBody(request),url.searchParams.get('afterInstanceId')),
        {headers:{'cache-control':'no-store'}});
    }
    if(url.pathname === '/v2/module/program-instance-catalog') {
      if(request.method==='GET') {
        const result=await readProgramInstanceCatalog(env.RUNTIME_DB,claims.account_id);
        if(result.state==='legacy') {
          const legacyCatalog=effectiveApplicationKnowledge(await getApplicationKnowledge(env.RUNTIME_DB,claims.account_id));
          if(legacyCatalog.version!==result.version)
            throw new HttpError(409,'APPLICATION_KNOWLEDGE_CONFLICT','目录已变化，请重新读取。');
          return jsonResponse({...result,legacyCatalog},
            {headers:{etag:knowledgeEtag(result.version),'cache-control':'no-store'}});
        }
        return jsonResponse(result,{headers:{etag:knowledgeEtag(result.version),'cache-control':'no-store'}});
      }
      if(request.method==='PUT') {
        if(!await programInstanceStorageReady(env.RUNTIME_DB))
          throw new HttpError(503,'PROGRAM_INSTANCE_STORAGE_UNAVAILABLE','实例映射存储尚未就绪。');
        const catalog=await saveProgramInstanceCatalog(env.RUNTIME_DB,claims.account_id,claims.children.map(child=>child.id),
          request.headers.get('if-match'),await readJsonBody(request),nowMs);
        return jsonResponse({state:'available',version:catalog.version,catalog,mappingState:'pending'},
          {headers:{etag:knowledgeEtag(catalog.version),'cache-control':'no-store'}});
      }
      return methodNotAllowed('GET, PUT');
    }
    if (url.pathname.startsWith('/v2/module/application-knowledge/')) {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      const childIds=claims.children.map(child=>child.id), body=await readJsonBody(request);
      if (url.pathname.endsWith('/import-preview')) {
        const preview=await knowledgeImportPreview(env.RUNTIME_DB,claims.account_id,childIds,body);
        const { incoming: _incoming, ...publicPreview }=preview;
        return jsonResponse(publicPreview);
      }
      const result=url.pathname.endsWith('/import-approve')
        ? await approveKnowledgeImport(env.RUNTIME_DB,claims.account_id,childIds,request.headers.get('if-match'),body,nowMs)
        : url.pathname.endsWith('/operations')
          ? await applyKnowledgeOperation(env.RUNTIME_DB,claims.account_id,childIds,request.headers.get('if-match'),body,nowMs)
          : null;
      return result?jsonResponse(result,{headers:{etag:knowledgeEtag(result.version)}}):null;
    }
    if (url.pathname === '/v2/module/application-knowledge') {
      if (request.method === 'GET') {
        const knowledge = await getApplicationKnowledge(env.RUNTIME_DB, claims.account_id);
        return jsonResponse(knowledge, { headers: { etag: knowledgeEtag(knowledge.version) } });
      }
      if (request.method === 'PUT') {
        const childIds = claims.children.map(child => child.id);
        const knowledge = await putApplicationKnowledge(env.RUNTIME_DB, claims.account_id, childIds,
          request.headers.get('if-match'), parseKnowledge(await readJsonBody(request), childIds), nowMs);
        return jsonResponse(knowledge, { headers: { etag: knowledgeEtag(knowledge.version) } });
      }
      return methodNotAllowed('GET, PUT');
    }
    if (url.pathname === '/v2/module/application-inventory') {
      return request.method === 'GET'
        ? jsonResponse({ observations: await listApplicationInventory(env.RUNTIME_DB, claims.account_id) })
        : methodNotAllowed('GET');
    }
    const requireChild = (): string => {
      const childId = url.searchParams.get('childId') || '';
      if (!claims.children.some((child) => child.id === childId)) {
        throw new HttpError(404, 'CHILD_NOT_FOUND', 'Child was not found.');
      }
      return childId;
    };
    if (url.pathname === '/v2/module/shared-access-policy') {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      const childId = requireChild();
      return jsonResponse({ policy: await readSharedAccessPolicy(env, claims.account_id, childId) });
    }
    const requireRange = (maximumDays = 31): { fromMs: number; toMs: number } => {
      const fromMs = Number(url.searchParams.get('fromMs'));
      const toMs = Number(url.searchParams.get('toMs'));
      if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || fromMs < 0
        || toMs <= fromMs || toMs - fromMs > maximumDays * 86_400_000) {
        throw new HttpError(400, 'INVALID_RANGE', 'Usage range is invalid.');
      }
      return { fromMs, toMs };
    };
    if (url.pathname === '/v2/module/computer-usage') {
      if(request.method!=='GET')return methodNotAllowed('GET');
      const childId=requireChild();
      if(!env.GUARDIAN_COMPUTER_USAGE)throw new HttpError(503,'COMPUTER_USAGE_UNAVAILABLE','统一统计服务尚未连接。');
      const from=url.searchParams.get('from')||'',to=url.searchParams.get('to')||'';
      const start=Date.parse(`${from}T00:00:00+08:00`),end=Date.parse(`${to}T00:00:00+08:00`);
      if(!/^\d{4}-\d{2}-\d{2}$/.test(from)||!/^\d{4}-\d{2}-\d{2}$/.test(to)||!Number.isFinite(start)||!Number.isFinite(end)
        ||end<start||end-start>6*86400000||new Date(start+8*3600000).toISOString().slice(0,10)!==from||new Date(end+8*3600000).toISOString().slice(0,10)!==to)
        throw new HttpError(400,'INVALID_RANGE','日期范围最多七天。');
      const binding=env.GUARDIAN_COMPUTER_USAGE as unknown as {getComputerUsage(accountId:string,childId:string,from:string,to:string,computer?:string,summaryOnly?:boolean):Promise<import('@timeonchrome/app-runtime-contracts/computer-usage').ComputerUsageResult>;getIndependentUsage(accountId:string,childId:string,from:string,to:string,source:string):Promise<unknown>;getComputerUsageStatisticsSeconds?(accountId:string,childId:string,from:string,to:string):Promise<import('@timeonchrome/app-runtime-contracts/computer-usage').ComputerUsageStatisticsSummaryV2 & {revision:string}>};
      const unit=url.searchParams.get('durationUnit');
      if(unit!==null&&!['seconds','milliseconds'].includes(unit))throw new HttpError(400,'INVALID_DURATION_UNIT','统计单位无效。');
      const source=url.searchParams.get('source');
      if(source&&unit==='seconds')throw new HttpError(400,'INVALID_SOURCE','独立来源请使用对应统计接口。');
      if(source){if(!['application','web','media'].includes(source))throw new HttpError(400,'INVALID_SOURCE','统计来源无效。');return jsonResponse(await binding.getIndependentUsage(claims.account_id,childId,from,to,source));}
      const offset=Number(url.searchParams.get('offset')||0),limit=Number(url.searchParams.get('limit')||100);
      if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>100)
        throw new HttpError(400,'INVALID_CURSOR','时间线分页无效。');
      const detail=url.searchParams.get('detail')||'summary';
      if(!['summary','timeline','products'].includes(detail)||detail!=='summary'&&!url.searchParams.get('revision')||offset>0&&!url.searchParams.get('revision'))
        throw new HttpError(400,'INVALID_CURSOR','明细须使用同一汇总版本。');
      const expected=url.searchParams.get('revision'),product=url.searchParams.get('product');
      const revisionPattern=unit==='seconds'?/^computer-v2:[a-f0-9]{64}$/:/^computer-v1:[a-f0-9]{64}$/;
      if(expected&&!revisionPattern.test(expected)||product&&detail!=='timeline')
        throw new HttpError(400,'INVALID_CURSOR','明细请求无效。');
      if(unit==='seconds'){
        if(!binding.getComputerUsageStatisticsSeconds)throw new HttpError(503,'COMPUTER_USAGE_UNAVAILABLE','秒统计读取尚未接通。');
        const snapshot=await binding.getComputerUsageStatisticsSeconds(claims.account_id,childId,from,to);
        if(expected&&expected!==snapshot.revision)throw new HttpError(409,'COMPUTER_USAGE_VERSION_CHANGED','统一统计已更新，请重新读取。');
        if(detail!=='summary'||offset!==0)throw new HttpError(503,'COMPUTER_USAGE_DETAIL_NOT_READY','秒统计明细尚未接通。');
        return jsonResponse(snapshot);
      }
      const snapshot=await binding.getComputerUsage(claims.account_id,childId,from,to,url.searchParams.get('computer')||undefined,detail==='summary');
      if(url.searchParams.has('revision')&&url.searchParams.get('revision')!==snapshot.revision)
        throw new HttpError(409,'COMPUTER_USAGE_VERSION_CHANGED','统一统计已更新，请重新读取。');
      try{return jsonResponse(computerUsageReadPage(snapshot,detail as 'summary'|'timeline'|'products',expected||undefined,offset,limit,product||undefined));}
      catch(error){if(error instanceof Error&&['INVALID_PRODUCT','INVALID_PRODUCT_DETAIL','INVALID_PAGINATION'].includes(error.message))
        throw new HttpError(400,error.message,'明细请求无效。');throw error;}
    }
    if(url.pathname==='/v2/module/applications') {
      if(request.method!=='GET')return methodNotAllowed('GET');
      return jsonResponse(await readNativeApplicationObjects(env.RUNTIME_DB,claims.account_id,requireChild(),Number(url.searchParams.get('offset')||0),nowMs));
    }
    if (url.pathname === '/v2/module/app-policy') {
      const childId = requireChild();
      if (request.method === 'GET') {
        const policy = await getAppPolicy(env.RUNTIME_DB, claims.account_id, childId);
        return jsonResponse(policy, { headers: { etag: appPolicyEtag(policy.version) } });
      }
      if (request.method === 'PUT') {
        const body = await readJsonBody(request);
        if (body && typeof body === 'object' && 'nativeApplicationChanges' in body) {
          const policy = await putNativeApplicationChanges(env.RUNTIME_DB, claims.account_id, childId,
            request.headers.get('if-match'), body, nowMs,env);
          return jsonResponse(policy, {headers: {etag: appPolicyEtag(policy.version)}});
        }
        const update = parseAppPolicyUpdate(body);
        const policy = await putAppPolicy(env.RUNTIME_DB, claims.account_id, childId,
          request.headers.get('if-match'), update, nowMs,false,undefined,env);
        return jsonResponse(policy, { headers: { etag: appPolicyEtag(policy.version) } });
      }
      return methodNotAllowed('GET, PUT');
    }
    if (url.pathname === '/v2/module/logging-policy') {
      const machineId = url.searchParams.get('machineId') || '';
      if (!machineId) throw new HttpError(400, 'INVALID_REQUEST', 'machineId is required.');
      if (request.method === 'GET') {
        const policy = await getLoggingPolicy(env.RUNTIME_DB, claims.account_id, machineId);
        return policy ? jsonResponse(policy, { headers: { etag: loggingPolicyEtag(machineId, policy.version) } })
          : errorResponse(404, 'MACHINE_NOT_FOUND', 'Machine was not found.');
      }
      if (request.method === 'PUT') {
        const update = parseLoggingPolicyUpdate(await readJsonBody(request), nowMs);
        const policy = await putLoggingPolicy(env.RUNTIME_DB, claims.account_id, machineId,
          request.headers.get('if-match'), update, nowMs);
        return policy ? jsonResponse(policy, { headers: { etag: loggingPolicyEtag(machineId, policy.version) } })
          : errorResponse(404, 'MACHINE_NOT_FOUND', 'Machine was not found.');
      }
      return methodNotAllowed('GET, PUT');
    }
    if (url.pathname === '/v2/module/app-classification-records') {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      const childId = requireChild();
      const platform = url.searchParams.get('platform');
      if (platform != null && platform !== 'windows' && platform !== 'macos') {
        throw new HttpError(400, 'INVALID_PLATFORM', 'Platform is invalid.');
      }
      return jsonResponse(await queryClassificationRecords(
        env.RUNTIME_DB, claims.account_id, childId, nowMs, platform || undefined,
      ));
    }
    if (url.pathname === '/v2/module/app-catalog') {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      const childId = requireChild();
      const platform = url.searchParams.get('platform');
      if (platform != null && platform !== 'windows' && platform !== 'macos') {
        throw new HttpError(400, 'INVALID_PLATFORM', 'Platform is invalid.');
      }
      return jsonResponse(await queryAppCatalog(
        env.RUNTIME_DB, claims.account_id, childId, nowMs, platform || undefined,
      ));
    }
    if (url.pathname === '/v2/module/program-instance-usage') {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      const childId = requireChild(), range = requireRange(7), platform = url.searchParams.get('platform');
      if (platform !== null && platform !== 'windows' && platform !== 'macos')
        throw new HttpError(400, 'INVALID_PLATFORM', 'Platform is invalid.');
      const view=url.searchParams.get('view');
      if(view!==null&&view!=='display')throw new HttpError(400,'INVALID_IDENTITY_VIEW','身份读取视图无效。');
      if(view!=='display')throw new HttpError(400,'INVALID_IDENTITY_VIEW','旧实例投影视图已退出，请使用当前应用统计显示。');
      await reconcileSafety(env,claims.account_id,childId,nowMs);
      return jsonResponse(await readApplicationIdentityUsage(env.RUNTIME_DB,claims.account_id,childId,
        range.fromMs,range.toMs,{machineId:url.searchParams.get('machineId')||undefined,
          localUserId:url.searchParams.get('userId')||undefined,platform:platform||undefined}));
    }
    if (url.pathname === '/v2/module/program-instances') {
      if(request.method!=='GET')return methodNotAllowed('GET');
      return jsonResponse(await listChildProgramInstances(env.RUNTIME_DB,claims.account_id,requireChild(),
        url.searchParams.get('afterInstanceId')));
    }
    if (url.pathname === '/v2/module/app-usage') {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      const childId = requireChild();
      const range = requireRange();
      const platform = url.searchParams.get('platform');
      if (platform != null && platform !== 'windows' && platform !== 'macos') {
        throw new HttpError(400, 'INVALID_PLATFORM', 'Platform is invalid.');
      }
      const durationUnit=url.searchParams.get('durationUnit');
      if(durationUnit!==null&&durationUnit!=='seconds'&&durationUnit!=='milliseconds')
        throw new HttpError(400,'INVALID_DURATION_UNIT','统计单位无效。');
      {
        await reconcileSafety(env,claims.account_id,childId,nowMs);
        const seconds=await readNativeApplicationStatisticsRangeSeconds(
        env.RUNTIME_DB,claims.account_id,childId,range.fromMs,range.toMs,{
          machineId:url.searchParams.get('machineId')||undefined,
          localUserId:url.searchParams.get('userId')||undefined,platform:platform||undefined,fixedIdentityOnly:true,
        });
        if(durationUnit==='seconds')return jsonResponse(seconds);
        // 旧响应单位仅投影新秒统计，不读取或持久化旧账。
        const ms=(value:number|null)=>value===null?null:value*1000;
        return jsonResponse({durationUnit:'milliseconds',complete:seconds.complete,
          totalDurationMs:ms(seconds.totalDuration),availableTotalDurationMs:ms(seconds.availableTotalDuration),
          categories:seconds.categories.map(row=>({classification:row.category,durationMs:ms(row.duration)})),
          applications:seconds.products.map(row=>({runtimeIdentity:row.subjectKey,displayName:row.displayName,
            classifications:row.classifications,durationMs:ms(row.duration)})),
          buckets:seconds.days.flatMap(day=>day.hours.filter(row=>row.kind==='total').map(row=>({
            startAtMs:Date.parse(`${day.date}T00:00:00+08:00`)+row.hour!*3600000,durationMs:ms(row.duration)}))),
          days:seconds.days,statistics:{producer:'native',revision:seconds.revision,stale:!seconds.complete,
            missingDates:seconds.days.filter(day=>!day.complete).map(day=>day.date)}});
      }
    }
    if (url.pathname === '/v2/module/segment-diagnostics') {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      const childId = requireChild();
      const range = requireRange();
      const kind = url.searchParams.get('kind');
      if (kind !== 'usage' && kind !== 'media') {
        throw new HttpError(400, 'INVALID_DIAGNOSTIC_KIND', 'Diagnostic kind is invalid.');
      }
      const limit = Number(url.searchParams.get('limit') || 50);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw new HttpError(400, 'INVALID_LIMIT', 'Limit must be between 1 and 100.');
      }
      if ([...url.searchParams.keys()].some(key => !['childId', 'kind', 'fromMs', 'toMs', 'limit'].includes(key)
          || url.searchParams.getAll(key).length !== 1)) {
        throw new HttpError(400, 'INVALID_DIAGNOSTIC_QUERY', 'Diagnostic query is invalid.');
      }
      const result = await querySegmentDetails(env.RUNTIME_DB, claims.account_id, childId,
        kind, range.fromMs, range.toMs, limit, null);
      const items = result.items.map(item => {
        if (!isRecord(item)) throw new HttpError(500, 'INVALID_DIAGNOSTIC_RESULT', 'Diagnostic data is invalid.');
        // Do not spread records: raw identities and cursor must never reach the management component.
        return {
          startAtMs: item.startAtMs, endAtMs: item.endAtMs, durationMs: item.durationMs,
          displayName: typeof item.displayName === 'string'
            && ![item.runtimeIdentity, item.id, item.machineId, item.localUserId].includes(item.displayName)
            && !/[\\/]/.test(item.displayName) ? item.displayName : null,
          estimated: item.estimated,
          ...(kind === 'usage' ? { applicationClassification: item.applicationClassification }
            : { mediaKind: item.mediaKind, presentation: item.presentation }),
        };
      });
      return jsonResponse({ items, hasMore: result.nextCursor !== null }, { headers: { 'Cache-Control': 'no-store' } });
    }
    if (url.pathname === '/v2/module/usage-segments' || url.pathname === '/v2/module/media-segments') {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      const childId = requireChild();
      const range = requireRange();
      const requestedLimit = Number(url.searchParams.get('limit') || 50);
      if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 100) {
        throw new HttpError(400, 'INVALID_LIMIT', 'Limit must be between 1 and 100.');
      }
      return jsonResponse(await querySegmentDetails(
        env.RUNTIME_DB, claims.account_id, childId,
        url.pathname.endsWith('/media-segments') ? 'media' : 'usage',
        range.fromMs, range.toMs, requestedLimit, parseCursor(url.searchParams.get('cursor')),
      ));
    }
    if (url.pathname === '/v2/module/runtime-logs') {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      const childId = requireChild();
      const range = requireRange(36_500);
      const requestedLimit = Number(url.searchParams.get('limit') || 50);
      const level = url.searchParams.get('level');
      const category = url.searchParams.get('category');
      if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 100) {
        throw new HttpError(400, 'INVALID_LIMIT', 'Limit must be between 1 and 100.');
      }
      if (level != null && !['error', 'warning', 'info'].includes(level)) {
        throw new HttpError(400, 'INVALID_LOG_LEVEL', 'Log level is invalid.');
      }
      if (category != null && !runtimeLogCategories.includes(category as typeof runtimeLogCategories[number])) {
        throw new HttpError(400, 'INVALID_LOG_CATEGORY', 'Log category is invalid.');
      }
      return jsonResponse(await queryRuntimeLogs(
        env.RUNTIME_DB, claims.account_id, childId, range.fromMs, range.toMs,
        requestedLimit, parseCursor(url.searchParams.get('cursor')), {
          machineId: url.searchParams.get('machineId') || undefined,
          level: (level || undefined) as 'error' | 'warning' | 'info' | undefined,
          category: (category || undefined) as typeof runtimeLogCategories[number] | undefined,
        },
      ));
    }
    if (url.pathname === '/v2/module/pairing-codes') {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      const input = parseMachinePairing(await readJsonBody(request));
      try {
        return jsonResponse(await createMachinePairingCode(
          env.RUNTIME_DB, claims, input.defaultChildId, input.displayName, nowMs,
        ), { status: 201 });
      } catch (error) {
        if (error instanceof Error && error.message === 'CHILD_NOT_FOUND') {
          throw new HttpError(404, 'CHILD_NOT_FOUND', 'Child was not found.');
        }
        throw error;
      }
    }
    if (url.pathname === '/v2/module/machines') {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      return jsonResponse(await listAccountMachines(env.RUNTIME_DB, claims.account_id, nowMs));
    }
    if (url.pathname === '/v2/module/usage') {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      const childId = url.searchParams.get('childId') || '';
      if (!claims.children.some((child) => child.id === childId)) throw new HttpError(404, 'CHILD_NOT_FOUND', 'Child was not found.');
      const fromMs = Number(url.searchParams.get('fromMs'));
      const toMs = Number(url.searchParams.get('toMs'));
      if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || fromMs < 0
        || toMs <= fromMs || toMs - fromMs > 31 * 86_400_000) {
        throw new HttpError(400, 'INVALID_RANGE', 'Usage range is invalid.');
      }
      return jsonResponse(await queryAccountUsage(env.RUNTIME_DB, claims.account_id, childId,
        fromMs, toMs, url.searchParams.get('machineId') || undefined,
        url.searchParams.get('userId') || undefined));
    }
    if (url.pathname === '/v2/module/accounting') {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      const childId = url.searchParams.get('childId') || '';
      if (!claims.children.some((child) => child.id === childId)) {
        throw new HttpError(404, 'CHILD_NOT_FOUND', 'Child was not found.');
      }
      const fromMs = Number(url.searchParams.get('fromMs'));
      const toMs = Number(url.searchParams.get('toMs'));
      if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || fromMs < 0
        || toMs <= fromMs || toMs - fromMs > 31 * 86_400_000) {
        throw new HttpError(400, 'INVALID_RANGE', 'Accounting range is invalid.');
      }
      return jsonResponse(await queryAccounting(
        env.RUNTIME_DB,
        claims.account_id,
        childId,
        fromMs,
        toMs,
        url.searchParams.get('machineId') || undefined,
        url.searchParams.get('userId') || undefined,
      ));
    }
    const usersMatch = url.pathname.match(/^\/v2\/module\/machines\/([^/]+)\/users$/u);
    if (usersMatch) {
      if (request.method === 'POST') {
        const input = parseMachineUserRegistration(await readJsonBody(request, 2048));
        const result = await registerMachineUser(env.RUNTIME_DB, claims, decodeURIComponent(usersMatch[1]!), input, nowMs);
        return jsonResponse(result, { status: result.replayed ? 200 : 201 });
      }
      if (request.method !== 'GET') return methodNotAllowed('GET, POST');
      const result = await listMachineUsers(env.RUNTIME_DB, claims.account_id, decodeURIComponent(usersMatch[1]!));
      if(result){
        const reports=await readProgramPolicyStatus(env.RUNTIME_DB,claims.account_id,decodeURIComponent(usersMatch[1]!),nowMs)
          .catch(()=>{console.warn('PROGRAM_POLICY_STATUS_READ_UNAVAILABLE');return [];});
        const machineId=decodeURIComponent(usersMatch[1]!);
        const control=await readBlockStatus(env.RUNTIME_DB,claims.account_id,[machineId],nowMs)
          .then(values=>values.get(machineId)).catch(()=>{console.warn('APPLICATION_CONTROL_UNAVAILABLE');return undefined;});
        result.users=result.users.map(user=>isRecord(user)?{...user,
          nativeApplicationControl:user.protected===true&&control?.get(String(user.localUserId))?.assignmentVersion===user.assignmentVersion
            ?control?.get(String(user.localUserId))??null:null,
          programInstancePolicy:reports.find(report=>report.localUserId===user.localUserId)??null}:user);
      }
      return result ? jsonResponse(result) : errorResponse(404, 'MACHINE_NOT_FOUND', 'Machine was not found.');
    }
    const defaultMatch = url.pathname.match(/^\/v2\/module\/machines\/([^/]+)\/default-assignment$/u);
    if (defaultMatch) {
      if (request.method !== 'PATCH') return methodNotAllowed('PATCH');
      const body = await readJsonBody(request);
      if (!isRecord(body) || typeof body.childId !== 'string') throw new HttpError(400, 'INVALID_REQUEST', 'Assignment is invalid.');
      const result = await updateDefaultAssignment(env.RUNTIME_DB, claims, decodeURIComponent(defaultMatch[1]!), body.childId, nowMs);
      return result ? jsonResponse(result) : errorResponse(404, 'MACHINE_OR_CHILD_NOT_FOUND', 'Machine or Child was not found.');
    }
    const userMatch = url.pathname.match(/^\/v2\/module\/machines\/([^/]+)\/users\/([^/]+)$/u);
    if (userMatch) {
      if (request.method !== 'PATCH') return methodNotAllowed('PATCH');
      const body = await readJsonBody(request);
      if (!isRecord(body) || typeof body.protected !== 'boolean'
        || (body.childId != null && typeof body.childId !== 'string')) {
        throw new HttpError(400, 'INVALID_REQUEST', 'Assignment is invalid.');
      }
      const result = await updateUserAssignment(env.RUNTIME_DB, claims,
        decodeURIComponent(userMatch[1]!), decodeURIComponent(userMatch[2]!),
        { protected: body.protected, childId: body.childId ?? null }, nowMs);
      return result ? jsonResponse(result) : errorResponse(404, 'MACHINE_USER_OR_CHILD_NOT_FOUND', 'Machine, user, or Child was not found.');
    }
    const actionMatch = url.pathname.match(/^\/v2\/module\/machines\/([^/]+)\/(revoke|uninstall-codes)$/u);
    if (actionMatch) {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      const machineId = decodeURIComponent(actionMatch[1]!);
      if (actionMatch[2] === 'revoke') {
        return await revokeMachine(env.RUNTIME_DB, claims.account_id, machineId, nowMs)
          ? jsonResponse({ success: true }) : errorResponse(404, 'MACHINE_NOT_FOUND', 'Machine was not found.');
      }
      const result = await createUninstallCode(env.RUNTIME_DB, claims, machineId, nowMs);
      return result ? jsonResponse(result, { status: 201 }) : errorResponse(404, 'MACHINE_NOT_FOUND', 'Machine was not found.');
    }
    return errorResponse(404, 'NOT_FOUND', 'Route was not found.');
  }

  if (url.pathname === '/v2/machines/enroll') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    const result = await enrollMachine(env.RUNTIME_DB, parseEnrollDevice(await readJsonBody(request)), nowMs);
    if (result) {
      const { replayed, ...body } = result;
      return jsonResponse(body, { status: replayed ? 200 : 201 });
    }
    return errorResponse(401, 'ENROLLMENT_INVALID', 'Enrollment code is invalid, expired, or consumed.');
  }

  if (url.pathname.startsWith('/v2/uninstall-operations/')) {
    if (request.method !== 'GET') return methodNotAllowed('GET');
    const result = await readUninstallReceipt(env.RUNTIME_DB,
      url.pathname.slice('/v2/uninstall-operations/'.length), request.headers.get('authorization') ?? '', nowMs);
    return result ? jsonResponse(result)
      : errorResponse(404, 'UNINSTALL_RESULT_UNAVAILABLE', 'Uninstall result is unavailable.');
  }

  // Heartbeat records activity only after the complete payload passes validation.
  if (url.pathname.startsWith('/v2/machines/application-accounts/')) {
    return routeApplicationAccounts(request, env.RUNTIME_DB, await requireMachine(request, env.RUNTIME_DB, nowMs, false), nowMs);
  }
  const dailyRestRequest = url.pathname === '/v2/machines/daily-rest-reminder';
  const evidencePost=url.pathname==='/v2/machines/effective-usage-evidence/v1';
  const receipt=url.pathname==='/v2/machines/effective-usage-ack/v1';
  const effectiveRoute=receipt||evidencePost||url.pathname==='/v2/machines/effective-usage/v1';
  // 仅合法形状的 GET/ACK 合读来源。错误请求仍按认证、方法、参数、分配的原顺序返回。
  const user=url.searchParams.get('localUserId')??'',versionText=url.searchParams.get('assignmentVersion')??'';
  const validSourceKey=/^[A-Za-z0-9_-]{32,128}$/.test(user)&&/^[1-9][0-9]*$/.test(versionText)&&Number.isSafeInteger(Number(versionText));
  const bound=effectiveRoute&&!evidencePost&&validSourceKey&&request.method===(receipt?'POST':'GET')
      ?await requireEffectiveSource(request,env.RUNTIME_DB,user,Number(versionText),receipt?'ack':{week:beijingWeek(nowMs)}):null;
  const machine = bound?.machine??await requireMachine(request, env.RUNTIME_DB, nowMs,
    !effectiveRoute && !dailyRestRequest && url.pathname !== '/v2/machines/heartbeat'
      && url.pathname !== '/v2/machines/source-statistics'
      && !url.pathname.startsWith('/v2/machines/shared-web-source/'));
  if(effectiveRoute||url.pathname==='/v2/machines/source-statistics'){
    const method=effectiveRoute&&!evidencePost&&!receipt?'GET':'POST';
    if(request.method!==method)return methodNotAllowed(method);
    const localUserId=user,assignmentVersion=Number(versionText);
    if([...url.searchParams.keys()].some(k=>!['localUserId','assignmentVersion'].includes(k)&&!(method==='GET'&&k==='weekStart'))||url.searchParams.getAll('localUserId').length!==1
      ||url.searchParams.getAll('assignmentVersion').length!==1||!validSourceKey)
      throw new HttpError(400,'SOURCE_STATISTICS_INVALID','统计范围无效。');
    const readAssignment=()=>env.RUNTIME_DB.prepare(`SELECT a.child_id FROM runtime_user_assignments_v2 a
      WHERE a.machine_id=?1 AND a.local_user_id=?2 AND a.assignment_version=?3 AND a.protected=1 AND a.child_id IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM runtime_user_assignments_v2 n WHERE n.machine_id=a.machine_id AND n.local_user_id=a.local_user_id AND n.assignment_version>a.assignment_version)`)
      .bind(machine.machineId,localUserId,assignmentVersion).first<{child_id:string}>();
    const assignment=bound?(bound.child===null?null:{child_id:bound.child}):await readAssignment();
    if(!assignment)throw new HttpError(403,'SHARED_ACCESS_ASSIGNMENT_UNAVAILABLE','当前用户没有有效孩子分配。');
    if(receipt){
      const body=await readJsonBody(request,1024);
      // 请求体读取后，在原子消费条件中重新核对本次请求的凭据和所有者。
      const source={...machine,tokenHash:await machineTokenHash(request)};
      const value=await appAck(env,source,assignment.child_id,localUserId,assignmentVersion,body,nowMs);
      if(!value)throw new HttpError(409,'STALE_RECEIPT','确认已过期。');
      return jsonResponse(value,{headers:{'cache-control':'no-store'}});
    }
    if(effectiveRoute){
      const post=evidencePost?await readJsonBody(request,524288) as ApplicationEvidence:undefined;
      const day=86400000, today=new Date(nowMs+28800000);
      const monday=Date.UTC(today.getUTCFullYear(),today.getUTCMonth(),today.getUTCDate()-(today.getUTCDay()+6)%7);
      const dates=Array.from({length:7},(_,i)=>new Date(monday+i*day).toISOString().slice(0,10));
      if(evidencePost?!dates.includes(post?.date??''):url.searchParams.getAll('weekStart').length!==1||url.searchParams.get('weekStart')!==dates[0])
        throw new HttpError(400,'INVALID_EFFECTIVE_WEEK','仅接受当前北京时间周。');
      const onlySource={machineId:machine.machineId,localUserId,assignmentVersion};
      let revision:number,projections:Projection[]=[];
      if(post){
        await reconcileSafety(env,machine.accountId,assignment.child_id,nowMs);
        revision=await effectiveRevision(env.RUNTIME_DB,machine.accountId,assignment.child_id);
        const effective:{result?:Projection;post:ApplicationEvidence;accepted?:boolean}={post};
        await effectiveStats(env.RUNTIME_DB,machine.accountId,assignment.child_id,post.date,
          {onlySource,fixedIdentityOnly:true,effective});
        if(!effective.accepted)throw new HttpError(409,'STALE_EVIDENCE','未找到当前来源证据请求。');
      }else{
        ({revision,projections}=await readEffectiveSourceWeek(env,machine.accountId,assignment.child_id,dates,onlySource,bound?.pending));
      }
      const days=projections.map(p=>p.day),evidenceRequests=projections.flatMap(p=>p.request?[p.request]:[]);
      const verifyScope=async()=>{
        const current=post
          ?{child:(await readAssignment())?.child_id,machine:await requireMachine(request,env.RUNTIME_DB,nowMs,false),revision}
          :await requireEffectiveSource(request,env.RUNTIME_DB,localUserId,assignmentVersion,'verify');
        if(current.child!==assignment.child_id||current.machine.machineId!==machine.machineId||
           current.machine.accountId!==machine.accountId||current.revision!==revision)
          throw new HttpError(409,'EFFECTIVE_SCOPE_CHANGED','读取期间来源已变化，请重试。');
      };
      if(post)await verifyScope();
      const scope={source:'application' as const,childId:assignment.child_id,sourceId:machine.machineId,localUserId,assignmentVersion,weekStart:dates[0]};
      const group=days.some(day=>!day.complete)?days.map(pendingGroup):days;
      const result=post?{ok:true}:validateEffectiveUsageWeek({...scope,schemaVersion:1,revision,days:group,evidenceRequests},scope);
      const headers=new Headers({'cache-control':'no-store'});
      if(!post){
        // 只有签发成功才证明本次凭据、机器、分配、孩子、修订均已在读取后复核。
        const offer=group.every(d=>d.complete)&&!evidenceRequests.length
          ?await appOffer(env,{...machine,tokenHash:await machineTokenHash(request)},assignment.child_id,
            localUserId,assignmentVersion,revision,request,nowMs):'pending';
        if(offer==='pending')await verifyScope();
        headers.set('X-Effective-Offer',offer);
      }
      return jsonResponse(result,{headers});
    }
    let query;try{query=validateQuotaBucketsQuery(await readJsonBody(request,2048));}
    catch{throw new HttpError(400,'SOURCE_STATISTICS_INVALID','统计查询无效。');}
    if(query.source==='web'&&query.scope!=='all')
      throw new HttpError(403,'SOURCE_STATISTICS_SCOPE_MISMATCH','只能排除本机实际包含的来源。');
    await appQuotaGuard(env,machine.accountId,assignment.child_id,nowMs);
    const source={...machine,tokenHash:await machineTokenHash(request)};
    const adoption=()=>quotaAdoption(env.RUNTIME_DB,source,localUserId,assignmentVersion,assignment.child_id,request,nowMs);
    const before=query.scope==='all'?await adoption():null;
    let value:unknown,sourceState:'none'|'available'|'unknown'|undefined;
    if(query.source==='application'){
      const read=await readApplicationQuotaBucketsWithState(env.RUNTIME_DB,machine.accountId,assignment.child_id,
        query,{machineId:machine.machineId,localUserId,assignmentVersion},nowMs);
      value=read.snapshot;sourceState=read.sourceState;
    }
    else{
      const response=await env.GUARDIAN_COMPUTER_USAGE.fetch(new Request('https://guardian-capability/readSourceStatistics',{
        method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({accountId:machine.accountId,childId:assignment.child_id,query})}));
      if(!response.ok)throw new HttpError(503,'SOURCE_STATISTICS_UNAVAILABLE','网页统计暂不可读。');
      // 复用有界JSON读取，Service Binding也不能接受无上界响应。
      const reader=response.body?.getReader();if(!reader)throw new HttpError(503,'SOURCE_STATISTICS_UNAVAILABLE','网页统计暂不可读。');
      const chunks:Uint8Array[]=[];let size=0;while(true){const c=await reader.read();if(c.done)break;size+=c.value.byteLength;
        if(size>65536){await reader.cancel();throw new HttpError(503,'SOURCE_STATISTICS_RESPONSE_LIMIT','统计响应过大。');}chunks.push(c.value);}
      const bytes=new Uint8Array(size);let offset=0;for(const c of chunks){bytes.set(c,offset);offset+=c.byteLength;}value=JSON.parse(new TextDecoder().decode(bytes));
    }
    const current=await readAssignment();const currentMachine=await requireMachine(request,env.RUNTIME_DB,nowMs,false);
    if(current?.child_id!==assignment.child_id||currentMachine.machineId!==machine.machineId||currentMachine.accountId!==machine.accountId)
      throw new HttpError(409,'SOURCE_STATISTICS_CONTEXT_CHANGED','读取期间孩子分配已变化。');
    if(query.scope==='all'&&before!==await adoption())
      throw new HttpError(409,'SOURCE_STATISTICS_CONTEXT_CHANGED','读取期间应用确认已变化。');
    const expected={source:query.source,childId:assignment.child_id,fromDate:query.fromDate,toDate:query.toDate};
    return jsonResponse(validateQuotaBucketsSnapshot(value,expected),
      sourceState?{headers:{[APPLICATION_QUOTA_SOURCE_STATE_HEADER]:sourceState}}:{});
  }
  if(url.pathname==='/v2/machines/shared-web-source/verification-key'
    ||url.pathname==='/v2/machines/shared-web-source/scope')
    return routeSharedWebSourceBinding(request,env,machine,nowMs);
  if (dailyRestRequest || url.pathname === '/v2/machines/shared-access-policy') {
    if (request.method !== 'GET') return methodNotAllowed('GET');
    const schema = url.searchParams.get('schemaVersion');
    if (dailyRestRequest ? schema !== '1' || url.searchParams.size !== 3
        || !/^[1-9][0-9]*$/.test(url.searchParams.get('assignmentVersion') ?? '') : schema !== '2')
      throw new HttpError(400,'INVALID_REQUEST','Shared access schema is invalid.');
    const localUserId=url.searchParams.get('localUserId');
    const assignmentVersion=Number(url.searchParams.get('assignmentVersion'));
    if (!localUserId||localUserId.length<32||localUserId.length>128||!/^[A-Za-z0-9_-]+$/u.test(localUserId)
      ||!Number.isSafeInteger(assignmentVersion)||assignmentVersion<1)
      throw new HttpError(400,'INVALID_REQUEST','Shared access scope is invalid.');
    const assignmentQuery=env.RUNTIME_DB.prepare(`SELECT a.child_id FROM runtime_user_assignments_v2 a
      WHERE a.machine_id=?1 AND a.local_user_id=?2 AND a.assignment_version=?3
        AND a.protected=1 AND a.child_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM runtime_user_assignments_v2 newer
          WHERE newer.machine_id=a.machine_id AND newer.local_user_id=a.local_user_id
            AND newer.assignment_version>a.assignment_version)`)
      .bind(machine.machineId,localUserId,assignmentVersion);
    const assignment=await assignmentQuery.first<{child_id:string}>();
    if (!assignment) throw new HttpError(403,'SHARED_ACCESS_ASSIGNMENT_UNAVAILABLE','Assignment is unavailable.');
    const result = dailyRestRequest
      ? await readDailyRestReminder(env, machine.accountId, assignment.child_id)
      : {policy: await readSharedAccessPolicy(env, machine.accountId, assignment.child_id, 2)};
    const currentMachine=await requireMachine(request,env.RUNTIME_DB,nowMs,false);
    const currentAssignment=await assignmentQuery.first<{child_id:string}>();
    if (currentMachine.machineId!==machine.machineId || currentMachine.accountId!==machine.accountId
      || currentAssignment?.child_id!==assignment.child_id)
      throw new HttpError(409,'SHARED_ACCESS_BINDING_CHANGED','Assignment changed while reading policy.');
    return jsonResponse(result);
  }
  if (url.pathname === '/v2/machines/app-usage-corrections') {
    if (request.method !== 'GET') return methodNotAllowed('GET');
    return jsonResponse(await machineUsageCorrections(env.RUNTIME_DB, machine, url.searchParams.get('after')));
  }
  if (url.pathname === '/v2/machines/program-instances/capabilities') {
    if (request.method !== 'GET') return methodNotAllowed('GET');
    const enabled = await programInstanceStorageReady(env.RUNTIME_DB);
    const installationEnabled = enabled && await programInstallationStorageReady(env.RUNTIME_DB);
    const nativeIdentificationEnabled = enabled && await nativeApplicationIdentificationStorageReady(env.RUNTIME_DB);
    return jsonResponse({schemaVersion: 1, enabled,
      capabilities: enabled ? [PROGRAM_INSTANCE_REGISTRATION_CAPABILITY,...(installationEnabled?[PROGRAM_INSTALLATION_LINK_CAPABILITY]:[]),
        ...(nativeIdentificationEnabled?[NATIVE_APPLICATION_IDENTIFICATION_CAPABILITY]:[])] : []});
  }
  if(url.pathname==='/v2/machines/applications') {
    if(request.method!=='POST')return methodNotAllowed('POST');
    return jsonResponse(await receiveNativeApplicationObjects(env.RUNTIME_DB,machine,await readJsonBody(request,1048576),nowMs));
  }
  if(url.pathname==='/v2/machines/applications/config') {
    if(request.method!=='GET')return methodNotAllowed('GET');
    return jsonResponse(await readNativeApplicationConfiguration(env.RUNTIME_DB,machine,url.searchParams.get('localUserId')||'',
      Number(url.searchParams.get('assignmentVersion'))));
  }
  if(url.pathname==='/v2/machines/applications/capabilities') {
    if(request.method!=='GET')return methodNotAllowed('GET');
    const enabled=await nativeApplicationObjectStorageReady(env.RUNTIME_DB);
    return jsonResponse({schemaVersion:1,enabled,capabilities:enabled?[NATIVE_APPLICATION_MANAGEMENT_CAPABILITY]:[]});
  }
  if (url.pathname === '/v2/machines/program-instances/local-identifications') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    return jsonResponse(await receiveNativeApplicationIdentifications(env.RUNTIME_DB,machine,
      await readJsonBody(request),nowMs));
  }
  if (url.pathname === '/v2/machines/program-instances/installation-links') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    return jsonResponse(await receiveProgramInstallationLinks(env.RUNTIME_DB,machine,await readJsonBody(request,65_536)));
  }
  if (url.pathname === '/v2/machines/program-instances') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    if (!await programInstanceStorageReady(env.RUNTIME_DB))
      throw new HttpError(503, 'PROGRAM_INSTANCE_STORAGE_UNAVAILABLE', '实例登记存储尚未就绪。');
    const receipt=await registerProgramInstances(env.RUNTIME_DB, machine, await readJsonBody(request), nowMs);
    const matching=matchRegisteredProgramInstances(env.RUNTIME_DB,machine,receipt);
    if(defer) defer(matching); else await matching;
    return jsonResponse(receipt);
  }
  if (url.pathname === '/v2/machines/program-instances/mappings/read'
    ||url.pathname === '/v2/machines/program-instances/projection-context/read') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    if (!await programInstanceStorageReady(env.RUNTIME_DB))
      throw new HttpError(503, 'PROGRAM_INSTANCE_STORAGE_UNAVAILABLE', '实例映射存储尚未就绪。');
    const value=await readJsonBody(request);
    return jsonResponse(url.pathname.endsWith('/projection-context/read')
      ?await readProgramInstanceProjectionContext(env.RUNTIME_DB,machine,value)
      :await readProgramInstanceMappings(env.RUNTIME_DB, machine, value));
  }
  if (url.pathname === '/v2/machines/application-inventory') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    return jsonResponse(await syncApplicationInventory(env.RUNTIME_DB, machine.accountId, machine.machineId,
      machine.platform, await readJsonBody(request), nowMs));
  }
  if (url.pathname === '/v2/machines/self') {
    return request.method === 'GET' ? jsonResponse(machine) : methodNotAllowed('GET');
  }
  if (url.pathname === '/v2/machines/users') {
    if (request.method !== 'PUT') return methodNotAllowed('PUT');
    const desiredPolicyVersion = await syncMachineUsers(
      env.RUNTIME_DB, machine, parseMachineUsers(await readJsonBody(request)), nowMs,
    );
    return jsonResponse({ success: true, desiredPolicyVersion });
  }
  if (url.pathname === '/v2/machines/policy') {
    if (request.method !== 'GET') return methodNotAllowed('GET');
    const result = await getMachinePolicy(env.RUNTIME_DB, machine);
    if (request.headers.get('if-none-match') === result.etag) return new Response(null, { status: 304, headers: { etag: result.etag } });
    return jsonResponse(result.policy, { headers: { etag: result.etag } });
  }
  if (url.pathname === '/v2/machines/policy-ack') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    const body = await readJsonBody(request);
    if (!isRecord(body) || !Number.isSafeInteger(body.version) || typeof body.state !== 'string'
      || !policyStates.has(body.state) || (body.error != null && typeof body.error !== 'string')) {
      throw new HttpError(400, 'INVALID_REQUEST', 'Policy acknowledgement is invalid.');
    }
    const users = Array.isArray(body.users) ? body.users.map((user) => {
      if (!isRecord(user) || typeof user.localUserId !== 'string' || typeof user.state !== 'string' || !policyStates.has(user.state)) {
        throw new HttpError(400, 'INVALID_REQUEST', 'Policy user acknowledgement is invalid.');
      }
      return { localUserId: user.localUserId, state: user.state as 'pending' | 'cached' | 'applied' | 'failed' | 'offline' };
    }) : undefined;
    return await acknowledgePolicy(env.RUNTIME_DB, machine, {
      version: Number(body.version), state: body.state as 'pending' | 'cached' | 'applied' | 'failed' | 'offline',
      error: body.error as string | null | undefined, users,
    }, nowMs) ? jsonResponse({ success: true }) : errorResponse(409, 'POLICY_VERSION_INVALID', 'Policy version is invalid.');
  }
  if (url.pathname === '/v2/machines/heartbeat') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    const body = await readJsonBody(request, 1_048_576);
    if (!isRecord(body)) throw new HttpError(400, 'INVALID_REQUEST', 'Heartbeat is invalid.');
    const {nativeApplicationControl,...baseHeartbeat}=body;
    if(new TextEncoder().encode(JSON.stringify(baseHeartbeat)).length>16_384)
      throw new HttpError(413,'BODY_TOO_LARGE','Heartbeat base is too large.');
    for (const field of ['serviceVersion', 'architecture'] as const) {
      if (typeof body[field] !== 'string' || body[field].length < 1 || body[field].length > 128) {
        throw new HttpError(400, 'INVALID_REQUEST', `${field} is invalid.`);
      }
    }
    const version=resolveRuntimeOsVersion(machine.platform,body);
    if(!version.ok) throw new HttpError(400,version.code,'Operating system version is invalid or conflicting.');
    if (!Number.isSafeInteger(body.tamperCount) || Number(body.tamperCount) < 0
      || typeof body.policyState !== 'string' || !policyStates.has(body.policyState)) {
      throw new HttpError(400, 'INVALID_REQUEST', 'Heartbeat state is invalid.');
    }
    if (body.capabilities !== undefined && (!Array.isArray(body.capabilities)
      || body.capabilities.length > 16 || body.capabilities.some(item => typeof item !== 'string'
        || item.length < 1 || item.length > 64))) {
      throw new HttpError(400, 'INVALID_REQUEST', 'Heartbeat capabilities are invalid.');
    }
    const snapshot=nativeApplicationControl===undefined?undefined:validateBlockStatus(nativeApplicationControl);
    if(snapshot&&(!Array.isArray(body.capabilities)||!body.capabilities.includes(APPLICATION_BLOCK_CONTROL_CAPABILITY)))
      throw new HttpError(400,'APPLICATION_CONTROL_NOT_NEGOTIATED','Missing capability.');
    if(body.programInstancePolicy!==undefined)await receiveProgramPolicyStatus(env.RUNTIME_DB,machine,body.programInstancePolicy,nowMs);
    let blockReceipt: {nativeApplicationControlAccepted?:boolean;nativeApplicationControlError?:string}={};
    if(snapshot) {
      try {
        await receiveBlockStatus(env.RUNTIME_DB,machine,snapshot,nowMs);
        blockReceipt={nativeApplicationControlAccepted:true};
      } catch(error) {
        // 策略刚保存时终端可能仍持有上版。丢弃过时报告，保留心跳和后续策略轮询。
        if(error instanceof HttpError&&error.status!==409&&error.status!==503)throw error;
        blockReceipt={nativeApplicationControlAccepted:false,
          nativeApplicationControlError:error instanceof HttpError?error.code:'APPLICATION_BLOCK_STATUS_UNAVAILABLE'};
        if(!(error instanceof HttpError))console.warn('APPLICATION_BLOCK_STATUS_UNAVAILABLE');
      }
    }
    await recordMachineHeartbeat(env.RUNTIME_DB, machine, {
      serviceVersion: String(body.serviceVersion), osVersion: version.osVersion,
      architecture: String(body.architecture), tamperCount: Number(body.tamperCount),
      policyState: body.policyState as 'pending' | 'cached' | 'applied' | 'failed' | 'offline',
      capabilities: Array.isArray(body.capabilities) ? body.capabilities as string[] : [],
    }, nowMs);
    return jsonResponse({ success: true, nextHeartbeatSeconds: 300, policyPollSeconds: 60,...blockReceipt });
  }
  if (url.pathname === '/v2/segments:upload') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    await requireApplicationLegacyEnabled(env.RUNTIME_DB,machine.accountId);
    const parsed = parseMachineUpload(await readJsonBody(request), machine.platform);
    const legacy = await persistMachineSegments(env.RUNTIME_DB, machine, parsed.envelopes, nowMs);
    const accounting = await persistAccountingUsageSegments(
      env.RUNTIME_DB, machine, parsed.accountingEnvelopes, nowMs,
    );
    return jsonResponse({
      acceptedIds: [...legacy.acceptedIds, ...accounting.acceptedIds],
      rejected: [...parsed.rejected, ...legacy.rejected, ...accounting.rejected],
    });
  }
  if (url.pathname === '/v2/media-segments:upload') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    const parsed = parseMachineMediaUpload(await readJsonBody(request), machine.platform);
    const result = await persistAccountingMediaSegments(env.RUNTIME_DB, machine, parsed.envelopes, nowMs);
    return jsonResponse({ acceptedIds: result.acceptedIds, rejected: [...parsed.rejected, ...result.rejected] });
  }
  if (url.pathname === '/v2/terminal-logs:upload') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    const parsed = parseTerminalLogs(await readJsonBody(request, 131_072));
    const result = await persistTerminalLogs(env.RUNTIME_DB, machine, parsed.logs, nowMs);
    return jsonResponse({ acceptedIds: result.acceptedIds, rejected: [...parsed.rejected, ...result.rejected] });
  }
  if (url.pathname === '/v2/machines/uninstall') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    const body = await readJsonBody(request);
    if (!isRecord(body) || typeof body.code !== 'string') throw new HttpError(400, 'INVALID_REQUEST', 'Uninstall code is invalid.');
    return await authorizeUninstall(env.RUNTIME_DB, machine, body.code, nowMs)
      ? jsonResponse({ authorized: true }) : errorResponse(401, 'UNINSTALL_CODE_INVALID', 'Uninstall code is invalid, expired, or consumed.');
  }
  if (url.pathname === '/v2/machines/uninstall-operations') {
    if (request.method !== 'POST') return methodNotAllowed('POST');
    const body = await readJsonBody(request, 4096);
    if (!isRecord(body) || typeof body.operationId !== 'string' || typeof body.code !== 'string'
      || typeof body.confirmationSecretHash !== 'string') {
      throw new HttpError(400, 'INVALID_REQUEST', 'Uninstall operation is invalid.');
    }
    const result = await commitUninstallOperation(env.RUNTIME_DB, machine, {
      operationId: body.operationId, code: body.code, confirmationSecretHash: body.confirmationSecretHash,
    }, nowMs);
    return result ? jsonResponse(result)
      : errorResponse(401, 'UNINSTALL_CODE_INVALID', 'Uninstall code is invalid, expired, or consumed.');
  }
  return errorResponse(404, 'NOT_FOUND', 'Route was not found.');
}
