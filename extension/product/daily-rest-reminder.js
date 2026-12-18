// A soft notice has no admission, execution, or quota-writing API.
const PROGRESS = 'daily_rest_notice_v1';
const CONFIG_KEYS = ['guardian_config', 'cloud_local_config', 'cloud_profile_config_version', 'cloud_profile_id', 'cloud_device_id'];
const minutes = n => Number.isInteger(n) && n >= 1 && n <= 1440;
const day = now => new Date(now + 28800000).toISOString().slice(0, 10);

function ruleOf(config) {
  const rule = config?.restConfig;
  if (rule?.dailyReminderEnabled !== true || !minutes(rule.firstReminderMinutes) ||
      !minutes(rule.repeatReminderMinutes)) return null;
  return { first: rule.firstReminderMinutes * 60, repeat: rule.repeatReminderMinutes * 60 };
}

export function createDailyRestReminder({ read, write, monitor, nativeMarker, nativeConnected,
  shared, readUsage, sample, readRound, send, readPolicy, policyIdentity, dailyLease,
  report, nextSequence, uuid = () => crypto.randomUUID(), now = Date.now }) {
  let generation = 0, queue = Promise.resolve(), notice = null;
  let lastActivity = null, busy = false;
  const dismiss = () => {
    if (!notice) return;
    const { tabId, token } = notice;
    notice = null;
    void send(tabId, { type: 'DISMISS_DAILY_REST_NOTICE', token }).catch(() => {});
  };
  function invalidate() {
    generation++;
    lastActivity = null;
    dismiss();
  }

  async function context() {
    if (!monitor() || shared()) return null;
    const data = await read(CONFIG_KEYS);
    const { cloud_profile_id: child, cloud_device_id: device, guardian_config: config,
      cloud_profile_config_version: version } = data;
    const rule = ruleOf(config);
    // The cloud snapshot and its applied config are written in two steps.
    if (data.cloud_local_config && JSON.stringify(ruleOf(data.cloud_local_config)) !== JSON.stringify(rule)) return null;
    if (!rule || ![child, device].every(id => typeof id === 'string' && id.trim())) return null;
    const scope = JSON.stringify([child, device]);
    const date = day(now());
    const signature = JSON.stringify(rule);
    return { rule, scope, child, device, date, signature, version, config,
      key: JSON.stringify([scope, date, signature, version]) };
  }

  async function local(current, epoch) {
    return epoch === generation && nativeConnected() === false && await nativeMarker() === false
      && (await context())?.key === current.key && monitor() && !shared()
      && nativeConnected() === false && epoch === generation;
  }

  async function evaluate(epoch, covered) {
    const current = await context();
    if (!current || !await local(current, epoch)) return;
    const { rule, date, scope, signature, child, device } = current;
    if (covered && (covered.identityKey !== scope || covered.dateKey !== date)) return;
    const model = await readUsage({ date });
    if (model?.ok !== true || model.date !== date || model.localCacheUsed || model.scope?.childId !== child
      || model.scope.deviceId !== device || model.local?.today?.complete !== true
      || model.local.today.byQuotaBucket?.unknown > 0) return;
    const used = model.usage?.restSeconds;
    if (!Number.isSafeInteger(used) || used < 0) return;
    const due = used < rule.first ? 0 : rule.first + Math.floor((used - rule.first) / rule.repeat) * rule.repeat;
    const records = (await read(PROGRESS))[PROGRESS];
    const today = Array.isArray(records) ? records.filter(row => row?.date === date) : [];
    const old = today.find(row => row.scope === scope);
    const save = async through => {
      if (await local(current, epoch)) {
        const next = [...today.filter(row => row.scope !== scope), { date, scope, signature, through }];
        await write({ [PROGRESS]: next });
        return true;
      }
    };
    // A changed threshold starts after the latest elapsed band. Unchanged
    // thresholds survive unrelated config saves and usage corrections.
    if (old && old.signature !== signature) return save(due);
    if (!old) await save(0);
    if (due <= (old?.through ?? 0)) return;
    if (covered) return save(due);

    const round = await readRound();
    if (!round?.ok || round.roundId !== null) return;
    const fact = await sample();
    if (!fact.active || !fact.presentationEligible || fact.quotaBucket !== 'rest'
        || !await local(current, epoch)) return;
    const token = uuid();
    notice = { token, tabId: fact.tabId };
    let delivered = false;
    try {
      const response = await send(fact.tabId, { type: 'SHOW_DAILY_REST_NOTICE', token,
        minutes: Math.floor(used / 60) });
      if (!response?.ok || response.visible !== true || response.token !== token || epoch !== generation) return;
      const check = await sample();
      if (!check.active || !check.presentationEligible || check.quotaBucket !== 'rest' || check.key !== fact.key) return;
      delivered = await save(due);
    } finally {
      if (!delivered && notice?.token === token) dismiss();
    }
  }

  function tick(covered = null) {
    const epoch = generation;
    queue = queue.then(() => evaluate(epoch, covered)).catch(() => dismiss());
    return queue;
  }

  // Only report activity when the forced-use producer is off. The authenticated
  // Native peer owns the actual prompt, threshold and deduplication.
  async function pollActivity() {
    const leaseId = dailyLease();
    if (!leaseId || busy || shared()) return;
    const epoch = generation;
    busy = true;
    try {
      const current = await context();
      if (!current || await nativeMarker() !== true || nativeConnected() !== true || current.config.forcedUsePolicyV1?.enabled
          || !Number.isSafeInteger(current.version) || current.version < 0) return;
      const authority = await readPolicy();
      const policy = authority?.policy;
      if (!authority?.ok || policy?.schemaVersion !== 2 || policy.stage !== 'shared'
          || policy.revision !== `profile-config:${current.version}` || policy.forcedUsePolicyV1?.enabled) return;
      const identity = await policyIdentity(policy);
      const fact = await sample();
      const active = fact.active === true && fact.presentationEligible === true && fact.quotaBucket === 'rest';
      if ((await context())?.key !== current.key || epoch !== generation || dailyLease() !== leaseId || shared()) return;
      const key = JSON.stringify([leaseId, current.key, identity.policyHash, active ? fact.key : null]);
      if (lastActivity?.key !== key) lastActivity = { key, id: uuid() };
      return await report({ schemaVersion: 2, leaseId, sequence: nextSequence(), activityId: lastActivity.id,
        status: active ? 'active' : 'inactive', quotaBucket: active ? 'rest' : null,
        presentationEligible: active, policyIdentity: identity, ruleScopeKey: active ? identity.policyHash : null,
        reasonCodes: [], independentRoundId: null }, { restOnly: true,
          current: () => epoch === generation && monitor() && !shared() && dailyLease() === leaseId });
    } catch (_) { return { ok: false, errorCode: 'daily_rest_activity_unavailable' }; }
    finally { busy = false; }
  }

  return { tick, pollActivity, onVisible: admission => {
    invalidate();
    if (admission) void tick(admission);
  }, onChanged(changes, area) {
    const profile = changes.profile_account_v2_shadow_cache;
    if (area === 'local' && profile?.newValue?.current?.completeness?.effectiveMissingDays
      ?.some(row => row?.date === day(now()))) return invalidate();
    if (area === 'managed' || (area === 'local' && [...CONFIG_KEYS, 'cloud_device_token', 'cloud_monitoring_enabled',
      'shared_access_policy_lkg_v2', 'effective_web_usage_v1'].some(key => Object.hasOwn(changes, key)))) invalidate();
  } };
}
