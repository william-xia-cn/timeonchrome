import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { cp, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { once } from 'node:events';

const extensionId = 'jdcancbiocacabbjdkngadmjpjmkdnih';
const protocol = 'usage-plan-execution-v1';
const suffix = randomUUID().replaceAll('-', '');
const hostName = 'com.timeonchrome.plancheck'+suffix;
const registry = 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\'+hostName;
const pipe = 'TimeWhere.UsagePlan.Isolated.'+suffix;

function reg(...args) {
  try { execFileSync('reg.exe',args,{stdio:'ignore',windowsHide:true}); return true; }
  catch(error) { if(error.status===1) return false; throw error; }
}

function start(executable,args) {
  const child = spawn(executable,args,{stdio:['pipe','pipe','inherit'],windowsHide:true});
  const closed = once(child,'close');
  const source = createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]();
  child.stdin.on('error',()=>{});
  return {pid:child.pid, async send(value) {
    child.stdin.write(value+'\n');
    const line = await source.next();
    assert(!line.done,'Windows candidate stopped before replying');
    return JSON.parse(line.value);
  }, async stop() {
    if(child.exitCode===null && child.signalCode===null) child.stdin.end('quit\n');
    const [code] = await closed;
    return code;
  }};
}

const sendJson = (response,status,value) => response.writeHead(status,{'content-type':'application/json','cache-control':'no-store'})
  .end(JSON.stringify(value));

export async function createCandidateIdentity() {
  assert(process.env.PLAN_WINDOWS_BIN && process.env.PLAN_PUBLIC_MANIFEST,
    'PLAN_WINDOWS_BIN and PLAN_PUBLIC_MANIFEST are required');
  const bin = resolve(process.env.PLAN_WINDOWS_BIN);
  const runner = join(bin,'TimeOnChrome.AppRuntime.Core.Tests.dll');
  const key = randomBytes(32).toString('hex');
  const childRunner = start('dotnet',[runner,'derive-user']);
  const {localUserId} = await childRunner.send(key);
  assert.equal(await childRunner.stop(),0);
  return {bin,key,localUserId};
}

