// bind.js - 设备绑定页面逻辑

let managedDeploymentMarkerPromise = null;
function readManagedDeploymentMarker() {
  if (!managedDeploymentMarkerPromise) {
    try {
      const markerUrl = chrome.runtime.getURL('deployment-profile.json');
      managedDeploymentMarkerPromise = fetch(markerUrl)
        .then((response) => (response.ok ? response.json() : null))
        .then((marker) => marker?.mode === 'managed')
        .catch(() => false);
    } catch (_) {
      managedDeploymentMarkerPromise = Promise.resolve(false);
    }
  }
  return managedDeploymentMarkerPromise;
}

// 首次安装时显示欢迎横幅
if (new URLSearchParams(location.search).get('welcome') === '1') {
  document.getElementById('welcomeBanner').style.display = 'block';
}

let accountToken = null;
let accountRefreshToken = null;
let profiles = [];
let selectedProfileId = null;

const PRIVACY_CONSENT_KEY = 'privacy_consent_v1';
const PRIVACY_POLICY_VERSION = '2026-06-22';

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

async function hasPrivacyConsent() {
  try {
    const storage = await chrome.storage.local.get([PRIVACY_CONSENT_KEY]);
    const record = storage?.[PRIVACY_CONSENT_KEY];
    return record?.accepted === true && record?.policyVersion === PRIVACY_POLICY_VERSION;
  } catch (_) {
    return false;
  }
}

async function getManagedActivationPolicy() {
  try {
    if (!chrome.storage?.managed?.get) {
      return (await readManagedDeploymentMarker()) ? { configured: true, active: false, pending: true } : null;
    }
    const policy = await new Promise((resolve) => {
      chrome.storage.managed.get([
        'enabled',
        'deploymentMode',
        'cloudEndpoint',
        'managedDeviceToken',
        'managedDeviceLabel',
        'managedProfileEmail',
        'allowIdentityRecovery',
        'tenantId',
        'devicePolicyId',
      ], (value) => resolve(chrome.runtime?.lastError ? null : (value || null)));
    });
    const endpoint = String(policy?.cloudEndpoint || '').trim();
    const managedDeviceToken = String(policy?.managedDeviceToken || '').trim();
    const endpointOk = /^https:\/\//i.test(endpoint);
    const legacyAnchorOk = !!(policy?.tenantId && policy?.devicePolicyId);
    if (policy?.enabled === true && policy?.deploymentMode === 'managed' && endpointOk && (managedDeviceToken || legacyAnchorOk)) {
      return {
        configured: true,
        active: true,
        hasManagedDeviceToken: !!managedDeviceToken,
        managedProfileEmail: normalizeEmail(policy.managedProfileEmail),
        allowIdentityRecovery: policy.allowIdentityRecovery !== false,
      };
    }
    if (policy?.managedProfileEmail) {
      return {
        configured: true,
        active: false,
        managedProfileEmail: normalizeEmail(policy.managedProfileEmail),
        allowIdentityRecovery: policy.allowIdentityRecovery !== false,
      };
    }
  } catch (_) {
    return (await readManagedDeploymentMarker()) ? { configured: true, active: false, pending: true } : null;
  }
  return (await readManagedDeploymentMarker()) ? { configured: true, active: false, pending: true } : null;
}

async function getCurrentChromeProfileEmail() {
  try {
    if (!chrome.identity?.getProfileUserInfo) return '';
    const info = await chrome.identity.getProfileUserInfo({ accountStatus: 'ANY' });
    return normalizeEmail(info?.email);
  } catch (_) {
    return '';
  }
}

async function resolveBindActivationState() {
  const managed = await getManagedActivationPolicy();
  if (managed?.managedProfileEmail) {
    const currentEmail = await getCurrentChromeProfileEmail();
    if (currentEmail !== managed.managedProfileEmail) {
      return {
        active: false,
        reason: 'managed_profile_email_mismatch',
        managed,
      };
    }
  }
  if (managed?.pending === true) return { active: false, reason: 'managed_policy_pending', managed };
  if (managed?.active === true) return { active: true, reason: null, managed };
  if (await hasPrivacyConsent()) return { active: true, reason: null, managed };
  return { active: false, reason: 'privacy_consent_required', managed };
}

