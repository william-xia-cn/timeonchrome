(() => {
  'use strict';

  const get = id => document.getElementById(id);
  const page = get('page-time-management');
  const editor = get('time-management-editor');
  const status = get('time-management-status');
  const tabs = [...page.querySelectorAll('[role="tab"]')];
  const weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  const categories = { composite: '复合', rest: '休息' };
  const budgetFields = { min: '调整下限', standard: '标准预算', max: '调整上限' };
  const names = { routine: '例程', budget: '预算' };
  const copy = structuredClone;
  const offset = (date, days) => new Date(Date.parse(date + 'T00:00Z') + days * 86400000).toISOString().slice(0, 10);
  const shortDate = date => date.slice(5).replace('-', '/');
  const clock = value => String(Math.floor(value / 60)).padStart(2, '0') + ':' + String(value % 60).padStart(2, '0');
  const minutes = value => value === null ? '不限' : Number.isFinite(value) ? seconds(Math.round(value * 60)) : '待核';
  function seconds(value) {
    if (!Number.isFinite(value)) return '待核';
    return Math.floor(value / 60) + ' 分钟' + (value % 60 ? ' ' + value % 60 + ' 秒' : '');
  }
  function budgetDisplay(value, bound, direction) {
    if (Number.isFinite(value) || !Number.isSafeInteger(bound) || bound < 0) return seconds(value);
    return direction + ' ' + seconds(bound) + ' · 待核';
  }
  function parseTime(value) {
    const parsed = /^(\d{1,2}):([0-5]\d)$/.exec(value);
    const result = parsed ? Number(parsed[1]) * 60 + Number(parsed[2]) : NaN;
    if (!Number.isInteger(result) || result > 1440) throw new Error('请输入有效时间，例如 12:25 或 24:00。');
    return result;
  }
  function node(tag, text, className) {
    const value = document.createElement(tag);
    if (text !== undefined) value.textContent = text;
    if (className) value.className = className;
    return value;
  }
  function button(label, action, className) {
    const value = node('button', typeof label === 'string' ? label : undefined, className);
    if (typeof label !== 'string') value.append(label);
    value.type = 'button';
    value.addEventListener('click', action);
    return value;
  }
  function field(label, control) {
    const value = node('label', label, 'tm-field');
    value.append(control);
    return value;
  }
  function input(name, type, value, options = {}) {
    const control = node('input');
    Object.assign(control, { name, type, ...options });
    if (type === 'checkbox') control.checked = value === true;
    else control.value = value ?? '';
    return control;
  }
  function amount(name, value, max = 1440) {
    return input(name, 'number', value, { min: 0, max, step: 'any', placeholder: '不限' });
  }
  function readAmount(form, key) {
    const raw = form.get(key);
    return raw === '' ? null : Number(raw);
  }
  function group(...children) {
    const result = node('div', undefined, 'tm-fields');
    result.append(...children);
    return result;
  }
  function card(title, content) {
    const section = node('section', undefined, 'card tm-card');
    section.append(node('h3', title), content);
    return section;
  }
  function table(headers, rows, className = '') {
    const wrap = node('div', undefined, 'tm-scroll');
    const grid = node('table', undefined, className);
    const head = grid.createTHead().insertRow();
    headers.forEach(label => {
      const th = node('th');
      th.scope = 'col';
      th.append(label);
      head.append(th);
    });
    const body = grid.createTBody();
    rows.forEach(([label, ...values]) => {
      const row = body.insertRow();
      const th = node('th', label);
      th.scope = 'row';
      row.append(th);
      values.forEach(value => row.insertCell().append(value));
    });
    wrap.append(grid);
    return wrap;
  }

  let scope;
  let model;
  let tab = 0;
  let week;
  let loadSerial = 0;
  const browse = { routine: 0, budget: 0 };
  const expanded = { routine: false, budget: false };
  const settingsSections = [
    { element: get('daily-rest-settings'), anchor: document.createComment('daily rest settings') },
    { element: document.querySelector('[data-rules-management-panel="downtime"]'), anchor: document.createComment('downtime settings') },
  ];
  settingsSections.forEach(({ element, anchor }) => element.before(anchor));

  function live(captured) {
    return captured && scope === captured && captured.id === currentProfileId &&
      captured.session === accountSessionGeneration && page.classList.contains('active');
  }
  function planPath(captured, selected) {
    return '/profiles/' + encodeURIComponent(captured.id) + '/usage-plan/v1' +
      (selected ? '?weekStart=' + encodeURIComponent(selected) : '');
  }
  function settingsHome() {
    settingsSections.forEach(({ element, anchor }) => {
      if (element.previousSibling !== anchor) anchor.after(element);
    });
  }
  function invalidate() {
    scope = null;
    model = null;
    week = null;
    loadSerial++;
    if (editor.open) editor.close();
    editor.replaceChildren();
    settingsHome();
    for (const item of tabs) get(item.getAttribute('aria-controls')).replaceChildren();
    status.replaceChildren();
  }
  window.resetTimeManagement = invalidate;
  window.leaveTimeManagement = () => { if (scope) invalidate(); };
  window.renderTimeManagement = () => {
    if (live(scope)) {
      if (tab === 2) renderSettings();
      return;
    }
    invalidate();
    browse.routine = browse.budget = 0;
    if (!currentProfileId) { status.textContent = '请选择孩子档案。'; return; }
    scope = { id: currentProfileId, session: accountSessionGeneration };
    return load();
  };
  async function load(selected) {
    const captured = scope;
    const serial = ++loadSerial;
    status.textContent = '正在读取档案时间计划…';
    try {
      const data = await api(planPath(captured, selected));
      if (!live(captured) || serial !== loadSerial) return;
      if (!data.week || !data.templates || !Array.isArray(data.weeks)) throw new Error('回包缺少周表');
      model = data;
      week = data.selectedWeek || data.week.weekStart;
      render();
      status.textContent = '北京时间 · 计划修订 ' + data.revision + (data.persisted ? '' : ' · 尚未保存');
    } catch (error) {
      if (!live(captured) || serial !== loadSerial) return;
      if (!selected) model = null;
      render();
      status.replaceChildren(node('span', error.status === 404 ? (selected ? '该周没有已保存的周表。' :
        '当前档案的时间计划暂未开放。') : '时间计划读取失败。'), ' ', button('重试', () => load(selected)));
    }
  }
  function chooseTab(index, focus = false) {
    if (tab === 1 && index === tab) return;
    if (tab === 1 && !leaveBudgetDraft()) return;
    tab = index;
    tabs.forEach((item, i) => {
      item.setAttribute('aria-selected', String(i === index));
      item.tabIndex = i === index ? 0 : -1;
      get(item.getAttribute('aria-controls')).hidden = i !== index;
    });
    if (focus) tabs[index].focus();
    if (live(scope)) render();
  }
  tabs.forEach((item, index) => {
    item.addEventListener('click', () => chooseTab(index));
    item.addEventListener('keydown', event => {
      const destinations = { ArrowLeft: (index + 2) % 3, ArrowRight: (index + 1) % 3, Home: 0, End: 2 };
      if (!Object.hasOwn(destinations, event.key)) return;
      event.preventDefault();
      chooseTab(destinations[event.key], true);
    });
  });
  function render() {
    settingsHome();
    if (tab === 2) { renderSettings(); return; }
    const panel = get(tabs[tab].getAttribute('aria-controls'));
    panel.replaceChildren();
    if (!model || week !== model.week.weekStart) return;
    if (tab === 0) renderRoutines(panel);
    else renderBudgets(panel);
  }
  function swipe(surface, change, allowDrag = () => true) {
    let pointer;
    let suppress = false;
    surface.classList.add('tm-swipe');
    surface.addEventListener('pointerdown', event => {
      if (!event.isPrimary || event.button !== 0 || !allowDrag() ||
        event.target.closest('button, input, select, summary, label, a')) return;
      pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
    });
    surface.addEventListener('pointercancel', () => { pointer = null; });
    surface.addEventListener('pointerup', event => {
      if (pointer?.id !== event.pointerId) return;
      const x = event.clientX - pointer.x;
      const y = event.clientY - pointer.y;
      pointer = null;
      if (Math.abs(x) < 45 || Math.abs(x) < 1.35 * Math.abs(y)) return;
      suppress = true;
      change(x < 0 ? 1 : -1);
      setTimeout(() => { suppress = false; }, 300);
    });
    surface.addEventListener('click', event => {
      if (suppress) { event.preventDefault(); event.stopImmediatePropagation(); }
    }, true);
  }
  function shiftWeek(delta) {
    const target = offset(week, delta * 7);
    if (target <= offset(model.weekStart, 7) && leaveBudgetDraft()) void load(target);
  }
  function periodHeader(title, source) {
    const header = node('header', undefined, 'tm-period-bar');
    const heading = node('div', undefined, 'tm-period-heading');
    const label = node('div', undefined, 'tm-heading-line');
    label.append(node('h3', title));
    if (source) label.append(node('span', source, 'tm-chip'));
    heading.append(label, node('p', week + ' 至 ' + offset(week, 6), 'tm-muted'));
    header.append(heading, periodNav());
    swipe(header, shiftWeek);
    return header;
  }
  function periodNav() {
    const nav = node('div', undefined, 'tm-nav');
    const next = button('›', () => shiftWeek(1));
    next.setAttribute('aria-label', '下一周');
    next.disabled = week >= offset(model.weekStart, 7);
    const previous = button('‹', () => shiftWeek(-1));
    previous.setAttribute('aria-label', '上一周');
    nav.append(previous, button('本周', () => { if (leaveBudgetDraft()) void load(model.weekStart); }), next);
    return nav;
  }
  function editable(date) {
    return date >= model.today && date <= offset(model.weekStart, 13);
  }
  function versionList(kind) { return model.templates[kind === 'routine' ? 'routines' : 'budgets']; }
  function activeVersion(kind) {
    const versions = versionList(kind);
    const key = kind === 'routine' ? model.today : model.weekStart;
    return versions.findLast(value => value.start <= key) || versions[0];
  }
  function library(kind) {
    const versions = model.templates.library?.[kind];
    if (versions?.length) return versions;
    const active = activeVersion(kind);
    return active ? [{ id: 'current', name: '当前' + names[kind], template: active.value, initial: true }] : [];
  }
  function templateCard(kind, renderContent, inlineAction) {
    const list = library(kind);
    const index = Math.min(browse[kind], list.length - 1);
    const item = list[index];
    const active = activeVersion(kind);
    const detail = node('details');
    detail.open = expanded[kind];
    detail.addEventListener('toggle', () => { expanded[kind] = detail.open; });
    const summary = node('summary');
    const name = node('span', undefined, 'tm-summary-label');
    const activeName = node('span', undefined, 'tm-heading-line');
    activeName.append(node('b', active?.templateName || '当前' + names[kind]),
      node('span', '当前生效', 'tm-chip tm-effective'));
    name.append(node('strong', kind === 'routine' ? '当前例程模板' : '预算模板'), activeName,
      node('small', active?.start ? active.start + ' 起' : ''));
    summary.append(name, node('span', undefined, 'tm-expand'));
    detail.append(summary);
    if (item) {
      const bar = node('div', undefined, 'tm-toolbar');
      const browseTo = delta => {
        if (list.length < 2 || !leaveBudgetDraft()) return;
        browse[kind] = (index + delta + list.length) % list.length;
        render();
      };
      const previous = button('‹', () => browseTo(-1));
      previous.setAttribute('aria-label', '上一个模板');
      const next = button('›', () => browseTo(1));
      next.setAttribute('aria-label', '下一个模板');
      const switcher = node('div', undefined, 'tm-nav');
      const position = node('div', undefined, 'tm-template-position');
      const version = versionList(kind).find(entry => entry.templateId === item.id && entry.start > (
        kind === 'routine' ? model.today : model.weekStart));
      const effective = (active?.templateId || 'current') === item.id;
      const current = effective ? '当前生效' : version ? '已排定 · ' + version.start + ' 起' : '未生效';
      const selected = node('div', undefined, 'tm-heading-line');
      selected.append(node('strong', item.name), node('span', current, 'tm-chip' + (effective ? ' tm-effective' : '')));
      if (effective && JSON.stringify(active.value) !== JSON.stringify(item.template)) {
        selected.append(node('span', '有未应用修改', 'tm-chip'));
      }
      position.append(selected, node('small', (index + 1) + ' / ' + list.length));
      switcher.append(previous, position, next);
      bar.append(switcher);
      if (inlineAction) bar.append(inlineAction(item));
      const actions = node('details', undefined, 'tm-actions');
      actions.append(node('summary', '操作'), button('应用模板', () => applyTemplate(kind, item)),
        button('重命名', () => renameTemplate(kind, item, false)),
        button('复制为新模板', () => renameTemplate(kind, item, true)));
      bar.append(actions);
      swipe(bar, browseTo);
      detail.append(bar, renderContent(item));
    }
    const container = node('div', undefined, 'card tm-card');
    container.append(detail);
    return container;
  }
  function templateWrite(kind, item, template, name = item.name, id = item.id) {
    return { type: 'save-template', kind, id, name, template };
  }
  function renameTemplate(kind, item, create) {
    const form = group(field('模板名称', input('name', 'text', create ? '' : item.name, { required: true, maxLength: 60 })));
    openEditor(create ? '复制为新模板' : '重命名模板', form, data => [
      templateWrite(kind, item, item.template, data.get('name').trim(), create ? crypto.randomUUID() : item.id),
    ]);
  }
  function applyTemplate(kind, item) {
    const routine = kind === 'routine';
    const minimum = routine ? model.today : (activeVersion(kind)?.templateId || 'current') === item.id ?
      model.weekStart : offset(model.weekStart, 7);
    const start = input('start', 'date', minimum, {
      required: true, min: minimum, step: routine ? 1 : 7,
    });
    openEditor('应用' + names[kind] + '模板 · ' + item.name, group(field('生效日期（北京时间）', start)),
      data => [
        ...(item.initial ? [templateWrite(kind, item, item.template)] : []),
        { type: kind + '-template', start: data.get('start'), templateId: item.id, templateName: item.name,
          ...(routine ? {} : { standardEdits: weekdays.flatMap((_, index) => [index + ':rest', index + ':composite']) }) },
      ]);
  }

  function openEditor(title, body, makeOperations, controls = [], { autoPreview = false, actualDailyBudget = false, budgetOwner } = {}) {
    if (!canEditBudget(budgetOwner)) return;
    const captured = scope;
    const base = model;
    const selected = week;
    const queryWeek = selected < base.weekStart ? base.weekStart : selected;
    const form = node('form');
    const heading = node('h3', title);
    heading.id = 'time-editor-title';
    const message = node('p', undefined, 'tm-error');
    message.setAttribute('role', 'alert');
    const confirmation = node('p');
    confirmation.setAttribute('role', 'status');
    confirmation.tabIndex = -1;
    const results = node('div', undefined, 'tm-preview');
    const content = node('div', undefined, 'tm-editor-content');
    const footer = node('footer', undefined, 'tm-footer');
    const cancel = button('取消', () => editor.close());
    const preview = node('button', '预览变更', 'btn-save');
    preview.type = 'submit';
    let pending;
    let previewedOperations;
    let draftNeedsPreview = false;
    let revision = 0;
    let previewing = false;
    let writing = false;
    const save = button('确认保存', async () => {
      if (!live(captured) || !pending || pending.revision !== revision || writing) return;
      if (model !== base) {
        clear();
        message.textContent = '计划修订已变化。请关闭编辑器，重新打开后再预览。';
        return;
      }
      const job = pending;
      writing = true;
      body.inert = true;
      controls.forEach(control => { control.disabled = true; });
      save.disabled = true;
      preview.disabled = true;
      cancel.disabled = true;
      try {
        const response = await api(planPath(captured, queryWeek), 'PUT', { ...job.payload, proof: job.proof });
        if (!live(captured) || !editor.contains(form)) return;
        model = response;
        week = response.selectedWeek || response.week.weekStart;
        const updatedTemplate = job.payload.operations.findLast(operation => operation.type === 'save-template');
        if (updatedTemplate) {
          const position = library(updatedTemplate.kind).findIndex(item => item.id === updatedTemplate.id);
          if (position >= 0) browse[updatedTemplate.kind] = position;
        }
        editor.close();
        await load(selected);
        if (live(captured) && model?.revision === response.revision) {
          const templateOnly = job.payload.operations.every(operation => operation.type === 'save-template');
          status.textContent = '计划已保存 · 修订 ' + response.revision +
            (templateOnly ? ' · 已保存到模板库，本次未应用到实际周表' : ' · 设备采用待核实');
        }
      } catch (error) {
        if (live(captured) && editor.contains(form)) {
          clear();
          message.textContent = operationError(error);
          content.scrollTop = content.scrollHeight;
        }
      } finally {
        writing = false;
        body.inert = false;
        controls.forEach(control => { control.disabled = false; });
        cancel.disabled = false;
        preview.disabled = previewing || Boolean(pending);
      }
    }, 'btn-save');
    save.hidden = true;
    editor.oncancel = event => { if (writing) event.preventDefault(); };
    function clear() {
      revision++;
      pending = undefined;
      previewedOperations = undefined;
      preview.textContent = '预览变更';
      preview.className = 'btn-save';
      preview.disabled = writing || previewing;
      save.hidden = true;
      results.replaceChildren();
      message.textContent = '';
      confirmation.textContent = '';
    }
    form.addEventListener('input', () => {
      if (!actualDailyBudget) {
        clear();
        return;
      }
      if (previewedOperations !== undefined && !form.matches(':invalid')) {
        try {
          if (JSON.stringify(makeOperations(new FormData(form))) === previewedOperations) return;
        } catch { /* 输入未完成时也必须作废上次预览，提交时再显示校验结果。 */ }
      }
      draftNeedsPreview ||= previewing || Boolean(pending);
      clear();
      if (draftNeedsPreview) message.textContent = '预算已修改，请重新预览后确认。';
    });
    if (actualDailyBudget) form.addEventListener('invalid', event => {
      const field = event.target;
      const label = field.labels?.[0]?.textContent || '预算';
      message.textContent = (field.validity.rangeOverflow || field.validity.rangeUnderflow)
        ? label + '请输入 ' + field.min + '–' + field.max + ' 分钟。'
        : label + '请输入有效的分钟数。';
    }, true);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (!live(captured) || writing || previewing || pending) return;
      if (model !== base) {
        message.textContent = '计划修订已变化。请关闭编辑器，重新打开后再预览。';
        return;
      }
      clear();
      draftNeedsPreview = false;
      const request = revision;
      previewing = true;
      preview.disabled = true;
      preview.textContent = '正在预览…';
      try {
        const payload = { expectedRevision: base.revision, operations: makeOperations(new FormData(form)) };
        if (actualDailyBudget) previewedOperations = JSON.stringify(payload.operations);
        const response = await api(planPath(captured, queryWeek), 'POST', payload);
        if (!live(captured) || request !== revision || !editor.open || !editor.contains(form)) return;
        if (model !== base) {
          message.textContent = '计划修订已变化。请关闭编辑器，重新打开后再预览。';
          return;
        }
        if (response.canSave === true && (typeof response.proof !== 'string' || !response.proof.trim())) {
          message.textContent = '预览未返回保存凭据，草稿尚未保存。请重新预览。';
          return;
        }
        renderPreview(results, base, response, payload.operations, queryWeek);
        if (response.canSave === true) {
          pending = { payload, proof: response.proof, revision };
          preview.textContent = '已预览';
          preview.className = 'btn-secondary';
          confirmation.textContent = payload.operations.every(operation => operation.type === 'save-template')
            ? '尚未保存。确认后将保存到模板库，如需更新实际周表，请另行应用模板。'
            : '尚未保存。请选择「确认保存」提交本次变更。';
          save.hidden = false;
          save.disabled = false;
          confirmation.focus({ preventScroll: true });
        }
      } catch (error) {
        if (live(captured) && request === revision && editor.open && editor.contains(form)) message.textContent = operationError(error);
      } finally {
        previewing = false;
        preview.disabled = writing || Boolean(pending);
        if (!pending) {
          previewedOperations = undefined;
          preview.textContent = '预览变更';
        }
        if (request === revision && editor.open && editor.contains(form)) {
          content.scrollTop = content.scrollHeight;
        }
      }
    });
    footer.append(...controls, cancel, preview, save);
    content.append(heading, body, message, results, confirmation);
    form.append(content, footer);
    editor.replaceChildren(form);
    if (!editor.open) editor.showModal();
    if (autoPreview) form.requestSubmit();
  }
  function operationError(error) {
    if (error.code === 'PLAN_PREVIEW_CHANGED') return '预览结果已变化。草稿已保留，请重新预览后确认。';
    if (error.status === 409) return '计划修订已变化。请关闭编辑器，刷新后重新预览。';
    return ({ OVERLAPPING_ROUTINE: '时段重叠，请调整起止时间。', INVALID_ROUTINE_INTERVAL: '起止时间无效。',
      OVERLAPPING_ADDITION_PERMISSION: '自主调整授权时段重叠。', INVALID_BUDGET_RANGE: '请检查下限、标准预算和上限。',
      INVALID_BUDGET_START: '预算模板只能在周一生效。', PAST_TEMPLATE_START: '生效日不能早于今天。',
      PAST_DATE: '该日期已过去。请选择今天或以后的日期。',
      OCCUPANCY_UNKNOWN: '该时段用量待核，暂时无法确认这项预算变更。',
      BUDGET_EXCESS_WORSENED: '这项变更会增加已超出预算的用量，请调整预算设置。',
      PLAN_NOT_SAVABLE: '确认条件已经变化，请重新读取并预览。' })[error.code] ||
      (error.code ? '计划操作失败（' + error.code + '）。' : error.message);
  }
  function renderPreview(box, base, next, operations, queryWeek) {
    box.append(node('h4', next.canSave ? '预览已校验' : '预览未通过'));
    if (operations.some(operation => operation.type === 'save-template') &&
        (base.revision === 0 || (!base.persisted && base.selectedWeek === queryWeek))) {
      box.append(node('p', '首次保存会同时初始化本周和下周的基线周表。现有访问配置和历史原账保持原值。'));
    }
    const notifications = next.notifications || [];
    const issues = [...(next.blockers || []), ...notifications];
    if (issues.length) {
      const list = node('ul');
      for (const item of issues) {
        const source = item.date || (item.weekStart ? item.weekStart + ' 起的整周' : '');
        const code = { SOURCE_COVERAGE_UNKNOWN: '用量待核', BUDGET_EVIDENCE_REQUIRED: '缺少已确认的用量',
          OCCUPANCY_UNKNOWN: '用量待核，暂时无法确认这项预算变更',
          PARENT_BUDGET_PENDING: '部分用量待核',
          BUDGET_EXCESS_WORSENED: '变更会造成或扩大超支，无法保存',
          PAST_DATE: '该日期已过去，请选择今天或以后的日期',
          BUDGET_CLAMPED: '日预算已按上下限调整' }[item.code] || item.code;
        list.append(node('li', [source, code, item.before !== undefined ? minutes(item.before) + ' → ' + minutes(item.after) : ''].filter(Boolean).join(' · ')));
      }
      box.append(list);
    }
    if (next.canSave && notifications.some(item => item.code === 'PARENT_BUDGET_PENDING')) {
      box.append(node('p', '可以确认保存预算。待核用量补齐后，余额会按实际用量更新。'));
    }
    const changes = node('ul');
    const balances = [];
    for (const operation of operations) if (operation.type === 'save-template') {
      changes.append(node('li', '保存模板库 · ' + operation.name));
      if (operation.kind === 'budget') {
        const old = library('budget').find(item => item.id === operation.id)?.template;
        if (old) {
          if (old.weekRest !== operation.template.weekRest) changes.append(node('li',
            '整周休息预算 · ' + minutes(old.weekRest) + ' → ' + minutes(operation.template.weekRest)));
          operation.template.days.forEach((day, index) => {
            const prior = old.days[index].rest;
            if (JSON.stringify(prior) !== JSON.stringify(day.rest))
              changes.append(node('li', budgetDifference(weekdays[index], prior, day.rest)));
          });
        }
      }
    } else if (operation.type.endsWith('-template')) {
      changes.append(node('li', operation.start + ' 起应用 · ' + operation.templateName));
    }
    for (const period of next.weeks || []) {
      const before = base.weeks.find(item => item.weekStart === period.weekStart);
      if (!before) continue;
      const priorUsage = next.priorOccupancyByWeek?.[period.weekStart];
      const nextUsage = next.occupancyByWeek?.[period.weekStart];
      let affectsWeek = before.weekRest !== period.weekRest;
      if (before.weekRest !== period.weekRest) changes.append(node('li', period.weekStart + ' 周休息预算 · ' + minutes(before.weekRest) + ' → ' + minutes(period.weekRest)));
      period.days.forEach((day, i) => {
        const prior = before.days[i];
        const dailyChanged = prior.budgets.rest.standard !== day.budgets.rest.standard ||
          prior.budgets.composite.standard !== day.budgets.composite.standard;
        if (dailyChanged) {
          affectsWeek = true;
          const balance = (band, evidence) => band.standard === null ? '不限' : seconds(evidence?.dailyRemainingSeconds);
          balances.push(day.date + ' 日余额 · ' + balance(prior.budgets.rest, priorUsage?.days?.[day.date]) + ' → ' +
            balance(day.budgets.rest, nextUsage?.days?.[day.date]));
        }
        for (const key of Object.keys(categories)) {
          const old = prior.budgets[key], newBand = day.budgets[key];
          if (JSON.stringify(old) !== JSON.stringify(newBand))
            changes.append(node('li', budgetDifference(day.date + ' ' + categories[key], old, newBand)));
        }
        if (['routines', 'allow', 'maxAdded'].some(key => JSON.stringify(prior[key]) !== JSON.stringify(day[key]))) {
          changes.append(node('li', day.date + ' · ' + day.routines.map(row => clock(row.start) + '–' + clock(row.end) + ' ' + row.name).join('、')));
        }
      });
      if (affectsWeek) {
        const balance = (cap, evidence) => cap === null ? '不限' : seconds(evidence?.weekRemainingSeconds);
        balances.push(period.weekStart + ' 当周余额 · ' + balance(before.weekRest, priorUsage) + ' → ' +
          balance(period.weekRest, nextUsage));
      }
    }
    if (balances.length || operations.some(operation => operation.type === 'budget-template')) {
      box.append(node('h4', '余额变化'));
      const list = node('ul');
      (balances.length ? balances : ['没有日周预算余额变化。']).forEach(text => list.append(node('li', text)));
      box.append(list);
    }
    if (changes.childElementCount) box.append(changes);
    else if (next.canSave) box.append(node('p', '未发现周表差异。'));
  }
  function interval(row, start, end) { return { ...row, start, end }; }
  function clip(rows, start, end) {
    return rows.filter(row => row.start < end && row.end > start)
      .map(row => interval(row, Math.max(start, row.start), Math.min(end, row.end)));
  }
  function replace(rows, start, end, replacement) {
    return [...clip(rows, 0, start), ...replacement, ...clip(rows, end, 1440)];
  }
  function templateRows(template, i) {
    const previousIndex = (i + 6) % 7;
    const previous = template.days[previousIndex].routines;
    const explicit = [
      ...previous.filter(row => row.end > 0 && row.end < row.start)
        .map(row => ({ ...interval(row, 0, row.end), origin: row, originDay: previousIndex })),
      ...template.days[i].routines.map(row => ({ ...interval(row, row.start, row.end < row.start ? 1440 : row.end),
        origin: row, originDay: i })),
    ].sort((a,b) => a.start - b.start);
    const result = [];
    let cursor = 0;
    for (const row of explicit) {
      if (row.start > cursor) result.push({ ...template.default, start: cursor, end: row.start, gap: true });
      result.push(row);
      cursor = Math.max(cursor, row.end);
    }
    if (cursor < 1440) result.push({ ...template.default, start: cursor, end: 1440, gap: true });
    return result;
  }
  function routineLegend() {
    const legend = node('div', undefined, 'tm-legend');
    for (const [key, label] of [['rest', '自由时间'], ['composite', '学习时间'], ['study', '仅开放学习'],
      ['default', '默认例程'], ['adjustable', '↻ 孩子可调整'], ['locked', '孩子不可调整']]) {
      const item = node('span', undefined, 'tm-' + key);
      if (key === 'locked') item.append(lock());
      item.append(label);
      legend.append(item);
    }
    return legend;
  }
  function lock() {
    const ns = 'http://www.w3.org/2000/svg';
    const icon = document.createElementNS(ns, 'svg');
    for (const [key, value] of Object.entries({ width: '14', height: '14', viewBox: '0 0 24 24',
      fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'aria-hidden': 'true' })) {
      icon.setAttribute(key, value);
    }
    icon.classList.add('tm-lock');
    const outline = document.createElementNS(ns, 'path');
    outline.setAttribute('d', 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 14v3');
    icon.append(outline);
    return icon;
  }
  function routineGrid(dayViews, onEdit, onAdd, onPermission, actual = false) {
    const scroll = node('div', undefined, 'tm-scroll');
    const grid = node('div', undefined, 'tm-calendar');
    const ruler = node('div', undefined, 'tm-ruler');
    for (let hour = 0; hour <= 24; hour += 2) {
      const tick = node('span', clock(hour * 60));
      tick.style.top = hour / 24 * 100 + '%';
      ruler.append(tick);
    }
    grid.append(ruler);
    dayViews.forEach((day, index) => {
      const col = node('section', undefined, 'tm-day');
      const heading = node('h4', weekdays[index] + (actual ? ' ' + shortDate(day.date) : ''));
      if (day.date === model.today) heading.classList.add('tm-today');
      const timeline = node('div', undefined, 'tm-timeline');
      if (actual && day.date === model.today) {
        const now = node('span', undefined, 'tm-now');
        now.title = '读取时刻 ' + clock(model.minute);
        now.style.top = model.minute / 14.4 + '%';
        timeline.append(now);
      }
      const canEdit = !actual || editable(day.date);
      for (const row of day.routines) {
        const name = (row.icon || '') + ' ' + row.name;
        const text = node('span');
        const interval = node('small', clock(row.start) + '–' + clock(row.end) + ' ');
        interval.append(row.adjustable ? '↻' : lock());
        text.append(node('strong', name.trim()), interval);
        const cutoff = actual && day.date === model.today ? model.minute : 0;
        const enabled = canEdit && row.end > cutoff;
        const tile = enabled ? button(text, () => onEdit(day, index, row), 'tm-tile') : node('div', undefined, 'tm-tile tm-past');
        if (!enabled) tile.append(text);
        const tone = row.gap || row.templateId === 'daily' ? 'default' :
          row.open.includes('rest') ? 'rest' : row.open.includes('composite') ? 'composite' : 'study';
        tile.classList.add('tm-' + tone);
        tile.style.top = row.start / 14.4 + '%';
        tile.style.height = (row.end - row.start) / 14.4 + '%';
        if (/^#[a-f\d]{6}$/i.test(row.color)) tile.style.borderInlineStartColor = row.color;
        const openness = ['学习', ...row.open.map(key => categories[key])].join('、');
        tile.title = name + ' · ' + clock(row.start) + '–' + clock(row.end) + ' · 开放' + openness +
          (row.adjustable ? ' · 允许孩子自主调整' : ' · 孩子不可调整') +
          (enabled ? '' : ' · 已发生，只读');
        if (enabled) tile.setAttribute('aria-label', tile.title);
        timeline.append(tile);
      }
      const footer = node('div', undefined, 'tm-day-actions');
      if (canEdit) footer.append(button('+ 例程', () => onAdd(day, index)),
        button('自主调整 · ' + minutes(day.maxAdded), () => onPermission(day, index)));
      else footer.append(node('small', '历史只读'));
      col.append(heading, timeline, footer);
      grid.append(col);
    });
    scroll.append(grid);
    if (actual) swipe(scroll, shiftWeek, () => scroll.scrollWidth <= scroll.clientWidth);
    return scroll;
  }
  function renderRoutines(panel) {
    panel.append(templateCard('routine', item => {
      const block = node('div');
      block.append(routineLegend(),
      routineGrid(item.template.days.map((day, i) => ({ ...day, routines: templateRows(item.template, i) })),
        (_, index, row) => row.gap ? editRoutine({ item, index, gap: row }) :
          editRoutine({ item, index: row.originDay, row: row.origin }),
        (_, index) => editRoutine({ item, index }),
        (_, index) => editPermissions({ item, index })));
      return block;
    }, item => {
      const entry = button('默认例程 · ' + item.template.default.name,
        () => editRoutine({ item, row: item.template.default, fallback: true }), 'tm-default-edit');
      entry.title = '编辑未安排具体例程时段的默认例程';
      return entry;
    }));
    const sources = node('div', undefined, 'tm-sources');
    const active = versionList('routine');
    const namesOnWeek = new Set(model.week.days.map(day =>
      (active.findLast(version => version.start <= day.date) || active[0])?.templateName || '当前例程模板'));
    if (namesOnWeek.size > 1) for (const name of namesOnWeek) sources.append(node('span', name, 'tm-chip'));
    const section = node('section', undefined, 'card tm-card');
    section.append(periodHeader('实际周例程', namesOnWeek.size === 1 ? [...namesOnWeek][0] : '混合模板'));
    const scheduled = active.filter(version => version.start > model.today && version.templateName);
    section.append(sources, routineLegend(), routineGrid(model.week.days,
      (day, index, row) => defaultTile(row) ? editRoutine({ day, index, gap: row }) : editRoutine({ day, index, row }),
      (day, index) => editRoutine({ day, index }),
      (day, index) => editPermissions({ day, index }), true));
    if (scheduled.length) section.append(node('p', scheduled.map(version => version.start + ' 起 · ' + version.templateName).join('；'), 'tm-muted'));
    panel.append(section);
  }
  function grants(key, selected, title) {
    const container = node('fieldset', undefined, 'tm-permissions');
    container.append(node('legend', title));
    for (const [value, label] of Object.entries(categories)) {
      const control = input(key, 'checkbox', selected.includes(value), { value });
      container.append(field(label, control));
    }
    return container;
  }
  function stripRow(row) {
    const { id, start, end, name, icon, color, open, adjustable, source, templateId } = row;
    return { id, start, end, name, icon, color, open, adjustable,
      ...(source ? { source } : {}), ...(templateId ? { templateId } : {}) };
  }
  function actualRoutineWrite(day, rows = day.routines, allow = day.allow, maxAdded = day.maxAdded) {
    if (!Array.isArray(allow) || !Number.isInteger(maxAdded)) throw new Error('本日授权未读到，请重新读取。');
    return { type: 'actual-routines', date: day.date, routines: rows.map(stripRow), allow, maxAdded };
  }
  function defaultTile(row) {
    return row.gap || row.templateId === 'daily' || row.id === 'daily' || row.id?.startsWith('parent-default-');
  }
  function editRoutine({ item, day, index, row, gap, fallback }) {
    const actual = Boolean(day);
    const cutoff = actual && day.date === model.today ? model.minute : 0;
    const defaults = actual ? day.defaultRoutine : item.template.default;
    if (!defaults && !row) return;
    const currentAllow = actual ? day.allow : item.template.days[index]?.allow;
    const originalGrant = row ? currentAllow?.find(allow => allow.start <= row.start && allow.end >= row.end)?.open || [] : [];
    const available = actual ? day.routines.filter(defaultTile) : fallback ? [] : templateRows(item.template, index).filter(defaultTile);
    const free = gap || available.find(candidate => candidate.end > cutoff);
    if (!row && !fallback && !free) {
      status.textContent = '没有可新增例程的空闲时段。';
      return;
    }
    const original = row || defaults;
    const form = node('div');
    form.append(group(field('名称', input('name', 'text', original.name, { required: true, maxLength: 60 })),
      field('图标', input('icon', 'text', original.icon, { required: true, maxLength: 24 })),
      field('颜色', input('color', 'color', original.color))));
    if (!fallback) {
      const start = Math.max(cutoff, row?.start ?? free.start);
      form.append(group(field('开始时间', input('start', 'text', clock(start), { required: true })),
        field('结束时间', input('end', 'text', clock(row?.end ?? Math.min(start + 60, free.end)), { required: true }))));
      if (actual && row?.start < cutoff) form.append(node('p', '当前时段已开始。只编辑从 ' + clock(cutoff) + ' 起的剩余部分。', 'tm-muted'));
    }
    const adjustable = input('adjustable', 'checkbox', original.adjustable);
    const flex = grants('adjustableOpen', originalGrant, '允许孩子调整的归类');
    const openFields = grants('open', original.open || [], '时段开放归类（始终开放学习）');
    let copiedGrant = original.adjustable || originalGrant.length > 0;
    flex.disabled = !adjustable.checked;
    flex.hidden = !adjustable.checked;
    adjustable.addEventListener('change', () => {
      flex.disabled = !adjustable.checked;
      flex.hidden = !adjustable.checked;
      if (adjustable.checked && !copiedGrant) {
        const initial = new Set([...openFields.querySelectorAll('input:checked')].map(control => control.value));
        flex.querySelectorAll('input').forEach(control => { control.checked = initial.has(control.value); });
        copiedGrant = true;
      }
    });
    form.append(openFields,
      field('允许孩子自主调整', adjustable));
    form.append(flex);
    let editedGrant = false;
    flex.addEventListener('change', () => { editedGrant = true; });
    adjustable.addEventListener('change', () => { editedGrant = true; });
    function applyGrant(data, start, end, allow) {
      const open = data.getAll('adjustableOpen');
      if (!editedGrant || !Array.isArray(allow)) return allow;
      if (end <= start) throw new Error('跨日授权请在两天分别设置。');
      return replace(allow, start, end, data.has('adjustable') ? [{ start, end, open }] : []);
    }
    function write(data, action = 'edit') {
      const visual = { name: data.get('name').trim(), icon: data.get('icon').trim(), color: data.get('color'),
        open: data.getAll('open'), adjustable: data.has('adjustable') };
      if (item) {
        const template = copy(item.template);
        if (fallback) {
          template.days.forEach((rule, i) => {
            for (const slot of templateRows(item.template,i).filter(defaultTile)) {
              rule.allow = applyGrant(data, slot.start, slot.end, rule.allow);
            }
          });
          template.default = visual;
        }
        else {
          const rows = template.days[index].routines;
          const at = row ? rows.findIndex(value => value.id === row.id) : -1;
          if (action === 'delete') {
            if (at < 0) throw new Error('跨日例程请在开始日删除。');
            rows.splice(at, 1);
          } else {
            const start = parseTime(data.get('start'));
            const end = parseTime(data.get('end'));
            const value = { ...visual, id: row?.id || crypto.randomUUID(), start, end };
            if (row && at < 0) throw new Error('跨日例程请在开始日编辑。');
            if (at < 0) rows.push(value);
            else rows[at] = value;
            template.days[index].allow = applyGrant(data, start, end, template.days[index].allow);
          }
        }
        return [templateWrite('routine', item, template)];
      }
      const oldStart = row ? Math.max(row.start, cutoff) : null;
      const oldEnd = row?.end;
      const start = action === 'edit' ? parseTime(data.get('start')) : oldStart;
      const end = action === 'edit' ? parseTime(data.get('end')) : oldEnd;
      if (start < cutoff || start >= end) throw new Error('请选择当天尚未发生的有效时间。');
      if (!defaults) throw new Error('缺少该日默认例程，请重新读取。');
      if (action === 'restore') {
        if (!Array.isArray(day.templateRoutines)) throw new Error('缺少该日模板，无法恢复。');
        return [actualRoutineWrite(day, replace(day.routines, start, end, clip(day.templateRoutines, start, end)))];
      }
      const empty = { ...defaults, id: 'parent-default-' + oldStart, start: oldStart, end: oldEnd, source: 'parent' };
      const base = row ? replace(day.routines, oldStart, oldEnd, [empty]) : day.routines;
      if (action === 'delete') return [actualRoutineWrite(day, base)];
      if (clip(base, start, end).some(existing => !defaultTile(existing))) {
        throw new Error('该时段与已有例程重叠，请调整起止时间。');
      }
      const next = [{ ...visual, id: row?.id || crypto.randomUUID(), source: 'parent', start, end }];
      return [actualRoutineWrite(day, replace(base, start, end, next), applyGrant(data, start, end, day.allow))];
    }
    const title = fallback ? '编辑默认例程' : row ? '编辑例程 · ' + row.name : '添加例程';
    function changeAction(label, action) {
      return button(label, () => {
        const data = new FormData(editor.querySelector('form'));
        openEditor(label, node('p', row.name + ' · ' + clock(row.start) + '–' + clock(row.end)), () => write(data, action));
      }, 'tm-danger');
    }
    const controls = row && !fallback ? [changeAction('删除例程', 'delete')] : [];
    if (actual && row?.source === 'parent') controls.push(changeAction('恢复该段模板', 'restore'));
    openEditor(title, form, write, controls);
  }
  function editPermissions({ item, day, index }) {
    const actual = Boolean(day);
    const rule = actual ? day : item.template.days[index];
    if (!Array.isArray(rule.allow) || !Number.isInteger(rule.maxAdded)) return;
    const cutoff = actual && day.date === model.today ? model.minute : 0;
    const form = node('div');
    const limit = input('maxAdded', 'number', rule.maxAdded, { min: 0, max: 1440, required: true });
    form.append(field('当日自主调整总量上限（分钟）', limit));
    const rows = node('div');
    let serial = 0;
    function permission(row) {
      const key = 'allow-' + serial++;
      const block = node('fieldset', undefined, 'tm-rule');
      const locked = row.end <= cutoff;
      const remove = button('删除授权时段', () => {
        block.remove();
        form.dispatchEvent(new Event('input', { bubbles: true }));
      });
      remove.disabled = locked;
      const start = input(key + '-start', 'text', clock(row.start), { required: true, readOnly: locked || row.start < cutoff });
      const end = input(key + '-end', 'text', clock(row.end), { required: true, readOnly: locked });
      const choices = grants(key + '-open', row.open, '可新增的归类');
      if (locked || row.start < cutoff) {
        choices.disabled = true;
        remove.disabled = true;
        end.readOnly = true;
      }
      block.dataset.key = key;
      block.dataset.original = JSON.stringify(row);
      block.append(group(field('授权开始', start), field('授权结束', end)), choices, remove);
      rows.append(block);
    }
    for (const row of rule.allow) permission(row);
    form.append(rows, button('新增授权时段', () => {
      permission({ start: cutoff, end: Math.min(cutoff + 30, 1440), open: [] });
      form.dispatchEvent(new Event('input', { bubbles: true }));
    }));
    openEditor('自主调整授权 · ' + weekdays[index], form, data => {
      const allow = [...rows.children].map(block => {
        const row = JSON.parse(block.dataset.original);
        if (row.start < cutoff) return row;
        const key = block.dataset.key;
        return { start: parseTime(data.get(key + '-start')), end: parseTime(data.get(key + '-end')), open: data.getAll(key + '-open') };
      });
      const maxAdded = Number(data.get('maxAdded'));
      if (actual) return [actualRoutineWrite(day, day.routines, allow, maxAdded)];
      const template = copy(item.template);
      Object.assign(template.days[index], { allow, maxAdded });
      return [templateWrite('routine', item, template)];
    });
  }
  function budgetInputs(band) {
    const fields = Object.fromEntries(Object.keys(budgetFields).map(key => [key, amount(key, band[key])]));
    const manual = new Set();
    for (const key of ['min', 'max']) fields[key].addEventListener('input', () => manual.add(key));
    fields.standard.addEventListener('input', () => {
      if (!fields.standard.validity.valid) return;
      const value = fields.standard.value === '' ? null : fields.standard.valueAsNumber;
      const range = ParentBudgetLinkage.rangeForStandard(band, value);
      for (const key of ['min', 'max']) if (!manual.has(key)) fields[key].value = range[key] ?? '';
    });
    const controls = Object.entries(budgetFields).map(([key, label]) => field(label + '（分钟）', fields[key]));
    return group(...controls, field('允许孩子调整', input('adjustable', 'checkbox', band.adjustable)),
      node('small', '修改标准预算时，上下限按原比例调整。手动填写的边界会保留。'));
  }
  function readBand(data) {
    return { ...Object.fromEntries(Object.keys(budgetFields).map(key => [key, readAmount(data, key)])),
      adjustable: data.has('adjustable') };
  }
  function budgetDifference(label, before, after) {
    const changes = Object.entries(budgetFields).filter(([key]) => before[key] !== after[key])
      .map(([key, title]) => title + ' ' + minutes(before[key]) + ' → ' + minutes(after[key]));
    if (before.adjustable !== after.adjustable) changes.push(after.adjustable ? '允许孩子调整' : '不允许孩子调整');
    return [label, ...changes].join(' · ');
  }

  function dirtyBudget() {
    return page.querySelector('#time-panel-budget:not([hidden]) .tm-budget-workbench[data-dirty="true"]');
  }
  function leaveBudgetDraft() {
    return !dirtyBudget() || window.confirm('当前预算尚未保存，放弃修改并切换？');
  }
  function canEditBudget(owner) {
    const draft = dirtyBudget();
    if (!draft || draft === owner) return true;
    const details = draft.closest('details');
    if (details) details.open = true;
    draft.querySelector('.tm-link-status').textContent = '请先保存或取消这份预算草稿，再编辑其他计划。';
    draft.scrollIntoView({ block: 'nearest' });
    return false;
  }

  const budgetLimit = value => Number.isInteger(value) ? String(value) : minutes(value);
  function budgetWorkbench(item, metrics) {
    const root = node('div', undefined, 'tm-budget-workbench');
    root.dataset.budgetScope = item ? 'template' : 'actual';
    const original = item ? item.template : model.week;
    const days = original.days;
    const bands = days.map(day => item ? day.rest : day.budgets.rest);
    const initial = bands.map((band, i) => {
      const usage = item ? null : model.occupancy?.days?.[days[i].date];
      return {
        value: band.standard, min: band.min, max: band.max, editable: !!item || editable(days[i].date),
        used: item || days[i].date > model.today ? 0 : usage?.status === 'confirmed' ? usage.restSeconds / 60 : null,
        pinned: false,
      };
    });
    const dayLabel = i => (item ? '' : shortDate(days[i].date) + ' ') + weekdays[i];
    const form = node('form', undefined, 'tm-metric tm-week-budget');
    const control = amount('weekRest', original.weekRest, 10080);
    const submit = node('button', '预览保存', 'btn-save');
    const cancel = button('取消', reset);
    form.append(field('整周休息预算（分钟）', control), submit, cancel);
    const total = metric('每日标准合计', '');
    metrics.prepend(form, total);
    const toolbar = node('div', undefined, 'tm-link-tools');
    const link = input('link', 'checkbox', true);
    link.className = 'tm-link-toggle';
    const toggle = node('label');
    toggle.append(link, '预算联动');
    const message = node('span', undefined, 'tm-link-status');
    message.setAttribute('role', 'status');
    toolbar.append(toggle, node('span', '图钉固定 · 跳过联动，仍可手动调整'), message);
    const details = node('details', undefined, 'tm-budget-review');
    const title = node('summary');
    const list = node('ul');
    details.append(title, list);
    let rows = initial, cap = original.weekRest, weekBase, reason = '';
    const cells = days.map((_, i) => budgetCell(i));
    const grid = budgetTable('rest', item, cells);
    root.append(metrics, toolbar, grid, details);

    // 同一次输入始终从修改前的快照缩放，避免键入中间值反复碰到上下限。
    control.addEventListener('input', () => {
      if (!canEditBudget(root)) { control.value = cap ?? ''; return; }
      if (!control.validity.valid) { message.textContent = '周预算请输入 0–10080 分钟。'; return; }
      weekBase ??= { rows, cap };
      cap = readAmount(new FormData(form), 'weekRest');
      const result = ParentBudgetLinkage.scale(weekBase.rows, weekBase.cap, cap, link.checked);
      rows = result.rows;
      paint(-1, result.participants, result.reason);
    });
    link.addEventListener('change', () => {
      weekBase = null;
      paint(-1, [], link.checked ? '已开启联动' : '后续操作只改选中的预算');
    });
    form.addEventListener('submit', event => {
      event.preventDefault();
      const ops = operations(rows);
      if (!ops.length) return;
      const summary = node('div');
      summary.append(node('p', '整周休息预算 · ' + minutes(original.weekRest) + ' → ' + minutes(cap)));
      if (reason) summary.append(node('p', reason, 'tm-muted'));
      openEditor(item ? '预览模板预算变更 · ' + item.name : '预览实际周预算变更 · ' + week,
        summary, () => ops, [], { autoPreview: true, budgetOwner: root });
    });

    function reset() {
      rows = initial;
      cap = original.weekRest;
      weekBase = null;
      control.value = cap ?? '';
      paint();
    }
    function operations(proposed, editIndex, editBand) {
      const ops = [];
      const template = item && copy(original);
      if (cap !== original.weekRest) {
        if (template) template.weekRest = cap;
        else ops.push({ type: 'actual-week', weekStart: week, weekRest: cap });
      }
      let changed = cap !== original.weekRest;
      proposed.forEach((row, i) => {
        if (!row.editable) return;
        const next = i === editIndex ? { ...editBand, standard: row.value } : { standard: row.value };
        for (const key of ['min', 'max']) if (row[key] !== bands[i][key]) next[key] = row[key];
        if (!Object.keys(next).some(k => next[k] !== bands[i][k])) return;
        changed = true;
        if (template) Object.assign(template.days[i].rest, next);
        else ops.push({ type: 'actual-budget', date: days[i].date, category: 'rest', patch: next });
      });
      return template && changed ? [templateWrite('budget', item, template)] : ops;
    }
    function editDay(i) {
      if (!control.reportValidity()) return;
      const body = budgetInputs({ ...bands[i], standard: rows[i].value, min: rows[i].min, max: rows[i].max });
      const note = node('small');
      const linked = link.checked && !rows[i].pinned && i < 6;
      const hint = (linked ? '联动后续未固定日期' : '只调整当天') +
        (root.dataset.dirty === 'true' ? ' · 包含本表未保存的调整' : '');
      note.textContent = hint;
      body.append(note);
      openEditor((item ? '编辑预算模板' : '编辑实际预算') + ' · ' + (item ? '' : days[i].date + ' ') +
        weekdays[i] + ' · 休息', body, data => {
          const next = readBand(data);
          const source = rows.slice();
          source[i] = { ...rows[i], min: next.min, max: next.max };
          const high = next.max ?? Infinity, value = next.standard ?? Infinity;
          // 直接填写的无效范围交由 Guardian 校验，不能替家长改成另一个有效数。
          const valid = (next.min ?? Infinity) <= value && value <= high;
          const result = valid ? ParentBudgetLinkage.adjust(source, i, next.standard, linked) :
            { rows: source, reason: '' };
          if (!valid) source[i].value = next.standard;
          note.textContent = [hint, result.reason].filter(Boolean).join(' · ');
          if (result.rows[i].value !== next.standard) {
            throw new Error((result.reason || '可调时间不足') + '。请修改数值或关闭联动后重试。');
          }
          const ops = operations(result.rows, i, next);
          if (!ops.length) throw new Error('当前预算没有变化。');
          return ops;
        }, [], { actualDailyBudget: true, budgetOwner: root });
    }
    function adjust(i, value, base) {
      if (!canEditBudget(root) || !control.reportValidity()) { cells[i].show(rows[i]); return; }
      weekBase = null;
      const result = ParentBudgetLinkage.adjustStandard(base, i, value, link.checked);
      rows = result.rows;
      paint(i, result.participants, result.reason);
    }
    function budgetCell(i) {
      const element = node('div', undefined, 'tm-budget-cell');
      element.dataset.day = i;
      const row = initial[i];
      const range = node('span', budgetLimit(row.min) + ' – ' + budgetLimit(row.max));
      if (!row.editable) {
        element.append(node('strong', minutes(row.value)), node('small', '历史只读'));
        return { element, range, show() {} };
      }
      const bounds = node('div', undefined, 'tm-bounds');
      const pin = button('', () => {
        weekBase = null;
        rows = rows.map((r, j) => j === i ? { ...r, pinned: !r.pinned } : r);
        paint(-1, [], dayLabel(i) + (rows[i].pinned ? '已固定，跳过自动联动' : '已取消固定'));
      }, 'tm-pin');
      pin.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M7 3h10l-2 3v5l4 4H5l4-4V6zM12 15v7"/></svg>';
      const upper = node('span');
      bounds.append(pin, upper);
      const bar = node('div', undefined, 'tm-meter');
      const number = node('strong');
      const slider = input('standard', 'range', row.value, { min: 0, max: row.max ?? 1440, step: 'any' });
      slider.setAttribute('aria-label', dayLabel(i) + '休息预算（分钟）');
      let base;
      slider.addEventListener('pointerdown', () => { base = rows; });
      slider.addEventListener('input', () => adjust(i, Math.round(slider.valueAsNumber), base || rows));
      for (const event of ['change', 'pointercancel', 'pointerup', 'blur']) slider.addEventListener(event, () => {
        base = null;
        show(rows[i]);
      });
      slider.addEventListener('keydown', event => {
        if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        adjust(i, rows[i].value + (['ArrowLeft','ArrowDown'].includes(event.key) ? -1 : 1), rows);
      });
      bar.append(number, slider);
      const stepper = node('div', undefined, 'tm-stepper');
      const delta = node('span');
      const step = sign => {
        const btn = button(sign > 0 ? '+' : '−', () => adjust(i, rows[i].value + sign * 5, rows),
          sign > 0 ? 'tm-plus' : 'tm-minus');
        btn.setAttribute('aria-label', dayLabel(i) + (sign > 0 ? '增加' : '减少') + '5分钟');
        return btn;
      };
      const minus = step(-1), plus = step(1);
      stepper.append(minus, delta, plus);
      element.append(bounds, bar, stepper, node('span', undefined, 'tm-wire'), button('编辑', () => editDay(i)));
      function show(next) {
        pin.setAttribute('aria-pressed', String(next.pinned));
        pin.title = (next.pinned ? '取消固定' : '固定') + dayLabel(i) + '的预算';
        pin.setAttribute('aria-label', pin.title);
        const value = next.value;
        const finite = value !== null;
        range.textContent = budgetLimit(next.min) + ' – ' + budgetLimit(next.max);
        upper.textContent = '上限 ' + budgetLimit(next.max);
        slider.disabled = !finite;
        if (!base) slider.max = next.max || 1440;
        if (finite) slider.value = value;
        slider.setAttribute('aria-valuetext', minutes(value));
        minus.disabled = !finite || value <= (next.used ?? 0);
        plus.disabled = !finite || value >= 1440;
        number.textContent = Number.isInteger(value) ? value : minutes(value);
        const diff = Math.round((value - row.value) * 60);
        delta.textContent = !diff ? '±0' : (diff > 0 ? '+' : '−') +
          (diff % 60 ? seconds(Math.abs(diff)) : Math.abs(diff) / 60);
        bar.style.setProperty('--level', (finite ? 100 * value / Number(slider.max) : 0) + '%');
      }
      return { element, range, show };
    }

    function paint(active = -1, participants = [], warning = '') {
      reason = warning;
      const changed = rows.flatMap((r, i) => r.value !== initial[i].value ||
        r.min !== initial[i].min || r.max !== initial[i].max ? [i] : []);
      const dirty = changed.length > 0 || cap !== original.weekRest;
      root.dataset.dirty = String(dirty);
      submit.hidden = cancel.hidden = details.hidden = !dirty;
      const nodes = participants.length && active >= 0 ? [active, ...participants] : participants;
      const first = Math.min(...nodes), last = Math.max(...nodes);
      cells.forEach(({ element, show }, i) => {
        show(rows[i]);
        element.classList.toggle('tm-selected', active === i);
        element.classList.toggle('tm-connected', nodes.includes(i));
        element.classList.toggle('tm-wire-left', i > first && i <= last);
        element.classList.toggle('tm-wire-right', i >= first && i < last);
      });
      const sum = rows.some(row => row.value === null) ? null : rows.reduce((s,r) => s + r.value, 0);
      total.querySelector('strong').textContent = minutes(sum);
      const text = participants.length ? (active < 0 ? '整周' : weekdays[active]) + ' 联动 ' +
        participants.map(i => weekdays[i]).join('、') : '';
      message.textContent = [text, warning].filter(Boolean).join(' · ') ||
        (link.checked ? '拖动横条或点 ±5 分钟，日预算只向后联动' : '只调整选中的预算');
      list.replaceChildren();
      const compare = (label, old, value) => list.append(node('li', label + ' · ' + minutes(old) + ' → ' + minutes(value)));
      if (cap !== original.weekRest) compare('整周', original.weekRest, cap);
      for (const i of changed) list.append(node('li', budgetDifference(dayLabel(i), bands[i], {
        ...bands[i], min: rows[i].min, standard: rows[i].value, max: rows[i].max,
      })));
      title.textContent = ['查看调整明细', cap !== original.weekRest && '周预算',
        changed.length && '日预算 ' + changed.length + ' 天', item ? '仅保存模板' : '余额在预览后更新']
        .filter(Boolean).join(' · ');
    }
    reset();
    return root;
  }
  function editCompositeDay(index) {
    const day = model.week.days[index];
    openEditor('编辑实际预算 · ' + day.date + ' ' + weekdays[index] + ' · 复合',
      budgetInputs(day.budgets.composite), data => [
        { type: 'actual-budget', date: day.date, category: 'composite', patch: readBand(data) },
      ], [], { actualDailyBudget: true });
  }
  function budgetTable(category, item, cells) {
    const actual = !item;
    const evidence = model.occupancy;
    const planDays = actual ? model.week.days : item.template.days;
    const headers = ['每天', ...planDays.map((day, index) => {
      const label = node('span', weekdays[index]);
      if (actual) {
        label.append(node('small', shortDate(day.date), 'tm-date'));
        if (day.date === model.today) label.append(node('small', '今天', 'tm-today'));
      }
      return label;
    })];
    const bands = planDays.map(day => actual ? day.budgets[category] : day[category]);
    const rows = cells ? [
      ['标准预算（分钟）', ...cells.map(cell => cell.element)],
      ['预算调整范围', ...cells.map(cell => cell.range)],
    ] : Object.entries(budgetFields).map(([key, label]) => [label, ...bands.map(band => minutes(band[key]))]);
    rows.push(['孩子自主调整', ...bands.map(band => band.adjustable ? '允许' : '不允许')]);
    if (actual) {
      const items = planDays.map(day => evidence?.days?.[day.date]);
      const count = (view, key) => view?.status === 'future' ? '未开始' : seconds(view?.[key]);
      if (category === 'rest') rows.push(
        ['实际休息', ...items.map(view => count(view, 'actualRestSeconds'))],
        ['复合借用', ...items.map(view => count(view, 'borrowedSeconds'))],
        ['休息预算已用', ...items.map((view, i) => view?.status === 'future' ? '未开始' :
          budgetDisplay(view?.restSeconds, evidence?.displayBounds?.days?.[planDays[i].date]?.usedSecondsLowerBound, '至少'))],
        ['当日预算剩余', ...items.map((view, i) => bands[i].standard === null ? '不限' : view?.status === 'future' ? '未开始' :
          budgetDisplay(view?.dailyRemainingSeconds, evidence?.displayBounds?.days?.[planDays[i].date]?.remainingSecondsUpperBound, '最多'))]);
      else rows.push(['复合已用', ...items.map(view => count(view, 'actualCompositeSeconds'))]);
    }
    if (category === 'composite') rows.push(['操作', ...planDays.map((day, i) => editable(day.date)
      ? button('编辑', () => editCompositeDay(i)) : '历史只读')]);
    return table(headers, rows, 'tm-budget-table' + (cells ? ' tm-link-table' : ''));
  }
  function metric(label, value) {
    const result = node('div', undefined, 'tm-metric');
    result.append(node('small', label), node('strong', value));
    return result;
  }
  function renderBudgets(panel) {
    panel.append(node('h3', '预算管理-休息时间'), node('p', '设置休息的日预算和周预算。特别说明，当复合时间不够时会自动借用休息时间的预算。', 'tm-muted tm-budget-intro'));
    panel.append(templateCard('budget', item => budgetWorkbench(item, node('div', undefined, 'tm-metrics'))));
    const section = node('section', undefined, 'card tm-card');
    const evidence = model.occupancy;
    const weekSource = versionList('budget').findLast(version => version.start <= week);
    section.append(periodHeader('实际周预算', weekSource?.templateName || '当前预算'));
    const stats = node('div', undefined, 'tm-metrics');
    const bounds = evidence?.displayBounds;
    const weekUsed = budgetDisplay(evidence?.weekUsedSeconds, bounds?.weekUsedSecondsLowerBound, '至少');
    stats.append(metric(weekUsed.startsWith('至少') ? '周占用' : '已确认周占用', weekUsed),
      metric('周余额', model.week.weekRest === null ? '不限' :
        budgetDisplay(evidence?.weekRemainingSeconds, bounds?.weekRemainingSecondsUpperBound, '最多')));
    if (week === model.weekStart) {
      const today = model.week.days.find(day => day.date === model.today);
      const unlimited = evidence?.days?.[model.today]?.status === 'confirmed' &&
        today?.budgets?.rest?.standard === null && model.week.weekRest === null;
      const todayAvailable = budgetDisplay(evidence?.todayAvailableSeconds, bounds?.todayAvailableSecondsUpperBound, '最多');
      stats.append(metric(todayAvailable.startsWith('最多') ? '今日休息余额上限' : '今天还能用',
        unlimited ? '不限' : todayAvailable));
    }
    if (week < model.weekStart) {
      stats.prepend(metric('整周休息预算', minutes(model.week.weekRest)));
      section.append(stats, budgetTable('rest'));
    } else {
      section.append(budgetWorkbench(null, stats));
    }
    panel.append(section);
    const composite = node('details');
    composite.append(node('summary', '复合时间预算'), node('p', '按实际周设置复合预算。', 'tm-muted'), budgetTable('composite'));
    const compositeCard = node('section', undefined, 'card tm-card');
    compositeCard.append(composite);
    panel.append(compositeCard);
    const online = node('details');
    const onlineHeading = node('summary');
    onlineHeading.append(node('strong', '在线总额'), node('span', undefined, 'tm-expand-options'));
    online.append(onlineHeading, onlineEditor());
    const onlineCard = node('section', undefined, 'card tm-card');
    onlineCard.append(online);
    panel.append(onlineCard);
  }

  function configReady() {
    return live(scope) && Number.isInteger(remoteConfigVersion) && remoteConfig && typeof remoteConfig === 'object';
  }
  async function saveConfigPatch(patch, source, verify, result, submit) {
    if (!configReady() || submit.disabled) return;
    const captured = scope;
    submit.disabled = true;
    result.textContent = '正在保存…';
    try {
      const saved = await saveProfileConfig(patch, source);
      if (!live(captured)) return;
      const read = await api('/profiles/' + encodeURIComponent(captured.id) + '/config');
      if (!live(captured)) return;
      if (Number(read.version) !== Number(saved.version) || remoteConfigVersion !== Number(read.version) || !verify(read.data)) {
        throw new Error('保存响应与当前版本不同，请重新读取。');
      }
      applyProfileConfigResponse(read);
      result.textContent = '配置已保存并读回核对。';
      return true;
    } catch (error) {
      if (live(captured)) result.textContent = error.message;
    } finally { submit.disabled = false; }
  }
  function onlineEditor() {
    const form = node('form');
    if (!configReady()) { form.append(node('p', '档案配置尚未加载。')); return form; }
    const captured = scope;
    let baseVersion = remoteConfigVersion;
    let base = buildEffectiveTimeQuotaView(remoteConfig).daily;
    const submit = node('button', '保存在线总额', 'btn-save');
    const result = node('p');
    result.setAttribute('role', 'status');
    form.append(node('p', '留空表示不限。设置在原访问配置中保存。', 'tm-muted'),
      group(...QUOTA_DAYS.map((day, i) => field(weekdays[i] + '（分钟）', amount(day, base[day].onlineMinutes)))),
      submit, result);
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (!live(captured) || remoteConfigVersion !== baseVersion) {
        result.textContent = '配置版本已变化，请重新读取后编辑。';
        return;
      }
      const data = new FormData(form);
      const daily = Object.fromEntries(QUOTA_DAYS.flatMap(day => {
        const value = readAmount(data, day);
        return value === base[day].onlineMinutes ? [] : [[day, { ...base[day], ...remoteConfig.timeQuota?.daily?.[day], onlineMinutes: value }]];
      }));
      if (!Object.keys(daily).length) { result.textContent = '在线总额未变化。'; return; }
      void saveConfigPatch({ timeQuota: { daily } }, 'time_quota_save',
        config => Object.entries(daily).every(([day, value]) => config.timeQuota?.daily?.[day]?.onlineMinutes === value.onlineMinutes),
        result, submit).then(saved => {
        if (saved && live(captured)) {
          baseVersion = remoteConfigVersion;
          base = buildEffectiveTimeQuotaView(remoteConfig).daily;
        }
      });
    });
    return form;
  }
  function renderSettings() {
    const panel = get('time-panel-settings');
    settingsHome();
    panel.replaceChildren();
    if (!configReady()) { panel.append(node('p', '当前档案配置尚未读到。')); return; }
    const captured = scope;
    let baseVersion = remoteConfigVersion;
    const autonomy = autonomyConfigView(remoteConfig);
    const forced = forcedUsePolicyView(remoteConfig);
    const first = input('entry', 'checkbox', autonomy.restrictedEntryConfirmationRequired);
    first.setAttribute('role', 'switch');
    const result = node('p');
    result.setAttribute('role', 'status');
    const write = button('保存进入提醒', () => {
      if (!live(captured) || remoteConfigVersion !== baseVersion) {
        result.textContent = '配置版本已变化，请重新读取后编辑。';
        return;
      }
      const value = first.checked;
      if (value === autonomyConfigView(remoteConfig).restrictedEntryConfirmationRequired) { result.textContent = '进入提醒未变化。'; return; }
      void saveConfigPatch({ autonomyConfig: { restrictedEntryConfirmationRequired: value } }, 'autonomy_config_save',
        config => config.autonomyConfig?.restrictedEntryConfirmationRequired === value, result, write).then(saved => {
        if (saved && live(captured)) baseVersion = remoteConfigVersion;
      });
    }, 'btn-save');
    const reminder = node('div');
    reminder.append(group(field('正常进入休息前确认', first), write), result, settingsSections[0].element);
    const downtime = settingsSections[1].element;
    const info = node('dl', undefined, 'tm-forced');
    const restDay = forced.quotaOverrunMinutes.dailyRest;
    const restWeek = forced.quotaOverrunMinutes.weeklyRest;
    for (const [label, value] of [['统一强行使用', forced.enabled ? '已开启' : '未开启'],
      ['限制时段确认', autonomy.timeWindowAdvisoryEnabled ? '已启用' : '未启用'],
      ['超预算确认', remoteConfig.autonomyConfig?.quotaOverrunConfirmationRequired !== false ? '已启用' : '未启用'],
      ['每日最大休息超额', forced.enabled ? minutes(restDay) : '不适用'],
      ['每周最大休息超额', forced.enabled ? minutes(restWeek) : '不适用'],
      ['再次确认间隔', forced.enabled ? minutes(forced.reminderIntervalMinutes) : '不适用']]) {
      const item = node('div');
      item.append(node('dt', label), node('dd', value));
      info.append(item);
    }
    panel.append(card('提醒管理', reminder), card('停用时间管理', downtime), card('强行使用管理 · 只读', info));
    renderDailyReminder();
    renderDowntimePage();
  }
  chooseTab(0);
  if (page.classList.contains('active')) void window.renderTimeManagement();
})();
