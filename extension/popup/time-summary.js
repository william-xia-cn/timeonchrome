const clock = minutes => String(Math.floor(minutes / 60)).padStart(2,'0')+':'+String(minutes % 60).padStart(2,'0');
const duration = minutes => minutes<60 ? minutes+' 分钟' : Math.floor(minutes/60)+' 小时'+(minutes%60?' '+minutes%60+' 分钟':'');
const range = row => clock(row.start)+'–'+clock(row.end);
const fmt = seconds => seconds===Infinity ? '不限' : !Number.isFinite(seconds) ? '待同步' :
  Math.floor(seconds/60)+(seconds%60?' 分 '+seconds%60+' 秒':' 分钟');
const hasBound = seconds => Number.isSafeInteger(seconds) && seconds>=0;
const isFree = row => !!row?.open?.includes('rest');

export function readSlots(snapshot, following=[]) {
  const {today,minute}=snapshot;
  const days=[...snapshot.days,...following].filter(day=>day.date>=today);
  const rows=days.flatMap((day,offset)=>day.routines.map(row=>({...row,offset,date:day.date})));
  const i=rows.findIndex(row=>row.date===today && row.start<=minute && row.end>minute);
  if(i<0)return {};
  let j=i+1;
  if(isFree(rows[i]))while(isFree(rows[j]))j++;
  while(j<rows.length && !isFree(rows[j]))j++;
  const free=rows[j] && {...rows[j]};
  while(free && isFree(rows[j+1]) && rows[j+1].date===free.date && rows[j+1].start===free.end)free.end=rows[++j].end;
  return {current:rows[i],next:rows[i+1],free};
}

export function availableBudget(snapshot) {
  const {today,balance,week,occupancy}=snapshot;
  const daily=snapshot.days.find(row=>row.date===today)?.budgets.rest.standard;
  const day=daily===null?Infinity:occupancy.days[today]?.dailyRemainingSeconds;
  const weekly=week.weekRest===null?Infinity:occupancy.weekRemainingSeconds;
  if(day===0||weekly===0||balance?.weekRemainingSeconds===0)return 0;
  if(!balance?.confirmed)return null;
  return day==null||weekly==null?null:Math.min(day,weekly);
}

const byId=id=>document.getElementById(id);
function node(parent,tag,text,cls) {
  const el=document.createElement(tag);
  if(text!=null)el.textContent=text;
  if(cls)el.className=cls;
  parent.append(el);
  return el;
}
function line(parent,label,value,cls) {
  const row=node(parent,'div',null,'summary-line '+(cls||''));
  node(row,'span',label);
  node(row,'strong',value);
  return row;
}
function meter(parent,name,used,limit,lowerBound) {
  const usedText=used==null && hasBound(lowerBound) ? '至少 '+fmt(lowerBound)+' · 待核' : fmt(used);
  line(parent,name,usedText+' / '+(limit===null?'不限':fmt(limit*60)));
  if(limit>0 && used!=null) {
    const progress=node(parent,'progress');
    progress.max=limit*60;
    progress.value=Math.min(used,progress.max);
    progress.setAttribute('aria-label',name);
  }
}
function renderSlots({minute},slots) {
  const {current,next,free}=slots;
  const box=byId('time-slots');
  box.className='';
  box.replaceChildren();
  const name=row=>row.source==='child'?'自主安排':row.name;
  const when=row=>(row.offset===0?'':row.offset===1?'明天 ':row.date.slice(5)+' ')+range(row);
  if(current){
    const slot=node(box,'div',null,'slot '+(isFree(current)?'free':current.open.includes('composite')?'mixed':'study'));
    line(slot,'当前例程 · '+name(current),range(current));
    const categories=['学习',...(current.open.includes('composite')?['复合']:[]),...(isFree(current)?['休息']:[])];
    line(slot,categories.join(' · '),'还剩 '+duration(current.end-minute),'slot-detail');
    const progress=node(slot,'progress');
    progress.max=current.end-current.start;
    progress.value=minute-current.start;
    progress.setAttribute('aria-label','当前例程已过时间');
    if(isFree(current))line(box,'下一例程',next?name(next)+' '+when(next):'待确认');
  } else node(box,'p','当前例程待确认');
  const soon=line(box,'下次自由时间',free?when(free):'暂无可确认的安排','next-free');
  if(free)node(soon.firstChild,'small',duration(free.start+free.offset*1440-minute)+'后开始');
}

function render(data,slots) {
  const {today,occupancy,usage,week}=data;
  const day=data.days.find(day=>day.date===today);
  const actual=usage?.[today], spent=occupancy.days[today];
  renderSlots(data,slots);
  const bounds=occupancy.displayBounds;
  renderBudget(availableBudget(data),spent.dailyRemainingSeconds,occupancy.weekRemainingSeconds,
    spent.restSeconds,day.budgets.rest.standard,occupancy.weekUsedSeconds,week.weekRest,
    {available:bounds?.todayAvailableSecondsUpperBound,dayUsed:bounds?.days?.[today]?.usedSecondsLowerBound,
      weekUsed:bounds?.weekUsedSecondsLowerBound});
  renderActual({...spent,computerStudySeconds:actual?.computerStudySeconds});
}

