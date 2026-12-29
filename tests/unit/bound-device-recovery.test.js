'use strict';

const assert = require('node:assert/strict');
const { fixture, json, A, B } = require('./ledger-binding-isolation.test.js');

const recoveryState = 'cloud_device_recovery_state_v1';
const boundState = 'cloud_bound_device_recovery_v1';
const originalBinding = {
  cloud_device_token: A.device_token, cloud_device_id: A.device_id, cloud_profile_id: A.profile_id,
};
const acceptedConsent = { accepted: true, policyVersion: '2026-06-22' };
const options = { windows: true, identity: 'synthetic-chrome-identity' };
const pending = { status: 'PENDING_CLOUD_CONFIRMATION', recoveryRequestId: 'request-1', recoveryPollToken: 'poll-1' };
const replacementToken = 'synthetic-approved-A';
const recovered = {
  status: 'RECOVERED', device_token: replacementToken, device_id: A.device_id, profile_id: A.profile_id,
};

function browser(values = originalBinding, activationOptions = options) {
  return fixture({ privacy_consent_v1: acceptedConsent, ...values }, activationOptions);
}

function unauthorized() {
  return json({ error: 'Invalid device token' }, 401);
}

function connect(client, behavior = {}) {
  const calls = [];
  client.hook(request => {
    const url = new URL(request.url);
    calls.push(url.pathname);
    if (url.pathname === '/device/heartbeat') {
      return behavior.heartbeat ? behavior.heartbeat(request) : unauthorized();
    }
    if (url.pathname === '/device/recover/targeted') {
      assert.equal(request.method, 'POST');
      assert.equal(request.headers.Authorization, undefined);
      assert.equal(request.body.recoveryDeviceId, A.device_id);
      assert.equal(request.body.recoveryProfileId, A.profile_id);
      assert.equal(request.body.chromeIdentityId, options.identity);
      return behavior.bootstrap ? behavior.bootstrap() : json(pending, 202);
    }
    if (url.pathname === '/device/recover/status') {
      assert.equal(url.searchParams.get('requestId'), pending.recoveryRequestId);
      assert.equal(url.searchParams.get('pollToken'), pending.recoveryPollToken);
      return behavior.poll ? behavior.poll() : json({ status: 'pending' });
    }
    if (behavior.other) return behavior.other(request, url);
    assert.fail(`Unexpected cloud request ${url.pathname}`);
  });
  return calls;
}

async function trigger(client, afterRecoveredSync) {
  await client.cloud.sendHeartbeat(afterRecoveredSync);
  client.advance(300001);
}

async function normalRecovery() {
  let client = browser();
  await client.bind(A);
  await client.settle(A);
  const raw = structuredClone(client.values.usage_segments_v1);
  const queue = structuredClone(client.values.segment_sync_outbox_v1);
  const calls = connect(client);
  await trigger(client);
  assert.deepEqual(calls, ['/device/heartbeat']);
  assert.equal(client.values[recoveryState].status, 'heartbeat_unauthorized');

  client = browser(structuredClone(client.values));
  const resumed = connect(client, {
    heartbeat: request => request.headers.Authorization === `Bearer ${replacementToken}` ? json({ success: true }) : unauthorized(),
    poll: () => json(recovered),
  });
  await trigger(client);
  assert.deepEqual(resumed, ['/device/heartbeat', '/device/recover/targeted']);
  assert.equal(client.values.cloud_device_token, A.device_token);
  assert.equal(client.values[recoveryState].status, 'pending_cloud_confirmation');
  assert.equal(client.values[recoveryState].profileId, A.profile_id);
  assert.equal(client.values[recoveryState].deviceId, A.device_id);
  assert.ok(client.values[recoveryState].lastAttemptAt);
  let followups = 0;
  await trigger(client, () => { followups++; });
  assert.deepEqual(resumed.slice(2), ['/device/heartbeat', '/device/recover/status', '/device/heartbeat']);
  assert.equal(followups, 1);
  assert.equal(client.values.cloud_device_token, replacementToken);
  assert.equal(client.values[recoveryState].status, 'recovered');
  assert.ok(client.values[recoveryState].lastPollAt);
  assert.equal(client.values[boundState], null);
  assert.deepEqual(client.values.usage_segments_v1, raw);
  assert.deepEqual(client.values.segment_sync_outbox_v1, queue);
  assert.doesNotMatch(JSON.stringify(client.values.cloud_connection_state_v1), /poll-1/);
}

