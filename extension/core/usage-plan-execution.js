const DAY = 86400000;
const CST = 28800000;
const PLAN_FIELDS = ['schemaVersion', 'childId', 'bindingId', 'policyVersion', 'revision', 'usageRevision',
  'digest', 'weekStart', 'days', 'fallback', 'balance'];
const DAY_FIELDS = ['composite', 'rest', 'compositeSeconds', 'restSeconds', 'weekRestSeconds'];
const BALANCE_FIELDS = ['date', 'confirmed', 'dayRemainingSeconds', 'weekRemainingSeconds',
  'usedRestSeconds', 'compositeRemainingSeconds', 'weekUsedRestSeconds'];
const PROOF_LIMITS = ['dayRestFloorSeconds', 'weekRestFloorSeconds', 'compositeFloorSeconds'];
const PROOF_FIELDS = ['planDigest', 'date', ...PROOF_LIMITS, 'digest'];
const sameFields = (value, fields) => value !== null && typeof value === 'object'
  && !Array.isArray(value) && Object.keys(value).length === fields.length
  && fields.every(key => Object.hasOwn(value, key));
const natural = value => Number.isSafeInteger(value) && value >= 0;
const seconds = value => value === null || natural(value);
export function isUsagePlanEndpoint(value) {
  try {
    const url = new URL(value);
    return !url.username && !url.password && !url.search && !url.hash && url.pathname === '/'
      && (url.origin === 'https://guardian-api.william-xia-cn.workers.dev'
        || (['http:', 'https:'].includes(url.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)));
  } catch { return false; }
}
const dateKey = ms => new Date(ms).toISOString().slice(0, 10);
function parseDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const ms = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(ms) && dateKey(ms) === value ? ms : NaN;
}

function windows(value) {
  if (!Array.isArray(value) || value.length === 0) return false;
  let end = 0;
  for (const pair of value) {
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(natural)
      || pair[0] < end || pair[1] <= pair[0] || pair[1] > 1440) return false;
    end = pair[1];
  }
  return true;
}

function validDay(row) {
  return sameFields(row, DAY_FIELDS) && windows(row.composite) && windows(row.rest)
    && ['compositeSeconds', 'restSeconds', 'weekRestSeconds'].every(key => seconds(row[key]));
}

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export async function digestPlan(value) {
  const { digest: _, ...body } = value;
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(body)));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

function validPlan(plan) {
  if (!sameFields(plan, PLAN_FIELDS) || plan.schemaVersion !== 1
    || ![plan.childId, plan.bindingId].every(id => typeof id === 'string' && id.length > 0)
    || ![plan.policyVersion, plan.revision, plan.usageRevision].every(natural)
    || typeof plan.digest !== 'string' || !/^[a-f0-9]{64}$/.test(plan.digest)) return false;
  const start = parseDate(plan.weekStart);
  if (new Date(start).getUTCDay() !== 1) return false;
  const balance = plan.balance;
  return [[plan.days, 14], [plan.fallback, 7]].every(([rows, count]) =>
    Array.isArray(rows) && rows.length === count && rows.every(validDay))
    && sameFields(balance, BALANCE_FIELDS) && Number.isFinite(parseDate(balance.date))
    && typeof balance.confirmed === 'boolean' && BALANCE_FIELDS.slice(2).every(key =>
      balance.confirmed ? seconds(balance[key]) : balance[key] === null);
}

export function unwrapUsagePlanExecution(value) {
  return sameFields(value, ['plan', 'proof']) ? value : { plan: value, proof: null };
}

