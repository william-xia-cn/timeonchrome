'use strict';
let plan, panel, currentSnapshot;
const el = id => document.getElementById(id);
const days = ['周一','周二','周三','周四','周五','周六','周日'];
const pad = n => String(n).padStart(2, '0');
const time = n => pad(Math.floor(n / 60)) + ':' + pad(n % 60);
const range = row => time(row.start) + '–' + time(row.end);
const editable = () => plan.editable();
const lockIcon = '<svg class="routine-lock" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3"/></svg>';
const atToday = day => plan.week === 0 && day === plan.today;
const dayDate = day => new Date(plan.data.days[day].date + 'T00:00:00Z');
const dateText = day => (dayDate(day).getUTCMonth()+1) + '月' + dayDate(day).getUTCDate() + '日';
const weekText = () => dayDate(0).getUTCFullYear() + '年 ' + dateText(0) + ' – ' + dateText(6);
const kind = RoutineModel.colorKind;
const gap = row => row.purpose === 'default';
const openText = open => ['学习',...open.filter(c=>c!=='学习')].join('、');
const origins = row => row.flexible && row.open.includes('休息');
let picked = null;
let dragging = null;
let swipe = null;
let noticeTimeout;
let beforeEdit = [];
let submitCheck = false;
let serverBudgetBlock = '';
let busy = false;
let scopeGeneration = 0;
const pinned = new Set();
let moveSummary = '';
const navButton = (cmd, label, caption) => '<button data-action="' + cmd + '" aria-label="' + label + '">' + caption + '</button>';
function intervalList(intervals) {
  const merged = [];
  for (const interval of intervals.sort((a,b)=>a.start-b.start)) {
    const last = merged.at(-1);
    if (last && interval.start <= last.end) last.end = Math.max(last.end,interval.end);
    else merged.push({...interval});
  }
  return merged.map(range).join('、') || '暂无';
}
function routineExplanation(cap) {
  if (!editable()) return '<p>这一天已结束。选择今天或之后的日期继续调整。</p>';
  const sources = plan.sources();
  const destinations = sources.flatMap(source=>plan.targets(source).map(start=>({
    start, end:start+source.end-source.start
  })));
  return '<p>可移出 '+intervalList(sources)+' · 可放入 '+intervalList(destinations)+'</p>'+
    '<p>只在'+days[plan.day]+'内移动，锁定时段不能移出或覆盖。'+
    (cap.remaining===0 && sources.length ? '已达上限，仍可移动已调整的时间块。' : '')+'</p>';
}
function renderBudgetSummary() {
  const heading = el('edit-budget-heading');
  if (!heading) return;
  const day = panel.summaryDay;
  const row = panel.rows[day];
  const min = Math.min(row.value,Math.max(row.min,Math.ceil(row.used)));
  heading.textContent = days[day]+'休息预算 '+minutesText(row.value);
  el('edit-budget-range').textContent = budgetHint(day,min);
  if (!row.adjustable) {
    el('edit-budget-note').textContent = plan.editable(day) && row.authorized && row.value !== null
      ? '今天的休息预算已消费超过 3 分钟，含复合借用。仍可调整获准的例程。'
      : '当前预算仅可查看，不参与调整。';
    return;
  }
  const note = day === 6 ? '周日只调当天。' : row.pinned ? '这天已固定，只调当天。' :
    panel.linked ? '只联动同一周内后续可调的日期。' : '联动已关闭，只调当天。';
  el('edit-budget-note').textContent = (atToday(day) ? '含借用在内，累计消费不超过 3 分钟时可调整。' : '')+note+(row.pinned ? '' : ' 图钉固定的日期跳过联动，仍可手动调整。');
}
function budgetHint(day,min) {
  const row = panel.rows[day];
  if (!plan.editable(day)) return plan.week>1 ? '仅可调整本周和下周' : '已结束，仅可查看';
  if (!row.authorized || row.value === null) return '预算只读';
  if (!row.adjustable) return '消费超过 3 分钟，预算只读';
  if (atToday(day) && row.used===null) return '待同步，可先起草';
  return '可调范围 '+minutesText(min??row.min)+'–'+minutesText(row.max)+' 分钟';
}
const guidance = {
  routine:'例程决定什么时候能做什么。把晚上的半小时自由时间移到下午，休息预算不变。',
  budget:'休息预算决定每天、每周最多能用多久。调高日预算不会增加周预算，也不会改变例程。'
};
function overviewHelp(key,content) {
  return '<details class="overview-item overview-help"><summary>'+content+
    '<span class="guide-link">说明</span></summary><p>'+guidance[key]+'</p></details>';
}
function editInfo(key, heading, note) {
  return '<details id="'+key+'-info"><summary><strong id="edit-'+key+'-heading"></strong>'+heading+
    '<span class="detail-badge" id="'+key+'-badge"></span></summary>'+
    '<div class="info-body"><div class="recap" id="'+key+'-recap"></div>'+
    '<p class="concept">'+guidance[key]+'</p>'+note+'</div></details>';
}
function renderEditSummary(summary, title, cap) {
  if (!el('edit-routine-heading')) {
    summary.innerHTML = '<div class="editing-info"><strong id="edit-date"></strong>'+
      editInfo('routine','','<div id="edit-routine-note"></div>')+
      editInfo('budget','<span id="edit-budget-range"></span>','<p id="edit-budget-note"></p>')+'</div>'+
      '<div class="review-count" id="review-count" aria-live="polite"></div>'+
      '<div class="actions"><button data-action="undo" title="只撤销最近一次操作，继续调整">撤销上一步</button><button id="exit-edit" data-action="cancel">退出调整</button>'+
      '<button class="primary" data-action="apply">应用调整</button></div>'+
      '<div id="review-alert" role="alert" hidden></div>';
  }
  el('edit-date').textContent = title;
  el('edit-routine-heading').textContent = editable() ? '例程还可调整 '+cap.remaining+' 分钟' : '例程仅可查看';
  el('edit-routine-note').innerHTML = routineExplanation(cap);
  renderBudgetSummary();
}
function notify(message) {
  clearTimeout(noticeTimeout);
  positionNotice();
  el('notice').textContent = message;
  el('notice').classList.add('show');
  noticeTimeout = setTimeout(() => el('notice').classList.remove('show'), 3000);
}
function positionNotice() {
  if (!window.frameElement) return;
  const box = window.frameElement.getBoundingClientRect();
  const bottom = Math.max(45, Math.min(box.height, parent.innerHeight - box.top) - 24);
  el('notice').style.setProperty('--notice-top', bottom + 'px');
}
function positionEditor() {
  if (!window.frameElement) return;
  const box = window.frameElement.getBoundingClientRect();
  const summary = el('summary');
  const bottom = el('my-time').offsetHeight;
  const offset = plan?.editing ? Math.max(0, Math.min(bottom-summary.offsetTop-summary.offsetHeight,
    -box.top-summary.offsetTop+8)) : 0;
  summary.style.setProperty('--plan-editor-offset', offset + 'px');
  positionNotice();
}
function clearNotice() {
  clearTimeout(noticeTimeout);
  el('notice').classList.remove('show');
}
function render() {
  const editing = plan.editing;
  document.body.classList.toggle('editing', editing);
  const nav = '<div class="nav">' + navButton('prev','上一周','‹') + navButton('today','回到本周','本周') + navButton('next','下一周','›') + '</div>';
  el('heading').innerHTML = '<h1>我的时间计划</h1><span class="dates">' + weekText() + '</span>' + nav;
  el('heading').querySelectorAll('button').forEach(b=>b.disabled=editing);
  el('heading').querySelector('[data-action="next"]').disabled = editing || plan.week >= 1;
  el('summary').hidden = false;
  renderToday(currentSnapshot);
  const cap = plan.capacity();
  const title = (atToday(plan.day) ? '今天' : days[plan.day]) + ' · ' + dateText(plan.day);
  const budget = panel.rows[plan.day];
  const weekName = ({0:'本周',1:'下周','-1':'上周'})[plan.week] || '该周';
  const detail = budgetHint(plan.day);
  const summary = '<div class="overview-item"><span>'+weekName+'休息预算</span><strong>'+minutesText(plan.data.week.weekRest)+' <small>分钟</small></strong></div>'+
    overviewHelp('budget','<span>'+title+'</span><strong>日预算 <b id="selected-budget">'+minutesText(budget.value)+'</b> <small>分钟</small></strong><span>'+detail+'</span>')+
    overviewHelp('routine','<span>'+(editable()?'当日例程还可调整':'当日例程已调整')+'</span><strong>'+(editable()?cap.remaining:cap.used)+' <small>分钟</small></strong>'+
    '<span>已调整 '+cap.used+' / '+cap.limit+' 分钟</span>');
  if (editing) renderEditSummary(el('summary'),title,cap);
  else el('summary').innerHTML = summary +
    '<button class="primary" data-action="edit" ' + (editable() ? '' : 'disabled') + '>调整预算和例程</button>';
  renderWeek();
  positionEditor();
}
function y(t) {
  if (!plan.editing) {
    if (t <= 420) return t/30;
    if (t >= 1320) return 94+(t-1320)/20;
    return 14+(t-420)*80/900;
  }
  if (t <= 420) return t/60;
  if (t >= 1320) return 92+(t-1320)/15;
  return 7+(t-420)*85/900;
}
function position(start,end) {
  return 'top:'+y(start)+'%;height:'+(y(end)-y(start))+'%';
}
function calendarItem(row, day) {
  // Keep the elapsed portion visible but outside the editable outline.
  if (atToday(day) && row.flexible && !row.child && row.start < plan.nowMinutes && row.end > plan.nowMinutes) {
    return calendarItem({...row,end:plan.nowMinutes},day) + calendarItem({...row,start:plan.nowMinutes},day);
  }
  const old = plan.week < 0 || (plan.week === 0 && (day < plan.today || (atToday(day) && row.end <= plan.nowMinutes)));
  const editingHere = plan.editing && day===plan.day;
  const started = row.child && atToday(day) && row.start < plan.nowMinutes;
  const available = !old && !started && plan.editable(day) && row.flexible && (origins(row) || row.flexibleOpen.includes('休息'));
  const label = row.child ? '自主安排' : escapePlanText(row.name);
  const details = openText(row.open);
  const note = old ? '已结束，仅可查看' : started ? '已经开始，不能移动' : !row.flexible ? '孩子不可调整' : !plan.editable(day) ? '仅可查看' : available ? (origins(row) ? '可移出' : '可安排休息') : '不允许移入休息';
  const pos = position(row.start,row.end);
  if (gap(row)) {
    const restored = editingHere && beforeEdit[day].some(b=>!gap(b) && b.start<row.end && b.end>row.start);
    const caption = restored || (day === plan.day && row.end-row.start >= 75) ? label : '';
    return '<div class="event baseline '+kind(row)+(old?' old':'')+(restored?' restored':'')+'" style="'+pos+'" title="'+label+' · '+range(row)+' · '+details+' · '+note+'"><strong>'+caption+'</strong></div>';
  }
  const dest = editingHere && available && row.flexibleOpen.includes('休息') && !row.child;
  const split = editingHere && available && origins(row) && (row.child || plan.capacity().remaining>0);
  const noteLine = details === '学习、休息' || !dest || split ? details : details+' · 可放入休息';
  const compact = row.end-row.start<=30 && !split;
  return '<div class="event ' + (compact?'compact ':'') + kind(row) + (old ? ' old' : atToday(day) && row.start<plan.nowMinutes ? ' ongoing':'') + (available ? ' available' : '') +
    (row.child ? ' changed' : '') + (dest?' destination':'')+(split?' split':'')+'" style="' + pos + '" title="' + label + ' · ' + range(row) + ' · ' + details + ' · ' + note +
    '">' + (!row.flexible ? '<i class="lock-mark" role="img" aria-label="例程锁定" title="例程锁定，不能移出或覆盖">'+lockIcon+'</i>' : '') + '<strong>' + (compact && row.child?time(row.start)+' 自主安排':label) + '</strong><small>' + range(row) + '</small><span>' + noteLine + '</span></div>';
}
function movable(s) {
  const size=s.end-s.start;
  const label=(s.child?'已调整':'自由时间')+' '+range(s)+'，'+size+' 分钟';
  const row = plan.rows()[s.start / RoutineModel.rowMinutes];
  return '<button class="block '+kind(row)+(s.child?' placed':'')+(size<30?' short':'')+'" data-source="'+s.start+'" style="'+
    position(s.start,s.end)+'" aria-pressed="false" aria-label="'+label+'" title="'+label+'"><i></i><b>'+time(s.start)+'</b><span>–'+time(s.end)+'</span></button>';
}
function renderWeek() {
  const tops = days.map((name,i) => '<button data-day="' + i + '" aria-pressed="' + (plan.day === i) + '"' +
    (plan.editing && !plan.editable(i) ? ' disabled title="这一天已结束，仅可查看" aria-label="'+name+' '+dateText(i)+' 已结束，仅可查看"' : '') +
    (atToday(i) ? ' aria-current="date"' : '') + '><b>' + name + '</b><span>' + (dayDate(i).getUTCMonth()+1) + '/' +
    dayDate(i).getUTCDate() + '</span>' + (atToday(i) ? '<em>今天</em>' : '') + '</button>').join('');
  const columns = days.map((_,i) => '<div class="day' + (plan.day===i ? ' chosen' : '') + (plan.editing && !plan.editable(i) ? ' readonly-day' : '') +
    '" data-day="' + i + '">' + plan.segments(i).map(row => calendarItem(row,i)).join('') +
    (plan.editing && i===plan.day ? plan.sources().map(movable).join('')+'<div id="targets"></div><div id="landing" hidden></div>':'')+
    PlanUsage.render(panel.actual[i],y,atToday(i) ? plan.nowMinutes : undefined) +
    (atToday(i) ? '<div class="now" style="top:'+y(plan.nowMinutes)+'%"></div>' : '') + '</div>').join('');
  const hours = plan.editing ? [0,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,24] : [0,3,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,24];
  const rail = hours.map(i => '<span style="top:' + y(i*60) + '%">' + pad(i) + ':00</span>').join('');
  const legend = plan.editing ? '<span><i class="grip"></i>可拖动</span><span><i class="outline"></i>可放入</span><span><i class="done"></i>已调整</span><small id="selection" aria-live="polite">在'+days[plan.day]+'列内拖动，或点选时间块和目标时段</small>' :
    '<span><i class="focus-time"></i>专注时间</span><span><i class="overnight-rest"></i>睡觉时间</span><span><i class="learning-time"></i>学习时间</span><span><i class="default-routine"></i>默认例程</span><span><i class="free-time"></i>自由时间</span><span><i class="outline"></i>可调整时段</span>';
  const cols = days.map((_,i)=>i===plan.day?'var(--active)':'minmax(0,1fr)').join(' ');
  if (!el('calendar')) el('content').innerHTML='<section class="week card" aria-label="实际周例程"><div class="legend" id="legend"></div><div id="calendar"></div></section>';
  const lockLegend = '<span>'+lockIcon+'例程锁定 · 不能移出或覆盖</span>';
  const usageLegend = '<div class="usage-legend"><span class="actual-label">实际使用</span><span><i class="usage-key usage-composite"></i>复合</span><span><i class="usage-key usage-rest"></i>休息</span><span><i class="usage-key source-key usage-web"></i>网页</span><span><i class="usage-key source-key usage-app"></i>应用</span></div>';
  el('legend').innerHTML=(plan.editing ? legend.replace('<small',lockLegend+'<small') : legend+lockLegend)+usageLegend;
  if (plan.editing && !editable()) el('selection').textContent='这一天已结束，点击日期可切换到其他天';
  el('calendar').style.setProperty('--cols',cols);
  el('calendar').innerHTML='<div class="heads"><span>日期</span>'+tops+'</div>'+panel.markup()+'<div class="schedule"><div class="rail">'+rail+'</div>'+columns+'</div>';
  panel.bind();
  alignPastHours();
  renderRecap();
}
// Keep the hourly bars anchored to the same time across columns.
// Stack captions in the free space between them, including half-hour starts.
function alignPastHours() {
  const layout = [];
  for (const day of document.querySelectorAll('.day:has(.usage-hour)')) {
    const bars = Array.from(day.querySelectorAll('.usage-hour, .now'), b=>b.getBoundingClientRect());
    for (const event of day.querySelectorAll('.event.old,.event.ongoing')) {
      const box = event.getBoundingClientRect();
      let lineTop = box.top + (event.querySelector('.lock-mark') && box.width < 60 ? 14 : 3);
      for (const part of event.querySelectorAll('strong, small, span')) {
        const h = part.offsetHeight;
        if (!h) continue;
        for (const bar of bars) {
          if (lineTop < bar.bottom+1 && lineTop+h > bar.top-1) lineTop=bar.bottom+1;
        }
        layout.push([part,lineTop+h>box.bottom ? box.height+1 : lineTop-box.top]);
        lineTop+=h+1;
      }
    }
  }
  for (const [part,top] of layout) part.style.top=top+'px';
}
window.addEventListener('resize',alignPastHours);
function renderRecap() {
  if (!plan.editing) return;
  const {budgets,changes,affected}=PlanReview.summary(plan,panel,beforeEdit);
  const count=affected.size;
  const exit=el('exit-edit');
  exit.textContent=count?'放弃全部修改':'退出调整';
  exit.title=count?'放弃所选周所有未应用的修改并退出':'没有待应用的修改，退出调整';
  const label = r => r.child ? '自主安排（' + openText(r.open) + '）' : escapePlanText(r.name);
  const dates=[...affected].sort().map(i=>days[i]).join('、');
  el('review-count').innerHTML=count
    ? '<strong>待应用 · '+count+' 天</strong><small>'+dates+'</small>'
    : '<strong>还没有改动</strong><small>点击日期可切换，整周一起应用</small>';
  el('routine-badge').textContent=changes.length?'整周变更 · '+changes.length+' 个时段':'调整说明';
  el('budget-badge').textContent=budgets.length?'整周变更 · '+budgets.length+' 天':'调整说明';
  const routines=changes.map(({day,start,end,from,to})=>
    '<div class="change"><b>'+days[day]+' '+range({start,end})+'</b><span><span class="preview-chip '+
    kind(from)+'">'+label(from)+'</span> → <strong class="preview-chip '+kind(to)+'">'+label(to)+'</strong></span></div>').join('');
  el('routine-recap').innerHTML=routines;
  el('budget-recap').innerHTML=budgets.length?panel.changes()+'<small>整周休息预算仍为 '+minutesText(plan.data.week.weekRest)+' 分钟</small>':'';
  const check=PlanReview.check(panel) || (panel.changedDays().includes(plan.today) ? serverBudgetBlock : '');
  const alert=el('review-alert');
  alert.hidden=!check;
  alert.innerHTML=check?'<span>'+(check==='consumed'?'今天的休息预算消费已超过 3 分钟，预算只读。':
    '今日用量待同步，暂时无法确认今天的预算修改。')+
    (submitCheck?'整周修改尚未应用，草稿已保留。':'')+'</span>'+
    '<button data-action="omit">移除今日预算修改及其联动</button>':'';
  if (!check) submitCheck=false;
  document.querySelector('[data-action="apply"]').disabled=(!count && !panel.steps.some(step => step.type === 'pin')) || busy;
}
function selectSource(s) {
  picked=s;
  document.querySelectorAll('.block').forEach(b=>b.setAttribute('aria-pressed',String(Number(b.dataset.source)===s?.start)));
  if (!el('targets')) return;
  el('targets').innerHTML='';
  el('landing').hidden=true;
  el('selection').textContent=s?'已选 '+range(s)+' · '+(s.end-s.start)+' 分钟，放到绿色框内':'例程调整限'+days[plan.day]+'，应用前可撤销';
  if (!s) return;
  const minutes=s.end-s.start;
  const slots=plan.targets(s);
  el('targets').innerHTML=slots.map((t,i)=>{
    const label='移到 '+range({start:t,end:t+minutes})+'，开放'+openText(plan.restGrant(t,t+minutes));
    return '<button type="button" data-target="'+t+'" style="'+position(t,Math.min(t+minutes,slots[i+1]??t+minutes))+'" aria-label="'+label+'" title="'+label+'"></button>';
  }).join('');
}
function indicate(target) {
  const landing=el('landing');
  if (!landing || !picked) return;
  landing.hidden=!target;
  if (!target) {
    el('selection').textContent='已选 '+range(picked)+' · '+(picked.end-picked.start)+' 分钟，放到绿色框内';
    return;
  }
  const start=Number(target.dataset.target),end=start+picked.end-picked.start;
  const grant = plan.restGrant(start,end);
  landing.className=kind({open:grant});
  landing.style.cssText=position(start,end);
  landing.textContent=range({start,end});
  el('selection').textContent=range(picked)+' → '+range({start,end})+' · 开放'+openText(grant);
}
function moveTo(target) {
  const t=Number(target.dataset.target);
  if (!picked) return notify('请先选择一个时间块');
  const source = picked;
  if (!plan.move(source,t)) return notify('这段时间无法放入，请选择其他位置');
  panel.steps.push(plan.history.at(-1).operation);
  moveSummary = range(source) + ' → ' + range({start:t,end:t+source.end-source.start});
  picked = null;
  render();
  notify(moveSummary);
}
const errors = {
  PLAN_EXECUTION_DISABLED:'此设备暂未开放时间计划',
  USAGE_PLAN_EXECUTION_DISABLED:'此设备暂未开放时间计划',
  WEEK_NOT_STORED:'这一周暂无已保存的时间计划',
  UNAUTHORIZED:'设备身份不可用，请重新打开面板',
  PLAN_SCOPE_UNAVAILABLE:'当前设备无法读取时间计划',
  PLAN_SCOPE_CHANGED:'设备或档案已变化，请重新读取',
  PLAN_PREVIEW_CHANGED:'计划或用量已经更新，请重新读取后再调整',
  PLAN_REVISION_CHANGED:'周表已变化，请重新读取后再调整',
  PLAN_NOT_SAVABLE:'当前调整暂不能保存，请检查用量与授权',
  ROUTINE_MOVE_NOT_AUTHORIZED:'目标时段的调整授权已变化',
  ROUTINE_MOVE_SOURCE_INVALID:'这个时间块已改变，请重新读取',
  INVALID_ROUTINE_MOVE:'这个时段已开始或不能移动，请重新读取',
};

