import { usagePlanFacts } from '../core/usage-plan-execution.js';
import { readDowntimeConfig, evaluateWebsiteDowntime } from '../core/downtime.js';
import { getEffectiveQuotaForDate } from '../core/quota-config.js';

export const unknownRest = Object.freeze({state:'unknown', label:'暂时无法确认能否休息', detail:''});
const closed = detail => ({state:'closed', label:'现在不能休息', detail});

// Category availability for display only. Site-specific gates still apply on entry.
export function restStatus(selection, config, session, now = Date.now()) {
  if (!config || config.enabled === false || session?.currentMode === 'paused' ||
      !selection || selection.fallback || !Array.isArray(selection.plan?.rest)) return unknownRest;
  const local = new Date(now + 28800000);
  if (selection.date !== local.toISOString().slice(0,10) ||
      selection.minute !== local.getUTCHours()*60 + local.getUTCMinutes()) return unknownRest;
  if (session?.currentMode === 'locked') return closed('当前已锁定');
  const policy = readDowntimeConfig(config.downtimeConfig);
  if (!policy.ok) return unknownRest;
  const gate = evaluateWebsiteDowntime(policy.config, 'restricted', now);
  if (!gate.ok) return unknownRest;
  if (gate.blocked) return closed('停用时段内未开放休息');
  const {plan,balance,date,minute} = selection;
  const facts = usagePlanFacts(selection,'rest');
  if (!facts.windowOpen) return closed('当前例程未开放休息');
  if (facts.reasons.length) {
    const reason = facts.reasons.length === 2 ? '今天和本周' :
      facts.reasons.includes('weeklyRest') ? '本周' : '今天';
    const partial = usagePlanFacts({...selection, proof:null}, 'rest').reasons.length !== facts.reasons.length;
    return {state:'exhausted', label:'休息预算已用完',
      detail:partial ? reason+'已核实的用量达到预算' : reason+'的余额为 0'};
  }
  if (!balance?.confirmed || balance.date !== date) return {...unknownRest, detail:'休息预算待同步'};
  if ((plan.restSeconds !== null && !(balance.dayRemainingSeconds > 0)) ||
      (plan.weekRestSeconds !== null && !(balance.weekRemainingSeconds > 0))) {
    return {...unknownRest, detail:'休息预算待同步'};
  }
  if (getEffectiveQuotaForDate(config,date).dailyOnlineLimitMinutes !== null) {
    return {...unknownRest, detail:'在线总额需另行核实'};
  }
  const confirm = config.autonomyConfig?.restrictedEntryConfirmationRequired !== false &&
    !['rest','blacklist'].includes(session?.currentMode) && !(session?.restExitGraceUntilMs > now);
  if (confirm) return {state:'open', label:'休息时段已开放', detail:'进入娱乐网站时需确认'};
  let end = minute;
  for (const [from,to] of plan.rest) if (from <= end && to > end) end = to;
  return {state:'open', label:'现在可以休息', detail:'本时段还剩 '+(end-minute)+' 分钟'};
}
