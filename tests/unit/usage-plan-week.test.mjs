import assert from 'node:assert/strict';
import { initialTemplates, clock, generatedWeek, addDays, applies, legacyComparison, END } from '../../workers/src/services/usagePlanCalendar.mjs';
import { materialize, planOperation } from '../../workers/src/services/usagePlan.mjs';

const week = '2026-12-14', friday='2026-12-18', next='2026-12-21';
const time=clock(Date.parse('2026-12-17T12:00:00+08:00'));
const go=(state,operation,at=time,usage)=>planOperation(state,operation,at,usage?.days?
  {[week]:{days:Object.fromEntries(Object.entries(usage.days).map(([date,row])=>[date,{
    status:'confirmed',actualRestSeconds:row.rest,actualCompositeSeconds:row.composite??0,
  }]))}}:usage);
const slot=(id,start,end,attrs={})=>({id,start,end,name:id,icon:'◷',color:'#427d75',open:[],adjustable:true,...attrs});
const fixed=(standard,min=standard,max=standard,adjustable=false)=>({standard,min,max,adjustable});
const clone=structuredClone;
const days=['monday','tuesday','wednesday','thursday','friday','saturday','sunday'];
const w=(start,end)=>({start,end});
const config={
 timeWindows:{daily:Object.fromEntries(days.map((d,i)=>[d,{studyWindows:i===0?[w('08:00','12:00')]:null,
   compositeWindows:i===6?[]:[w('08:00','12:00'),w('12:00','20:00')],
   restWindows:i===5?null:i===6?[w('23:30','24:00')]:i===0?[w('00:00','00:30'),w('18:00','20:00')]:[w('18:00','20:00')]}]))},
 timeQuota:{weekly:{restMinutes:600},daily:Object.fromEntries(days.map(d=>[d,{restMinutes:90,compositeMinutes:60}]))},
};
const template=initialTemplates(config,week);
const original=materialize(template,{},time);
const legacy=legacyComparison(original.weeks[week],config);
assert.equal(legacy.reduce((n,d)=>n+d.difference.study.wasOpen,0),8880);
assert.equal(legacy.reduce((n,d)=>n+d.difference.composite.wasOpen,0),5760);
assert.equal(legacy.reduce((n,d)=>n+d.difference.rest.wasOpen,0),2100);
assert.equal(legacy[0].difference.study.opened,1200);
let minuteCount=0;
for(const [i,d] of original.weeks[week].days.entries()) for(let m=0;m<END;m++){
 const selected=d.routines.filter(r=>r.start<=m&&m<r.end);
 assert.equal(selected.length,1);
 assert.equal(selected[0].open.includes('composite'),i===6 || (m>=480&&m<1200));
 assert.equal(selected[0].open.includes('rest'),i===5 || (i===6?m>=1410:i===0&&m<30 || m>=1080&&m<1200));
 minuteCount++;
}
assert.equal(minuteCount,10080);
assert.deepEqual(materialize(template,original.weeks,time),original);

const a=clone(template.routines[0].value), b=clone(a);
a.days[4]={routines:[slot('study',480,720)],allow:[{start:480,end:720,open:['composite','rest']}],maxAdded:120};
a.days[5]={routines:[slot('late',1380,30)],allow:[],maxAdded:0};
a.days[6]={routines:[],allow:[],maxAdded:0};
b.days[6]={routines:[slot('bad-cross',20,42)],allow:[],maxAdded:0};
const cross=clone(a);cross.days[6]=b.days[6];
assert.throws(()=>go(original,{type:'routine-template',start:friday,template:cross}),{code:'OVERLAPPING_ROUTINE'});
const arranged=go(original,{type:'routine-template',start:friday,template:a}).next;
assert.deepEqual(arranged.weeks[week].days.slice(0,4),original.weeks[week].days.slice(0,4));
assert.equal(arranged.weeks[week].days[5].routines.at(-1).end,1440);
assert.equal(arranged.weeks[week].days[6].routines[0].end,30);
assert.deepEqual(legacyComparison(arranged.weeks[week],config)[4].compatibility,
 [{type:'composite',start:1439,end:1440},{type:'rest',start:1439,end:1440}]);
const range=go(arranged,{type:'simulate-child-insert',date:friday,routine:slot('fun',600,630,{open:['rest']})}).next;
assert.deepEqual(range.weeks[week].days[4].routines.filter(r=>r.start>=480 && r.end<=720).map(r=>[r.start,r.end,r.source]),
 [[480,600,'template'],[600,630,'child'],[630,720,'template']]);