async function hasRuntimeActivation() {
  const state = await resolveBindActivationState();
  return state.active === true;
}

async function canUseChromeIdentityForBind() {
  const state = await resolveBindActivationState();
  if (state.active !== true) return false;
  if (state.managed?.active === true) return state.managed.allowIdentityRecovery !== false;
  return true;
}

function getPrivacyConsentUrl() {
  return chrome.runtime.getURL('privacy-consent.html?reason=bind&next=bind.html%3Fwelcome%3D1');
}

function showManagedProfileMismatch() {
  const error = document.getElementById('error1');
  const btnLogin = document.getElementById('btnLogin');
  if (error) {
    error.textContent = '此 Chrome Profile 未被此受管部署授权。请切换到 pierce.xia@icloud.com 的 Chrome Profile 后再继续。';
    error.classList.add('show');
  }
  if (btnLogin) btnLogin.disabled = true;
}

function showActivationRequired(reason) {
  if (reason === 'managed_profile_email_mismatch') {
    showManagedProfileMismatch();
    return;
  }
  if (reason === 'managed_policy_pending') {
    const error = document.getElementById('error1');
    if (error) {
      error.textContent = '受管策略正在加载，请稍候后重试。';
      error.classList.add('show');
    }
    const btnLogin = document.getElementById('btnLogin');
    if (btnLogin) btnLogin.disabled = true;
    return;
  }
  showPrivacyConsentRequired();
}

function showPrivacyConsentRequired() {
  const error = document.getElementById('error1');
  const btnLogin = document.getElementById('btnLogin');
  if (error) {
    error.innerHTML = '隐私与数据使用说明待确认。<button type="button" id="openPrivacyConsentBtn" style="margin-left:8px;">查看并同意</button>';
    error.classList.add('show');
    const openBtn = document.getElementById('openPrivacyConsentBtn');
    if (openBtn) openBtn.addEventListener('click', () => { location.href = getPrivacyConsentUrl(); });
  }
  if (btnLogin) btnLogin.disabled = true;
}

function getClientPlatform() {
  const raw = (navigator.userAgentData?.platform || navigator.platform || '').toString().toLowerCase();
  if (/mac/.test(raw)) return 'macos';
  if (/win/.test(raw)) return 'windows';
  if (/cros|chromeos/.test(raw)) return 'chromeos';
  if (/linux/.test(raw)) return 'linux';
  return raw || 'unknown';
}

async function getChromeIdentityPayload() {
  try {
    if (!(await canUseChromeIdentityForBind())) return {};
    if (!chrome.identity?.getProfileUserInfo) return {};
    const info = await chrome.identity.getProfileUserInfo({ accountStatus: 'ANY' });
    const id = typeof info?.id === 'string' ? info.id.trim() : '';
    if (!id) return {};
    return { chromeIdentityId: id };
  } catch (_) {
    return {};
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  const activation = await resolveBindActivationState();
  if (!activation.active) {
    showActivationRequired(activation.reason);
    return;
  }
  // 绑定登录按钮事件
  const btnLogin = document.getElementById('btnLogin');
  if (btnLogin) {
    btnLogin.addEventListener('click', doLogin);
  }
});

