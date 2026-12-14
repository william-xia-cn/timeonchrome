const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const devices = require('./app-runtime-devices');
const source = fs.readFileSync(`${__dirname}/app-runtime.js`, 'utf8');
function harness(platform, runtime) {
  const elements = new Map();
  const $ = (id) => {
    if (!elements.has(id)) elements.set(id, { value: '', hidden: false, textContent: '', open: true, removeAttribute(key) { delete this[key]; } });
    return elements.get(id);
  };
  $('#pair-platform').value = platform;
  $('#pair-default-child').value = '0';
  const ctx = vm.createContext({ $, AppRuntimeDevices: devices, state: {}, clearInterval() {}, mock: false, runtime,
    RUNTIME_API: 'https://example.test', childFromIndex: () => ({ id: 'fixture-child' }),
    showCode: (_kind, code) => { $('#pair-code').textContent = code; }, Date });
  vm.runInContext(source.slice(source.indexOf('  let pairingGeneration'), source.indexOf('  function showCode')), ctx);
  return { $, run: () => vm.runInContext('createPairing()', ctx), reset: () => vm.runInContext('resetPairing()', ctx) };
}
async function main() {
  assert.equal(devices.osLabel({ platform: 'macos', windowsVersion: 'macOS 15' }), 'macOS 15');
  assert.equal(devices.osLabel({ osVersion: 'macOS 16', windowsVersion: 'legacy' }), 'macOS 16');
  assert.equal(devices.syncAt({ lastSyncAtMs: 12, lastUploadAtMs: 9 }), 12);
  assert.equal(devices.syncAt({ lastUploadAtMs: 9 }), 9);
  assert.equal(devices.accountStatus({ sessionActive: false }), '会话未活动');
  assert.match(devices.productBlockStatus({ platform: 'windows', policyState: 'applied' }), /未覆盖/);
  assert.match(devices.productBlockStatus({ platform: 'windows', productBlockingCapability: 'reported', policyState: 'pending' }), /尚未生效/);
  assert.match(devices.productBlockStatus({ platform: 'windows', productBlockingCapability: 'reported', policyState: 'applied' }), /实机验收/);
  assert.equal(devices.accountStatus({}), '会话状态未报告');
  const adoption={protected:true,assignmentVersion:3,programInstancePolicy:{assignmentVersion:3,
    currentState:'accepted',catalogVersion:7,receivedAtMs:1000}};
  assert.match(devices.programPolicyStatus(adoption,1001),/已接纳 v7.*不代表实际结束/);
  assert.match(devices.programPolicyStatus({policyState:'applied'},1001),/未报告/);
  assert.match(devices.programPolicyStatus({...adoption,assignmentVersion:4},1001),/失效/);
  assert.match(devices.programPolicyStatus(adoption,601001),/失效/);
  assert.match(devices.programPolicyStatus(adoption,999),/失效/);
  for(const [currentState,label] of Object.entries({pending:'等待接纳',partial:'部分会话',unsupported:'未支持',noSession:'无活动会话',unknown:'未确认'}))
    assert.match(devices.programPolicyStatus({...adoption,programInstancePolicy:{...adoption.programInstancePolicy,currentState}},1001),new RegExp(label));
  assert.match(devices.programPolicyStatus({...adoption,programInstancePolicy:{...adoption.programInstancePolicy,catalogVersion:'7'}},1001),/未确认/);
  const native={...adoption,programInstancePolicy:{assignmentVersion:3,receivedAtMs:1000,model:'nativeApplication',
    currentState:'reported',configurationVersion:7,latestResult:null}};
  assert.match(devices.programPolicyStatus(native,1001),/实际动作未报告/);
  assert.match(devices.programPolicyStatus(native,601001),/应用执行.*失效/);
  for (const [outcome,label] of Object.entries({terminated:'已确认结束',failed:'执行失败',exit_unconfirmed:'结束未确认'}))
    assert.match(devices.programPolicyStatus({...native,programInstancePolicy:{...native.programInstancePolicy,
      latestResult:{outcome,configurationVersion:6}}},1001),new RegExp(label+'.*动作配置 v6'));
  assert.match(devices.programPolicyStatus({...native,programInstancePolicy:{...native.programInstancePolicy,currentState:'pending'}},1001),/未确认/);
  assert.match(source,/AppRuntimeDevices\.programPolicyStatus\(user\)/);
  // 黑名单与机器同步、旧目录动作分开；终端报告按当前分配和配置核对。
  const now=700000, report={assignmentVersion:3,configurationVersion:8,receivedAtMs:now,currentState:'reported'};
  const item={state:'terminated',nativeId:'editor',resultId:'1'.repeat(32)};
  const target={...adoption,childId:'sample',nativeApplicationControl:{...report,items:[item]}};
  const texts=(user,minimum)=>devices.nativeControlDetails(user,minimum,now).map(line=>line.label).join(' ');
  assert.match(texts(target,8),/应用黑名单 v8.*editor · 已确认关闭/);
  assert.match(texts(target,9),/待采用/);
  assert.match(texts({...target,assignmentVersion:5}),/报告已过期/);
  assert.equal(texts({...target,protected:false}),'');
  assert.doesNotMatch(texts({...target,nativeApplicationControl:{...report,items:[{...item,resultId:null}]}}),/已确认关闭/);
  assert.match(texts({...target,nativeApplicationControl:null,policyState:'applied'}),/未报告/);
  const summary=(users,classification='blocked',policyVersion=8,removed=false)=>
    devices.nativeControlSummary({control:{users,policyVersion}},{classification},8,now,removed);
  const result=(state,change={})=>({...report,state,...change});
  for(const [state,label] of Object.entries({unlinked:'尚未关联',conflict:'关联冲突',ready:'等待运行',
    failed:'关闭失败',exit_unconfirmed:'退出未确认',terminated:'已确认关闭'}))
    assert.match(summary([result(state)]).items[0].label,new RegExp(label));
  const mixed=summary([result('terminated'),result(null,{receivedAtMs:null,currentState:'unknown'}),result('ready')]);
  assert.equal(mixed.accounts,3);
  assert.deepEqual(mixed.items.map(i=>i.label),['已确认关闭 × 1','未报告 × 1','已关联，等待运行 × 1']);
  assert.match(summary([result('terminated',{receivedAtMs:now-600001})]).items[0].label,/过期/);
  assert.match(summary([result('terminated',{receivedAtMs:now+1})]).items[0].label,/过期/);
  for(const change of [{configurationVersion:7},{currentState:'unknown'},{currentState:'pending'},{assignmentVersion:0}])
    assert.doesNotMatch(summary([result('terminated',change)]).items[0].label,/已确认关闭/);
  assert.match(summary([result('terminated')],'blocked',7).items[0].label,/待采用/);
  assert.match(summary([]).items[0].label,/暂无/);
  assert.match(summary([result('revoked')],'other').items[0].label,/已撤销/);
  assert.doesNotMatch(summary([result('revoked')]).items[0].label,/已撤销/);
  assert.doesNotMatch(summary([result('terminated')],'other',8,true).items[0].label,/已确认关闭/);
  assert.equal(devices.releasePath('macos'), null);
  assert.throws(() => devices.pairingName('linux'));
  const calls = [];
  const mac = harness('macos', async (path, options) => { calls.push([path, JSON.parse(options.body)]); return { code: 'fixture', expiresAtMs: 1 }; });
  await mac.run();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ['/v2/module/pairing-codes', { defaultChildId: 'fixture-child', displayName: 'Mac 电脑' }]);
  assert.equal(mac.$('#pair-result').hidden, false);
  assert.equal(mac.$('#download-installer').hidden, true);
  assert.equal(mac.$('#download-installer').href, undefined);
  const win = harness('windows', async (path) => { if (path.includes('releases')) throw new Error('offline'); return { code: 'valid', expiresAtMs: 1 }; });
  await win.run();
  assert.equal(win.$('#pair-code').textContent, 'valid');
  assert.equal(win.$('#pair-result').hidden, false);
  assert.match(win.$('#pair-install-hint').textContent, /配对码仍有效/);
  assert.equal(win.$('#create-pairing').disabled, false);
  const release = harness('windows', async (path) => path.includes('releases') ? { version: '2.6.8' } : { code: 'ok' });
  await release.run();
  assert.equal(release.$('#download-installer').href, 'https://example.test/v1/releases/windows/x64/2.6.8/installer');
  let resolve;
  const stale = harness('macos', () => new Promise((done) => { resolve = done; }));
  const pending = stale.run();
  stale.$('#pair-platform').value = 'windows'; stale.reset();
  resolve({ code: 'stale' }); await pending;
  assert.equal(stale.$('#pair-result').hidden, true);
  assert.equal(stale.$('#pair-code').textContent, '----');
  const failure = harness('macos', async () => { throw new Error('pair failed'); });
  await assert.rejects(failure.run(), /pair failed/);
  assert.equal(failure.$('#create-pairing').disabled, false);
  assert.equal(failure.$('#pair-result').hidden, true);
  console.log('PASS: device labels, account state, Mac/Windows pairing, release failure, stale response, pairing failure');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
