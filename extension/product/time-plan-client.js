import { requestTimePlanWeek } from '../infra/cloud-sync.js';
import { readTimePlanScope, refreshUsagePlanExecution, readBrowserUsagePlanStatusDiagnostic } from './usage-plan-runtime.js';

const invalid = () => ({ok:false, code:'PLAN_SCOPE_CHANGED'});
const matches = (scope, cursor) => !!scope && scope.childId === cursor?.childId &&
  scope.bindingId === cursor.bindingId && scope.policyVersion === cursor.policyVersion;

export async function handleTimePlanMessage(msg, sender, afterSave) {
  const url = new URL(sender.url);
  const {method,weekStart,body} = msg;
  if (sender.id !== chrome.runtime.id || url.protocol !== 'chrome-extension:' || url.host !== sender.id ||
    !(url.pathname === '/time-management/index.html' || (method === 'GET' && url.pathname === '/popup/popup.html'))) return invalid();
  const scope = await readTimePlanScope();
  if (!scope) return {ok:false,code:'PLAN_SCOPE_UNAVAILABLE'};
  if ((method !== 'GET' && !matches(scope,body?.expected)) ||
    (weekStart && !/^\d{4}-\d{2}-\d{2}$/.test(weekStart))) return invalid();
  const current = async () => {
    const latest = await readTimePlanScope();
    return latest?.identity === scope.identity && latest.policyVersion === scope.policyVersion;
  };
  const result = await requestTimePlanWeek(scope,method,weekStart,body);
  if (!await current()) return invalid();
  if (!result.ok) {
    const scopeLost=['shared_access_unbound','shared_access_unauthorized','shared_access_unsupported'].includes(result.errorCode);
    return scopeLost ? invalid() : {ok:false,code:result.errorCode};
  }
  const {value} = result;
  if (!matches(scope,value?.cursor) || value.cursor.weekStart !== value.weekStart ||
    (weekStart && value.weekStart !== weekStart) || value.days?.length !== 7) return invalid();
  if (method !== 'PUT') return {ok:true,value};
  // 写入已成功。并发中的旧读取可能先完成，必须单独核实真实执行修订。
  let adoption = 'pending';
  try {
    for (let attempt=0; attempt<2; attempt++) {
      const status = await refreshUsagePlanExecution();
      const check = await readBrowserUsagePlanStatusDiagnostic();
      if (check?.status === 'adopted' && check.revision === value.executionRevision) {
        adoption = 'adopted';
        await afterSave();
        break;
      }
      if (!['adopted','unchanged'].includes(status) || !await current()) break;
    }
  } catch { /* 周表成功和当前采用是两个状态。 */ }
  return await current() ? {ok:true,value,adoption} : invalid();
}