function status(message = '', retry = false) {
  const row = el('plan-status');
  row.replaceChildren(document.createTextNode(message));
  row.hidden = !message;
  if (retry) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.action = 'retry';
    button.textContent = '重新读取';
    row.append(button);
  }
}

function validWeek(value, weekStart) {
  if (!value?.cursor || !/^\d{4}-\d{2}-\d{2}$/.test(value.weekStart) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(value.today) || !Number.isInteger(value.minute) ||
      value.minute < 0 || value.minute > 1440 || (weekStart && value.weekStart !== weekStart) ||
      !value.week || value.days?.length !== 7) return false;
  const coversDay = rows => Array.isArray(rows) && rows[0]?.start === 0 && rows.at(-1)?.end === 1440 &&
    rows.every((row,i) => Number.isInteger(row.start) && Number.isInteger(row.end) && row.end > row.start &&
      (!i || row.start === rows[i-1].end) && Array.isArray(row.open));
  return value.days.every((day,i) => day.date === dateAt(value.weekStart,i) && coversDay(day.routines) &&
    coversDay(day.templateRoutines) && Array.isArray(day.allow) && Array.isArray(day.defaultRoutine?.open) &&
    Number.isInteger(day.maxAdded) && day.budgets?.rest);
}

async function requestWeek(method, weekStart, body) {
  try {
    const result = await chrome.runtime.sendMessage({type:'TIME_PLAN_WEEK',method,
      ...(weekStart ? {weekStart} : {}), ...(body ? {body} : {})});
    return result?.ok && validWeek(result.value,weekStart) ? result :
      {ok:false, code:result?.ok ? 'INVALID_PLAN_RESPONSE' : result?.code};
  } catch {
    return {ok:false, code:'PLAN_WEEK_UNAVAILABLE'};
  }
}