export async function validateUsagePlanBudgetProof(proof, plan) {
  if (!sameFields(proof, PROOF_FIELDS) || !validPlan(plan) || proof.planDigest !== plan.digest
    || proof.date !== plan.balance.date || typeof proof.digest !== 'string'
    || !/^[a-f0-9]{64}$/.test(proof.digest) || !PROOF_LIMITS.every(key => seconds(proof[key]))) return null;
  const offset = (parseDate(proof.date) - parseDate(plan.weekStart)) / DAY;
  const day = plan.days[offset];
  if (!day || await digestPlan(proof) !== proof.digest) return null;
  const balance = plan.balance;
  const consistent = (floor, used) => !natural(floor) || !natural(used) || floor <= used;
  const usedBelowLimit = (limit, remaining) => natural(limit) && remaining > 0 ? Math.max(0, limit - remaining) : null;
  if (!consistent(proof.dayRestFloorSeconds, balance.usedRestSeconds)
    || !consistent(proof.dayRestFloorSeconds, usedBelowLimit(day.restSeconds, balance.dayRemainingSeconds))
    || !consistent(proof.weekRestFloorSeconds, balance.weekUsedRestSeconds)
    || !consistent(proof.weekRestFloorSeconds, usedBelowLimit(day.weekRestSeconds, balance.weekRemainingSeconds))
    || !consistent(proof.compositeFloorSeconds, usedBelowLimit(day.compositeSeconds,
      balance.compositeRemainingSeconds))) return null;
  return structuredClone(proof);
}

export function createUsagePlanExecution({ readAuthenticated, readScope, onAdopt = async () => {} }) {
  let state = null;
  let epoch = 0;
  let tail = Promise.resolve();
  const key = scope => scope && JSON.stringify([scope.childId, scope.bindingId]);
  const matches = (plan, scope) => scope && plan.childId === scope.childId
    && plan.bindingId === scope.bindingId && plan.policyVersion === scope.policyVersion;

  function adoptAuthenticated(input, expectedScope, started = epoch) {
    const plan = structuredClone(input);
    const next = tail.then(async () => {
      if (!validPlan(plan) || await digestPlan(plan) !== plan.digest
        || !matches(plan, expectedScope) || !matches(plan, await readScope()) || started !== epoch) return 'rejected';
      const prior = state && key(state) === key(expectedScope) ? state : null;
      if (prior) {
        if (plan.policyVersion < prior.policyVersion
          || plan.revision < prior.revision || plan.usageRevision < prior.usageRevision) return 'stale';
        if (plan.policyVersion === prior.policyVersion
          && plan.revision === prior.revision && plan.usageRevision === prior.usageRevision) {
          return plan.digest === prior.digest ? 'unchanged' : 'conflict';
        }
        if (plan.usageRevision === prior.usageRevision && canonical(plan.balance) !== canonical(prior.balance)) return 'conflict';
        if (plan.revision === prior.revision && canonical([plan.weekStart, plan.days, plan.fallback])
          !== canonical([prior.weekStart, prior.days, prior.fallback])) return 'conflict';
      }
      state = plan;
      await onAdopt({ previous: prior && structuredClone(prior), current: structuredClone(plan) });
      return 'adopted';
    });
    tail = next.catch(() => {});
    return next;
  }

  return {
    adoptAuthenticated,
    async refresh(notice) {
      if (notice !== undefined && (!sameFields(notice, ['type']) || notice.type !== 'usage-plan-invalidated')) return 'rejected';
      const scope = await readScope();
      if (!scope) return 'rejected';
      const started = epoch;
      return adoptAuthenticated(await readAuthenticated(scope), scope, started);
    },
    clear() { epoch++; state = null; },
    select(nowMs, scope) {
      if (!state || !matches(state, scope) || !Number.isFinite(nowMs)) return null;
      const shifted = new Date(nowMs + CST);
      const date = dateKey(shifted.getTime());
      const offset = (parseDate(date) - parseDate(state.weekStart)) / DAY;
      if (offset < 0) return null;
      const fallback = offset >= 14;
      return structuredClone({
        date, fallback, minute: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
        plan: fallback ? state.fallback[offset % 7] : state.days[offset],
        balance: !fallback && state.balance.confirmed && state.balance.date === date ? state.balance : null,
      });
    },
  };
}

