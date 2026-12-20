'use strict';

// 只比较应用前后的最终安排，同一天的例程和预算变动只计一次。
const PlanReview = (() => {
  function routines(before, after) {
    const changes = [];
    const cuts = [...new Set([...before,...after].flatMap(row=>[row.start,row.end]))].sort((a,b)=>a-b);
    const at = (rows,t) => rows.find(row=>row.start<=t && t<row.end);
    for (let i=1;i<cuts.length;i++) {
      const start = cuts[i-1], end = cuts[i];
      const from = at(before,start), to = at(after,start);
      if (from.name===to.name && from.child===to.child && from.open.join()===to.open.join()) continue;
      changes.push({start,end,from,to});
    }
    return changes;
  }

  function summary(model,panel,baseline) {
    const budgets = panel.changedDays();
    const changes = baseline.flatMap((rows,day)=>routines(rows,model.segments(day)).map(change=>({...change,day})));
    const affected = new Set([...budgets,...changes.map(c=>c.day)]);
    return {budgets,changes,affected};
  }

  function check(panel) {
    const {week,today} = panel.model;
    if (week !== 0 || !panel.changedDays().includes(today)) return '';
    const seconds = panel.actual[today].usedSeconds;
    if (seconds === null) return 'pending';
    return seconds > 180 ? 'consumed' : '';
  }

  return {routines,summary,check};
})();
if (typeof module !== 'undefined') module.exports = PlanReview;
