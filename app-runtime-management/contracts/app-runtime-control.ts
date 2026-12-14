export const APP_RUNTIME_AUDIENCE = 'app-runtime-management';
export const APP_RUNTIME_ACCOUNT_AUDIENCE = 'app-runtime-management:account';
export const APP_RUNTIME_LIFECYCLE_AUDIENCE = 'app-runtime-management:lifecycle';
export const APP_RUNTIME_SSO_AUDIENCE = 'app-runtime-management:sso';
export const APP_RUNTIME_CONTRACT_VERSION = '1.0.0';
export const APP_RUNTIME_SSO_ERROR_CODES = [
  'SSO_TICKET_INVALID',
  'SSO_TICKET_REPLAYED',
  'UNAUTHORIZED',
  'SERVER_MISCONFIGURED',
] as const;

export interface AppRuntimeModuleClaims {
  iss: string;
  aud: typeof APP_RUNTIME_AUDIENCE;
  sub: string;
  account_id: string;
  child_id: string;
  child_name: string;
  iat: number;
  exp: number;
  jti: string;
}

export interface AppRuntimeAccountModuleClaims {
  iss: string;
  aud: typeof APP_RUNTIME_ACCOUNT_AUDIENCE;
  sub: string;
  account_id: string;
  children: Array<{ id: string; name: string }>;
  iat: number;
  exp: number;
  jti: string;
}

export interface AppRuntimeChildLifecycleClaims {
  iss: string;
  aud: typeof APP_RUNTIME_LIFECYCLE_AUDIENCE;
  sub: string;
  account_id: string;
  child_id: string;
  event: 'child.deleted';
  iat: number;
  exp: number;
  jti: string;
}

export interface AppRuntimeSsoTicketClaims {
  iss: string;
  aud: typeof APP_RUNTIME_SSO_AUDIENCE;
  sub: string;
  account_id: string;
  children: Array<{ id: string; name: string }>;
  selected_child_id?: string;
  iat: number;
  exp: number;
  jti: string;
}

export interface AppRuntimeSsoLaunchResponse {
  launchUrl: string;
  expiresAt: number;
  audience: typeof APP_RUNTIME_SSO_AUDIENCE;
}

export interface AppRuntimeBrowserSessionResponse {
  token: string;
  tokenType: 'RuntimeSession';
  expiresAt: number;
  children: Array<{ id: string; name: string }>;
  selectedChildId?: string;
}

/** Client token is generated and durably stored before the first network request. */
export interface RuntimeMachineEnrollmentRequest {
  code: string;
  platform: 'windows' | 'macos';
  displayName?: string | null;
  clientMachineToken?: string;
}

export interface RuntimeMachineEnrollmentResponse {
  machineId: string;
  machineToken: string;
  platform: 'windows' | 'macos';
}

export type RuntimeMachinePolicyState = 'pending' | 'cached' | 'applied' | 'failed' | 'offline';

/** Receiver capabilities are independent of the child's applied policy version. */
export type RuntimeReceiverCapability = 'heartbeat-os-version-v1' | 'uninstall-operation-receipt-v1' | 'program-instance-policy-status-v1'
  | 'shared-access-policy-v2' | 'native-application-control-status-v1' | 'native-application-control-v2';

/** Optional heartbeat diagnostics only; never grants execution authority. */
export const PROGRAM_INSTANCE_POLICY_STATUS_CAPABILITY = 'program-instance-policy-status-v1';
export type ProgramInstancePolicyAdoptionState = 'accepted' | 'noSession' | 'unsupported' | 'pending' | 'partial' | 'unknown';
export interface ProgramInstancePolicyStatusReport {
  schemaVersion: 1;
  users: Array<{
    /** Existing opaque cloud user reference; not a SID or a client-selected Child. */
    localUserId: string;
    assignmentVersion: number;
    state: ProgramInstancePolicyAdoptionState;
    /** Only populated when every expected session has accepted this same catalogue. */
    catalogVersion: number | null;
  }>;
}