function installWeek(value, day) {
  if (currentSnapshot?.cursor && (value.cursor.childId !== currentSnapshot.cursor.childId ||
      value.cursor.bindingId !== currentSnapshot.cursor.bindingId)) {
    pinned.clear();
    currentSnapshot = null;
  }
  if (currentSnapshot?.today !== value.today) currentSnapshot = null;
  if (value.weekStart === weekOf(value.today)) currentSnapshot = value;
  plan = new RoutineModel(value,day);
  panel = new WeekPanel(plan,pinned);
  beforeEdit = [];
  submitCheck = false;
  serverBudgetBlock = '';
}

let requestedWeek;
function working(value) {
  busy = value;
  el('content').inert = value;
  el('summary').inert = value;
}

function clearWeek() {
  picked = null;
  stopDrag();
  clearNotice();
  plan = panel = currentSnapshot = null;
  pinned.clear();
  document.body.classList.remove('editing');
  el('heading').innerHTML = '<h1>我的时间计划</h1>';
  el('content').replaceChildren();
  el('summary').replaceChildren();
  el('summary').hidden = true;
  renderToday(null);
}

function clearOnScopeError(code) {
  if (['UNAUTHORIZED','PLAN_SCOPE_CHANGED','PLAN_SCOPE_UNAVAILABLE','PLAN_EXECUTION_DISABLED',
    'USAGE_PLAN_EXECUTION_DISABLED','DEVICE_UNBOUND','NOT_BOUND'].includes(code)) clearWeek();
}

