export type UsagePlanTargetEnv = { USAGE_PLAN_TARGET_PROFILE_ID?:string };

/** 只认 Guardian 的单档案配置，比较对象必须取自已经授权的绑定或档案。 */
export function usagePlanTargetProfile(env:UsagePlanTargetEnv):string|null {
  const target=env.USAGE_PLAN_TARGET_PROFILE_ID;
  return typeof target==='string'&&/^[A-Za-z0-9:_-]{1,128}$/.test(target)?target:null;
}
