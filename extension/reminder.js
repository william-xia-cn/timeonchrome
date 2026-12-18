// reminder.js - 提醒页面逻辑（替代 blocked.js）

(function() {
  const DIAG_PREFIX = '[TOC_REMINDER_SLIDER_DIAG]';
  const DIAG_VERSION = 'slider-diag-v1';
  function diag(event, payload) {
    try {
      console.log(`${DIAG_PREFIX} ${event}`, payload || {});
    } catch {}
  }

  const BORROW_CONFIRM_TEXT = '确认借用明天时间？\n\n本次将立即增加今日可用休息时间 30 分钟，\n明天会扣减同等时长。\n明天不能连续再次借用。是否继续？';
  const BORROW_BUTTON_TEXT = '向明天借时间';
  const BORROW_ERROR_MESSAGES = {
    already_borrowed: '已有未还借用，无法再借',
    no_cross_week: '周日不能借用（防止跨周）',
    weekly_quota_exceeded: '本周配额已用完，无法借用',
  };

  // 解析 URL 参数
  const params = new URLSearchParams(location.search);
  const reason = params.get('reason') || 'unsafe';
  const originMode = params.get('originMode') || '';
  const sourceTabId = Number.parseInt(params.get('sourceTabId') || '', 10);
  const targetUrlParam = params.get('targetUrl') || '';
  let domain = params.get('domain') || '';
  const msg = params.get('msg') || '';
  diag('load', {
    version: DIAG_VERSION,
    reason,
    domain,
    hasTargetUrl: /^https?:\/\//i.test(targetUrlParam),
    readyState: document.readyState,
  });

  // 如果 domain 为空，尝试从 referrer 获取
  if (!domain && document.referrer) {
    try {
      const refUrl = new URL(document.referrer);
      domain = refUrl.hostname.replace(/^www\./, '');
    } catch (e) {}
  }

  // DOM 元素
  const mainIcon = document.getElementById('mainIcon');
  const mainTitle = document.getElementById('mainTitle');
  const subtitle = document.getElementById('subtitle');
  const domainEl = document.getElementById('domainEl');
  const actionsContainer = document.getElementById('actions');
  const fallbackBackBtn = document.getElementById('fallback-back-btn');
  const statusEl = document.getElementById('statusFeedback');
  const starsContainer = document.getElementById('stars');
  const slideConfirmWrap = document.getElementById('slideConfirmWrap');
  const slideTrack = document.getElementById('slideTrack');
  const slideThumb = document.getElementById('slideThumb');
  const slideHint = document.getElementById('slideHint');
  const restQuotaLine = document.getElementById('restQuotaLine');

  // Dual-path borrow elements (Case #6 restLocked variant)
  const dualPathBorrowSection = document.getElementById('dualPathBorrowSection');
  const dualPathBorrowBody = document.getElementById('dualPathBorrowBody');
  const slideConfirmWrapBorrow = document.getElementById('slideConfirmWrapBorrow');
  const slideTrackBorrow = document.getElementById('slideTrackBorrow');
  const slideThumbBorrow = document.getElementById('slideThumbBorrow');
  const slideHintBorrow = document.getElementById('slideHintBorrow');

  const CONFIRM_STANDARD_REASONS = new Set(['to_composite_confirm', 'to_rest_confirm']);
  const CONFIRM_INFO_REASONS = new Set(['to_composite_confirm', 'to_rest_confirm', 'to_rest_slide_confirm', 'study_mode']);
  let slideBound = false;
  let restEntryDisabled = false;

  function getInteractionStyle(el) {
    if (!el) return null;
    const s = window.getComputedStyle(el);
    return {
      display: s.display,
      visibility: s.visibility,
      pointerEvents: s.pointerEvents,
      zIndex: s.zIndex,
      position: s.position,
    };
  }

  function getElementRect(el) {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      right: r.right,
      bottom: r.bottom,
    };
  }

  function formatDurationCN(totalSeconds) {
    const seconds = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    if (seconds < 60) return `${seconds}秒`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}分`;
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    return m > 0 ? `${h}小时${m}分` : `${h}小时`;
  }

  function closeCurrentReminderTab() {
    // extension page opened by redirect is usually script-open-closeable,
    // but keep robust fallback path for strict browser behaviors.
    window.close();
    setTimeout(function() {
      chrome.tabs.getCurrent(function(tab) {
        if (tab && tab.id) {
          chrome.tabs.remove(tab.id).catch(() => {});
          return;
        }
        if (history.length > 1) {
          history.back();
          return;
        }
        location.replace('about:blank');
      });
    }, 80);
  }

  function getReturnTargetUrl() {
    if (/^https?:\/\//i.test(targetUrlParam)) return targetUrlParam;
    if (domain && domain !== 'all') return 'https://' + domain;
    return null;
  }

  async function closeBlockedTab() {
    try {
      const tab = await chrome.tabs.getCurrent();
      if (!Number.isInteger(tab?.id)) throw new Error('current_tab_unavailable');
      await chrome.tabs.remove(tab.id);
    } catch {
      showStatus('无法关闭此标签页，请手动关闭。', 'error');
    }
  }

  function retryForcedUse() {
    const url = getForcedUseRetryUrl();
    if (url) location.replace(url);
  }

  function getForcedUseRetryUrl() {
    try {
      const url = new URL(targetUrlParam);
      return /^https?:$/.test(url.protocol) && url.hostname.replace(/\.+$/g, '') === domain
        && !url.username && !url.password
        ? url.href : null;
    } catch (_) {
      return null;
    }
  }

  function quotaFailureMessage(result, targetMode) {
    const reasonCode = result?.reason || result?.reminder?.reason || result?.modeDecision?.reason || result?.error || '';
    const reminderReason = result?.reminder?.reason || result?.modeDecision?.reminder?.reason || '';
    const code = `${reasonCode} ${reminderReason}`.toLowerCase();
    if (code.includes('schedule') && targetMode === 'study') return '当前时间段未允许学习模式的使用，不能切换到学习模式。';
    if (code.includes('schedule') && targetMode === 'composite') return '当前时间段未允许复合模式的使用，不能进入复合模式。';
    if (code.includes('schedule') && targetMode === 'rest') return '当前时间段未允许休息模式的使用，不能进入休息模式。';
    if (code.includes('weekly_rest')) return '本周的休息时间已用完，当前不能继续访问。';
    if (code.includes('rest')) return '今天的休息时间已用完，当前不能继续访问。';
    if (code.includes('study')) return '今天的学习时间已用完，当前不能切换到学习模式。';
    if (code.includes('composite') || code.includes('undetermined')) return '今天的待归类时间已用完，当前不能进入待归类时间。';
    if (code.includes('online') || code.includes('quota')) return '当前配额已用完，当前不能继续访问。';
    if (targetMode === 'rest') return '当前不能进入休息时间。';
    if (targetMode === 'composite') return '当前不能进入待归类时间。';
    return '当前不能切换到该模式。';
  }

  function disableRestEntry(message) {
    restEntryDisabled = true;
    if (slideConfirmWrap) slideConfirmWrap.style.display = 'none';
    if (slideTrack) slideTrack.style.pointerEvents = 'none';
    if (slideThumb) slideThumb.style.pointerEvents = 'none';
    if (restQuotaLine) {
      restQuotaLine.textContent = message || '今天的休息时间已用完';
      restQuotaLine.style.display = 'block';
    }
  }

  function requestModeChange(toMode, reasonCode, successText) {
    if (toMode === 'rest' && restEntryDisabled) {
      showStatus('今天的休息时间已用完，当前不能继续访问。', 'error');
      return;
    }
    showStatus('正在切换…', 'info');
    chrome.runtime.sendMessage({
      type: 'REQUEST_MODE_CHANGE',
      toMode,
      source: 'reminder',
      reason: reasonCode
    }, function(result) {
      const runtimeError = chrome.runtime.lastError;
      if (runtimeError) {
        showStatus(runtimeError.message || '切换失败，请稍后重试。', 'error');
        return;
      }
      if (!result || result.ok === false || result.blocked === true) {
        showStatus(quotaFailureMessage(result || {}, toMode), 'error');
        return;
      }
      showStatus(successText, 'success');
      const targetUrl = getReturnTargetUrl();
      if (targetUrl) {
        setTimeout(function() { window.location.href = targetUrl; }, 600);
      }
    });
  }

  // 原因配置
  const configs = {
    unsafe: {
      icon: 'blocked', title: '此网站不可访问',
      subtitle: '该网站属于禁止访问范围。',
      actions: ['closeBlockedTab']
    },
    study_mode: {
      icon: 'pending', title: '你正在打开未归类网站',
      subtitle: '系统会自动生成未归类网站访问记录，并在可用时进入待归类时间。',
      actions: ['backToStudy']
    },
    to_composite_confirm: {
      icon: 'composite', title: '你正在打开复合网站',
      subtitle: '继续后将进入待归类时间，本段不会计入学习时间。',
      actions: ['switchToComposite', 'backToStudy']
    },
    to_rest_confirm: {
      icon: 'rest', title: '你正在进入休息时间',
      subtitle: '继续后将进入休息时间，并消耗休息配额。',
      actions: ['switchToRest', 'backGeneric']
    },
    to_rest_slide_confirm: {
      icon: 'restricted', title: '你正在打开受限娱乐网站',
      subtitle: '继续后，这段时间会计入「休息时间」，不会计入「学习时间」。',
      actions: ['backToStudy']
    },
    restricted_study_mode: {
      icon: 'restricted', title: '当前是学习模式',
      subtitle: '这是受限娱乐网站，学习模式下不可访问',
      actions: ['switchToRest', 'back']
    },
    quota_composite_and_rest: {
      icon: 'online-time', title: '今日待归类时间和休息时间均已用完',
      subtitle: '当前不能继续访问。请返回。',
      actions: ['backGeneric']
    },
    rest_locked: {
      icon: 'notice', title: '今天的休息时间已用完',
      subtitle: '当前不能继续访问。请返回。',
      actions: ['backGeneric']
    },
    daily_rest_locked: {
      icon: 'notice', title: '今天的休息时间已用完',
      subtitle: '已达到每日休息时间上限。请返回。',
      actions: ['backGeneric']
    },
    weekly_rest_locked: {
      icon: 'notice', title: '本周的休息时间已用完',
      subtitle: '已达到每周休息时间上限。请返回。',
      actions: ['backGeneric']
    },
    downtime: {
      icon: 'notice', title: '当前为停用时间',
      subtitle: '此网站不在停用时间例外中，请在停用时段结束后再访问。',
      actions: ['closeBlockedTab']
    },
    rest_confirmation_blocked: {
      icon: 'notice', title: '休息确认未完成',
      subtitle: '未完成使用确认，本次使用已结束。',
      actions: ['closeBlockedTab']
    },
    forced_use_confirmation_blocked: {
      icon: 'notice', title: '强行使用确认未完成',
      subtitle: '本次访问已结束。重新进入网站可再次确认。',
      actions: ['closeBlockedTab']
    },
    accounting_unavailable: {
      icon: 'notice', title: '记账数据暂不可用',
      subtitle: '为避免休息时间漏记，受限娱乐网站暂时不可用。学习和复合网站不受影响。',
      actions: ['backGeneric']
    },
    quota_locked: {
      icon: 'notice', title: '当前配额已用完',
      subtitle: '当前不能继续访问。请返回。',
      actions: ['backGeneric']
    },
    quota_rest: {
      icon: 'notice', title: '今天的休息时间用完啦',
      subtitle: '放松过了，切换到学习模式继续加油！',
      actions: ['switchToStudy', 'viewDetails']
    },
    quota_study: {
      icon: 'study', title: '今天学得够多啦',
      subtitle: '劳逸结合才高效！',
      actions: ['switchToRest', 'viewDetails']
    },
    quota_undetermined: {
      icon: 'pending', title: '未归类网站的时间用完啦',
      subtitle: '明天再来探索吧',
      actions: ['switchToStudy', 'viewDetails']
    },
    quota_online: {
      icon: 'online-time', title: '今天的上网时间用完啦',
      subtitle: '休息一下，明天继续！',
      actions: ['viewDetails']
    },
    quota: {
      icon: 'online-time', title: '今天的上网时间用完啦',
      subtitle: '休息一下，明天继续！',
      actions: ['viewDetails']
    },
    schedule: {
      icon: 'notice', title: '当前时间段未允许使用',
      subtitle: '当前时间未允许使用 TimeOnChrome 管控的网站，请在开放时段再试。',
      actions: ['back']
    },
    study_schedule_locked: {
      icon: 'study', title: '当前时间段未允许学习模式的使用',
      subtitle: '这个网站的使用需要进入学习模式，但是当前时间未允许使用学习模式',
      actions: ['back']
    },
    composite_schedule_locked: {
      icon: 'composite', title: '当前时间段未允许复合模式的使用',
      subtitle: '这个网站的使用需要进入复合模式，但是当前时间未允许使用复合模式',
      actions: ['back']
    },
    rest_schedule_locked: {
      icon: 'rest', title: '当前时间段未允许休息模式的使用',
      subtitle: '这个网站的使用需要进入休息模式，但是当前时间未允许使用休息模式',
      actions: ['back']
    }
  };

  // 操作按钮定义
  const actionDefs = {
    switchToRest: {
      label: '开始休息', style: 'primary',
      handler: function() {
        requestModeChange('rest', 'reminder_confirm_rest', '已切换到休息模式，正在跳转…');
      }
    },
    switchToComposite: {
      label: '继续（进入待归类时间）', style: 'primary',
      handler: function() {
        requestModeChange('composite', 'reminder_confirm_composite', '已进入复合模式，正在跳转…');
      }
    },
    slideToRest: {
      label: '拖动确认进入休息时间', style: 'secondary',
      handler: function() {
        if (!slideConfirmWrap || !slideTrack || !slideThumb) return;
        slideConfirmWrap.style.display = 'block';
        bindSlideConfirm();
      }
    },
    switchToStudy: {
      label: '切换到学习模式', style: 'secondary',
      handler: function() {
        requestModeChange('study', 'reminder_confirm_study', '已切换到学习模式');
      }
    },
    viewDetails: {
      label: '查看详情', style: 'outline',
      handler: function() { chrome.tabs.create({ url: chrome.runtime.getURL('admin/admin.html?view=stats') }); }
    },
    backGeneric: {
      label: '返回', style: 'outline',
      handler: function() { history.back(); }
    },
    closeBlockedTab: {
      label: '关闭此标签页', style: 'outline',
      handler: closeBlockedTab
    },
    retryForcedUse: {
      label: '重新检查并访问', style: 'primary',
      handler: retryForcedUse
    },
    back: {
      label: '返回', style: 'outline',
      handler: function() { history.back(); }
    },
    backToStudy: {
      label: '返回学习', style: 'outline',
      handler: function() {
        if (effectiveReason === 'to_rest_slide_confirm') {
          closeCurrentReminderTab();
          return;
        }
        history.back();
      }
    }
  };

  // 状态提示
  function showStatus(text, type) {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.className = 'status status-' + type;
    statusEl.style.display = 'block';

    var colorMap = {
      success: '#00b894',
      error: '#d63031',
      info: '#0984e3'
    };
    statusEl.style.color = colorMap[type] || '#636e72';
  }

  // 兼容旧 reason 名称
  var effectiveReason = reason;
  if (reason === 'blacklist') effectiveReason = 'unsafe';
  if (reason === 'whitelist') effectiveReason = 'study_mode';

  // V0: All known reasons must map to explicit configs.
  // Unknown/missing reason → safe error/cancel-only state, not a generic product page.
  var V0_KNOWN_REASONS = new Set([
    'unsafe', 'study_mode', 'to_composite_confirm', 'to_rest_confirm',
    'to_rest_slide_confirm', 'restricted_study_mode',
    'quota_composite_and_rest', 'rest_locked', 'daily_rest_locked', 'weekly_rest_locked', 'quota_locked', 'quota_rest',
    'quota_study', 'quota_undetermined', 'quota_online', 'quota', 'schedule',
    'study_schedule_locked', 'composite_schedule_locked', 'rest_schedule_locked', 'accounting_unavailable', 'downtime', 'rest_confirmation_blocked', 'forced_use_confirmation_blocked'
  ]);

  var config;
  var isUnknownReason = false;
  if (V0_KNOWN_REASONS.has(effectiveReason)) {
    config = configs[effectiveReason] || configs.unsafe;
  } else {
    isUnknownReason = true;
    config = {
      icon: 'notice', title: '页面异常',
      subtitle: '无法识别当前提醒类型。请返回重试。',
      actions: ['backGeneric']
    };
    console.warn('[reminder] unknown reason:', reason, 'domain:', domain, 'hasTargetUrl:', /^https?:\/\//i.test(targetUrlParam));
  }
  if (effectiveReason === 'to_rest_slide_confirm') {
    config = {
      ...config,
      actions: [originMode === 'study' ? 'backToStudy' : 'backGeneric'],
    };
  }
  const failure = params.get('confirmationFailure');
  const scheduleConfirmationFailed = ['study_schedule_locked', 'composite_schedule_locked', 'rest_schedule_locked']
    .includes(effectiveReason) && ['confirmation_timeout', 'user_end', 'pending_elsewhere', 'delivery_failed'].includes(failure);
  if (effectiveReason === 'forced_use_confirmation_blocked' || scheduleConfirmationFailed) {
    const pendingElsewhere = failure === 'forced_use_prompt_busy' || failure === 'pending_elsewhere';
    const title = failure === 'confirmation_timeout' ? '强行使用确认超时'
      : pendingElsewhere ? '另一标签页正在等待确认'
      : failure === 'user_end' ? '本次访问已结束'
      : failure === 'confirmation_stale' ? '访问条件已变化'
      : failure === 'hard_limit' ? '当前访问受限'
      : failure ? '未能完成访问确认' : config.title;
    const detail = pendingElsewhere ? '请先处理另一标签页的确认，再重试。'
      : failure === 'confirmation_timeout' ? '60 秒内未确认，本次访问已结束。'
      : '重新访问时将按当前时段、配额和访问规则检查。';
    config = { ...config, title, subtitle: detail,
      actions: getForcedUseRetryUrl() ? ['retryForcedUse', 'closeBlockedTab'] : ['closeBlockedTab'] };
  }
  if (effectiveReason === 'downtime') {
    const until = Number(params.get('downtimeUntilMs'));
    if (Number.isFinite(until) && until > 0 && Number.isFinite(new Date(until).getTime())) {
      const end = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai',
        month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(until));
      config = { ...config, subtitle: `此网站不在停用时间例外中。本次停用至 ${end}（北京时间），请结束后再访问。` };
    }
  }
  if (params.get('restLocked') === '1' && effectiveReason !== 'downtime') {
    disableRestEntry(effectiveReason === 'weekly_rest_locked'
      ? '本周的休息时间已用完，当前不能继续访问。'
      : '今天的休息时间已用完，当前不能继续访问。');
  }

  if (mainIcon) mainIcon.innerHTML = `<img src="icons/ui/${config.icon}.svg" alt="">`;
  if (mainTitle) mainTitle.textContent = config.title;
  if (subtitle) subtitle.textContent = config.subtitle;

  if (CONFIRM_STANDARD_REASONS.has(effectiveReason)) {
    document.body.classList.add('confirm-standard');
  }

  if (CONFIRM_INFO_REASONS.has(effectiveReason) && effectiveReason !== 'study_mode' && restQuotaLine) {
    restQuotaLine.textContent = '剩余时间计算中...';
    restQuotaLine.style.display = 'block';
    chrome.runtime.sendMessage({ type: 'GET_RUNTIME_MODE_STATUS' }, function(status) {
      if (!restQuotaLine) return;
      if (!status) {
        restQuotaLine.textContent = '剩余时间：暂不可用';
        return;
      }
      if (effectiveReason === 'to_composite_confirm') {
        const remainingComposite = formatDurationCN(status.compositeRemainingSeconds || 0);
        restQuotaLine.textContent = `今日待归类时间剩余：${remainingComposite}`;
        return;
      }
      if (typeof status.restRemainingSeconds === 'number' && status.restRemainingSeconds <= 0) {
        disableRestEntry('今天的休息时间已用完，当前不能继续访问。');
        return;
      }
      const remainingRest = formatDurationCN(status.restRemainingSeconds || 0);
      restQuotaLine.textContent = `今日休息时间剩余：${remainingRest}`;
    });
  }

  if (effectiveReason === 'to_rest_slide_confirm') {
    diag('branch_entered', {
      reason: effectiveReason,
      exists: {
        slideConfirmWrap: !!slideConfirmWrap,
        slideTrack: !!slideTrack,
        slideThumb: !!slideThumb,
      },
      sizes: {
        trackClientWidth: slideTrack ? slideTrack.clientWidth : null,
        thumbClientWidth: slideThumb ? slideThumb.clientWidth : null,
      },
      rects: {
        wrap: getElementRect(slideConfirmWrap),
        track: getElementRect(slideTrack),
        thumb: getElementRect(slideThumb),
      },
      styles: {
        wrap: getInteractionStyle(slideConfirmWrap),
        track: getInteractionStyle(slideTrack),
        thumb: getInteractionStyle(slideThumb),
      },
    });

    document.body.classList.add('study-rest-reminder');
    bindSlideConfirm({
      onConfirm: function() {
        requestModeChange('rest', 'reminder_confirm_rest', '已切换到休息模式，正在跳转…');
      },
      dragText: '确认进入休息时间',
      releaseText: '松手确认',
      boundFlag: 'slideBound',
    });

    // Detect DOM replacement/removal after bindings.
    const observeRoot = slideConfirmWrap?.parentElement || document.body;
    if (observeRoot) {
      const sliderObserver = new MutationObserver(() => {
        const currentTrack = document.getElementById('slideTrack');
        const currentThumb = document.getElementById('slideThumb');
        const replaced = currentTrack !== slideTrack || currentThumb !== slideThumb;
        if (replaced || !currentTrack || !currentThumb) {
          diag('dom_replaced_or_removed', {
            replaced,
            currentTrackExists: !!currentTrack,
            currentThumbExists: !!currentThumb,
            originalTrackStillInDOM: !!(slideTrack && slideTrack.isConnected),
            originalThumbStillInDOM: !!(slideThumb && slideThumb.isConnected),
          });
        }
      });
      sliderObserver.observe(observeRoot, { childList: true, subtree: true });
      diag('mutation_observer_installed', { rootTag: observeRoot.tagName, rootId: observeRoot.id || '' });
    }
  }

  // Legacy Study -> Unclassified compatibility. Normal unclassified access now
  // auto-creates an unclassified access record and routes through pending_composite.
  if (effectiveReason === 'study_mode') {
    document.body.classList.add('study-rest-reminder');
    config.subtitle = '系统会自动生成未归类网站访问记录，并在可用时进入待归类时间。';
    config.actions = ['backToStudy'];

    if (subtitle) {
      subtitle.textContent = config.subtitle;
    }
    if (restQuotaLine) {
      restQuotaLine.style.display = 'none';
    }
  }

  // Rest confirmation remains only for Restricted Entertainment or fallback paths.
  if (effectiveReason === 'to_rest_confirm') {
    document.body.classList.add('study-rest-reminder');
    var siteType = params.get('siteType') || 'restricted';
    var isRestrictedSite = siteType === 'restricted';

    if (isRestrictedSite) {
      config.title = '你正在打开受限娱乐网站';
      config.subtitle = '继续后，这段时间会计入「休息时间」，不会计入「学习时间」。';
    } else {
      config.title = '待归类时间暂不可用';
      config.subtitle = '待归类时间暂不可用时，继续后将临时进入「休息时间」。';
    }
    if (mainTitle) mainTitle.textContent = config.title;
    config.actions = ['backGeneric'];

    if (subtitle) {
      subtitle.textContent = config.subtitle;
    }

    if (restQuotaLine) {
      restQuotaLine.textContent = '剩余时间计算中...';
      restQuotaLine.style.display = 'block';
      chrome.runtime.sendMessage({ type: 'GET_RUNTIME_MODE_STATUS' }, function(status) {
        if (!restQuotaLine) return;
        if (!status) {
          restQuotaLine.textContent = '剩余时间：暂不可用';
          return;
        }
        if (typeof status.restRemainingSeconds === 'number' && status.restRemainingSeconds <= 0) {
          disableRestEntry('今天的休息时间已用完，当前不能继续访问。');
          return;
        }
        const remainingRest = formatDurationCN(status.restRemainingSeconds || 0);
        restQuotaLine.textContent = `今日休息时间剩余：${remainingRest}`;
      });
    }

    bindSlideConfirm({
      onConfirm: function() {
        requestModeChange('rest', 'reminder_confirm_rest', '已切换到休息模式，正在跳转…');
      },
      dragText: '确认进入休息时间',
      releaseText: '松手确认',
      boundFlag: 'slideBoundRest',
    });
  }
  // V0: msg is a legacy blocked.js parameter. Canonical reason configs define all copy.
  // Never render msg — it can override the intended page semantics visually.
  var customMsgEl = document.getElementById('customMsg');
  if (customMsgEl) customMsgEl.style.display = 'none';
  if (domainEl) {
    if (CONFIRM_STANDARD_REASONS.has(effectiveReason) || effectiveReason === 'to_rest_slide_confirm' || effectiveReason === 'study_mode') {
      domainEl.style.display = 'none';
    }
    if (domain) {
      domainEl.textContent = domain === 'all' ? '所有网站' : domain;
    } else {
      domainEl.textContent = '(未知)';
    }
  }

  // 构建操作按钮（清除默认按钮）
  if (actionsContainer && config.actions) {
    actionsContainer.innerHTML = '';
    config.actions.forEach(function(actionKey) {
      var def = actionDefs[actionKey];
      if (!def) return;

      var btn = document.createElement('button');
      btn.textContent = def.label;
      var styleMap = { primary: 'btn btn-primary', secondary: 'btn btn-secondary', warn: 'btn btn-secondary', outline: 'btn btn-back', back: 'btn btn-back' };
      btn.className = styleMap[def.style] || 'btn btn-back';
      btn.addEventListener('click', def.handler);
      actionsContainer.appendChild(btn);
    });
  }

  function bindSlideConfirm(options = {}) {
    const {
      track = slideTrack,
      thumb = slideThumb,
      hint = slideHint,
      wrap = slideConfirmWrap,
      onConfirm,
      dragText = '拖动到右侧确认进入休息时间',
      releaseText = '松手确认进入休息时间',
      boundFlag = 'slideBound',
    } = options;

    if (!track || !thumb) return;
    if (wrap === slideConfirmWrap && restEntryDisabled) {
      if (wrap) wrap.style.display = 'none';
      return;
    }

    // Use a per-instance bound flag if provided
    const boundKey = boundFlag;
    if (window[boundKey]) return;
    window[boundKey] = true;

    diag('bind_start', {
      pointerTarget: 'slideThumb',
      fallback: { mouse: true, touch: true },
      pointer: true,
    });

    var dragging = false;
    var startX = 0;
    var baseLeft = 0;
    var activePointerId = null;
    var switched = false;

    function getMaxOffset() {
      return Math.max(0, track.clientWidth - thumb.clientWidth);
    }

    function setThumb(left) {
      var max = getMaxOffset();
      var clamped = Math.max(0, Math.min(max, left));
      thumb.style.left = clamped + 'px';
      if (hint) {
        hint.textContent = clamped >= max * 0.92 ? releaseText : dragText;
      }
      if (thumb) {
        thumb.textContent = clamped >= max * 0.92 ? releaseText : dragText;
      }
      return { clamped: clamped, max: max };
    }

    function begin(clientX) {
      if (switched) return;
      dragging = true;
      startX = clientX;
      baseLeft = parseFloat(thumb.style.left || '0') || 0;
      diag('begin_drag', { clientX, baseLeft, trackWidth: track.clientWidth, thumbWidth: thumb.clientWidth });
    }

    function move(clientX) {
      if (!dragging) return;
      var delta = clientX - startX;
      var result = setThumb(baseLeft + delta);
      diag('pointer_move', {
        clientX,
        pos: result.clamped,
        max: result.max,
        threshold: result.max * 0.92,
      });
    }

    function end() {
      if (!dragging) return;
      dragging = false;
      var pos = parseFloat(thumb.style.left || '0') || 0;
      var max = getMaxOffset();
      const passed = pos >= max * 0.92;
      diag('pointer_up', { pos, max, threshold: max * 0.92, passedThreshold: passed });
      if (pos >= max * 0.92) {
        thumb.style.left = max + 'px';
        if (onConfirm) onConfirm();
      } else {
        thumb.style.left = '0px';
        if (hint) hint.textContent = dragText;
      }
    }

    thumb.style.left = '0px';
    if (hint) hint.textContent = dragText;
    if (wrap) wrap.style.display = 'block';

    // Pointer events: primary path for desktop Chrome + touch/pen.
    thumb.addEventListener('pointerdown', function(e) {
      activePointerId = e.pointerId;
      diag('pointer_down', {
        pointerId: e.pointerId,
        clientX: e.clientX,
        targetId: e.target?.id || '',
        targetClass: e.target?.className || '',
      });
      begin(e.clientX);
      if (thumb.setPointerCapture) {
        let captureOk = false;
        try {
          thumb.setPointerCapture(e.pointerId);
          captureOk = true;
        } catch (err) {
          diag('set_pointer_capture_error', { message: err?.message || String(err) });
        }
        diag('set_pointer_capture', { pointerId: e.pointerId, ok: captureOk });
      }
      e.preventDefault();
    });
    thumb.addEventListener('pointermove', function(e) {
      if (!dragging) return;
      if (activePointerId !== null && e.pointerId !== activePointerId) return;
      move(e.clientX);
      e.preventDefault();
    });
    thumb.addEventListener('pointerup', function(e) {
      if (activePointerId !== null && e.pointerId !== activePointerId) return;
      end();
      if (thumb.releasePointerCapture) {
        try { thumb.releasePointerCapture(e.pointerId); } catch {}
      }
      activePointerId = null;
      e.preventDefault();
    });
    thumb.addEventListener('pointercancel', function(e) {
      if (activePointerId !== null && e.pointerId !== activePointerId) return;
      dragging = false;
      activePointerId = null;
      thumb.style.left = '0px';
      if (hint) hint.textContent = dragText;
      diag('pointer_cancel', {
        pointerId: e.pointerId,
        reason: e.type,
      });
    });

    // Mouse fallback for older environments.
    thumb.addEventListener('mousedown', function(e) {
      begin(e.clientX);
      e.preventDefault();
    });
    window.addEventListener('mousemove', function(e) { move(e.clientX); });
    window.addEventListener('mouseup', end);

    // Touch fallback for older mobile engines.
    thumb.addEventListener('touchstart', function(e) {
      begin(e.touches[0].clientX);
      e.preventDefault();
    }, { passive: false });
    window.addEventListener('touchmove', function(e) {
      if (!dragging) return;
      move(e.touches[0].clientX);
    }, { passive: false });
    window.addEventListener('touchend', end);

    diag('bind_done', {
      listeners: [
        'pointerdown',
        'pointermove',
        'pointerup',
        'pointercancel',
        'mousedown',
        'mousemove',
        'mouseup',
        'touchstart',
        'touchmove',
        'touchend',
      ],
      pointerdownBoundOn: 'slideThumb',
      dimensions: {
        trackWidth: track.clientWidth,
        thumbWidth: thumb.clientWidth,
      },
    });
  }

  // 非 Study->Rest 提醒保留背景星点，Study->Rest 用简洁卡片视觉
  if (starsContainer && effectiveReason !== 'to_rest_slide_confirm' && effectiveReason !== 'study_mode') {
    for (var i = 0; i < 80; i++) {
      var star = document.createElement('div');
      star.className = 'star';
      star.style.cssText =
        'left:' + (Math.random() * 100) + '%;' +
        'top:' + (Math.random() * 100) + '%;' +
        '--dur:' + (2 + Math.random() * 4) + 's;' +
        '--delay:' + (Math.random() * 4) + 's;' +
        '--max-op:' + (0.3 + Math.random() * 0.5) + ';' +
        '--color:rgba(0,184,148,0.4);' +
        'width:' + (1 + Math.random() * 2) + 'px;' +
        'height:' + (1 + Math.random() * 2) + 'px;';
      starsContainer.appendChild(star);
    }
  }
})();