async function loadWeek(weekStart, day, adjust = false) {
  if (busy) return;
  requestedWeek = weekStart;
  const generation = scopeGeneration;
  working(true);
  status('正在读取时间计划…');
  const result = await requestWeek('GET',weekStart);
  if (generation !== scopeGeneration) return;
  working(false);
  if (!result.ok) {
    clearOnScopeError(result.code);
    if (!plan) el('summary').hidden = true;
    status(errorText(result.code), true);
    return;
  }
  installWeek(result.value,day);
  status();
  render();
  if (adjust && plan.editable()) action('edit');
}

function errorText(code) { return errors[code] || '时间计划暂不可用，请稍后重试'; }

function changeWeek(delta) {
  if (!plan || plan.editing || busy || plan.week + delta > 1) return;
  return loadWeek(dateAt(plan.data.weekStart,delta*7),plan.day);
}

function blockersText(blockers) {
  const blockersByCode = {
    BUDGET_ALREADY_CONSUMED:'今日预算消费已超过 3 分钟',
    OCCUPANCY_UNKNOWN:'今日预算用量待核实',
    LINK_CAPACITY_INSUFFICIENT:'后续日期可联动的预算不足',
  };
  return [...new Set(blockers.map(row => blockersByCode[row.code] ?? '调整超出已核实的预算范围'))].join('，');
}

