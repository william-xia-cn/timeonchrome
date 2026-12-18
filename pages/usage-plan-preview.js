(() => {
  const isolated = ['localhost','127.0.0.1','[::1]'].includes(location.hostname)
    && new URLSearchParams(location.search).get('usagePlanPreview') === '1';
  if (!isolated) return;

  const dialog = document.querySelector('#usage-plan-preview');
  const entry = document.querySelector('#usage-plan-preview-entry');
  const weekdays = ['周一','周二','周三','周四','周五','周六','周日'];
  const kinds = { composite:'复合', rest:'休息', study:'学习' };
  const labels = {
    OVERLAPPING_ROUTINE:'同一天的例程重叠（含跨午夜时段）',
    OVERLAPPING_ACTUAL_ROUTINE:'与已有单次安排重叠，请先移除或编辑它',
    OVERLAPPING_ADDITION_PERMISSION:'新增权限时段重叠',
    TEMPLATE_REPLACED_ADJUSTMENT:'模板优先，校正了一段单次安排',
    ADDITION_PERMISSION_CHANGED:'新增权限变化，恢复模板安排',
    ROUTINE_LOCKED:'有例程未授权调整',
    ADDITION_NOT_AUTHORIZED:'整个时段未获新增权限',
    DAILY_ADDITION_LIMIT:'当天新增时长达到上限',
    BUDGET_CLAMPED:'标准预算已校正到允许范围',
    BUDGET_NOT_AUTHORIZED:'标准预算超出范围或没有调整授权',
    BUDGET_EXCESS_WORSENED:'会新增或扩大超预算',
    OCCUPANCY_UNKNOWN:'缺少已确认占用，暂缓保存此调整',
    LINK_CAPACITY_INSUFFICIENT:'后续日期的可调减空间不足',
    LINK_UNALLOCATED:'部分差额未分配',
    LINKED_BUDGET:'后续日期标准预算已联动',
    DAY_END_EVIDENCE_PENDING:'日终分配暂缓，缺少已确认日周占用',
    DAY_END_PREVIEW:'日终结余分配',
    NEXT_WEEK_DECISION:'下周申请审批',
    NEXT_WEEK_DECISION_CONFLICT:'申请已有不同的审批结果',
    NEXT_WEEK_BUDGET_NOT_FINITE:'下周预算为不限，无法加上批准分钟',
    NEXT_WEEK_BUDGET_LIMIT:'批准后将超过整周预算上限',
    INVALID_NEXT_WEEK_APPROVAL:'部分批准须少于申请额度且大于零',
    NEXT_WEEK_REQUEST_NOT_CURRENT:'申请不属于当前审批周期',
    DAY_END_OUTSIDE_CURRENT_WEEK:'仅处理本周已结束的日期',
    PAST_ROUTINE_INTERVAL:'此时段已过去',
    PAST_DATE:'过去日期保留原计划',
    PLAN_PREVIEW_CHANGED:'预览依据已变化，请重新预览',
    PLAN_REVISION_CHANGED:'计划已变化，请重新打开读取新版本',
    INVALID_BUDGET_RANGE:'下限、标准值、上限的顺序无效',
    INVALID_BUDGET_START:'预算模板须从周一生效',
    INVALID_ROUTINE:'请核对例程名称、颜色和开放项',
    INVALID_ROUTINE_INTERVAL:'请填写有效的开始和结束时间',
    INVALID_ACTUAL_ROUTINE_INTERVAL:'请填写有效的实际例程区间',
    PLAN_PREVIEW_DISABLED:'当前 Guardian 未开启隔离预览',
    PLAN_PREVIEW_UNAVAILABLE:'计划存储暂不可用',
  };
  const timing = m => String(Math.floor(m/60)).padStart(2,'0') + ':' + String(m%60).padStart(2,'0');
  const secondsLabel = value => value === null || value === undefined ? '待确认'
    : Math.floor(value/60)+' 分'+(value%60?' '+(value%60)+' 秒':'');
  const duration = value => value === null ? '不限' : secondsLabel(Math.round(value*60));
  const dayAfter = (date, n) => new Date(Date.parse(date+'T00:00Z')+n*86400000).toISOString().slice(0,10);

  let scope, model, tab='actual', selectedDay=0, editing, start, activeWeek,
    draft, prepared, standardEdits=new Set(), probeSerial=0, working=false, seq=0;
  function node(tag, text, className) {
    const n=document.createElement(tag);
    if (text !== undefined) n.textContent=text;
    if (className) n.className=className;
    return n;
  }
  function button(text, click, className) {
    const b=node('button',text,className || 'tab-btn');
    b.type='button';
    b.onclick=click;
    return b;
  }
  function input(type,value,update,{min,max}={}) {
    const field=node('input');
    field.type=type;
    if (min !== undefined) field.min=min;
    if (max !== undefined) field.max=max;
    if (type==='checkbox') field.checked=value;
    else field.value=value ?? '';
    field.addEventListener('input',()=>{
      clearPreview();
      update(type==='checkbox' ? field.checked : type==='number' ?
        field.value==='' ? null : field.valueAsNumber : field.value);
    });
    return field;
  }
  function field(label,control) {
    const wrap=node('label',undefined,'plan-field');
    wrap.append(node('span',label),control);
    return wrap;
  }
  function select(options,value,changed) {
    const s=node('select');
    for (const [key,label] of options) {
      const opt=node('option',label);
      opt.value=key;
      s.append(opt);
    }
    s.value=value;
    s.onchange=()=>changed(s.value);
    return s;
  }
  function checkboxes(target) {
    const group=node('div',undefined,'plan-fields');
    for (const key of ['composite','rest']) group.append(field(kinds[key],
      input('checkbox', target.open.includes(key), enabled => {
        target.open=target.open.filter(type=>type!==key);
        if (enabled) target.open.push(key);
      })));
    return group;
  }
  function timeField(label,record,key) {
    const f=input('text',timing(record[key]), value=>{
      const m = /^(\d{1,2}):([0-5]\d)$/.exec(value);
      record[key]=m ? Number(m[1])*60+Number(m[2]) : NaN;
    });
    f.pattern='([01]?[0-9]|2[0-4]):[0-5][0-9]';
    f.placeholder='HH:MM';
    return field(label,f);
  }
  function defaultRoutine() {
    return { id:crypto.randomUUID(), name:'新例程', icon:'◷', color:'#427d75', open:[], adjustable:false, start:600,end:630 };
  }
  function routineFields(row, attrsOnly=false) {
    const grid=node('div',undefined,'plan-fields');
    grid.append(field('名称',input('text',row.name,n=>row.name=n)),
      field('图标',input('text',row.icon,n=>row.icon=n)),
      field('颜色',input('color',row.color,n=>row.color=n)),
      field('允许自主调整',input('checkbox',row.adjustable,v=>row.adjustable=v)));
    if (!attrsOnly) grid.append(timeField('开始',row,'start'),timeField('结束',row,'end'));
    grid.append(checkboxes(row));
    return grid;
  }
  function budgetFields(band, onStandard = () => {}) {
    const grid=node('div',undefined,'plan-fields');
    for (const [name,key] of [['下限','min'],['标准预算','standard'],['上限','max']])
      grid.append(field(name,input('number',band[key],v=>{band[key]=v; if(key==='standard') onStandard();},{min:0,max:1440})));
    grid.append(field('允许自主调整',input('checkbox',band.adjustable,v=>band.adjustable=v)));
    return grid;
  }
  function budgetRow(group, fields) {
    const card=node('section',undefined,'plan-subcard');
    card.append(node('h4',group),fields);
    return card;
  }
  function buildTable(headers,rows) {
    const wrap=node('div',undefined,'plan-table-wrap'),table=node('table');
    const head=table.createTHead().insertRow();
    for(const title of headers) head.append(node('th',title));
    const body=table.createTBody();
    for(const row of rows) {
      const tr=body.insertRow();
      for(const [i,cell] of row.entries()) {
        const td=tr.insertCell();
        td.dataset.columnLabel=headers[i];
        td.append(cell instanceof Node ? cell : document.createTextNode(String(cell)));
      }
    }
    wrap.append(table);
    return wrap;
  }

  function isCurrent(captured=scope) {
    return dialog.open && captured === scope && scope?.profile === currentProfileId
      && scope?.generation === accountSessionGeneration;
  }
  function route(week) {
    return '/profiles/'+encodeURIComponent(scope.profile)+'/usage-plan/v1' + (week?'?weekStart='+encodeURIComponent(week):'');
  }
  function clearPreview() {
    prepared=null;
    seq++;
    const box=dialog.querySelector('#usage-plan-result');
    if (box && !working) box.replaceChildren();
    const save=dialog.querySelector('#usage-plan-save');
    if (save) save.disabled=true;
  }
  function resetDraft() {
    clearPreview();
    editing=null;
    if (!model) return;
    const plan=model.weeks.find(week=>week.weekStart===activeWeek);
    if (tab==='actual') draft=structuredClone(plan);
    else {
      start=tab==='routine'?model.today:model.weekStart;
      takeTemplate(start);
    }
  }
  function takeTemplate(date) {
    standardEdits=new Set();
    const versions=model.templates[tab==='routine'?'routines':'budgets'];
    draft=structuredClone((versions.findLast(v=>v.start<=date) || versions[0]).value);
  }
  function report() {
    return dialog.querySelector('#usage-plan-status');
  }
  function controls(box) {
    box.append(node('h2','周计划管理预览'),button('关闭',()=>dialog.close()));
    box.firstChild.id='usage-plan-heading';
  }
  function showError(error) {
    const d = error.planDetails || {};
    report().textContent = (labels[error.code] || error.code || '读取失败')
      + (d.date ? ' · '+d.date : '') + (d.weekday ? ' · '+weekdays[d.weekday-1] : '')
      + (Number.isInteger(d.minute) ? ' '+timing(d.minute) : '');
  }

  function render() {
    const header=node('header',undefined,'plan-header');
    controls(header);
    const banner=node('p',undefined,'plan-notice');
    banner.textContent='隔离档案 · 仅管理预览 · 设备未采用。日期及时间按北京时间显示。';
    const activeOccupancy=model?.occupancyByWeek?.[activeWeek]?.status;
    const occupancyStatus=activeOccupancy==='future'?'周计划尚未开始':
      activeOccupancy==='confirmed'?'占用已确认':'占用待确认';
    const status=node('p',model ? '档案计划修订 '+model.revision+' · '+occupancyStatus : '读取计划中');
    status.id='usage-plan-status';
    status.setAttribute('role','status');
    dialog.replaceChildren(header,banner,status);
    if (!model) return;

    const tabs=node('nav',undefined,'plan-tabs');
    for (const [key,label] of [['routine','例程模板'],['budget','预算模板'],['actual','实际周计划']]) {
      const b=button(label,()=>{tab=key;resetDraft();render();},tab===key?'tab-btn active':'tab-btn');
      b.setAttribute('aria-pressed',String(tab===key));
      b.dataset.planTab=key;
      tabs.append(b);
    }
    dialog.append(tabs);
    const choose=node('div',undefined,'plan-fields');
    if (tab==='actual') {
      choose.append(field('实际周',select(model.weeks.map(w=>[w.weekStart,w.weekStart+' 起']),activeWeek,v=>{
        activeWeek=v;resetDraft();render();
      })));
    } else {
      const effective=input('date',start,v=>{if(v){start=v;takeTemplate(v);render();}});
      effective.id='usage-plan-start';
      choose.append(field(tab==='routine'?'例程模板生效日':'预算模板生效周（周一）',effective));
      choose.append(node('p','可逐次安排默认模板的生效日期，单次调整请在实际周内编辑。'));
    }
    choose.append(field('选择日期',select(weekdays.map((s,i)=>[i,s]),selectedDay,v=>{selectedDay=Number(v);editing=null;clearPreview();render();})));
    dialog.append(choose);
    const editor=node('section',undefined,'plan-editor');
    dialog.append(editor);
    if (tab==='routine') renderRoutine(editor);
    if (tab==='budget') renderBudget(editor);
    if (tab==='actual') renderActual(editor);
    const result=node('section');
    result.id='usage-plan-result';
    const footer=node('footer',undefined,'plan-footer');
    const save=button('整体保存预览',()=>savePrepared(),'btn-save');
    save.id='usage-plan-save';
    save.disabled=!prepared?.result.canSave;
    footer.append(save);
    dialog.append(result,footer);
    if (prepared) renderResult(prepared.result,prepared.prior);
  }

  function renderRoutine(editor) {
    editor.append(budgetRow('日常 · 补齐所有空档',routineFields(draft.default,true)));
    const day=draft.days[selectedDay];
    editor.append(node('h3',weekdays[selectedDay]+'例程'));
    for (const [i,row] of day.routines.entries()) {
      const c=budgetRow('例程 '+(i+1),routineFields(row));
      c.append(button('删除此模板例程',()=>{day.routines.splice(i,1);clearPreview();render();}));
      editor.append(c);
    }
    editor.append(button('新增模板例程',()=>{day.routines.push(defaultRoutine());clearPreview();render();}));
    const grants=node('section',undefined,'plan-subcard');
    grants.append(node('h4','允许新增的时段'),
      field('每日新增上限（分钟）',input('number',day.maxAdded,v=>day.maxAdded=v,{min:0,max:1440})));
    for(const [i,row] of day.allow.entries()) {
      const grid=node('div',undefined,'plan-fields');
      grid.append(timeField('开始',row,'start'),timeField('结束',row,'end'),checkboxes(row),
        button('删除此授权',()=>{day.allow.splice(i,1);clearPreview();render();}));
      grants.append(grid);
    }
    grants.append(button('新增时段授权',()=>{day.allow.push({start:600,end:630,open:[]});clearPreview();render();}));
    editor.append(grants,button('预览例程模板',()=>preview([{type:'routine-template',start,template:draft}])));
  }

  function renderBudget(editor) {
    editor.append(field('本周休息预算（分钟）',input('number',draft.weekRest,v=>draft.weekRest=v,{min:0,max:10080})),
      node('p','预算分钟留空表示不限。调整范围、标准值和周预算分开保存。'));
    for(const key of ['composite','rest']) editor.append(budgetRow(weekdays[selectedDay]+' · '+kinds[key],budgetFields(draft.days[selectedDay][key],()=>standardEdits.add(selectedDay+':'+key))));
    editor.append(button('预览预算模板',()=>preview([{type:'budget-template',start,template:draft,standardEdits:[...standardEdits]}])));
  }

  function renderActual(editor) {
    const day=draft.days[selectedDay], date=day.date;
    const locked=date<model.today;
    const baseWeek=model.weeks.find(w=>w.weekStart===activeWeek);
    editor.append(buildTable(['日期','休息标准','复合标准','例程段数'],baseWeek.days.map(item=>[
      item.date,duration(item.budgets.rest.standard),duration(item.budgets.composite.standard),item.routines.length])));
    editor.append(node('h3',date+(locked?' · 已结束':' · 当日安排')));
    if(model.budgetPreview) renderBudgetPreviewPanel(editor,baseWeek,date);
    const entries=day.routines.map(row => {
      const actions=node('div',undefined,'plan-row-actions');
      if(!locked && (date!==model.today || row.end>model.minute)) {
        actions.append(button('编辑',()=>{
          clearPreview();
          editing={row,form:{id:crypto.randomUUID(),name:row.name,icon:row.icon,color:row.color,open:[...row.open],adjustable:row.adjustable}};
          render();
        }));
        if(row.source!=='template') actions.append(button('取消并恢复模板',()=>preview([{type:'remove-routine',date,id:row.id}])));
      }
      const source={template:'模板',parent:'家长单次调整',child:'孩子新增'}[row.source] || row.source;
      return [timing(row.start)+'–'+timing(row.end),row.icon+' '+row.name,row.open.map(k=>kinds[k]).join('、')||'均关闭',
        row.adjustable?'可调整':'锁定',source,actions];
    });
    editor.append(buildTable(['时段','例程','开放归类','权限','来源','操作'],entries));
    if(!locked) {
      editor.append(button('新增单次例程',()=>{clearPreview();editing={form:defaultRoutine()};render();}));
      if(editing) {
        const {row,form}=editing;
        const group=budgetRow(row?'编辑尚未发生的部分':'新增单次例程',routineFields(form,Boolean(row)));
        group.append(button('预览单次例程',()=>preview([row?
          {type:'edit-routine',date,start:row.start,id:row.id,routine:form}:{type:'insert-routine',date,routine:form}])));
        if(!row && activeWeek===model.weekStart)
          group.append(button('模拟孩子新增',()=>preview([{type:'simulate-child-insert',date,routine:form}])));
        editor.append(group);
      }
      const budget=node('section',undefined,'plan-subcard');
      budget.append(node('h3','实际预算'));
      for (const key of ['composite','rest']) budget.append(budgetRow(kinds[key],budgetFields(day.budgets[key])));
      budget.append(field('本周休息预算（分钟）',input('number',draft.weekRest,v=>draft.weekRest=v,{min:0,max:10080})),
        button('预览实际预算',()=>{
          const operations=[];
          for (const [i,edited] of draft.days.entries()) for (const category of ['composite','rest']) {
            const base=baseWeek.days[i].budgets[category];
            const patch=Object.fromEntries(Object.entries(edited.budgets[category]).filter(([k,v])=>v!==base[k]));
            if (Object.keys(patch).length) operations.push({type:'actual-budget',date:edited.date,category,patch});
          }
          if (draft.weekRest!==baseWeek.weekRest) operations.push({type:'actual-week',weekStart:activeWeek,weekRest:draft.weekRest});
          return preview(operations.length?operations:[{type:'ensure'}]);
        }));
      if(activeWeek===model.weekStart) {
        const form={category:'rest',standard:day.budgets.rest.standard,link:true};
        const demo=node('div',undefined,'plan-fields');
        demo.append(field('联动类别',select([['rest','休息'],['composite','复合']],form.category,v=>{clearPreview();form.category=v;})),
          field('拟调整标准（分钟）',input('number',form.standard,v=>form.standard=v,{min:0,max:1440})),
          field('联动后续日期',input('checkbox',form.link,v=>form.link=v)),
          button('模拟孩子调整预算',()=>preview([{type:'simulate-child-budget',date,...form}])));
        budget.append(demo);
      }
      editor.append(budget);
    }
    editor.append(button('预览旧规则差异',()=>preview([{type:'ensure'}])));
  }

  function renderBudgetPreviewPanel(editor,week,date) {
    const view=model.occupancyByWeek?.[week.weekStart];
    const section=node('section',undefined,'plan-subcard');
    section.append(node('h4','云端预算占用'));
    if(view?.status==='future') section.append(node('p','本周尚未开始，周用量和余额待确认。'));
    else if(view){
      section.append(buildTable(['日期','实际复合','复合借用','休息占用'],Object.entries(view.days)
        .map(([day,value])=>[day,secondsLabel(value.actualCompositeSeconds),secondsLabel(value.borrowedSeconds),
          value.status==='future'?'未来日期':secondsLabel(value.restSeconds)])));
      section.append(node('p','周休息已用 '+secondsLabel(view.weekUsedSeconds)+' · 周剩余 '+
        (view.status==='confirmed'&&view.weekUnlimited?'不限':secondsLabel(view.weekRemainingSeconds))));
    }
    if(week.weekStart===model.weekStart && date<model.today) {
      const record=week.dayEnds?.[date];
      if(record) section.append(node('p',date+' 已处理，分配 '+secondsLabel(record.distributedSeconds)));
      else section.append(button('预览日终结余',()=>preview([{type:'day-end',date}])));
    }
    if(week.weekStart===model.weekStart && week.nextWeekRequests?.length) {
      section.append(node('h4','下周休息预算申请'));
      for (const request of week.nextWeekRequests) {
        const group=node('div',undefined,'plan-fields');
        group.append(node('span',request.targetWeek+' 请求 '+secondsLabel(request.requestedSeconds)));
        if(request.status==='pending') {
          let approved=null;
          group.append(button('预览全批',()=>preview([{type:'decide-next-week-request',id:request.id,decision:'approve'}])),
            field('部分批准（分钟）',input('number',null,value=>approved=value,{min:1,max:10080})),
            button('预览部分批准',()=>preview([{type:'decide-next-week-request',id:request.id,decision:'partial',minutes:approved}])),
            button('预览拒绝',()=>preview([{type:'decide-next-week-request',id:request.id,decision:'reject'}])));
        } else group.append(node('span',request.status==='reject'?'已拒绝':'已批准 '+secondsLabel(request.approvedSeconds)));
        section.append(group);
      }
    }
    editor.append(section);
  }

  function renderResult(data,prior) {
    const box=dialog.querySelector('#usage-plan-result');
    box.replaceChildren(node('h3','保存预览'));
    const selected=data.week;
    const changeRows=[];
    for(const nextWeek of data.weeks) {
      const oldWeek=prior.weeks.find(w=>w.weekStart===nextWeek.weekStart);
      if(nextWeek.weekRest!==oldWeek.weekRest) changeRows.push([nextWeek.weekStart,'周休息',duration(oldWeek.weekRest),duration(nextWeek.weekRest)]);
      for(const [i,next] of nextWeek.days.entries()) {
        const old=oldWeek.days[i];
        for(const key of ['composite','rest']) {
          const a=old.budgets[key],b=next.budgets[key];
          if(JSON.stringify(a)!==JSON.stringify(b)) {
            const band=x=>[x.min,x.standard,x.max].map(duration).join(' / ')+' · '+(x.adjustable?'可调':'固定');
            changeRows.push([next.date,kinds[key],band(a),band(b)]);
          }
        }
        if(JSON.stringify(old.routines)!==JSON.stringify(next.routines)) {
          const compact=rows=>rows.map(r=>timing(r.start)+'–'+timing(r.end)+' '+r.name+'（'+(r.open.map(k=>kinds[k]).join('、')||'均关闭')+' · '+(r.adjustable?'可调整':'锁定')+'）').join('；');
          changeRows.push([next.date,'例程',compact(old.routines),compact(next.routines)]);
        }
      }
    }
    const templateChanges = ['routines','budgets'].flatMap(key => data.templates[key]
      .filter(version=>JSON.stringify(version)!==JSON.stringify(prior.templates[key].find(row=>row.start===version.start)))
      .map(version=>[version.start,key==='routines'?'例程模板':'预算模板',key==='budgets'?
        '本周休息 '+duration(version.value.weekRest):'例程或新增授权已更新']));
    if(templateChanges.length) box.append(buildTable(['生效起点','模板','预览结果'],templateChanges));
    if(changeRows.length) box.append(buildTable(['日期','变更','调整前','调整后'],changeRows));
    else box.append(node('p','本周和下周的实际安排没有变化。'));
    const occupancyChanges=[];
    for(const [key,view] of Object.entries(data.occupancyByWeek||{})){
      const previous=data.priorOccupancyByWeek?.[key];
      if(!previous||view.status==='future') continue;
      if(view.weekUsedSeconds!==previous.weekUsedSeconds)
        occupancyChanges.push([key,'周休息占用',secondsLabel(previous.weekUsedSeconds),secondsLabel(view.weekUsedSeconds)]);
      for(const [date,day] of Object.entries(view.days)) {
        const used=previous.days[date]?.restSeconds;
        if(day.restSeconds!==used)
          occupancyChanges.push([date,'日休息占用',secondsLabel(used),secondsLabel(day.restSeconds)]);
      }
    }
    if(occupancyChanges.length) box.append(buildTable(['范围','确认占用','调整前','调整后'],occupancyChanges));
    const notes=[...data.blockers,...data.notifications];
    if(notes.length) box.append(buildTable(['日期','说明','影响'],notes.map(item=>[
      item.date || item.weekStart || '',labels[item.code]||item.code,
      item.distributedSeconds!==undefined ? '分配 '+secondsLabel(item.distributedSeconds) :
        item.approvedSeconds!==undefined ? (item.decision==='reject'?'拒绝':'批准 '+secondsLabel(item.approvedSeconds)) :
        item.usedAfter!==undefined ? '确认占用 '+secondsLabel(item.usedAfter) :
        item.start!==undefined ? timing(item.start)+'–'+timing(item.end) :
        item.maximumIncrease!==undefined?'最多可加 '+item.maximumIncrease+' 分':
        item.minutes!==undefined?item.minutes+' 分':item.after!==undefined?duration(item.before)+' → '+duration(item.after):'',
    ])));
    const legacy=data.legacy || [];
    if(legacy.length) {
      box.append(node('h4',selected.weekStart+' 起 · 旧规则差异'));
      box.append(buildTable(['日期','旧学习限制','学习新增开放','复合增 / 减','休息增 / 减','整日关闭兼容开放'],legacy.map(row=>[
        row.date,row.legacyLearning?.map(w=>w.start+'–'+w.end).join('、')||'无',
        row.difference.study.opened+' 分',
        row.difference.composite.opened+' / '+row.difference.composite.closed+' 分',
        row.difference.rest.opened+' / '+row.difference.rest.closed+' 分',
        row.compatibility.map(r=>kinds[r.type]+' '+timing(r.start)+'–'+timing(r.end)).join('、')||'无',
      ])));
    }
    dialog.querySelector('#usage-plan-save').disabled=!data.canSave;
  }

  async function preview(ops) {
    if (!isCurrent() || working) return;
    clearPreview();
    const captured=scope, generation=++seq;
    working=true;
    report().textContent='Guardian 正在校验预览';
    try {
      const payload={expectedRevision:model.revision,operations:structuredClone(ops)};
      const result=await api(route(activeWeek),'POST',payload);
      if (!isCurrent(captured) || generation!==seq) return;
      prepared={ result, payload, prior:model, week:activeWeek };
      report().textContent=result.simulated?'孩子调整模拟 · 只预览':result.canSave?'预览已校验，可整体保存':'预览有待核条件';
      renderResult(result,model);
    } catch(error) { if (isCurrent(captured)) showError(error); }
    finally { working=false; }
  }
  async function savePrepared() {
    if (!isCurrent() || working || !prepared?.result.canSave) return;
    const job=prepared, captured=scope;
    working=true;
    dialog.querySelector('#usage-plan-save').disabled=true;
    try {
      const result=await api(route(job.week),'PUT',{...job.payload,proof:job.result.proof});
      if (!isCurrent(captured)) return;
      const savedStart=start;
      model=result;
      resetDraft();
      if(tab!=='actual' && savedStart) {start=savedStart;takeTemplate(start);}
      render();
      report().textContent='隔离周计划已保存 · 修订 '+model.revision+' · 设备未采用';
      if (result.notifications.length) renderResult({...result,blockers:[],canSave:false},job.prior);
    } catch(error) {
      if (isCurrent(captured)) { clearPreview(); showError(error); }
    } finally { working=false; }
  }
  dialog.addEventListener('input',()=>{seq++;});
  dialog.addEventListener('close',()=>{scope=null; model=null; prepared=null; seq++;});
  window.refreshUsagePlanPreviewEntry = async () => {
    entry.hidden=true;
    const profile=currentProfileId, session=accountSessionGeneration, serial=++probeSerial;
    if (!profile) return;
    try {
      const result=await api('/profiles/'+encodeURIComponent(profile)+'/usage-plan/v1','GET');
      if (serial===probeSerial && profile===currentProfileId && session===accountSessionGeneration)
        entry.hidden=result.previewOnly!==true;
    } catch { /* 开关关闭、会话失效或存储未准备时隐藏入口。 */ }
  };
  if (typeof currentProfileId !== 'undefined' && currentProfileId) void window.refreshUsagePlanPreviewEntry();
  entry.addEventListener('click',async()=>{
    if (!currentProfileId || dialog.open) return;
    const captured={profile:currentProfileId,generation:accountSessionGeneration};
    scope=captured;
    model=null;
    dialog.showModal();
    render();
    try {
      const data=await api(route(),'GET');
      if (!isCurrent(captured)) { dialog.close();return; }
      model=data;
      activeWeek=model.weekStart;
      selectedDay=Math.max(0,model.weeks[0].days.findIndex(row=>row.date===model.today));
      tab='actual';
      resetDraft();
      render();
    } catch(error) { if (isCurrent(captured)) showError(error); }
  });
})();