/** Structural validation does not prove authenticated assignment or actual adoption. */
export function parseProgramInstancePolicyStatusReport(input: unknown): ProgramInstancePolicyStatusReport {
  const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
  const exact = (value: Record<string, unknown>, fields: readonly string[]) => Object.keys(value).length === fields.length
    && fields.every(field => Object.hasOwn(value, field));
  const invalid = (): never => { throw new Error('INVALID_PROGRAM_INSTANCE_POLICY_STATUS'); };
  if (!record(input) || !exact(input, ['schemaVersion', 'users']) || input.schemaVersion !== 1
      || !Array.isArray(input.users) || input.users.length > 100) return invalid();
  const seen = new Set<string>();
  const users: ProgramInstancePolicyStatusReport['users'] = input.users.map(value => {
    if (!record(value) || !exact(value, ['localUserId', 'assignmentVersion', 'state', 'catalogVersion'])
        || typeof value.localUserId !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/u.test(value.localUserId)
        || seen.has(value.localUserId) || !Number.isSafeInteger(value.assignmentVersion) || Number(value.assignmentVersion) < 1
        || typeof value.state !== 'string' || !['accepted','noSession','unsupported','pending','partial','unknown'].includes(value.state)
        || (value.state === 'accepted'
          ? !Number.isSafeInteger(value.catalogVersion) || Number(value.catalogVersion) < 1
          : value.catalogVersion !== null)) return invalid();
    seen.add(value.localUserId);
    return {localUserId:value.localUserId, assignmentVersion:Number(value.assignmentVersion),
      state:value.state as ProgramInstancePolicyAdoptionState, catalogVersion:value.catalogVersion === null ? null : Number(value.catalogVersion)};
  });
  return {schemaVersion:1, users};
}

export const NATIVE_APPLICATION_CONTROL_STATUS_CAPABILITY = 'native-application-control-status-v1' as const;
export interface NativeApplicationControlStatusReport {
  schemaVersion: 2;
  users: Array<{
    localUserId: string; assignmentVersion: number; configurationVersion: number;
    latestResult: null | {
      resultId: string; sequence: number; configurationVersion: number; nativeId: string;
      outcome: 'terminated' | 'failed' | 'exit_unconfirmed';
      reasonCode: 'NATIVE_APPLICATION_BLOCKED' | 'NATIVE_APPLICATION_DAILY_QUOTA';
    };
  }>;
}
/** 动作结果仅诊断，不授予任何执行权限；孩子由认证机器分配决定。 */
export function parseNativeApplicationControlStatusReport(value: unknown): NativeApplicationControlStatusReport {
  const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const exact = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v,k));
  const integer = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
  const fail = (): never => {throw new Error('INVALID_NATIVE_APPLICATION_CONTROL_STATUS');};
  if (!object(value) || !exact(value,['schemaVersion','users']) || value.schemaVersion !== 2 || !Array.isArray(value.users) || value.users.length > 100) return fail();
  const seen = new Set<string>();
  for (const user of value.users) {
    if (!object(user) || !exact(user,['localUserId','assignmentVersion','configurationVersion','latestResult'])
      || typeof user.localUserId !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(user.localUserId) || seen.has(user.localUserId)
      || !integer(user.assignmentVersion) || user.assignmentVersion < 1 || !integer(user.configurationVersion)) return fail();
    seen.add(user.localUserId);
    if (user.latestResult === null) continue;
    const r = user.latestResult;
    if (!object(r) || !exact(r,['resultId','sequence','configurationVersion','nativeId','outcome','reasonCode'])
      || typeof r.resultId !== 'string' || !/^[a-fA-F0-9]{32}$/.test(r.resultId) || !integer(r.sequence) || r.sequence < 1
      || !integer(r.configurationVersion) || r.configurationVersion > user.configurationVersion
      || typeof r.nativeId !== 'string' || !r.nativeId.length || r.nativeId.length > 256 || /[\u0000-\u001f\u007f]/.test(r.nativeId)
      || !['terminated','failed','exit_unconfirmed'].includes(String(r.outcome))
      || !['NATIVE_APPLICATION_BLOCKED','NATIVE_APPLICATION_DAILY_QUOTA'].includes(String(r.reasonCode))) return fail();
  }
  return structuredClone(value) as unknown as NativeApplicationControlStatusReport;
}