async function offlineBetweenFailures() {
  const client = browser();
  let mode = 'unauthorized';
  const calls = connect(client, {
    heartbeat: () => mode === 'offline' ? json({ error: 'Unavailable' }, 503) : unauthorized(),
    other: () => unauthorized(),
  });
  await trigger(client);
  mode = 'offline';
  await trigger(client);
  assert.equal(client.values[recoveryState].status, 'idle');
  mode = 'unauthorized';
  await assert.rejects(client.cloud.cloudRequest('GET', '/device/config'), error => error.status === 401);
  await trigger(client);
  assert.ok(!calls.includes('/device/recover/targeted'));
  await trigger(client);
  assert.equal(calls.filter(path => path === '/device/recover/targeted').length, 1);
}

async function terminalReceipt(receipt, expectedStatus) {
  const client = browser();
  const calls = connect(client, { poll: () => json(receipt) });
  for (let tick = 0; tick < 8; tick++) await trigger(client);
  assert.equal(client.values.cloud_device_token, A.device_token);
  assert.equal(client.values[recoveryState].status, expectedStatus);
  assert.equal(calls.filter(path => path === '/device/recover/targeted').length, 1);
  assert.equal(calls.filter(path => path === '/device/recover/status').length, 1);
}

async function consumedClaim({ loseResponse, failedStorage }) {
  let client = browser();
  let polls = 0;
  let approvals = 0;
  let failWrite = failedStorage;
  const behavior = {
    bootstrap: () => { approvals++; return json(pending, 202); },
    poll: () => {
      polls++;
      if (polls === 1 && loseResponse) throw new TypeError('Synthetic response lost');
      if (polls === 1 && failedStorage) return json(recovered);
      return json({ status: 'recovered' });
    },
  };
  connect(client, behavior);
  const originalSet = client.chrome.storage.local.set.bind(client.chrome.storage.local);
  client.chrome.storage.local.set = items => {
    if (items.cloud_device_token === replacementToken && failWrite) {
      failWrite = false;
      throw new Error('Synthetic credential write failure');
    }
    return originalSet(items);
  };
  for (let tick = 0; tick < 3; tick++) await trigger(client);
  assert.equal(client.values[recoveryState].status, failedStorage ? 'credential_save_failed' : 'pending_cloud_confirmation');
  assert.equal(client.values.cloud_device_token, A.device_token);
  client = browser(structuredClone(client.values));
  connect(client, behavior);
  for (let tick = 0; tick < 12; tick++) await trigger(client);
  assert.equal(client.values[recoveryState].status, 'credential_claim_unconfirmed');
  assert.equal(client.values[boundState].receipt, null);
  assert.equal(client.values.cloud_device_token, A.device_token);
  assert.equal(approvals, 2);
  assert.equal(polls, 3);
}

async function oldWorkerAndOtherPlatforms() {
  const legacy = browser();
  const calls = connect(legacy, { bootstrap: () => json({ error: 'Route not found' }, 404) });
  for (let tick = 0; tick < 5; tick++) await trigger(legacy);
  assert.equal(calls.filter(path => path === '/device/recover/targeted').length, 1);
  assert.equal(legacy.values[recoveryState].status, 'targeted_recovery_unavailable');
  assert.equal(legacy.values.cloud_device_token, A.device_token);

  const withoutWindows = fixture(originalBinding);
  const outside = connect(withoutWindows);
  await trigger(withoutWindows);
  await trigger(withoutWindows);
  assert.deepEqual(outside, ['/device/heartbeat', '/device/heartbeat']);
  assert.equal(withoutWindows.values[boundState], undefined);
}

async function bindingChangedWhilePolling() {
  const client = browser();
  connect(client, { poll: async () => {
    assert.equal((await client.bind(B)).success, true);
    return json(recovered);
  } });
  for (let tick = 0; tick < 3; tick++) await trigger(client);
  assert.equal(client.values.cloud_device_token, B.device_token);
  assert.equal(client.values.cloud_profile_id, B.profile_id);
  assert.equal(client.values.cloud_device_id, B.device_id);
  assert.equal(client.values[boundState], null);
  assert.equal(client.values[recoveryState].status, 'idle');
}

async function chromeIdentityChangedWhilePolling() {
  const client = browser();
  connect(client, { poll: () => {
    client.chrome.identity.getProfileUserInfo = async () => ({ id: 'synthetic-other-chrome-identity' });
    return json(recovered);
  } });
  for (let tick = 0; tick < 4; tick++) await trigger(client);
  assert.equal(client.values.cloud_device_token, A.device_token);
  assert.equal(client.values[recoveryState].status, 'recovery_target_changed');
  assert.equal(client.values[boundState].receipt, null);
}

async function overlappingHeartbeats() {
  const client = browser();
  const calls = connect(client);
  await Promise.all([trigger(client), trigger(client)]);
  assert.deepEqual(calls, ['/device/heartbeat']);
  await Promise.all([trigger(client), trigger(client)]);
  assert.deepEqual(calls.slice(1), ['/device/heartbeat', '/device/recover/targeted']);
}

