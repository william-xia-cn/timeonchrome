import assert from 'node:assert/strict';
import { restStatus } from '../../extension/product/rest-status.js';
const date='2026-12-21';
const now=Date.parse(date+'T12:50:00+08:00');
const plan={rest:[[745,780],[780,805],[1140,1260]],restSeconds:7200,weekRestSeconds:4260};
const balance={date,confirmed:true,dayRemainingSeconds:7200,weekRemainingSeconds:4260};
const base={date,minute:770,balance,plan};
const check=(s={},config={},session={currentMode:'rest'},t=now)=>restStatus({...base,...s},config,session,t);
assert.equal(check().state,'open');
assert.match(check().detail,/35 分钟/);
assert.match(check({}, {}, {currentMode:'study'}).detail,/需确认/);
assert.doesNotMatch(check({}, {}, {currentMode:'study',restExitGraceUntilMs:now+1}).detail,/需确认/);
assert.doesNotMatch(check({}, {autonomyConfig:{restrictedEntryConfirmationRequired:false}}, {currentMode:'study'}).detail,/需确认/);
for (const [minute,state] of [[744,'closed'],[745,'open'],[804,'open'],[805,'closed']]) {
 assert.equal(check({minute},{autonomyConfig:{timeWindowAdvisoryEnabled:true}}, {},now+60000*(minute-770)).state,state);
}
for (const key of ['dayRemainingSeconds','weekRemainingSeconds']) {
 assert.equal(check({balance:{...balance,[key]:0}}).state,'exhausted');
 assert.equal(check({balance:{...balance,[key]:null}}).state,'unknown');
}
for(const input of [{date:'2026-12-20'},{minute:769},{fallback:true},{balance:null},{balance:{...balance,date:'2026-12-20'}},{balance:{...balance,confirmed:false}}]) assert.equal(check(input).state,'unknown');
assert.equal(restStatus(null,{},{}).state,'unknown');
assert.equal(check({},{enabled:false}).state,'unknown');
assert.equal(check({}, {}, {currentMode:'locked'}).state,'closed');
assert.equal(check({}, {}, {currentMode:'paused'}).state,'unknown');
assert.equal(check({}, {dailyOnlineQuota:120}).state,'unknown');
assert.equal(check({}, {dailyOnlineQuota:0}).state,'open');
assert.equal(check({}, {downtimeConfig:{enabled:true}}).state,'unknown');
const downtimeConfig={schemaVersion:1,enabled:true,windowsByWeekday:{monday:[{start:'12:00',end:'14:00'}]},allowedWebsiteTypes:[],allowedApplicationTypes:[]};
assert.equal(check({}, {downtimeConfig}).state,'closed');
assert.equal(check({}, {downtimeConfig:{...downtimeConfig,allowedWebsiteTypes:['restricted']}}).state,'open');
assert.equal(check({plan:{...plan,restSeconds:null,weekRestSeconds:null},balance:{...balance,dayRemainingSeconds:null,weekRemainingSeconds:null}}).state,'open');
console.log('PASS: shared rest display, time edges, downtime, confirmation, unknown, day/week amounts');
