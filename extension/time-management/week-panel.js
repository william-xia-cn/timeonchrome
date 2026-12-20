'use strict';

const pinSymbol = '<svg aria-hidden="true" viewBox="0 0 24 24" width="15" height="15" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><g transform="rotate(38 12 12)"><path d="M7 3h10l-2 3v5l3 3v1H6v-1l3-3V6z" fill="var(--pin-fill,none)"/><path d="M12 15v6"/></g></svg>';

class WeekPanel {
  constructor(model, pinned) {
    this.model = model;
    this.steps = [];
    this.linked = true;
    this.pinned = pinned;
    this.actual = model.data.days.map(day => PlanUsage.day(model.data, day));
    this.baseline = this.withUsage(model.data.days.map(day => {
      const {min, max, standard, adjustable} = day.budgets.rest;
      return {value:standard, min, max, authorized:adjustable, pinned:pinned.has(day.date)};
    }));
    this.rows = this.baseline;
  }

  withUsage(rows) {
    return rows.map((row,i)=>{
      const seconds = this.actual[i].usedSeconds;
      return {
        ...row,
        used: this.future(i) ? 0 : seconds === null ? null : seconds / 60,
        adjustable: this.model.editable(i) && row.authorized && row.value !== null &&
          (this.future(i) || seconds === null || seconds <= 180)
      };
    });
  }

  future(i) { return this.model.week>0 || (this.model.week===0 && i>this.model.today); }
  canEdit(i) {
    return this.model.editing && this.model.editable(i) && this.rows[i]?.adjustable === true;
  }
  get dirty() {
    return this.model.dirty || this.changedDays().length > 0;
  }
  begin() {
    this.steps = [];
    this.linked = true;
    this.active = this.model.day;
    this.summaryDay = this.model.day;
    this.participants = [];
  }
  finish(save) {
    if (save) this.rows.forEach((row,i) => {
      const date = this.model.data.days[i].date;
      if (row.pinned) this.pinned.add(date);
      else this.pinned.delete(date);
    });
    this.rows = this.baseline.map((row,i) => ({...row, pinned:this.pinned.has(this.model.data.days[i].date)}));
    this.baseline = this.rows;
    this.steps = [];
    this.gesture = null;
    this.participants = [];
  }
  undo() {
    const entry = this.steps.pop();
    if (entry?.kind==='move') this.model.undo();
    else if (entry) this.rows = this.withUsage(entry.before);
    this.gesture = null;
    this.participants = [];
  }

  changedDays() {
    return this.rows.flatMap((r,i)=>{
      const old = this.baseline[i];
      return old.value !== r.value ? [i] : [];
    });
  }

  dropToday() {
    if (this.model.week !== 0) return;
    const remaining = this.steps.filter(entry=>entry.kind === 'move' || entry.day !== this.model.today);
    this.rows = this.baseline;
    this.steps = [];
    for (const entry of remaining) {
      if (entry.kind === 'move') this.steps.push(entry);
      else this.record(entry, this.rows);
    }
    this.gesture = null;
    this.participants = [];
  }

  evaluate(operation, base) {
    const {day, type, target, linked} = operation;
    if (type === 'pin') {
      return {rows:base.map((row,i)=>i === day ? {...row,pinned:target} : row),participants:[]};
    }
    return PlanBudget.adjust(base,day,target,linked && !base[day].pinned);
  }

  record(operation, base) {
    const result = this.evaluate(operation,base);
    this.rows = result.rows;
    const {day} = operation;
    if (this.rows[day].value !== base[day].value || this.rows[day].pinned !== base[day].pinned) {
      this.steps.push({...operation, before:base, participants:result.participants,
        ...(operation.type === 'budget' ? {wire:{
          kind:'budget', date:this.model.data.days[day].date, standard:operation.target,
          link:operation.linked && !base[day].pinned,
          pinned:base.flatMap((row,i) => row.pinned ? [this.model.data.days[i].date] : [])
        }} : {})});
    }
    return result;
  }

