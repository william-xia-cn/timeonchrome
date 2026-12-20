import assert from 'node:assert/strict';
import { availableBudget, readSlots } from '../../extension/popup/time-summary.js';
import { badgeReading } from '../../extension/product/time-badge.js';
import { displayUsageForWeek } from '../../workers/src/services/usagePlanDisplay.mjs';

const today = '2026-12-20';
const free = (start,end) => ({start,end,open:['rest']});
const snapshot = {
  today,minute:1390,week:{weekRest:960},
  days:[{date:today,budgets:{rest:{standard:180}},routines:[free(1380,1410),free(1410,1440)]}],
  occupancy:{days:{[today]:{dailyRemainingSeconds:800}},weekRemainingSeconds:420},
  balance:{confirmed:true}
};
assert.equal(readSlots(snapshot).free,undefined);
const slots = readSlots(snapshot,[{date:'2026-12-21',routines:[
  {start:0,end:745,open:[]},free(745,775),free(775,805)
]}]);
assert.equal(slots.current.start,1380);
assert.deepEqual([slots.free.offset,slots.free.start,slots.free.end],[1,745,805]);
assert.equal(availableBudget(snapshot),420);
snapshot.balance.confirmed=false;
assert.equal(availableBudget(snapshot),null);
snapshot.occupancy.weekRemainingSeconds=0;
assert.equal(availableBudget(snapshot),0);
snapshot.balance.confirmed=true;
snapshot.week.weekRest=null;
snapshot.days[0].budgets.rest.standard=null;
assert.equal(availableBudget(snapshot),Infinity);

const chosen={plan:{restSeconds:10800,weekRestSeconds:57600},balance:{dayRemainingSeconds:800,weekRemainingSeconds:420}};
assert.equal(badgeReading('rest',{},chosen).minutes,'7');
assert.equal(badgeReading('composite',{compositeSeconds:4080,borrowedSeconds:480},chosen).minutes,'68');
assert.equal(badgeReading('study',{studySeconds:6480},chosen).minutes,'108');
assert.equal(badgeReading('study',{},null),null);
chosen.balance.weekRemainingSeconds=null;
assert.equal(badgeReading('rest',{},chosen).minutes,'—');
chosen.balance.dayRemainingSeconds=0;
assert.equal(badgeReading('rest',{},chosen).minutes,'0');

const startMs=Date.parse(today+'T12:59:30+08:00'),endMs=startMs+60000;
const source={kind:'web',source:'one',manifestId:'v1',rows:[{id:'a',seconds:60,endMs,category:'blocked'}]};
const day={date:today,members:new Map([['v1',[{id:'a',startMs,endMs,durationSeconds:60}]]]),
  manifests:[source,source,{kind:'application',source:'two',rows:[
    {seconds:60,category:'rest',duplicateWeb:true},{seconds:45,category:'unclassified'},{seconds:50,category:'study'}
  ]}],applicationHours:[{hour:10,restSeconds:0,compositeSeconds:45}]};
const confirmed={status:'confirmed',actualRestSeconds:60,actualCompositeSeconds:45};
const read=()=>displayUsageForWeek({days:[day]},{days:{[today]:confirmed}})[today];
assert.deepEqual(read().web.map(row=>[row.hour,row.restSeconds]),[[12,30],[13,30]]);
assert.equal(read().computerStudySeconds,50);
assert.equal(read().application[0].compositeSeconds,45);
day.applicationHours.push({...day.applicationHours[0]});
assert.equal(read().application,null);
day.members.clear();
assert.equal(read().web,null);
confirmed.actualRestSeconds=61;
assert.equal(read(),undefined);
confirmed.actualRestSeconds=60;
confirmed.status='unknown';
assert.equal(read(),undefined);
console.log('PASS Popup、驻留图标与按小时展示投影');