const shortened=clone(a);
shortened.days[4].routines[0].end=690;
const shortenedResult=go(range,{type:'routine-template',start:friday,template:shortened});
assert.equal(shortenedResult.next.weeks[week].days[4].routines.find(r=>r.id==='fun').end,630);
assert.deepEqual(shortenedResult.notices,[]);
const locked=clone(a);
locked.days[4].routines[0].adjustable=false;
const lockedResult=go(range,{type:'routine-template',start:friday,template:locked});
assert.equal(lockedResult.next.weeks[week].days[4].routines.some(r=>r.id==='fun'),false);
assert.equal(lockedResult.notices[0].code,'ADDITION_PERMISSION_CHANGED');
assert.throws(()=>go(lockedResult.next,{type:'simulate-child-insert',date:friday,routine:slot('bad',480,490)}),{code:'ROUTINE_LOCKED'});
assert.throws(()=>go(range,{type:'simulate-child-insert',date:friday,routine:slot('long',480,595)}),{code:'DAILY_ADDITION_LIMIT'});
const limited=clone(a);
limited.days[4].maxAdded=20;
const limitedResult=go(range,{type:'routine-template',start:friday,template:limited});
assert.equal(limitedResult.next.weeks[week].days[4].routines.find(r=>r.id==='fun').end,620);
assert.equal(limitedResult.notices[0].code,'DAILY_ADDITION_LIMIT');
const shift=clone(a);
shift.days[4].routines=[slot('exam',590,610),slot('study',610,720)];
const replaced=go(range,{type:'routine-template',start:friday,template:shift});
assert.deepEqual(replaced.notices,[{code:'TEMPLATE_REPLACED_ADJUSTMENT',date:friday,start:600,end:610}]);
assert.equal(replaced.next.weeks[week].days[4].routines.find(r=>r.id==='fun').start,610);
const restored=go(range,{type:'simulate-child-cancel',date:friday,id:'fun'}).next;
assert.deepEqual(restored.weeks[week].days[4],arranged.weeks[week].days[4]);
const underway=clock(Date.parse(friday+'T10:10+08:00'));
const partial=go(range,{type:'simulate-child-cancel',date:friday,id:'fun'},underway).next;
assert.equal(partial.weeks[week].days[4].routines.find(r=>r.id==='fun').end,610);
assert.throws(()=>go(range,{type:'insert-routine',date:'2026-12-16',routine:slot('old',480,540)}),{code:'PAST_DATE'});
assert.throws(()=>go(range,{type:'simulate-child-insert',date:friday,routine:slot('out-of-grant',730,740)}),{code:'ROUTINE_LOCKED'});

const current=clone(applies(template.budgets,week));
current.days[4].rest=fixed(90,60,150,true);
current.days[5].rest=fixed(120,115,150,true);
current.days[6].rest=fixed(240,0,255,true);
current.days[4].composite=fixed(60,0,90,true);
current.days[5].composite=fixed(75,65,90,true);
current.days[6].composite=fixed(90,60,110,true);
const configured=go(original,{type:'budget-template',start:week,template:current}).next;
const adjusted=go(configured,{type:'simulate-child-budget',date:friday,category:'rest',standard:65}).next;
const ceiling=clone(current); ceiling.days[4].rest.max=75; ceiling.days[4].rest.standard=75;
assert.equal(go(adjusted,{type:'budget-template',start:week,template:ceiling}).next.weeks[week].days[4].budgets.rest.standard,65);
assert.equal(go(adjusted,{type:'budget-template',start:week,template:ceiling,standardEdits:['4:rest']}).next.weeks[week].days[4].budgets.rest.standard,75);
const floor=clone(current);floor.days[4].rest.min=100;floor.days[4].rest.standard=100;
const raised=go(configured,{type:'simulate-child-budget',date:friday,category:'rest',standard:130}).next;
assert.equal(go(raised,{type:'budget-template',start:week,template:floor}).next.weeks[week].days[4].budgets.rest.standard,130);
const linked=go(configured,{type:'simulate-child-budget',date:friday,category:'rest',standard:120,link:true});
assert.deepEqual(linked.next.weeks[week].days.slice(4).map(d=>d.budgets.rest.standard),[120,115,215]);
assert.equal(linked.blockers.length,0);
assert.deepEqual(linked.next.weeks[week].days.slice(0,4),configured.weeks[week].days.slice(0,4));
const composite=go(configured,{type:'simulate-child-budget',date:friday,category:'composite',standard:82,link:true});
assert.equal(composite.next.weeks[week].days[5].budgets.composite.standard,65);
assert.equal(composite.next.weeks[week].days[6].budgets.composite.standard,78);
assert.deepEqual(composite.next.weeks[week].days.map(d=>d.budgets.rest),configured.weeks[week].days.map(d=>d.budgets.rest));
assert.throws(()=>go(original,{type:'simulate-child-budget',date:friday,category:'composite',standard:70,link:true}),{code:'BUDGET_NOT_AUTHORIZED'});
const different=clone(current);different.weekRest=525;
const switched=go(configured,{type:'budget-template',start:next,template:different}).next;
assert.equal(switched.weeks[week].weekRest,600);
assert.equal(switched.weeks[next].weekRest,525);
assert.equal(generatedWeek(switched.templates,addDays(next,7)).weekRest,525);
const reduce={type:'actual-budget',date:time.today,category:'rest',patch:{min:0,max:120,standard:70}};
assert.equal(go(configured,reduce).blockers[0].code,'OCCUPANCY_UNKNOWN');
assert.equal(go(configured,reduce,time,{days:{[time.today]:{rest:80*60}}}).blockers[0].code,'BUDGET_EXCESS_WORSENED');
assert.deepEqual(go(configured,reduce,time,{days:{[time.today]:{rest:60*60}}}).blockers,[]);
const improved={type:'actual-budget',date:time.today,category:'rest',patch:{min:0,max:120,standard:100}};
assert.deepEqual(go(configured,improved,time,{days:{[time.today]:{rest:110*60}}}).blockers,[]);
console.log('usage-plan week PASS · 10,080 分钟、跨日拼接、过去保护、权限、取消、上下限和同类联动');