  level(row) {
    return (row.max >= 0 && row.value !== null ? 100 * row.value / Math.max(1, row.max) : 0) + '%';
  }

  markup() {
    const {editing,day} = this.model;
    const heading = editing ? '<div class="budget-tools"><label><input type="checkbox" id="link-next" '+(this.linked?'checked':'')+'>联动所选周的后续日期</label>'+
      '<span>'+pinSymbol+' 预算固定 · 跳过联动，仍可手动调整</span><span id="budget-status" aria-live="polite"></span></div>' : '';
    const cells = this.rows.map((r,i)=>{
      const control = this.canEdit(i);
      const name = days[i]+'休息预算';
      const pin = '<button type="button" class="pin" data-pin="'+i+'" aria-pressed="'+r.pinned+'" aria-label="'+name+'固定" title="'+(r.pinned?'取消固定，允许联动':'固定预算，跳过联动，仍可手动调整')+'">'+pinSymbol+'</button>';
      const max = r.max ?? 1440;
      const slider = control ? '<input type="range" min="0" max="'+max+'" step="1" value="'+r.value+'" aria-label="'+name+'" data-slider="'+i+'">' : '';
      return '<div class="budget-cell '+(i===day?'selected ':'')+(control?'enabled':'')+'" data-budget="'+i+'">'+
        (control ? '<div class="bounds">'+pin+'<span>上限 '+minutesText(r.max)+'</span></div>' : '')+
        '<div class="time-meter" style="--level:'+this.level(r)+'" title="'+name+' '+minutesText(r.value)+'，上限 '+minutesText(r.max)+'">'+
        '<div class="meter-fill"></div><b>'+minutesText(r.value)+'</b>'+slider+'</div>'+
        (control ? '<div class="stepper"><button data-shift="-5" aria-label="'+days[i]+'减少5分钟">−</button><output></output><button data-shift="5" aria-label="'+days[i]+'增加5分钟">+</button></div>' :
        r.pinned?'<span class="fixed-mark" role="img" aria-label="预算已固定" title="预算固定，跳过联动，仍可手动调整">'+pinSymbol+'</span>':'')+
        (editing && !this.model.editable(i) ? '<small class="past-date">已结束</small>' :
          editing && !r.adjustable ? '<small class="consumed">预算只读</small>' : '')+
        (editing?'<i class="wire"></i>':'')+'</div>';
    }).join('');
    const stats = (key,label) => '<div class="plan-grid stat-row '+key+'"><span>'+label+'<small>分钟</small></span>'+this.actual.map((a,i)=>{
      const minutes = a[key];
      const seconds = Math.round(minutes * 60);
      const display = seconds % 60 ? Math.floor(seconds / 60) + ' 分 ' + String(seconds % 60).padStart(2,'0') + ' 秒' : minutes;
      return '<div class="'+(i===day?'selected':'')+'">'+(minutes!==null?display:this.future(i)?'—':'<small class="pending">待同步</small>')+'</div>';
    }).join('')+'</div>';
    return '<div id="week-budget">'+heading+'<div class="plan-grid budgets"><span>休息预算<small>分钟</small></span>'+cells+'</div>'+
      stats('rest','实际休息')+stats('study','电脑上学习')+'</div>';
  }

  changes() {
    return this.changedDays().map(i=>{
      const r = this.rows[i], old = this.baseline[i];
      const lastBudgetStep = this.steps.findLast(entry=>entry.type === 'budget' &&
        (entry.day === i || entry.participants.includes(i)));
      const showValue = old.value !== r.value;
      const previewTouches = this.gesture && (this.active === i || this.participants.includes(i));
      const linked = previewTouches ? this.participants.includes(i) : lastBudgetStep?.participants.includes(i);
      const pin = old.pinned === r.pinned ? '' : (r.pinned ? '已固定' : '已取消固定');
      return '<div class="change budget-change"><b>'+days[i]+'</b><span>'+old.value+' → '+r.value+' 分钟</span><span>'+pin+'</span><span>'+(showValue ? (linked ? '联动' : '手动') : '')+'</span></div>';
    }).join('');
  }