function draftMatches(value) {
  const preview = new RoutineModel(value,plan.day);
  return value.days.every((day,i) => day.budgets.rest.standard === panel.rows[i].value &&
    plan.rows(i).every((row,minute) => {
      const saved = preview.rows(i)[minute];
      return row.name === saved.name && row.child === saved.child && row.open.join() === saved.open.join();
    }));
}

async function applyAdjustments() {
  if (!panel.dirty) {
    panel.finish(true);
    plan.cancel();
    render();
    status('已更新本次会话的预算固定设置');
    return;
  }
  const generation = scopeGeneration;
  const weekStart = plan.data.weekStart;
  const operations = panel.steps.flatMap(step => step.kind === 'move' ? [step] : step.wire ? [step.wire] : []);
  if (operations.length > 48) {
    status('这份草稿超过 48 步，请撤销部分操作后提交');
    return;
  }
  const body = {weekStart,expected:plan.data.cursor,operations};
  working(true);
  renderRecap();
  status('正在核对整周调整…');
  const preview = await requestWeek('POST',weekStart,body);
  if (generation !== scopeGeneration) return;
  if (!preview.ok || !preview.value.canSave || typeof preview.value.proof !== 'string') {
    working(false);
    clearOnScopeError(preview.code);
    submitCheck = true;
    const blocked = preview.value?.blockers;
    const todayBlock = blocked?.find(row => row.date === plan?.data.today &&
      ['BUDGET_ALREADY_CONSUMED','OCCUPANCY_UNKNOWN'].includes(row.code));
    serverBudgetBlock = todayBlock?.code === 'BUDGET_ALREADY_CONSUMED' ? 'consumed' : todayBlock ? 'pending' : '';
    if (plan) renderRecap();
    if (el('budget-info')) el('budget-info').open = true;
    status(blocked?.length ? blockersText(blocked)+'。整周未保存，草稿已保留。' : errorText(preview.code)+'。草稿已保留。', true);
    return;
  }
  if (!draftMatches(preview.value)) {
    working(false);
    renderRecap();
    const results = preview.value.days.flatMap((day,i) => day.budgets.rest.standard === panel.rows[i].value ?
      [] : [days[i] + '休息预算 ' + minutesText(day.budgets.rest.standard)]);
    status('服务器核对的最终安排有差异，草稿未保存。'+(results.length ? ' '+results.join('，')+'。' : '')+
      ' 请重新读取并核对后再调整。', true);
    return;
  }
  status('正在保存整周调整…');
  const saved = await requestWeek('PUT',weekStart,{...body,proof:preview.value.proof});
  if (generation !== scopeGeneration) return;
  working(false);
  if (!saved.ok) {
    clearOnScopeError(saved.code);
    if (plan) renderRecap();
    status(errorText(saved.code)+'。请重新读取以核对当前周表。', true);
    return;
  }
  panel.finish(true);
  installWeek(saved.value,plan.day);
  clearNotice();
  render();
  status(saved.adoption === 'adopted' ? '整周调整已保存，当前控件已采用。' :
    '整周调整已保存，当前控件的采用状态待核实。');
  el('plan-status').scrollIntoView({block:'nearest'});
}

