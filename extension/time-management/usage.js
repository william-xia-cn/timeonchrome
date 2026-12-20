'use strict';

const PlanUsage = (() => {
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const minutes = value => count(value) === null ? null : value / 60;

  function day(snapshot, planDay) {
    const day = snapshot.usage?.[planDay.date] ?? {};
    const rest = minutes(planDay.usedRestSeconds ?? day.restSeconds);
    const usedSeconds = count(planDay.budgetUsedSeconds);
    const known = snapshot.occupancy?.days?.[planDay.date];
    const cutoff = planDay.date < snapshot.today ? 24 :
      planDay.date === snapshot.today ? Math.ceil(snapshot.minute / 60) : 0;
    const index = source => Array.isArray(source) ? new Map(source.map(row => [row.hour, row])) : null;
    const web = index(day.web), application = index(day.application);
    const bucket = (index, hour, key) => index === null ? null :
      index.has(hour) ? minutes(index.get(hour)?.[key]) : 0;
    const hours = Array.from({length: 24}, (_, hour) => {
      if (hour >= cutoff && !web?.has(hour) && !application?.has(hour)) return null;
      return {
        composite: {web:bucket(web,hour,'compositeSeconds'), app:bucket(application,hour,'compositeSeconds')},
        rest: {web:bucket(web,hour,'restSeconds'), app:bucket(application,hour,'restSeconds')},
      };
    });
    return {rest, study:minutes(day.computerStudySeconds),
      borrowed:minutes(known?.borrowedSeconds), composite:minutes(known?.actualCompositeSeconds ?? day.compositeSeconds),
      usedSeconds, hours};
  }

  const describe = (value) => {
    if (value === null) return '缺数';
    const seconds = Math.round(value * 60);
    return Math.floor(seconds / 60) + ' 分钟' + (seconds % 60 ? ' ' + seconds % 60 + ' 秒' : '');
  };

  function track(hourLabel, kind, label, {web, app}) {
    const missing = web === null || app === null;
    const total = (web ?? 0) + (app ?? 0);
    if (total === 0 && !missing) return '';
    const description = hourLabel + ' · ' + label + '，网页 ' + describe(web) + '，应用 ' + describe(app)
      + (total > 60 ? '，来源合计 ' + describe(total) + '，保留重叠用量' : '');
    const portion = (name, value) => value > 0
      ? '<i class="usage-' + name + '" style="width:' + (100 * value / 60) + '%"></i>' : '';
    const row = (webMinutes, appMinutes, modifier = '') =>
      '<span class="usage-track' + modifier + '">' + portion('web', webMinutes) + portion('app', appMinutes) + '</span>';
    const webFirst = Math.min(web ?? 0, 60);
    const appFirst = Math.min(app ?? 0, 60 - webFirst);
    const first = row(webFirst, appFirst, missing ? ' usage-partial' : '');
    const extra = total > 60 ? row((web ?? 0) - webFirst, (app ?? 0) - appFirst, ' usage-overflow') : '';
    return '<span class="usage-measure usage-' + kind + '" role="img" aria-label="' + description
      + '" title="' + description + '">' + first + extra + '</span>';
  }

  function render({hours}, y, cutoffMinutes = 1440) {
    return hours.map((value, hour) => {
      if (!value) return '';
      const hourLabel = String(hour).padStart(2, '0') + ':00';
      const meters = track(hourLabel, 'composite', '复合', value.composite)
        + track(hourLabel, 'rest', '休息', value.rest);
      if (!meters) return '';
      return '<div class="usage-hour" style="top:' + y(Math.min((hour + 1) * 60, cutoffMinutes)) + '%" role="group" aria-label="'
        + hourLabel + ' 小时用量">' + meters + '</div>';
    }).join('');
  }

  return {day, render, count};
})();