  refresh(message='') {
    const connected = this.participants.length ? [this.active,...this.participants] : [];
    const last = connected.at(-1);
    document.querySelectorAll('[data-budget]').forEach((cell,i)=>{
      const row=this.rows[i],delta=row.value-this.baseline[i].value;
      const meter=cell.querySelector('.time-meter');
      meter.style.setProperty('--level',this.level(row));
      meter.title=days[i]+'休息预算 '+minutesText(row.value)+'，上限 '+minutesText(row.max);
      meter.querySelector('b').textContent=minutesText(row.value);
      const input=cell.querySelector('input');
      if (!input) return;
      input.value=row.value;
      input.setAttribute('aria-valuetext',minutesText(row.value)+'，最低 '+Math.max(row.min,Math.ceil(row.used))+'，最高 '+minutesText(row.max));
      cell.classList.toggle('source-day',this.active===i);
      cell.classList.toggle('linked-day',connected.includes(i));
      cell.classList.toggle('left-line',i>this.active && i<=last);
      cell.classList.toggle('right-line',i>=this.active && i<last);
      const output=cell.querySelector('output');
      output.textContent=delta ? (delta>0?'+':'−')+Math.abs(delta) : '±0';
      output.className=delta>0?'plus':delta<0?'minus':'';
      const pin=cell.querySelector('.pin');
      pin.setAttribute('aria-pressed',row.pinned);
      pin.title=row.pinned?'取消固定，允许联动':'固定预算，跳过联动，仍可手动调整';
    });
    if (el('budget-status')) el('budget-status').textContent=message || (connected.length ?
      days[this.active]+' 联动 '+this.participants.map(i=>days[i]).join('、') :
      this.linked?'拖动横条或点 ± 5 分钟，周日只调当天':'只调整选中的日预算');
    document.querySelector('[data-action="apply"]').disabled=!this.dirty;
    document.querySelector('[data-action="undo"]').disabled=!this.steps.length;
    renderBudgetSummary();
    renderRecap();
  }

  adjust(i,target,base = this.rows, commit = true) {
    if (!this.canEdit(i)) return;
    const linked = this.linked && i < 6;
    const operation = {type:'budget',day:i,target,linked};
    const result = commit ? this.record(operation,base) : this.evaluate(operation,base);
    this.active = i;
    this.summaryDay = i;
    this.participants = result.participants;
    this.rows = result.rows;
    this.refresh(result.reason || (!linked || base[i].pinned ? days[i]+(base[i].pinned ? '已固定，只调当天' : '只调当天') : ''));
  }

  bind() {
    if (!el('link-next')) return;
    el('link-next').onchange=e=>{
      this.linked=e.target.checked;
      this.participants=[];
      this.refresh();
    };
    el('week-budget').querySelectorAll('.enabled').forEach(cell=>{
      const i=Number(cell.dataset.budget);
      const input=cell.querySelector('input');
      const finish=()=>{
        if (!this.gesture) return;
        const {base,target} = this.gesture;
        this.gesture=null;
        this.adjust(i,target,base);
      };
      input.oninput=()=>{
        this.gesture ||= {base:this.rows};
        this.gesture.target = Number(input.value);
        this.adjust(i,this.gesture.target,this.gesture.base,false);
      };
      input.onchange=input.onpointerup=input.onpointercancel=input.onblur=finish;
      cell.querySelector('.pin').onclick=()=>{
        if (!this.canEdit(i)) return;
        this.record({type:'pin',day:i,target:!this.rows[i].pinned},this.rows);
        this.summaryDay=i;
        this.participants=[];
        this.refresh(days[i]+(this.rows[i].pinned?'已固定，仍可手动调整':'已恢复联动'));
      };
      cell.querySelectorAll('[data-shift]').forEach(button=>button.onclick=()=>{
        this.adjust(i,this.rows[i].value+Number(button.dataset.shift));
      });
    });
    this.refresh();
  }
}