export async function startNativeCandidate(scratch,unpacked,manifest,identity,fixture) {
  const output = join(scratch,'native');
  let runner,server,registered=false;
  const reads=[];
  let machineWorker='runtime-fixture';
  const profileId = randomUUID();
  const initial = await fixture.read();
  assert.equal(initial.status,200,JSON.stringify(initial.data));
  const publicManifest = JSON.parse(await readFile(resolve(process.env.PLAN_PUBLIC_MANIFEST),'utf8'));
  assert.equal(typeof publicManifest.key,'string');
  manifest.key = publicManifest.key;
  delete manifest.update_url;
  const nativeClient=join(unpacked,'infra/native-host-client.js');
  const source=await readFile(nativeClient,'utf8');
  assert.equal(source.split("'com.timeonchrome.nativehost'").length,2);
  await writeFile(nativeClient,source.replace("'com.timeonchrome.nativehost'","'"+hostName+"'"));
  await writeFile(join(unpacked,'manifest.json'),JSON.stringify(manifest));
  await writeFile(join(unpacked,'deployment-profile.json'),JSON.stringify({mode:'native-host-development'}));
  const cleanup = async() => {
    try {
      if(registered) {
        assert(reg('delete',registry,'/f'));
        assert(!reg('query',registry));
      }
    } finally {
      try { if(runner) assert.equal(await runner.stop(),0); }
      finally {
        if(server?.listening) {
          server.closeAllConnections();
          await new Promise(done=>server.close(done));
        }
      }
    }
  };
  try {
    await cp(identity.bin,output,{recursive:true,filter:file=>!/^(case-|machine-read-|fixture-run-location\.txt)/.test(basename(file))});
    server=createServer(async(req,res)=>{
      try {
        if(req.method!=='GET'||req.url!==fixture.planPath) return sendJson(res,404,{});
        const credential=req.headers.authorization?.replace(/^Bearer /,'');
        if(credential!==fixture.credential) return sendJson(res,401,{});
        const next=await fixture.read({worker:machineWorker,credential});
        if(next.status===200) reads.push({revision:next.data.revision,usageRevision:next.data.usageRevision,
          digest:next.data.digest,balance:next.data.balance});
        return sendJson(res,next.status,next.data);
      } catch { return sendJson(res,503,{}); }
    });
    await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
    runner=start('dotnet',[join(output,'TimeOnChrome.AppRuntime.Core.Tests.dll')]);
    const {childId,bindingId,policyVersion}=initial.data;
    const ready=await runner.send(JSON.stringify({
      url:'http://127.0.0.1:'+server.address().port+fixture.planPath,token:fixture.credential,childId,bindingId,policyVersion,
      now:fixture.now,profileId,pipe,machineId:fixture.machineId,localUserId:identity.localUserId,
      assignmentVersion:fixture.assignmentVersion,testIdentityKey:identity.key
    }));
    assert(ready.awake,'Windows candidate requires an awake interactive session');
    assert.notEqual(ready.agentPid,ready.servicePid);
    const manifestPath=join(scratch,'native-host.json');
    await writeFile(manifestPath,JSON.stringify({name:hostName,path:join(output,'TimeOnChrome.NativeHost.exe'),
      description:'TimeOnChrome controlled usage-plan candidate',type:'stdio',allowed_origins:['chrome-extension://'+extensionId+'/']}),{flag:'wx'});
    assert(!reg('query',registry));
    assert(reg('add',registry,'/ve','/t','REG_SZ','/d',manifestPath));
    registered=true;
    return {cleanup,profileId,pipe,ready,reads,extensionId,request:runner.send,
      selectMachineWorker:worker=>{machineWorker=worker;},
      proofMatches(scopeProof) {
        const scope=scopeProof?.claims, expected=ready.webProof?.claims;
        return scopeProof?.keyId === ready.webProof?.keyId && scope?.audience==='timeonchrome:shared-web-machine-scope:v2'
          && ['childScopeHash','applicationSourceKey','assignmentVersion'].every(key=>scope[key]===expected[key]);
      },
      proof:ready.webProof,
    };
  } catch(error) { await cleanup(); throw error; }
}

export async function reportCandidateActivity(worker,native,active,sequence) {
  return worker.evaluate(({hostName,profileId,policyIdentity,active,sequence})=>{
    const key='usagePlanFixtureActivity';
    async function report() {
      const state=globalThis[key] ||= {port:chrome.runtime.connectNative(hostName)};
      const request=(messageType,channel,payload)=>new Promise((ok,fail)=>{
        const requestId=crypto.randomUUID();
        const timer=setTimeout(()=>{state.port.onMessage.removeListener(handler);fail(Error(messageType+' timed out'));},10000);
        function handler(reply) {
          if(reply.requestId!==requestId)return;
          clearTimeout(timer);
          state.port.onMessage.removeListener(handler);
          ok(reply);
        }
        state.port.onMessage.addListener(handler);
        state.port.postMessage({protocolVersion:3,requestId,messageType,channel,payload,profileId,
          extensionId:chrome.runtime.id,sentAtMs:Date.now()});
      });
      if(!state.lease) {
        const negotiation=await request('probe','health',{capabilities:['daily-rest-reminder-v1']});
        assertAccepted(negotiation);
        state.lease=negotiation.browserActivityLeaseId;
      }
      return request('reportBrowserActivity','sharedQuota',{schemaVersion:2,leaseId:state.lease,activityId:'fixture-rest-tab',
        sequence,status:active?'active':'inactive',quotaBucket:active?'rest':null,presentationEligible:active,
        policyIdentity,ruleScopeKey:active?'a'.repeat(64):null,reasonCodes:[],independentRoundId:null});
    }
    function assertAccepted(reply) {
      if(!reply.ok||!reply.browserActivityLeaseId) throw Error(reply.errorCode || 'isolated activity lease unavailable');
    }
    return report();
  },{hostName,profileId:native.profileId,policyIdentity:native.ready.planIdentity,active,sequence});
}
