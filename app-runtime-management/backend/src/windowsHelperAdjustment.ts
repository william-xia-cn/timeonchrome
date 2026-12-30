import type { ApplicationUsageSeconds, UsageAccountRowV2 } from '@timeonchrome/app-runtime-contracts/usage-account';
import { HttpError } from './http';

export type HelperAdjustment = {
  helper_id: string | null;
  helper_seconds: number | null;
  keep_hour: number | null;
};

// 一条审批只对应一个不可变的 Windows 发布。SQL 已绑定清单及摘要，名称仅为附加校验。
// 只处理没有特殊应用、逐小时对象和分类可独立守恒、未发生其他有效改类的来源。
export function adjustedHelperUsage(rows: UsageAccountRowV2[], usage: ApplicationUsageSeconds | undefined,
  adjustment: HelperAdjustment, eligible: boolean) {
  const fail = (): never => { throw new HttpError(409, 'HELPER_EVIDENCE_CHANGED', '辅助程序更正依据已变化。'); };
  const {helper_id: id, helper_seconds: expected, keep_hour: keep} = adjustment;
  if (!eligible || !id || !usage?.complete || usage.reasonCodes.length || usage.specialTotal !== 0 ||
      !Number.isSafeInteger(expected) || !expected || expected <= 0 ||
      (keep !== null && (!Number.isInteger(keep) || keep < 0 || keep > 23))) return fail();
  const byHour = new Map<number | null, number>();
  for (const r of rows) {
    if (r.kind !== 'subject' || r.subjectKey !== id || !r.duration) continue;
    const label = r.displayName?.toLowerCase();
    if ((label !== 'powertoys.mousewithoutbordershelper.exe' &&
         label !== 'powertoys.mousewithoutbordershelper.exe（动态识别）') ||
        r.classifications?.length !== 1 || r.classifications[0] !== 'unclassified') return fail();
    byHour.set(r.hour, r.duration);
  }
  if (byHour.get(null) !== expected || (keep !== null && !byHour.has(keep))) return fail();
  const removed = expected - Number(keep !== null);
  if (removed <= 0 || (usage.nonSpecialCategories.unclassified ?? 0) < removed) return fail();
  const result = rows.map(r => {
    if (r.kind === 'subject' ? r.subjectKey !== id : r.kind === 'category' && r.category !== 'unclassified') return r;
    const seconds = r.hour === null ? removed : (byHour.get(r.hour) ?? 0) - Number(keep === r.hour);
    if (seconds < 0 || seconds > r.duration) return fail();
    return {...r, duration: r.duration - seconds};
  });
  let sum = 0;
  for (const [hour, seconds] of byHour) {
    const part = rows.filter(r => r.hour === hour);
    const total = part.find(r => r.kind === 'total')?.duration;
    const count = (kind: string) => part.reduce((n,r) => n + (r.kind === kind ? r.duration : 0), 0);
    if (total !== count('subject') || total !== count('category') ||
        (part.find(r => r.category === 'unclassified')?.duration ?? 0) < seconds) return fail();
    if (hour === null) {
      if (total !== usage.nonSpecialTotal ||
          part.some(r => r.kind === 'category' && r.duration !== (usage.nonSpecialCategories[r.category!] ?? 0))) return fail();
    } else sum += seconds;
  }
  if (sum !== expected) return fail();
  return {rows: result, usage: {...usage, nonSpecialTotal: usage.nonSpecialTotal - removed,
    nonSpecialCategories: {...usage.nonSpecialCategories, unclassified: usage.nonSpecialCategories.unclassified - removed}}};
}
