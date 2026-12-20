const PlanBudget = (() => {
  function floor(row) {
    return Math.max(row.min, Math.ceil(row.used));
  }

  function distribute(candidates, amount) {
    let remaining = amount;
    let pool = candidates;

    while (remaining > 0 && pool.length > 0) {
      const weight = pool.reduce((total, entry) => total + entry.weight, 0);
      const totalWeight = weight || pool.length;
      const shares = pool.map(entry => ({
        entry,
        numerator: remaining * (weight ? entry.weight : 1),
      }));
      const saturated = shares.filter(({ entry, numerator }) => numerator >= entry.capacity * totalWeight);
      if (saturated.length) {
        for (const { entry } of saturated) {
          entry.minutes = entry.capacity;
          remaining -= entry.minutes;
        }
        pool = pool.filter(entry => entry.minutes === 0);
        continue;
      }

      for (const { entry, numerator } of shares) {
        entry.minutes = Math.floor(numerator / totalWeight);
        remaining -= entry.minutes;
      }
      // The largest fractional shares receive the remaining whole minutes.
      shares.sort((left, right) =>
        (right.numerator % totalWeight) - (left.numerator % totalWeight)
        || left.entry.index - right.entry.index);
      for (const { entry } of shares.slice(0, remaining)) {
        entry.minutes += 1;
      }
      break;
    }
  }

  function adjust(rows, index, requested, linked = true) {
    const result = { rows: rows.map(row => ({ ...row })), participants: [], reason: '' };
    const selected = result.rows[index];
    if (!Number.isInteger(index) || !selected || selected.adjustable === false || !Number.isFinite(requested)) return result;

    const target = Math.round(requested);
    const lowerLimit = Math.min(selected.value, floor(selected));
    const upperLimit = Math.max(lowerLimit, selected.max ?? 1440);
    const bounded = Math.min(upperLimit, Math.max(lowerLimit, target));
    if (bounded !== target) {
      if (target < lowerLimit) {
        result.reason = selected.used > selected.min ? '预算不能低于已用时间' : '已达到当天预算下限';
      } else {
        result.reason = '已达到当天预算上限';
      }
    }
    const delta = bounded - selected.value;
    if (!linked || delta === 0) {
      selected.value = bounded;
      return result;
    }

    const increasing = delta > 0;
    const candidates = [];
    for (let next = index + 1; next < rows.length; next++) {
      const row = rows[next];
      const capacity = Math.floor(increasing ? row.value - floor(row) : (row.max ?? 1440) - row.value);
      if (row.adjustable !== false && Number.isFinite(row.value) && !row.pinned && capacity > 0) {
        candidates.push({ index: next, weight: row.value, capacity, minutes: 0 });
      }
    }
    const capacity = candidates.reduce((total, entry) => total + entry.capacity, 0);
    const transferable = Math.min(capacity, Math.floor(Math.abs(delta)));
    distribute(candidates, transferable);
    for (const { index: next, minutes } of candidates) {
      if (!minutes) continue;
      result.rows[next].value += increasing ? -minutes : minutes;
      result.participants.push(next);
    }
    selected.value = increasing ? selected.value + transferable : bounded;
    if (transferable < Math.abs(delta)) {
      result.reason = increasing ? '后续日期可调减的预算不足' : '后续日期只接收了部分可重新分配的预算';
    }
    return result;
  }

  return { adjust };
})();

if (typeof module !== 'undefined') module.exports = PlanBudget;
