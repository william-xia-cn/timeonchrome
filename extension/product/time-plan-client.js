import { requestTimePlanWeek } from '../infra/cloud-sync.js';
import { readTimePlanScope, refreshUsagePlanExecution, readBrowserUsagePlanStatusDiagnostic, readPopupPlanSnapshot } from './usage-plan-runtime.js';

// Display only. Nothing is persisted or fed back into enforcement.
let recent = null;
let popupReadVersion = 0;
const scopeKeys = ['cloud_device_token','cloud_device_id','cloud_profile_id','cloud_profile_config_version','cloud_monitoring_enabled'];
let scopeEpoch = 0;
chrome.storage.onChanged.addListener((changes,area)=>{
  if (area !== 'local' || !scopeKeys.some(key=>Object.hasOwn(changes,key))) return;
  scopeEpoch++;
  recent = null;
});
async function popupPreview(scope, epoch) {
  const snapshot = await readPopupPlanSnapshot(scope);
  if (!snapshot || epoch !== scopeEpoch) return invalid();
  const now = Date.now();
  const {date,minute,plan,balance} = snapshot.selection;
  if (date !== new Date(now + 28800000).toISOString().slice(0,10)) return invalid();
  const saved = recent?.value;
  const samePlan = saved && recent.identity === scope.identity && matches(scope,saved.cursor) &&
    now >= recent.at && saved.today === date && saved.cursor.today === date &&
    saved.weekStart === snapshot.weekStart && saved.executionRevision === snapshot.revision;
  const budget = balance?.confirmed && balance.date === date
    ? {date,day:plan.restSeconds,week:plan.weekRestSeconds,balance} : null;
  if (samePlan) {
    // The week cursor carries the raw sequence. Execution adds the plan revision.
    const sequence = saved.cursor.usageRevision;
    if (budget && now - recent.at < 30000 && Number.isSafeInteger(sequence) && sequence >= 0 &&
        sequence + saved.executionRevision === snapshot.usageRevision &&
        saved.balance?.confirmed && saved.balance.date === date &&
        ['dayRemainingSeconds','weekRemainingSeconds','usedRestSeconds','weekUsedRestSeconds','compositeRemainingSeconds']
          .every(key => saved.balance[key] === balance[key])) {
      return {ok:true, value:{...saved,minute}};
    }
    // Same plan, different usage. The live budget remains independent of cached display totals.
    const days = saved.days.map(({date,routines})=>({date,routines}));
    const spent = saved.occupancy?.days?.[date];
    const totals = {
      computerStudySeconds:saved.usage?.[date]?.computerStudySeconds,
      actualCompositeSeconds:spent?.actualCompositeSeconds,
      actualRestSeconds:spent?.actualRestSeconds,
      borrowedSeconds:spent?.borrowedSeconds
    };
    const actual = now - recent.at <= 300000 && spent?.status === 'confirmed' &&
      Object.values(totals).every(seconds=>Number.isSafeInteger(seconds) && seconds >= 0)
      ? {...totals,syncedAtMs:recent.at} : null;
    return {ok:true, budget, schedule:{today:date,minute,days}, actual};
  }
  return budget ? {ok:true,budget} : invalid();
}

const invalid = () => ({ok:false, code:'PLAN_SCOPE_CHANGED'});
const matches = (scope, cursor) => !!scope && scope.childId === cursor?.childId &&
  scope.bindingId === cursor.bindingId && scope.policyVersion === cursor.policyVersion;

export async function handleTimePlanMessage(msg, sender, afterSave) {
  const url = new URL(sender.url);
  const {method,weekStart,body} = msg;
  const localOnly = method === 'POPUP_PREVIEW' && !weekStart && url.pathname === '/popup/popup.html';
  if (sender.id !== chrome.runtime.id || url.protocol !== 'chrome-extension:' || url.host !== sender.id ||
    !(localOnly || url.pathname === '/time-management/index.html' || (method === 'GET' && url.pathname === '/popup/popup.html'))) return invalid();
  if (method === 'POPUP_PREVIEW' && !localOnly) return invalid();
  const epoch = scopeEpoch;
  const scope = await readTimePlanScope();
  if (!scope) return {ok:false,code:'PLAN_SCOPE_UNAVAILABLE'};
  if (localOnly) return popupPreview(scope,epoch);
  if ((method !== 'GET' && !matches(scope,body?.expected)) ||
    (weekStart && !/^\d{4}-\d{2}-\d{2}$/.test(weekStart))) return invalid();
  async function current() {
    const latest = await readTimePlanScope();
    return latest?.identity === scope.identity && latest.policyVersion === scope.policyVersion;
  }
  const popup = url.pathname === '/popup/popup.html' && method === 'GET' && !weekStart;
  const readVersion = popup ? ++popupReadVersion : null;
  const canSavePreview = () => popup && epoch === scopeEpoch && readVersion === popupReadVersion;
  if (method === 'PUT') {
    popupReadVersion++;
    recent = null;
  }
  let result;
  try {
    result = await requestTimePlanWeek(scope,method,weekStart,body);
  } catch (error) {
    if (canSavePreview()) recent = null;
    throw error;
  }
  if (!await current() || (popup && epoch !== scopeEpoch)) return invalid();
  if (!result.ok) {
    if (canSavePreview()) recent = null;
    const scopeLost=['shared_access_unbound','shared_access_unauthorized','shared_access_unsupported'].includes(result.errorCode);
    return scopeLost ? invalid() : {ok:false,code:result.errorCode};
  }
  const {value} = result;
  if (!matches(scope,value?.cursor) || value.cursor.weekStart !== value.weekStart ||
    (weekStart && value.weekStart !== weekStart) || value.days?.length !== 7) {
    if (canSavePreview()) recent = null;
    return invalid();
  }
  if (canSavePreview()) recent = {value,identity:scope.identity,at:Date.now()};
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
