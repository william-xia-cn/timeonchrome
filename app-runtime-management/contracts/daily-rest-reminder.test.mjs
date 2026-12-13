import assert from 'node:assert/strict';
import fs from 'node:fs';
import {projectSharedAccessPolicyV2,createSharedAccessPolicyIdentityV2,canonicalSharedAccessPolicyV2} from './dist/shared-access.js';
import {dailyRestThresholdSeconds,projectDailyRestReminderV1 as project,validateDailyRestReminderV1 as validate} from './dist/daily-rest-reminder.js';
const v2=projectSharedAccessPolicyV2({},8,123);
const identity=await createSharedAccessPolicyIdentityV2(v2);
const cfg={dailyReminderEnabled:true,firstReminderMinutes:90,repeatReminderMinutes:30};
const rule=project(cfg,identity);
validate(rule,identity);
assert.deepEqual(v2,projectSharedAccessPolicyV2({restConfig:cfg},8,123));
assert.throws(()=>canonicalSharedAccessPolicyV2({...v2,restConfig:cfg}));
for(const old of [undefined,{}, {...cfg,dailyReminderEnabled:false},{firstReminderMinutes:120,repeatReminderMinutes:60}])
  assert.equal(project(old,identity).enabled,false);
for(const bad of [{dailyReminderEnabled:1},{firstReminderMinutes:0},{repeatReminderMinutes:null},{repeatReminderMinutes:1441},{firstReminderMinutes:undefined}])
  assert.throws(()=>project({...cfg,...bad},identity));
for(const bad of [{enabled:false},{action:'exit'},{repeatReminderMinutes:0.5},{revision:'profile-config:9'},{policyIdentity:{...identity,unknown:0}}])
  assert.throws(()=>validate({...rule,...bad}));
assert.throws(()=>validate(rule,{...identity,stage:'shared'}));
assert.throws(()=>validate(rule,{...identity,policyHash:'0'.repeat(64)}));
for(const {first,repeat,used,threshold} of JSON.parse(fs.readFileSync(new URL('./daily-rest-reminder.vectors.json',import.meta.url)))){
  const candidate=project({...cfg,firstReminderMinutes:first,repeatReminderMinutes:repeat},identity);
  assert.deepEqual(used.map(s=>dailyRestThresholdSeconds(candidate,s)),threshold);
}
console.log('daily-rest-reminder-v1 PASS');