function renderActual(actual) {
  const totals=byId('time-actual');
  totals.className='';
  totals.replaceChildren();
  node(totals,'b','今日电脑使用');
  const trio=node(totals,'div',null,'usage-trio');
  line(trio,'学习',fmt(actual.computerStudySeconds),'study');
  line(trio,'复合',fmt(actual.actualCompositeSeconds),'mixed');
  line(trio,'休息',fmt(actual.actualRestSeconds),'free');
  line(totals,'复合借用休息预算',fmt(actual.borrowedSeconds));
  if(actual.syncedAtMs!=null) {
    const time=new Date(actual.syncedAtMs+28800000).toISOString().slice(11,19);
    node(totals,'small','上次同步 '+time+'（北京时间） · 正在更新…');
  }
}

function renderBudget(remaining,daily,weekly,dayUsed,dayLimit,weekUsed,weekLimit,bounds={}) {
  const budget=byId('time-balance');
  budget.className='';
  budget.replaceChildren();
  const pending=remaining==null && hasBound(bounds.available);
  line(budget,pending?'今日休息余额上限':'今天还可支配的休息预算',
    pending?'最多 '+fmt(bounds.available)+' · 待核':fmt(remaining),'budget-hero');
  if(remaining!=null && weekly===remaining && daily>remaining)
    node(budget,'small','受本周休息预算限制');
  meter(budget,'今日已消费',dayUsed,dayLimit,bounds.dayUsed);
  meter(budget,'本周已消费',weekUsed,weekLimit,bounds.weekUsed);
}

function pendingSection(id,title) {
  const box=byId(id);
  box.replaceChildren();
  box.className='pending';
  node(box,'b',title);
  node(box,'span','正在同步…');
}

function showPreview(result) {
  if(!result?.ok)return;
  if(result.value) {
    render(result.value,readSlots(result.value));
  } else {
    const {date,day,week,balance}=result.budget||{};
    if(result.schedule)renderSlots(result.schedule,readSlots(result.schedule));
    else pendingSection('time-slots','当前例程');
    if(balance?.confirmed && balance.date===date){
      const daily=day===null?Infinity:balance.dayRemainingSeconds;
      const weekly=week===null?Infinity:balance.weekRemainingSeconds;
      const remaining=daily===0||weekly===0?0:daily==null||weekly==null?null:Math.min(daily,weekly);
      const minutes=seconds=>seconds===null?null:seconds/60;
      renderBudget(remaining,daily,weekly,balance.usedRestSeconds,minutes(day),balance.weekUsedRestSeconds,minutes(week));
    }else pendingSection('time-balance','今天还可支配的休息预算');
    if(result.actual)renderActual(result.actual);
    else pendingSection('time-actual','今日电脑使用');
  }
  byId('time-summary-loading').textContent='本机已确认 · 正在同步最新计划和用量…';
  byId('time-summary').hidden=false;
}

function showSummary() {
  const classic=byId('classic-controls');
  classic.open=false;
  classic.querySelector('summary').hidden=false;
  classic.hidden=false;
  byId('time-summary-loading').hidden=true;
  byId('time-summary').hidden=false;
}

function showClassic() {
  const classic=byId('classic-controls');
  byId('time-summary-loading').hidden=true;
  byId('time-summary').hidden=true;
  classic.open=true;
  classic.hidden=false;
}

async function load() {
  const read=weekStart=>chrome.runtime.sendMessage({type:'TIME_PLAN_WEEK',method:'GET',weekStart});
  let pending=true;
  chrome.runtime.sendMessage({type:'TIME_PLAN_WEEK',method:'POPUP_PREVIEW'})
    .then(result=>{if(pending)showPreview(result);}).catch(()=>{});
  let response;
  try { response=await read(); } finally { pending=false; }
  if(!response?.ok){showClassic();return;}
  const data=response.value;
  const slots=readSlots(data);
  render(data,slots);
  showSummary();
  if(!slots.free) {
    try {
      const start=new Date(Date.parse(data.weekStart+'T00:00:00Z')+7*86400000).toISOString().slice(0,10);
      const next=await read(start);
      if(next?.ok && ['childId','bindingId','policyVersion','revision','today'].every(k=>next.value.cursor[k]===data.cursor[k]))
        renderSlots(data,readSlots(data,next.value.days));
    } catch { /* The current-week summary is already visible. */ }
  }
}
if(typeof document!=='undefined'){
  byId('goto-plan').addEventListener('click',()=>chrome.tabs.create({url:chrome.runtime.getURL('admin/admin.html?view=time&adjust=1')}));
  chrome.storage.onChanged.addListener((changes,area)=>{
    if(area==='local' && ['cloud_profile_id','cloud_device_id','cloud_device_token','cloud_profile_config_version','cloud_monitoring_enabled']
      .some(key=>Object.hasOwn(changes,key)))window.close();
  });
  load().catch(showClassic);
}