function action(cmd) {
  if (busy) return;
  if (cmd === 'retry') {
    if (plan?.editing && !window.confirm('重新读取会放弃当前草稿。继续？')) return;
    return loadWeek(requestedWeek,plan?.day);
  }
  if (!plan) return;
  switch(cmd) {
    case 'prev': return changeWeek(-1);
    case 'next': return changeWeek(1);
    case 'today': return loadWeek(undefined);
    case 'edit':
      beforeEdit = days.map((_,i)=>plan.segments(i));
      if (!plan.begin()) return;
      status();
      submitCheck = false;
      serverBudgetBlock = '';
      panel.begin();
      break;
    case 'undo': {
      const step=panel.steps.at(-1);
      panel.undo();
      panel.active=panel.summaryDay=step?.kind==='move' ? plan.day : step?.day ?? plan.day;
      break;
    }
    case 'omit':
      panel.dropToday();
      panel.summaryDay=panel.active=plan.day;
      status();
      notify(panel.dirty?'已移除今日预算修改，请核对其余改动':'已移除今日预算修改');
      break;
    case 'cancel': panel.finish(false); plan.cancel(); status(); break;
    case 'apply': return applyAdjustments();
  }
  picked=null;
  render();
  if (cmd==='edit') el('summary').scrollIntoView({block:'start'});
}

