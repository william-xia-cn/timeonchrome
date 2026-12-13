'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');

async function fixture() {
  const { createDailyRestReminder } = await import('../../extension/product/daily-rest-reminder.js');
  const { validateSharedBrowserActivityV2 } = await import('../../extension/core/shared-contracts/1.58.0/shared-reminder-lifecycle.js');
  const data = { cloud_profile_id: 'child', cloud_device_id: 'device', cloud_profile_config_version: 9,
    guardian_config: { restConfig: { dailyReminderEnabled: true, firstReminderMinutes: 90, repeatReminderMinutes: 30 } } };
  const now = Date.parse('2026-12-13T23:59:50+08:00');
  const f = { data, now, rule: data.guardian_config.restConfig, sent: [], wire: [], used: 5400,
    active: true, managed: false, connected: false, monitored: true, lease: null, shared: false, round: null,
    policy: { schemaVersion: 2, stage: 'shared', revision: 'profile-config:9', forcedUsePolicyV1: null } };
  let seq = 0;
  const deps = {
    read: async () => structuredClone(data), write: async values => Object.assign(data, structuredClone(values)),
    monitor: () => f.monitored, nativeMarker: async () => f.managed, nativeConnected: () => f.connected, shared: () => f.shared,
    readUsage: async ({ date }) => ({ ok: true, date, scope: { childId: data.cloud_profile_id, deviceId: data.cloud_device_id },
      usage: { restSeconds: f.used }, local: { today: { complete: true } }, ...f.model }),
    readRound: async () => ({ ok: true, roundId: f.round }),
    sample: async () => ({ active: f.active, presentationEligible: f.active, key: 'active-tab', tabId: 8, quotaBucket: 'rest', ...f.fact }),
    send: async (tab, fact) => {
      assert.equal(tab, 8);
      if (fact.type === 'DISMISS_DAILY_REST_NOTICE') { f.dismissed = fact.token; return; }
      assert.equal(fact.type, 'SHOW_DAILY_REST_NOTICE');
      f.sent.push(fact);
      return f.reply ? f.reply(fact) : { ok: true, visible: true, token: fact.token };
    },
    readPolicy: async () => ({ ok: true, policy: f.policy }), dailyLease: () => f.lease,
    policyIdentity: async ({ schemaVersion, stage, revision }) => ({ schemaVersion, stage, revision, policyHash: 'a'.repeat(64), effectiveAtMs: 0 }),
    report: async (value, options) => {
      assert.equal(options.restOnly, true);
      assert.equal(options.current(), true);
      f.current = options.current;
      f.wire.push(validateSharedBrowserActivityV2(value));
      return { ok: true };
    },
    nextSequence: () => ++seq, uuid: () => 'test-' + (++seq), now: () => f.now,
  };
  f.restart = () => Object.assign(f, createDailyRestReminder(deps));
  f.restart();
  return f;
}

test('first and highest crossed band, parallel deduplication, persistence, no catch-up on edit', async () => {
  const f = await fixture();
  for (const value of [5399,5400,7199,7200,10923]) {
    f.used = value;
    await Promise.all([f.tick(), f.tick()]);
    f.restart();
  }
  assert.deepEqual(f.sent.map(row => row.minutes), [90,120,182]);
  assert.equal(f.data.daily_rest_notice_v1[0].through, 180 * 60);
  f.rule.firstReminderMinutes = 70;
  f.rule.repeatReminderMinutes = 20;
  await f.tick();
  f.used = 190 * 60;
  await f.tick();
  assert.deepEqual(f.sent.map(row => row.minutes), [90,120,182,190]);
});

test('only explicit valid rule and trusted active rest are eligible', async () => {
  const f = await fixture();
  for (const value of [undefined, false, 1]) { f.rule.dailyReminderEnabled = value; await f.tick(); }
  f.rule.dailyReminderEnabled = true;
  for (const value of [null, 0, 2.5, 1441, '10']) { f.rule.firstReminderMinutes = value; await f.tick(); }
  f.rule.firstReminderMinutes = 90;
  for (const value of [undefined, 0, null, 1441]) { f.rule.repeatReminderMinutes = value; await f.tick(); }
  f.rule.repeatReminderMinutes = 30;
  for (const model of [{ ok: false }, { date: '2026-12-12' }, { scope: null }, { localCacheUsed: true },
      { local: { today: { complete: false } } }, { usage: { restSeconds: null } }]) {
    f.model = model; await f.tick();
  }
  f.model = {};
  f.data.cloud_local_config = { restConfig: { dailyReminderEnabled: false } };
  await f.tick();
  delete f.data.cloud_local_config;
  for (const fact of [{active:false}, {presentationEligible:false}, {quotaBucket:'study'}]) {
    f.fact = fact; await f.tick();
  }
  f.fact = {};
  assert.equal(f.sent.length, 0);
  await f.tick();
  assert.equal(f.sent.length, 1);
});