async function doLogin() {
  const activation = await resolveBindActivationState();
  if (!activation.active) {
    showActivationRequired(activation.reason);
    return;
  }
  const email = document.getElementById('email').value.trim().toLowerCase();
  const password = document.getElementById('password').value;
  const btn = document.getElementById('btnLogin');
  const error = document.getElementById('error1');

  if (!email || !password) {
    error.textContent = '请填写邮箱和密码';
    error.classList.add('show');
    return;
  }

  btn.disabled = true;
  btn.textContent = '登录中...';
  error.classList.remove('show');

  try {
    const resp = await fetch(`${window.GUARDIAN_CONFIG.API_BASE}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });

    if (!resp.ok) {
      const err = await resp.json();
      throw new Error(err.error || '登录失败');
    }

    const data = await resp.json();
    accountToken = data.token;
    accountRefreshToken = data.refreshToken || null;

    // 获取 profile 列表
    const profilesResp = await fetch(`${window.GUARDIAN_CONFIG.API_BASE}/profiles`, {
      headers: { 'Authorization': `Bearer ${accountToken}` }
    });

    if (!profilesResp.ok) {
      throw new Error('获取孩子列表失败');
    }

    const profilesData = await profilesResp.json();
    profiles = profilesData.profiles || [];

    if (profiles.length === 0) {
      throw new Error('请先在家长后台创建孩子Profile');
    }

    // 显示 Step 2
    showStep('step2');
    renderProfiles();

  } catch (e) {
    error.textContent = e.message;
    error.classList.add('show');
  }

  btn.disabled = false;
  btn.textContent = '登录';
}

function renderProfiles() {
  const container = document.getElementById('profilesList');
  container.innerHTML = profiles.map(p => `
    <div class="profile-item" data-profile-id="${p.id}">
      <div class="avatar" style="background: ${p.avatar_color || '#00b894'}">
        ${p.name.charAt(0).toUpperCase()}
      </div>
      <span class="profile-name">${p.name}</span>
    </div>
  `).join('');

  // 绑定点击事件
  container.querySelectorAll('.profile-item').forEach(el => {
    el.addEventListener('click', () => {
      container.querySelectorAll('.profile-item').forEach(i => i.classList.remove('selected'));
      el.classList.add('selected');
      selectedProfileId = el.dataset.profileId;
      doBind(selectedProfileId);
    });
  });
}

async function doBind(profileId) {
  showStep('loading');

  try {
    const identityPayload = await getChromeIdentityPayload();
    const resp = await fetch(`${window.GUARDIAN_CONFIG.API_BASE}/device/bind`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${accountToken}`
      },
      body: JSON.stringify({
        profile_id: profileId,
        device_name: 'Chrome Extension',
        platform: getClientPlatform(),
        browser: 'Chrome',
        ...identityPayload,
      })
    });

    if (!resp.ok) {
      const err = await resp.json();
      throw new Error(err.error || '绑定失败');
    }

    const data = await resp.json();

    const email = document.getElementById('email').value.trim().toLowerCase();
    // The background closes the old scope before committing credentials and books together.
    let bindResult = null;
    try {
      bindResult = await chrome.runtime.sendMessage({ type: 'CLOUD_BIND', binding: data,
        accountSession: { token: accountToken, refreshToken: accountRefreshToken, email } });
    } catch (_) {}
    if (!bindResult?.success) throw new Error('绑定尚未保存，原有本地数据已保留，请稍后重试。');

    // 根据同步结果显示不同提示
    const successIcon = document.getElementById('successIcon');
    const successTitle = document.getElementById('successTitle');
    const successMsg = document.getElementById('successMsg');

    if (bindResult && bindResult.success && !bindResult.syncOk) {
      successIcon.textContent = '!';
      successIcon.classList.add('warning');
      successTitle.textContent = '绑定成功，同步异常';
      const errorDetails = (bindResult.syncErrors || []).join('；');
      successMsg.innerHTML = '设备已绑定，但云同步部分步骤失败：<br><span style="color:#ff9500;font-size:12px">' +
        (errorDetails || '未知错误') + '</span><br>可在设置中手动触发同步。';
    } else if (bindResult && bindResult.error) {
      successIcon.textContent = '!';
      successIcon.classList.add('warning');
      successTitle.textContent = '绑定成功，同步失败';
      successMsg.innerHTML = '设备已绑定，但云同步未执行：<br><span style="color:#ff9500;font-size:12px">' +
        bindResult.error + '</span><br>可在设置中手动触发同步。';
    }

    showStep('step3');

    // 3 秒后关闭
    setTimeout(() => {
      window.close();
    }, 3000);

  } catch (e) {
    document.getElementById('error2').textContent = e.message;
    document.getElementById('error2').classList.add('show');
    showStep('step2');
  }
}

function showStep(id) {
  document.querySelectorAll('.step').forEach(s => s.classList.remove('active'));
  document.getElementById(id).classList.add('active');
}