async function ordinaryClaimWithoutCredentials(knownTarget) {
  const client = browser({
    ...(knownTarget ? { cloud_profile_id: A.profile_id, cloud_device_id: A.device_id } : {}),
    cloud_device_recovery_request_id: pending.recoveryRequestId,
    cloud_device_recovery_poll_token: pending.recoveryPollToken,
    [recoveryState]: { status: 'pending_cloud_confirmation' },
  });
  const calls = connect(client, {
    poll: () => json({ status: 'recovered' }),
    bootstrap: () => json({ status: 'NO_CANDIDATE' }),
  });
  await trigger(client);
  assert.equal(client.values[recoveryState].status, 'credential_claim_unconfirmed');
  assert.equal(client.values.cloud_device_recovery_request_id, null);
  assert.equal(client.values.cloud_device_recovery_poll_token, null);
  for (let tick = 0; tick < 5; tick++) await trigger(client);
  assert.deepEqual(calls, knownTarget ? ['/device/recover/status', '/device/recover/targeted'] : ['/device/recover/status']);
  assert.equal(client.values.cloud_device_token, undefined);
}

async function ordinaryWrongTarget() {
  const client = browser({
    cloud_profile_id: A.profile_id, cloud_device_id: A.device_id,
    cloud_device_recovery_request_id: pending.recoveryRequestId,
    cloud_device_recovery_poll_token: pending.recoveryPollToken,
    [recoveryState]: { status: 'pending_cloud_confirmation' },
  });
  const calls = connect(client, { poll: () => json({ ...recovered, device_id: B.device_id }) });
  for (let tick = 0; tick < 4; tick++) await trigger(client);
  assert.deepEqual(calls, ['/device/recover/status']);
  assert.equal(client.values[recoveryState].status, 'recovery_target_mismatch');
  assert.equal(client.values.cloud_device_token, undefined);
  assert.equal(client.values.cloud_device_id, A.device_id);
}

async function unavailableTargetedEndpoint() {
  const client = browser();
  let serviceAvailable = false;
  let attempts = 0;
  connect(client, { bootstrap: () => {
    attempts++;
    return serviceAvailable ? json(pending, 202) : json({ error: 'Synthetic unavailable' }, 503);
  } });
  for (let tick = 0; tick < 6; tick++) await trigger(client);
  assert.equal(attempts, 2);
  serviceAvailable = true;
  client.advance(24 * 60 * 60 * 1000);
  await trigger(client);
  assert.equal(attempts, 3);
  assert.equal(client.values[recoveryState].status, 'pending_cloud_confirmation');
}

async function ordinaryLateBootstrap(response) {
  const client = browser({});
  let sent = false;
  client.hook(async request => {
    if (!request.url.endsWith('/device/recover/bootstrap')) return json({ success: true });
    sent = true;
    assert.equal((await client.bind(B)).success,true);
    return json(response);
  });
  await trigger(client);
  assert.equal(sent,true);
  assert.equal(client.values.cloud_device_token,B.device_token);
  assert.equal(client.values.cloud_device_id,B.device_id);
  assert.ok(!client.values.cloud_device_recovery_request_id);
  assert.ok(!client.values.cloud_device_recovery_poll_token);
  assert.notEqual(client.values[recoveryState]?.status,'pending_cloud_confirmation');
}

async function run() {
  await ordinaryLateBootstrap(pending);
  await ordinaryLateBootstrap(recovered);
  await ordinaryLateBootstrap({status:'DEVICE_UNBOUND'});
  await normalRecovery();
  await offlineBetweenFailures();
  await terminalReceipt({ ...recovered, profile_id: B.profile_id }, 'recovery_target_mismatch');
  await terminalReceipt({ ...recovered, device_id: B.device_id }, 'recovery_target_mismatch');
  await terminalReceipt({ status: 'ignored' }, 'ignored');
  await terminalReceipt({ status: 'expired', code: 'RECOVERY_TARGET_CHANGED' }, 'expired');
  await consumedClaim({ loseResponse: true });
  await consumedClaim({ failedStorage: true });
  await oldWorkerAndOtherPlatforms();
  await bindingChangedWhilePolling();
  await chromeIdentityChangedWhilePolling();
  await overlappingHeartbeats();
  await unavailableTargetedEndpoint();
  await ordinaryClaimWithoutCredentials(true);
  await ordinaryClaimWithoutCredentials(false);
  await ordinaryWrongTarget();
  console.log('PASS 19 bound and legacy Windows recovery scenarios');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