test('hidden, failed or stale receipt retries without completing the band, revoked notice dismissed', async () => {
  const f = await fixture();
  for (const reply of [() => null, () => { throw Error('offline'); }, a => ({ok:true,visible:false,token:a.token}),
    () => ({ ok:true, visible:true, token:'old' }), a => {
      f.rule.dailyReminderEnabled = false;
      f.onChanged({ guardian_config: {} }, 'local');
      return {ok:true,visible:true,token:a.token};
    }]) {
    f.reply = reply;
    await f.tick();
    assert.equal(f.data.daily_rest_notice_v1[0].through, 0);
  }
  assert.equal(f.dismissed, f.sent.at(-1).token);
  f.rule.dailyReminderEnabled = true; f.reply = null;
  await f.tick();
  assert.equal(f.data.daily_rest_notice_v1[0].through, 5400);
});

test('scope, identity and Beijing midnight guard late visibility, restart and switching back', async () => {
  const f = await fixture();
  f.reply = a => { f.data.cloud_profile_id = 'sibling'; return {ok:true, visible:true, token:a.token}; };
  await f.tick();
  assert.equal(f.data.daily_rest_notice_v1[0].through, 0);
  f.reply = null;
  await f.tick();
  f.data.cloud_profile_id = 'child';
  await f.tick();
  f.data.cloud_device_id = 'other';
  await f.tick();
  f.data.cloud_device_id = 'device';
  await f.tick();
  assert.equal(f.sent.length, 4);
  f.now += 10000;
  await f.tick();
  assert.equal(f.sent.length, 5);
  assert.equal(f.data.daily_rest_notice_v1[0].date, '2026-12-14');
});

test('visible forced prompt supersedes current band only in same scope', async () => {
  const f = await fixture();
  f.round = 'pending'; await f.tick();
  assert.equal(f.data.daily_rest_notice_v1[0].through, 0);
  const admission = { identityKey: '["child","device"]', dateKey: '2026-12-13' };
  f.onVisible({ ...admission, dateKey: '2026-12-12' });
  await f.tick();
  assert.equal(f.data.daily_rest_notice_v1[0].through, 0);
  f.onVisible(admission); f.round = null;
  await f.tick();
  assert.equal(f.data.daily_rest_notice_v1[0].through, 5400);
  assert.equal(f.sent.length, 0);
  f.used = 7200; await f.tick();
  assert.equal(f.sent.length, 1);
});

test('managed, disconnected, shared or uncertain ownership never takes over locally', async () => {
  const f = await fixture();
  f.managed = true; await f.tick();
  f.managed = false; f.connected = true; await f.tick();
  f.connected = false; f.shared = true; await f.tick();
  f.shared = false; f.managed = undefined; await f.tick();
  assert.equal(f.sent.length, 0);
});

test('daily-only Native gets scoped active rest or inactive via V2, no reasons or independent round', async () => {
  const f = await fixture();
  f.managed = true; f.connected = true;
  await f.pollActivity();
  assert.equal(f.wire.length, 0);
  f.lease = 'daily-lease';
  await f.pollActivity();
  f.onChanged({ cloud_device_token: {} }, 'local');
  assert.equal(f.current(), false);
  f.active = false;
  await f.pollActivity();
  f.active = true;
  f.fact = { quotaBucket:'study' };
  await f.pollActivity();
  assert.deepEqual(f.wire.map(row => [row.status, row.quotaBucket, row.reasonCodes, row.independentRoundId]),
    [['active','rest',[],null],['inactive',null,[],null],['inactive',null,[],null]]);
  assert.equal(f.wire[0].ruleScopeKey, f.wire[0].policyIdentity.policyHash);
  f.policy.forcedUsePolicyV1 = { enabled: true }; await f.pollActivity();
  f.policy.forcedUsePolicyV1 = null; f.policy.stage = 'legacy'; await f.pollActivity();
  f.policy.stage = 'shared'; f.policy.revision = 'profile-config:8'; await f.pollActivity();
  f.policy.revision = 'profile-config:9'; f.shared = true; await f.pollActivity();
  f.shared = false; f.rule.dailyReminderEnabled = false; await f.pollActivity();
  assert.equal(f.wire.length, 3);
  assert.equal(f.sent.length, 0);
});