document.addEventListener('click',e=>{
  const control = e.target.closest('[data-action]');
  if (control) return action(control.dataset.action);
  if (!plan || busy) return;
  const day = e.target.closest('[data-day]');
  if (plan.editing && day && (!plan.editable(Number(day.dataset.day)) || e.target.closest('.event.old'))) {
    return notify('这段时间已过去，只能调整尚未发生的安排');
  }
  if (plan.editing && day && (day.matches('button') || Number(day.dataset.day)!==plan.day)) {
    stopDrag();
    picked=null;
    plan.selectDay(Number(day.dataset.day));
    panel.active=panel.summaryDay=plan.day;
    panel.participants=[];
    render();
    document.querySelector('.heads button[aria-pressed="true"]').focus({preventScroll:true});
    return;
  }
  if (day && !plan.editing) {
    plan.selectDay(Number(day.dataset.day));
    render();
    return;
  }
  if (plan.editing && e.target.closest('.chosen .event:has(.lock-mark)')) return notify('该例程已锁定，不能移出或覆盖');
  const chip = e.target.closest('[data-source]');
  if (chip) {
    const source = plan.sources().find(s=>s.start===Number(chip.dataset.source));
    if (!source) return;
    selectSource(source);
    el('content').querySelector('[data-source="'+source.start+'"]')?.focus({preventScroll:true});
  }
  const slot = e.target.closest('[data-target]');
  if (slot) moveTo(slot);
});
let pointer;
document.addEventListener('pointerdown',e=>{
  if (!plan || busy || !e.isPrimary || e.button!==0) return;
  if (!plan.editing && e.target.closest('#calendar')) swipe={x:e.clientX,y:e.clientY};
  const chip=e.target.closest('[data-source]');
  if (!chip) return;
  pointer={x:e.clientX,y:e.clientY,id:e.pointerId,source:plan.sources().find(s=>s.start===Number(chip.dataset.source))};
  if (!pointer.source) {pointer=null; return;}
  document.body.setPointerCapture(e.pointerId);
});
function underPointer(e) {
  return document.elementFromPoint(e.clientX,e.clientY)?.closest('[data-target]');
}
document.addEventListener('pointermove',e=>{
  if (!pointer || pointer.id!==e.pointerId) {
    if (picked) indicate(e.target.closest('[data-target]'));
    return;
  }
  if (!dragging && Math.hypot(e.clientX-pointer.x,e.clientY-pointer.y)>6) {
    selectSource(pointer.source);
    dragging=document.createElement('span');
    dragging.className='ghost '+kind(plan.rows()[picked.start / RoutineModel.rowMinutes]);
    dragging.textContent=range(picked);
    document.body.append(dragging);
  }
  if (!dragging) return;
  dragging.style.transform='translate('+(e.clientX+10)+'px,'+(e.clientY-44)+'px)';
  indicate(underPointer(e));
});
function stopDrag() {
  if (el('landing')) el('landing').hidden=true;
  dragging?.remove();
  dragging=null;
  pointer=null;
  swipe=null;
}
document.addEventListener('pointercancel',stopDrag);
document.addEventListener('pointerup',e=>{
  if (swipe && e.isPrimary) {
    const dx=e.clientX-swipe.x,dy=e.clientY-swipe.y;
    if (Math.abs(dx)>55 && Math.abs(dx)>Math.abs(dy)*1.5) changeWeek(dx<0 ? 1 : -1);
    swipe=null;
  }
  if (!pointer || e.pointerId!==pointer.id) return;
  const target=underPointer(e);
  if (!dragging) selectSource(picked?.start===pointer.source.start?null:pointer.source);
  else if (target) moveTo(target);
  else {
    const locked=document.elementFromPoint(e.clientX,e.clientY)?.closest('.chosen .event:has(.lock-mark)');
    selectSource(null);
    const past=document.elementFromPoint(e.clientX,e.clientY)?.closest('.readonly-day,.event.old');
    notify(past?'这段时间已过去，无法放入':locked?'该例程已锁定，不能移出或覆盖':'只能移到当天允许安排休息的时段');
  }
  stopDrag();
});
document.addEventListener('keydown',e=>{
  if (e.key==='Escape' && (dragging || picked)) {
    stopDrag();selectSource(null);
  }
});
document.addEventListener('focusin',e=>{if(picked)indicate(e.target.closest('[data-target]'));});
let wheelAfter=0;
document.addEventListener('wheel',e=>{
  if (!plan || busy || plan.editing || !e.target.closest('#calendar') || Math.abs(e.deltaX)<20 || Math.abs(e.deltaX)<=Math.abs(e.deltaY)) return;
  e.preventDefault();
  if (Date.now()>wheelAfter) {changeWeek(e.deltaX>0?1:-1);wheelAfter=Date.now()+550;}
},{passive:false});
if (window.frameElement) {
  document.body.classList.add('embedded');
  const resize = () => {
    document.documentElement.style.setProperty('--plan-viewport-height',parent.innerHeight+'px');
    window.frameElement.style.height = Math.ceil(document.body.getBoundingClientRect().height) + 'px';
    positionEditor();
  };
  new ResizeObserver(resize).observe(document.body);
  parent.addEventListener('scroll', positionEditor, {passive:true});
  parent.addEventListener('resize', resize);
  window.addEventListener('pagehide', () => {
    parent.removeEventListener('scroll', positionEditor);
    parent.removeEventListener('resize', resize);
  });
}
chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !['cloud_device_token','cloud_profile_id','cloud_device_id','cloud_monitoring_enabled',
      'cloud_profile_config_version'].some(key=>Object.hasOwn(changes,key))) return;
  scopeGeneration++;
  working(false);
  clearWeek();
  loadWeek();
});
loadWeek(undefined,undefined,new URLSearchParams(location.search).get('adjust') === '1');
