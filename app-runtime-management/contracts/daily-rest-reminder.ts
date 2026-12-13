import { validateSharedAccessPolicyIdentityV2, type SharedAccessPolicyIdentityV2 } from './shared-access.js';

export const DAILY_REST_REMINDER_CAPABILITY = 'daily-rest-reminder-v1' as const;
export interface DailyRestReminderV1 {
  schemaVersion: 1;
  enabled: boolean;
  firstReminderMinutes: number | null;
  repeatReminderMinutes: number;
  revision: string;
  policyIdentity: SharedAccessPolicyIdentityV2;
}
const minutes = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 1440;
function invalid(): never { throw new Error('INVALID_DAILY_REST_REMINDER_V1'); }

export function validateDailyRestReminderV1(value: unknown, expected?: SharedAccessPolicyIdentityV2):
  asserts value is DailyRestReminderV1 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const data = value as Record<string, unknown>;
  const fields = ['schemaVersion','enabled','firstReminderMinutes','repeatReminderMinutes','revision','policyIdentity'];
  if (Object.keys(data).length !== fields.length || !fields.every(k => Object.hasOwn(data,k))
      || data.schemaVersion !== 1 || typeof data.enabled !== 'boolean' || !minutes(data.repeatReminderMinutes)
      || (data.enabled ? !minutes(data.firstReminderMinutes) : data.firstReminderMinutes !== null)) invalid();
  const identity = data.policyIdentity;
  validateSharedAccessPolicyIdentityV2(identity);
  if (data.revision !== identity.revision) invalid();
  if (expected) {
    validateSharedAccessPolicyIdentityV2(expected);
    for (const key of Object.keys(identity) as (keyof SharedAccessPolicyIdentityV2)[])
      if (identity[key] !== expected[key]) invalid();
  }
}

// 配置来自与 policyIdentity 相同的档案快照。旧字段单独存在不表示授权。
export function projectDailyRestReminderV1(restConfig: unknown, policyIdentity: SharedAccessPolicyIdentityV2): DailyRestReminderV1 {
  validateSharedAccessPolicyIdentityV2(policyIdentity);
  const cfg = (restConfig ?? {}) as Record<string,unknown>;
  if (typeof cfg !== 'object' || Array.isArray(cfg)
      || (Object.hasOwn(cfg,'dailyReminderEnabled') && typeof cfg.dailyReminderEnabled !== 'boolean')) invalid();
  const first = cfg.firstReminderMinutes;
  const enabled = cfg.dailyReminderEnabled === true && first !== null;
  const repeat = cfg.repeatReminderMinutes === undefined && !enabled ? 30 : cfg.repeatReminderMinutes;
  if (!minutes(repeat) || (enabled && !minutes(first))) invalid();
  return {schemaVersion:1, enabled, firstReminderMinutes: enabled ? first as number : null,
    repeatReminderMinutes:repeat, revision:policyIdentity.revision, policyIdentity:{...policyIdentity}};
}

// 只计算累计档位，不生成授权或强制使用动作。调用方在可见回执后持久化覆盖值。
export function dailyRestThresholdSeconds(rule: DailyRestReminderV1, used: number | null): number | null {
  validateDailyRestReminderV1(rule);
  if (rule.firstReminderMinutes === null || used === null || !Number.isSafeInteger(used) || used < 0) return null;
  const first = rule.firstReminderMinutes * 60, repeat = rule.repeatReminderMinutes * 60;
  return used < first ? null : first + Math.floor((used-first)/repeat)*repeat;
}
