const ParentBudgetLinkage = (() => {
  const seconds = minutes => Math.round(minutes * 60);
  const copy = rows => ({ rows: rows.map(row => ({ ...row })), participants: [], reason: '' });

  function adjustable(row) {
    return row.editable !== false && !row.pinned && Number.isFinite(row.value);
  }

  function floor(row) {
    return Number.isFinite(row.used) ? Math.max(row.min, row.used) : row.min;
  }

  function bound(row, requested) {
    const minimum = Number.isFinite(row.value) ? Math.min(row.value, floor(row)) : floor(row);
    return Math.max(minimum, Math.min(row.max ?? 1440, requested));
  }

  function needsUsageCheck(row, next) {
    return row.used === null && next !== null && (row.value === null || next < row.value);
  }

  // 只给家长直接重设标准使用。按整数秒计算，避免输入中间值和多次拖动累积误差。
  function rangeForStandard({ min, standard, max }, next) {
    if (next === standard) return { min, max };
    if (next === null) return { min, max: null };
    if (standard === null || standard === 0) {
      return { min: Math.min(min ?? next, next), max: max === null ? null : Math.max(max, next) };
    }
    const scaleEdge = edge => edge === null ? null :
      Math.min(1440, Math.round(seconds(edge) * seconds(next) / seconds(standard)) / 60);
    return { min: scaleEdge(min), max: scaleEdge(max) };
  }

  function scale(rows, oldWeek, newWeek, linked = true) {
    const result = copy(rows);
    if (!linked || oldWeek === newWeek) return result;
    if (!Number.isFinite(oldWeek) || oldWeek <= 0 || !Number.isFinite(newWeek)) {
      result.reason = '原周预算为零或不限，或新周预算不限，无法按比例联动';
      return result;
    }

    let bounded = false;
    let checkUsage = false;
    rows.forEach((row, index) => {
      if (!adjustable(row)) return;
      const target = Math.round(seconds(row.value) * seconds(newWeek) / (seconds(oldWeek) * 60));
      const value = bound(row, target);
      bounded ||= value !== target;
      checkUsage ||= needsUsageCheck(row, value);
      result.rows[index].value = value;
      if (value !== row.value) {
        delete result.rows[index].basis;
        result.participants.push(index);
      }
    });
    result.reason = [
      bounded && '部分日期已达到调整上下限或已用时间',
      checkUsage && '部分日期用量待核，降额需经服务器确认',
    ].filter(Boolean).join('。');
    return result;
  }

  function distribute(entries, remaining) {
    let pool = entries;
    while (remaining > 0 && pool.length > 0) {
      const weight = pool.reduce((sum, entry) => sum + entry.weight, 0);
      const denominator = weight || pool.length;
      const shares = pool.map(entry => ({
        entry,
        numerator: remaining * (weight ? entry.weight : 1),
      }));
      const saturated = shares.filter(({ entry, numerator }) => numerator >= entry.capacity * denominator);
      if (saturated.length) {
        for (const { entry } of saturated) {
          entry.minutes = entry.capacity;
          remaining -= entry.minutes;
        }
        pool = pool.filter(entry => !entry.minutes);
        continue;
      }

      for (const { entry, numerator } of shares) {
        entry.minutes = Math.floor(numerator / denominator);
        remaining -= entry.minutes;
      }
      shares.sort((left, right) => (right.numerator % denominator) - (left.numerator % denominator)
        || left.entry.index - right.entry.index);
      for (const { entry } of shares.slice(0, remaining)) entry.minutes += 1;
      break;
    }
  }

  function adjust(rows, index, requested, linked = true) {
    const result = copy(rows);
    const row = rows[index];
    if (!Number.isInteger(index) || !row || row.editable === false ||
        (requested !== null && !Number.isFinite(requested)) || requested === row.value) return result;

    const reasons = [];
    const target = row.min === null ? null : requested === null ? row.max : bound(row, requested);
    if (target !== requested) {
      reasons.push(requested === null || (target !== null && requested > target) ? '已达到当天预算上限' :
        (Number.isFinite(row.used) && row.used > row.min ? '预算不能低于已用时间' : '已达到当天预算下限'));
    }

    let value = target;
    let checkUsage = false;
    if (linked && !row.pinned && index < rows.length - 1 && (target === null || row.value === null)) {
      reasons.push('当天预算为不限或改为不限，无法分摊差额');
    } else if (linked && !row.pinned && index < rows.length - 1 && target !== row.value) {
      const delta = seconds(target) - seconds(row.value);
      const increasing = delta > 0;
      const candidates = rows.slice(index + 1).flatMap((day, offset) => {
        if (!adjustable(day)) return [];
        const spare = increasing ? seconds(day.value) - seconds(floor(day)) :
          seconds(day.max ?? 1440) - seconds(day.value);
        const capacity = Math.floor(spare / 60);
        return capacity > 0 ? [{ index: index + offset + 1, weight: seconds(day.value), capacity, minutes: 0 }] : [];
      });
      const amount = Math.floor(Math.abs(delta) / 60);
      const transferable = Math.min(amount, candidates.reduce((sum, entry) => sum + entry.capacity, 0));
      distribute(candidates, transferable);
      for (const entry of candidates) {
        if (!entry.minutes) continue;
        const day = rows[entry.index];
        const next = (seconds(day.value) + (increasing ? -60 : 60) * entry.minutes) / 60;
        result.rows[entry.index].value = next;
        delete result.rows[entry.index].basis;
        result.participants.push(entry.index);
        checkUsage ||= needsUsageCheck(day, next);
      }
      if (increasing) value = (seconds(row.value) + transferable * 60) / 60;
      if (transferable * 60 < Math.abs(delta)) {
        reasons.push(increasing ? '后续日期可调减的整分钟预算不足' : '后续日期只接收了部分可重新分配的预算');
      }
    }
    result.rows[index].value = value;
    if (checkUsage || needsUsageCheck(row, value)) reasons.push('部分日期用量待核，降额需经服务器确认');
    result.reason = reasons.join('。');
    return result;
  }

  function adjustStandard(rows, index, requested, linked = true) {
    const row = rows[index];
    if (!row || row.editable === false || !Number.isFinite(row.value) || !Number.isFinite(requested))
      return copy(rows);
    // 先让原有联动和消费保护确定此日最终可调的数值，再按实际数值缩放。
    const source = rows.slice();
    source[index] = { ...row, min: 0, max: 1440 };
    const result = adjust(source, index, requested, linked);
    const target = result.rows[index];
    const basis = row.basis || { min: row.min, standard: row.value, max: row.max };
    Object.assign(target, rangeForStandard(basis, target.value), { basis });
    return result;
  }

  return { scale, adjust, rangeForStandard, adjustStandard };
})();

if (typeof module !== 'undefined') module.exports = ParentBudgetLinkage;