function restReached(remaining, limit, floor) {
  return natural(remaining) ? remaining === 0 : natural(limit) && natural(floor) && floor >= limit;
}

export function usagePlanFacts(selection, nature) {
  if (!selection || !['study', 'composite', 'rest'].includes(nature)) return null;
  const within = ranges => ranges.some(([start, end]) => start <= selection.minute && selection.minute < end);
  const { plan, balance, proof } = selection;
  const compositeReached = restReached(balance?.compositeRemainingSeconds,
    plan.compositeSeconds, proof?.compositeFloorSeconds);
  return {
    windowOpen: nature === 'study' || within(selection.plan[nature]),
    reasons: nature === 'rest' || nature === 'composite' && compositeReached ? [
      ...(restReached(balance?.dayRemainingSeconds, plan.restSeconds, proof?.dayRestFloorSeconds) ? ['dailyRest'] : []),
      ...(restReached(balance?.weekRemainingSeconds, plan.weekRestSeconds, proof?.weekRestFloorSeconds) ? ['weeklyRest'] : []),
    ] : [],
  };
}

export function executionPlanQuotaFacts(selection, nature, overrunMinutes) {
  const facts = usagePlanFacts(selection, nature);
  if (!facts) return [];
  return facts.reasons.map(id => {
    const daily = id === 'dailyRest';
    const limitSeconds = daily ? selection.plan.restSeconds : selection.plan.weekRestSeconds;
    const confirmedUsed = daily ? selection.balance?.usedRestSeconds : selection.balance?.weekUsedRestSeconds;
    const floor = daily ? selection.proof?.dayRestFloorSeconds : selection.proof?.weekRestFloorSeconds;
    const used = confirmedUsed ?? floor;
    const minutes = overrunMinutes?.[id];
    if (!natural(limitSeconds) || (!natural(used) && minutes !== 0 && minutes !== null)) return null;
    return { id, limitSeconds, usedSeconds: Math.max(limitSeconds, used ?? limitSeconds),
      overrunSeconds: natural(minutes) ? minutes * 60 : null };
  }).filter(Boolean);
}

export function weeklyBalanceStatus(selection) {
  const balance = selection?.balance;
  if (!balance) return 'unknown';
  if (balance.weekRemainingSeconds !== null) return 'confirmed';
  return selection.plan.weekRestSeconds === null ? 'unlimited' : 'unknown';
}

// The caller supplies already evaluated independent restrictions and keeps ownership of confirmation.
export function decideUsagePlanAccess(selection, { nature, blockedReasons = [],
  allowWindowConfirmation = false, allowQuotaConfirmation = false }) {
  const facts = usagePlanFacts(selection, nature);
  if (blockedReasons.length) return { action: 'block', reasons: [...new Set(blockedReasons)] };
  if (!facts) return null;
  const windowReasons = facts.windowOpen ? [] : ['timeWindow'];
  if (!allowWindowConfirmation && windowReasons.length) return { action: 'block', reasons: windowReasons };
  if (!allowQuotaConfirmation && facts.reasons.length) return { action: 'block', reasons: facts.reasons };
  const reasons = [...windowReasons, ...facts.reasons];
  return { action: reasons.length ? 'confirm' : 'allow', reasons };
}

export function lowestConfirmedBalance(selection, objectLimit) {
  const candidates = [
    { kind: 'dailyRest', seconds: selection?.balance?.dayRemainingSeconds },
    { kind: 'weeklyRest', seconds: selection?.balance?.weekRemainingSeconds },
    { kind: 'object', seconds: objectLimit?.confirmed === true ? objectLimit.seconds : null,
      objectKey: objectLimit?.key },
  ].filter(row => natural(row.seconds) && (row.kind !== 'object' || typeof row.objectKey === 'string'));
  return candidates.reduce((best, row) => !best || row.seconds < best.seconds ? row : best, null);
}
