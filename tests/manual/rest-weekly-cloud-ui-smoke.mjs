import { chromium } from 'playwright';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const output = resolve('output/playwright');
mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ headless: true, args: ['--allow-file-access-from-files'] });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await page.route(/^https?:/, route => route.abort());
  await page.goto(pathToFileURL(resolve('pages/index.html')).href);
  await page.waitForFunction(() => !!window.TimeOnChromeDowntime);
  const openTestProfile = snapshot => page.evaluate(async saved => {
    showScreen('main');
    currentProfileId = 'mock-profile';
    window.initialConfig = {
      timeQuota: { accountingVersion: 1, daily: { monday: { restMinutes: 240, compositeMinutes: 60 } }, weekly: { restMinutes: 840 } },
      domainQuotas: { 'test.example': 90 }, restConfig: { firstReminderMinutes: 120, weeklyFirstReminderMinutes: 840 },
      autonomyConfig: { timeWindowAdvisoryEnabled: true, restrictedEntryConfirmationRequired: true },
    };
    window.mockServerConfig = saved?.config ?? structuredClone(initialConfig);
    window.mockVersion = saved?.version ?? 1;
    applyProfileConfigResponse({ data: structuredClone(mockServerConfig), version: mockVersion });
    document.querySelectorAll('.page').forEach(node => node.classList.remove('active'));
    document.getElementById('page-rules').classList.add('active');
    cloudRulesManagementActiveTab = 'autonomy'; syncRulesManagementTabs(); renderAutonomyPage(); renderForcedUseLimits();
    window.mockSaved = []; window.mockConfirms = []; window.mockAllowMigration = false;
    window.confirm = message => { mockConfirms.push(message); return mockAllowMigration; };
    api = async (url, method, body) => {
      if (method === 'PUT') {
        if (body.expectedVersion !== mockVersion) throw Object.assign(Error('conflict'), { status: 409, code: 'PROFILE_CONFIG_VERSION_CONFLICT' });
        if (url !== '/profiles/mock-profile/config') throw new Error('Unexpected isolated write: '+url);
        const priorRest = mockServerConfig.restConfig;
        mockSaved.push(structuredClone(body));
        mockServerConfig = { ...mockServerConfig, ...structuredClone(body.data) };
        if (body.data.restConfig) mockServerConfig.restConfig = {...priorRest,...body.data.restConfig};
        mockVersion++;
        if (window.mockSwitchProfileOnWrite) {
          currentProfileId = 'other-profile'; remoteConfig = { otherProfile: true }; remoteConfigVersion = 99;
        }
        return { success: true, version: mockVersion };
      }
      if (window.mockReadFailure) throw Error('read unavailable');
      return { data: structuredClone(mockServerConfig), version: window.mockStaleRead ? mockVersion - 1 : mockVersion };
    };
    applyProfileConfigResponse(await api('/profiles/mock-profile/config'));
    renderAutonomyPage();
  }, snapshot);
  await openTestProfile(null);
  const panel = page.locator('[data-rules-management-panel="autonomy"]');
  assert(!(await panel.innerText()).includes('软限额'));
  assert(!(await panel.innerText()).includes('软配额'));
  assert.equal(await panel.locator('input[type="number"]').count(), 5);
  assert.equal(await panel.locator('[data-force-limit]').count(), 2);
  assert(await page.locator('[aria-label="每日休息超额无限制"]').isChecked());
  assert(await page.locator('#force-limit-dailyRest').isDisabled());
  assert.equal(await page.locator('#force-limit-dailyRest').inputValue(), '');
  assert.equal(await page.locator('#a-forced-use-enabled, #a-rest-reminder-enabled, #a-schedule-reminder-interval').count(), 0);
  assert((await page.locator('#autonomy-config-status').innerText()).includes('尚未切换'));
  await page.screenshot({ path: resolve(output, 'unified-autonomy-pending-desktop.png'), fullPage: true });
  await page.click('#save-autonomy-btn');
  assert.equal(await page.evaluate(() => mockSaved.length), 0, 'cancel migration must not write');
  assert((await page.evaluate(() => mockConfirms[0])).includes('V2'));
  for (const invalid of ['0', '1441', '1.5']) {
    await page.fill('#a-forced-use-interval', invalid); await page.click('#save-autonomy-btn');
    assert.equal(await page.evaluate(() => mockSaved.length), 0);
  }
  await page.fill('#a-forced-use-interval', '45');
  await page.locator('label[title="进入前需要确认"]').click();
  await page.evaluate(() => { mockAllowMigration = true; });
  await page.click('#save-autonomy-btn');
  const migrated = await page.evaluate(() => ({ saved: mockSaved[0], current: remoteConfig, version: remoteConfigVersion,
    original: initialConfig, confirms: mockConfirms.length }));
  assert.equal(migrated.saved.data.forcedUsePolicyV1.enabled, true);
  assert.equal(migrated.saved.data.forcedUsePolicyV1.reminderIntervalMinutes, 45);
  assert.equal(migrated.saved.data.timeQuota.accountingVersion, 2);
  assert.deepEqual(migrated.saved.data.timeQuota.daily, migrated.original.timeQuota.daily);
  assert.deepEqual(migrated.saved.data.timeQuota.weekly, migrated.original.timeQuota.weekly);
  assert.equal(migrated.saved.data.restConfig, undefined);
  assert.deepEqual(migrated.current.restConfig, migrated.original.restConfig);
  assert.deepEqual(migrated.current.domainQuotas, migrated.original.domainQuotas);
  assert.equal(migrated.version, 2);
  assert((await page.locator('#autonomy-config-status').innerText()).includes('统一规则已保存'));
  assert.equal(await page.locator('#a-forced-use-interval').inputValue(), '45');
  assert.equal(await panel.locator('.autonomy-setting').count(), 5);
  assert.equal(migrated.saved.data.autonomyConfig.quotaOverrunConfirmationRequired, true);
  assert.equal(migrated.saved.data.forcedUsePolicyV1.advisoryWindowDailyMaxMinutes, null);
  await page.locator('#toast').waitFor({ state: 'hidden' });
  for (const [name, width, height] of [['desktop', 1440, 1000], ['narrow', 390, 844]]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => window.scrollTo(0, 0));
    assert(await panel.evaluate(node => node.scrollWidth <= node.clientWidth));
    await page.screenshot({ path: resolve(output, `unified-autonomy-${name}.png`), fullPage: true });
    const overrunSection = panel.locator('.autonomy-setting').nth(2);
    await overrunSection.evaluate(node => node.scrollIntoView({ block: 'start' }));
    await overrunSection.screenshot({ path: resolve(output, `rest-overrun-${name}.png`) });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator('[aria-label="每日休息超额无限制"]').uncheck();
  await page.fill('#force-limit-dailyRest', '75');
  await page.locator('[aria-label="每日休息超额无限制"]').check();
  assert.equal(await page.locator('#force-limit-dailyRest').inputValue(), '');
  await page.locator('[aria-label="每日休息超额无限制"]').uncheck();
  assert.equal(await page.locator('#force-limit-dailyRest').inputValue(), '75');
  await page.locator('[aria-label="每日休息超额无限制"]').check();
  await page.locator('label[title="超配额允许确认后继续"]').click();
  assert(await page.locator('#force-limit-dailyRest').isDisabled());
  await page.locator('label[title="超配额允许确认后继续"]').click();
  assert.equal(await page.locator('#force-limit-dailyRest').inputValue(), '');
  assert(await page.locator('#force-limit-dailyRest').isDisabled());
  await page.click('#save-autonomy-btn');
  const final = await page.evaluate(() => ({ current: remoteConfig, confirms: mockConfirms.length, saves: mockSaved.length }));
  assert.equal(final.saves, 2);
  assert.equal(final.confirms, migrated.confirms, 'already migrated config must not ask for another migration');
  assert.equal(final.current.forcedUsePolicyV1.quotaOverrunMinutes.dailyRest, null);
  assert.equal(final.current.forcedUsePolicyV1.reminderIntervalMinutes, 45);
  assert.equal(final.current.timeQuota.weekly.restMinutes, 840);
  const roundtrip = await page.evaluate(() => {
    const exported = buildProfileConfigExportData([]);
    return normalizeProfileConfigImportData(exported).autonomyConfig.quotaOverrunConfirmationRequired;
  });
  assert.equal(roundtrip, true, 'new autonomy field survives real export/import');
  await page.evaluate(() => {
    mockServerConfig.forcedUsePolicyV1.quotaOverrunMinutes = {
      dailyStudy: 0, dailyComposite: 30, dailyOnline: 60, domain: 10, dailyRest: 0, weeklyRest: 90 };
    applyProfileConfigResponse({ data: structuredClone(mockServerConfig), version: mockVersion });
    renderAutonomyPage(); mockAllowMigration = false;
  });
  assert.equal(await page.locator('#force-limit-dailyRest').inputValue(), '0');
  assert.equal(await page.locator('#force-limit-weeklyRest').inputValue(), '90');
  const saveCount = await page.evaluate(() => mockSaved.length);
  await page.click('#save-autonomy-btn');
  assert.equal(await page.evaluate(() => mockSaved.length), saveCount, 'cancel overrun change must not write');
  assert((await page.evaluate(() => mockConfirms.at(-1))).includes('单站点'));
  const normalized = await page.evaluate(() => {
    const exported = buildProfileConfigExportData([]);
    const imported = normalizeProfileConfigImportData(exported);
    return imported.forcedUsePolicyV1.quotaOverrunMinutes;
  });
  assert.deepEqual(normalized, { dailyStudy: null, dailyComposite: null, dailyOnline: null, domain: null, dailyRest: 0, weeklyRest: 90 });
  await page.evaluate(() => { mockAllowMigration = true; });
  await page.click('#save-autonomy-btn');
  assert.deepEqual(await page.evaluate(() => remoteConfig.forcedUsePolicyV1.quotaOverrunMinutes), normalized);
  await page.locator('[aria-label="每日休息超额无限制"]').check();
  await page.locator('label[title="超配额允许确认后继续"]').click();
  await page.click('#save-autonomy-btn');
  assert.equal(await page.evaluate(() => mockServerConfig.autonomyConfig.quotaOverrunConfirmationRequired), false);
  assert.equal(await page.evaluate(() => mockServerConfig.forcedUsePolicyV1.quotaOverrunMinutes.dailyRest), null, 'disabled toggle preserves allowance');
  await page.getByRole('button', { name: '停用时间', exact: true }).click();
  assert.equal(await page.locator('[data-rules-management-panel="downtime"] [data-force-minutes]').count(), 0);
  await page.getByRole('button', { name: '自主度配置', exact: true }).click();
  const toggle = page.locator('#daily-rest-settings .toggle');
  const defaults = await page.evaluate(()=>{
    const original = remoteConfig;
    try {
      remoteConfig = {...original,restConfig:{}};
      renderDailyReminder();
      const exported = AccessConfigDomains.createFile('publicAccess',buildProfileConfigExportData([]));
      const imported = normalizeProfileConfigImportData(AccessConfigDomains.readFile('publicAccess',exported).profileConfig);
      return [document.getElementById('daily-rest-first').value,document.getElementById('daily-rest-repeat').value,
        imported.restConfig];
    } finally {remoteConfig=original;renderDailyReminder();}
  });
  assert.deepEqual(defaults,['90','30',{weeklyFirstReminderMinutes:840}]);
  assert.equal(await page.isChecked('#daily-rest-enabled'),false);
  assert.equal(await page.inputValue('#daily-rest-first'),'120');
  assert.equal(await page.inputValue('#daily-rest-repeat'),'30');
  await toggle.click();
  const beforeDaily = await page.evaluate(()=>mockSaved.length);
  for (const invalid of ['0','1441','1.5']) {
    await page.fill('#daily-rest-first',invalid);
    await page.click('#save-daily-rest');
    assert.equal(await page.evaluate(()=>mockSaved.length),beforeDaily);
  }
  await page.fill('#daily-rest-first','90');
  await page.click('#save-daily-rest');
  const daily = {dailyReminderEnabled:true,firstReminderMinutes:90,repeatReminderMinutes:30};
  assert.deepEqual(await page.evaluate(()=>mockSaved.at(-1).data),{restConfig:daily});
  assert.deepEqual(await page.evaluate(()=>remoteConfig.restConfig),{...daily,weeklyFirstReminderMinutes:840});
  assert.equal(await page.evaluate(()=>remoteConfig.forcedUsePolicyV1.reminderIntervalMinutes),45);
  const fresh = await page.evaluate(() => ({config:mockServerConfig,version:mockVersion}));
  await page.reload();
  await openTestProfile(fresh);
  assert.equal(await page.isChecked('#daily-rest-enabled'), true);
  assert.equal(await page.inputValue('#daily-rest-first'), '90');
  assert.equal(await page.inputValue('#daily-rest-repeat'), '30');
  assert.equal(await page.evaluate(() => mockSaved.length), 0, 'reload is read-only');
  const imported = await page.evaluate(()=>{
    const exported=AccessConfigDomains.createFile('publicAccess',buildProfileConfigExportData([]));
    const normalized=normalizeProfileConfigImportData(AccessConfigDomains.readFile('publicAccess',exported).profileConfig);
    const next={...normalized,restConfig:{...normalized.restConfig,repeatReminderMinutes:17}};
    const diffs=buildProfileConfigImportDiffs(next).filter(d=>d.area==='rest-reminder'&&d.type==='modify');
    return [normalized.restConfig,AccessConfigDomains.buildPatch('publicAccess',buildProfileConfigImportPayload(diffs),remoteConfig,diffs)];
  });
  assert.deepEqual(imported,[{...daily,weeklyFirstReminderMinutes:840},{restConfig:{repeatReminderMinutes:17}}]);
  await page.locator('#toast').waitFor({ state: 'hidden' });
  for(const width of [1440,390]){
    await page.setViewportSize({width,height:width===390?844:1000});
    const card=page.locator('#daily-rest-settings');
    assert(await card.evaluate(e=>e.scrollWidth<=e.clientWidth));
    await card.screenshot({path:resolve(output,`daily-rest-${width}.png`)});
  }
  await page.setViewportSize({width:1440,height:1000});
  await toggle.click();
  await page.click('#save-daily-rest');
  assert.deepEqual(await page.evaluate(()=>mockSaved.at(-1).data),{restConfig:{dailyReminderEnabled:false}});
  assert.deepEqual(await page.evaluate(()=>remoteConfig.restConfig),{...daily,dailyReminderEnabled:false,weeklyFirstReminderMinutes:840});
  await page.fill('#a-forced-use-interval', '50');
  await page.evaluate(() => { mockReadFailure = true; });
  await page.click('#save-autonomy-btn');
  assert((await page.locator('#toast').innerText()).includes('配置已保存，但重新读取失败'));
  assert.equal(await page.evaluate(() => mockServerConfig.forcedUsePolicyV1.reminderIntervalMinutes), 50);
  assert.equal(await page.evaluate(() => remoteConfig.forcedUsePolicyV1.reminderIntervalMinutes), 45);
  await page.evaluate(() => { mockReadFailure = false; mockStaleRead = true; });
  await page.click('#save-autonomy-btn');
  assert((await page.locator('#toast').innerText()).includes('配置已保存，但重新读取失败'));
  assert.equal(await page.evaluate(() => remoteConfig.forcedUsePolicyV1.reminderIntervalMinutes), 45, 'stale read cannot replace configuration');
  await page.evaluate(() => { mockStaleRead = false; mockSwitchProfileOnWrite = true; });
  await page.click('#save-autonomy-btn');
  assert.deepEqual(await page.evaluate(() => remoteConfig), { otherProfile: true }, 'late save cannot overwrite another profile');
  const beforeFiles = await page.evaluate(() => ({config:mockServerConfig,version:mockVersion}));
  await page.reload();
  await openTestProfile(beforeFiles);
  await page.evaluate(() => {
    document.querySelectorAll('.page').forEach(node => node.classList.remove('active'));
    document.getElementById('page-system-management').classList.add('active');
    cloudSystemManagementActiveTab='config-files';
    syncSystemManagementTabs();
    document.getElementById('access-config-domain').value='publicAccess';
    document.getElementById('rules-config-scope-user').checked=true;
  });
  const downloaded = page.waitForEvent('download');
  await page.click('#rules-access-config-export-btn');
  const exportFile = await downloaded;
  const exported = JSON.parse(readFileSync(await exportFile.path(),'utf8'));
  assert.deepEqual(exported.profileConfig.quota.restConfig,{...daily,dailyReminderEnabled:false,weeklyFirstReminderMinutes:840});
  exported.profileConfig.quota.restConfig.weeklyFirstReminderMinutes = 900;
  async function importOnlyRepeat(minutes) {
    exported.profileConfig.quota.restConfig.repeatReminderMinutes = minutes;
    const chooser = page.waitForEvent('filechooser');
    await page.click('#rules-access-config-import-btn');
    await (await chooser).setFiles({name:'isolated-rest.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(exported))});
    await page.locator('label').filter({hasText:'重复提醒间隔'}).locator('input[type=checkbox]').check();
    await page.click('#acct-config-import-apply');
    await page.waitForFunction(value => mockServerConfig.restConfig.repeatReminderMinutes === value,minutes);
    await page.locator('#acct-config-import-apply').waitFor({state:'detached'});
    assert.deepEqual(await page.evaluate(() => mockSaved.at(-1).data),{restConfig:{repeatReminderMinutes:minutes}});
  }
  await importOnlyRepeat(60);
  await importOnlyRepeat(30);
  assert.deepEqual(await page.evaluate(() => remoteConfig.restConfig),{...daily,dailyReminderEnabled:false,weeklyFirstReminderMinutes:840});
  console.log('Daily rest UI: independent save, reload, off, config export/import, stale responses, desktop and narrow PASS');
} finally { await browser.close(); }