export type RuntimeOsVersionResult =
  | { ok: true; osVersion: string }
  | { ok: false; code: 'INVALID_REQUEST' | 'HEARTBEAT_VERSION_CONFLICT' };

/** platform comes from authenticated machine state, never the request body. */
export function resolveRuntimeOsVersion(platform: 'windows' | 'macos', input: {
  osVersion?: unknown; windowsVersion?: unknown;
}): RuntimeOsVersionResult {
  const valid = (value: unknown): value is string => typeof value === 'string'
    && value.length >= 1 && value.length <= 128 && value.trim().length > 0
    && !/[\u0000-\u001f\u007f-\u009f]/u.test(value);
  const hasOs = Object.prototype.hasOwnProperty.call(input, 'osVersion');
  const hasWindows = Object.prototype.hasOwnProperty.call(input, 'windowsVersion');
  if ((hasOs && !valid(input.osVersion)) || (hasWindows && !valid(input.windowsVersion))
    || (platform === 'macos' && hasWindows) || (!hasOs && !hasWindows)) {
    return {ok:false,code:'INVALID_REQUEST'};
  }
  if(hasOs && hasWindows && input.osVersion !== input.windowsVersion) {
    return {ok:false,code:'HEARTBEAT_VERSION_CONFLICT'};
  }
  const osVersion=hasOs?input.osVersion:input.windowsVersion;
  return valid(osVersion)?{ok:true,osVersion}:{ok:false,code:'INVALID_REQUEST'};
}

export interface RuntimeUninstallOperationRequest {
  operationId: string;
  code: string;
  /** Lowercase SHA-256 hex of a locally persisted CSPRNG 256-bit secret. */
  confirmationSecretHash: string;
}

/** No machine, account, child or credential fields may be returned. */
export interface RuntimeUninstallOperationReceipt {
  operationId: string;
  status: 'committed';
  revoked: true;
  committedAtMs: number;
}

export const RUNTIME_UNINSTALL_RECEIPT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface RuntimeMachineUserAssignmentV2 {
  localUserId: string;
  assignmentVersion: number;
  childId: string | null;
  protected: boolean;
}

export interface RuntimeMachinePolicyV2 {
  capabilities?: RuntimeReceiverCapability[];
  version: number;
  defaultChildId: string | null;
  users: RuntimeMachineUserAssignmentV2[];
  appPolicies: RuntimeMachineChildAppPolicyV1[];
  loggingPolicy: RuntimeMachineLoggingPolicyV1;
}

export type RuntimeTerminalLogLevel = 'info' | 'warning' | 'error';
export type RuntimeTerminalLogCategory = 'service' | 'session' | 'policy' | 'upload' | 'storage' | 'security' | 'accounting';

export interface RuntimeMachineLoggingPolicyV1 {
  version: number;
  enabled: boolean;
  minLevel: RuntimeTerminalLogLevel;
  categories: RuntimeTerminalLogCategory[];
  expiresAtMs: number | null;
}

export interface RuntimeTerminalLogV1 {
  id: string;
  observedAtMs: number;
  level: RuntimeTerminalLogLevel;
  category: RuntimeTerminalLogCategory;
  eventCode: string;
  module: string;
  messageCode: string;
  details: Record<string, boolean | number | string>;
  serviceVersion: string;
  policyVersion: number;
}

export type RuntimeApplicationClassification =
  | 'study'
  | 'composite'
  | 'restrictedEntertainment'
  | 'unclassified'
  | 'other'
  | 'blocked';

