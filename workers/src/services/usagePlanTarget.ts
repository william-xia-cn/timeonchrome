export type UsagePlanTargetEnv = {
  USAGE_PLAN_TARGET_PROFILE_ID?: string;
  USAGE_PLAN_PREVIEW_PROFILE_IDS?: string;
  USAGE_PLAN_EXECUTION_PROFILE_IDS?: string;
};

const validProfileId = /^[A-Za-z0-9:_-]{1,128}$/;

/** 只认 Guardian 的单档案配置，比较对象必须取自已经授权的绑定或档案。 */
export function usagePlanTargetProfile(env:UsagePlanTargetEnv):string|null {
  const target=env.USAGE_PLAN_TARGET_PROFILE_ID;
  return typeof target==='string'&&validProfileId.test(target)?target:null;
}

/** 缺省时兼容旧单档案配置。显式空值或任一无效值不选择存量档案。 */
export function usagePlanPreviewTargets(env: UsagePlanTargetEnv): string[] | '*' {
  return configuredProfiles(env, env.USAGE_PLAN_PREVIEW_PROFILE_IDS);
}

export function usagePlanExecutionTargets(env: UsagePlanTargetEnv): string[] | '*' {
  return configuredProfiles(env, env.USAGE_PLAN_EXECUTION_PROFILE_IDS);
}

function configuredProfiles(env: UsagePlanTargetEnv, configured: unknown): string[] | '*' {
  if (configured === undefined) {
    const legacy = usagePlanTargetProfile(env);
    return legacy ? [legacy] : [];
  }
  if (typeof configured !== 'string') return [];
  if (configured.trim() === '*') return '*';
  const ids = configured.split(',').map(id => id.trim());
  return ids.every(id => validProfileId.test(id)) ? [...new Set(ids)] : [];
}

/** profileId 与模板都必须来自已经授权的档案范围。 */
export function usagePlanAllowed(targets: string[] | '*', profileId: string, templatesJson?: string | null): boolean {
  if (targets === '*' || targets.includes(profileId)) return true;
  if (typeof templatesJson !== 'string') return false;
  try {
    const templates = JSON.parse(templatesJson);
    return templates !== null && typeof templates === 'object' && !Array.isArray(templates) &&
      Object.hasOwn(templates, 'autoEnabledFor') && templates.autoEnabledFor === profileId;
  } catch {
    return false;
  }
}
