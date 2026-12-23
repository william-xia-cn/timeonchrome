'use strict';

function todayOverview(snapshot) {
  const today = snapshot.days.find(day => day.date === snapshot.today);
  if (!today) return null;
  const current = PlanUsage.day(snapshot, today);
  const balance = snapshot.balance?.date === snapshot.today ? snapshot.balance : {};
  const dayLimit = today.budgets.rest.standard;
  const weekLimit = snapshot.week.weekRest;
  const dailyLimit = dayLimit === null ? null : Math.round(dayLimit * 60);
  const weeklyLimit = weekLimit === null ? null : Math.round(weekLimit * 60);
  const dailyBalance = PlanUsage.count(balance.dayRemainingSeconds);
  const weeklyBalance = PlanUsage.count(balance.weekRemainingSeconds);
  const dayConfirmed = dailyBalance ?? (balance.confirmed && dayLimit === null ? Infinity : null);
  const weekConfirmed = weeklyBalance ?? (balance.confirmed && weekLimit === null ? Infinity : null);
  const available = dailyBalance === 0 || weeklyBalance === 0 ? 0 : dayConfirmed === null || weekConfirmed === null
    ? null : Math.min(dayConfirmed, weekConfirmed);
  let reason;
  if (available === null) reason = '部分用量待同步，暂无法确认可支配时间';
  else if (available === Infinity) reason = '日预算和周预算均不限';
  else if (dayConfirmed === weekConfirmed) reason = available === 0 ? '日预算和周预算均已用完' : '日余额和周余额相同';
  else if (dayConfirmed === available) reason = available === 0 ? '今日预算已用完' : '受今日休息预算限制';
  else reason = available === 0 ? '本周休息预算已用完' : '受本周休息预算限制';
  return {today, dailyLimit, weeklyLimit, dailyUsed:current.usedSeconds,
    weeklyUsed:PlanUsage.count(balance.weekUsedRestSeconds),
    dailyBalance: dayConfirmed, weeklyBalance: weekConfirmed, available, current, reason};
}

function renderToday(snapshot) {
  const section = document.getElementById('today-overview');
  const state = snapshot && todayOverview(snapshot);
  if (!state) {
    section.replaceChildren();
    return;
  }
  const format = seconds => {
    if (seconds === null) return '待同步';
    if (seconds === Infinity) return '不限';
    const minutes = Math.floor(seconds / 60);
    const remainder = seconds % 60;
    return minutes + '<small> 分钟' + (remainder ? ' ' + remainder + ' 秒' : '') + '</small>';
  };
  const boundText = (seconds, bound, direction) => seconds === null && PlanUsage.count(bound) !== null
    ? direction + ' ' + format(bound) + ' · 待核' : format(seconds);
  const metric = (label, seconds, bound, direction) => '<div><dt>' + label + '</dt><dd>' +
    boundText(seconds, bound, direction) + '</dd></div>';
  const usageMetric = (label, minutes) => metric(label, minutes === null ? null : Math.round(minutes * 60));
  const budget = (label, limit, used, balance, bounds) => {
    const progress = limit === null || limit === 0 || used === null ? '' : '<progress class="today-progress" aria-label="' + label +
      '已消费占比" max="' + limit + '" value="' + Math.min(limit, used) + '"></progress>';
    return '<div class="today-budget"><h3>' + label + '</h3><dl>' +
      metric('预算', limit ?? Infinity) + metric('已消费', used, bounds?.usedSecondsLowerBound, '至少') +
      metric('余额', balance, bounds?.remainingSecondsUpperBound, '最多') + '</dl>' + progress + '</div>';
  };
  const date = new Intl.DateTimeFormat('zh-CN',{timeZone:'UTC',month:'long',day:'numeric',weekday:'short'})
    .format(new Date(state.today.date + 'T00:00:00Z')) + ' ' + time(Math.min(1439, snapshot.minute));
  const {rest, study, composite, borrowed} = state.current;
  const bounds = snapshot.occupancy?.displayBounds;
  const dayBounds = bounds?.days?.[state.today.date];
  const availableUpper = bounds?.todayAvailableSecondsUpperBound;
  const showUpper = state.available === null && PlanUsage.count(availableUpper) !== null;
  section.innerHTML =
    '<div class="today-hero"><h2>今日概览 <small>' + date + '</small></h2>' +
    '<p>' + (showUpper ? '今日休息余额上限' : '今天还可支配的休息预算') + ' <strong>' +
    boundText(state.available, availableUpper, '最多') + '</strong></p>' +
    '<p class="today-reason">' + state.reason + '</p></div>' +
    budget('今日休息预算', state.dailyLimit, state.dailyUsed, state.dailyBalance, dayBounds) +
    budget('本周休息预算', state.weeklyLimit, state.weeklyUsed, state.weeklyBalance, {
      usedSecondsLowerBound: bounds?.weekUsedSecondsLowerBound,
      remainingSecondsUpperBound: bounds?.weekRemainingSecondsUpperBound,
    }) +
    '<dl class="today-use" aria-label="今日实际用量">' + usageMetric('电脑上学习', study) +
    usageMetric('复合时间', composite) + usageMetric('实际休息', rest) +
    usageMetric('复合借用休息预算', borrowed) + '</dl>';
}