export interface RuntimeAppPolicyV1 {
  /** 仅协商新执行能力时下发；缺席不代表解除，范围由父孩子策略绑定。 */
  programInstanceExecutionPolicy?: import('./application-classification.js').ProgramInstanceExecutionPolicyV1;
  weekReclassification?: RuntimeWeekReclassification;
  version: number;
  effectiveAtMs: number | null;
  classifications: Array<{
    platform: 'windows' | 'macos';
    runtimeIdentity: string;
    displayName: string | null;
    classification: RuntimeApplicationClassification;
  }>;
  quotas: {
    dailyCategoryMinutes: Record<'study' | 'composite' | 'restrictedEntertainment' | 'unclassified', number | null>;
    weeklyRestrictedEntertainmentMinutes: number | null;
    perApplicationDailyMinutes: Array<{
      platform: 'windows' | 'macos';
      runtimeIdentity: string;
      minutes: number | null;
    }>;
  };
}

export interface RuntimeMachineChildAppPolicyV1 {
  childId: string;
  policy: RuntimeAppPolicyV1;
}

/** Server-approved effective attribution; never mutates an original UsageSegment. */
export interface RuntimeWeekReclassification {
  fromMs: number;
  toMs: number;
  applications: Array<{
    platform: 'windows' | 'macos';
    runtimeIdentity: string;
    classification: RuntimeApplicationClassification;
  }>;
}

export interface RuntimeApplicationCorrectionPage {
  cursor: string;
  hasMore: boolean;
  items: Array<RuntimeWeekReclassification & {
    childId: string;
    policyVersion: number;
    assignments: Array<{ localUserId: string; assignmentVersion: number }>;
  }>;
}

// 应用控制与旧目录接纳分别协商。诊断快照从不授予执行权限。
export const APPLICATION_BLOCK_CONTROL_CAPABILITY = 'native-application-control-v2' as const;
export type ApplicationBlockState = 'unlinked'|'conflict'|'ready'|'revoked'|'terminated'|'failed'|'exit_unconfirmed';
export interface ApplicationBlockSnapshot {
  schemaVersion: 3;
  sequence: number;
  users: Array<{
    localUserId: string;
    assignmentVersion: number;
    configurationVersion: number;
    items: Array<{nativeId:string; state:ApplicationBlockState; resultId:string|null}>;
  }>;
}

export function parseApplicationBlockSnapshot(input:unknown):ApplicationBlockSnapshot {
  function check(valid:unknown):asserts valid {
    if (!valid) throw new Error('INVALID_APPLICATION_BLOCK_SNAPSHOT');
  }
  function exact(value:unknown, keys:string[]):asserts value is Record<string,unknown> {
    check(value && typeof value==='object' && !Array.isArray(value)
      && Object.keys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k)));
  }
  const integer=(n:unknown,min:number)=>typeof n==='number' && Number.isSafeInteger(n) && n>=min;
  exact(input,['schemaVersion','sequence','users']);
  check(input.schemaVersion===3 && integer(input.sequence,1) && Array.isArray(input.users) && input.users.length<=100);
  const users=new Set<string>(),results=new Set<string>();
  for(const user of input.users) {
    exact(user,['localUserId','assignmentVersion','configurationVersion','items']);
    check(typeof user.localUserId==='string' && /^[A-Za-z0-9_-]{32,128}$/.test(user.localUserId)
      && !users.has(user.localUserId) && integer(user.assignmentVersion,1) && integer(user.configurationVersion,0)
      && Array.isArray(user.items) && user.items.length<=1000 && (user.configurationVersion!==0 || !user.items.length));
    users.add(user.localUserId);
    const targets=new Set<string>();
    for(const item of user.items) {
      exact(item,['nativeId','state','resultId']);
      check(typeof item.nativeId==='string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(item.nativeId)
        && !targets.has(item.nativeId) && typeof item.state==='string');
      targets.add(item.nativeId);
      if(['terminated','failed','exit_unconfirmed'].includes(item.state)) {
        check(typeof item.resultId==='string' && /^[a-f0-9]{32}$/.test(item.resultId) && !results.has(item.resultId));
        results.add(item.resultId);
      } else check(['unlinked','conflict','ready','revoked'].includes(item.state) && item.resultId===null);
    }
  }
  return structuredClone(input) as unknown as ApplicationBlockSnapshot;
}
