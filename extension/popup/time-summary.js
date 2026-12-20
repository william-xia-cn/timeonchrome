const clock = minutes => String(Math.floor(minutes / 60)).padStart(2,'0')+':'+String(minutes % 60).padStart(2,'0');
const duration = minutes => minutes<60 ? minutes+' 分钟' : Math.floor(minutes/60)+' 小时'+(minutes%60?' '+minutes%60+' 分钟':'');
const range = row => clock(row.start)+'–'+clock(row.end);
const fmt = seconds => seconds===Infinity ? '不限' : !Number.isFinite(seconds) ? '待同步' :
  Math.floor(seconds/60)+(seconds%60?' 分 '+seconds%60+' 秒':' 分钟');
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
function meter(parent,name,used,limit) {
  line(parent,name,fmt(used)+' / '+(limit===null?'不限':fmt(limit*60)));
  if(limit>0 && used!=null) {
    const progress=node(parent,'progress');
    progress.max=limit*60;
    progress.value=Math.min(used,progress.max);
    progress.setAttribute('aria-label',name);
  }
}
function render(data,slots) {
  const {today,minute,occupancy,usage,week}=data;
  const day=data.days.find(day=>day.date===today);
  const actual=usage?.[today], spent=occupancy.days[today];
  const {current,next,free}=slots;
  const box=byId('time-slots');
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
  const budget=byId('time-balance');
  const remaining=availableBudget(data);
  budget.replaceChildren();
  line(budget,'今天还可支配的休息预算',fmt(remaining),'budget-hero');
  if(remaining!=null && occupancy.weekRemainingSeconds===remaining && spent.dailyRemainingSeconds>remaining)
    node(budget,'small','受本周休息预算限制');
  meter(budget,'今日已消费',spent.restSeconds,day.budgets.rest.standard);
  meter(budget,'本周已消费',occupancy.weekUsedSeconds,week.weekRest);
  const totals=byId('time-actual');
  totals.replaceChildren();
  node(totals,'b','今日电脑使用');
  const trio=node(totals,'div',null,'usage-trio');
  line(trio,'学习',fmt(actual?.computerStudySeconds),'study');
  line(trio,'复合',fmt(spent.actualCompositeSeconds),'mixed');
  line(trio,'休息',fmt(spent.actualRestSeconds),'free');
  line(totals,'复合借用休息预算',fmt(spent.borrowedSeconds));
  byId('time-summary').hidden=false;
  const classic=byId('classic-controls');
  classic.open=false;
  classic.querySelector('summary').hidden=false;
}

async function load() {
  const read=weekStart=>chrome.runtime.sendMessage({type:'TIME_PLAN_WEEK',method:'GET',weekStart});
  const response=await read();
  if(!response?.ok)return;
  const data=response.value;
  const slots=readSlots(data);
  render(data,slots);
  if(!slots.free) {
    const start=new Date(Date.parse(data.weekStart+'T00:00:00Z')+7*86400000).toISOString().slice(0,10);
    const next=await read(start);
    if(next?.ok && ['childId','bindingId','policyVersion','revision','today'].every(k=>next.value.cursor[k]===data.cursor[k]))
      render(data,readSlots(data,next.value.days));
  }
}
if(typeof document!=='undefined'){
  byId('goto-plan').addEventListener('click',()=>chrome.tabs.create({url:chrome.runtime.getURL('admin/admin.html?view=time&adjust=1')}));
  chrome.storage.onChanged.addListener((changes,area)=>{
    if(area==='local' && ['cloud_profile_id','cloud_device_id','cloud_device_token','cloud_profile_config_version','cloud_monitoring_enabled']
      .some(key=>Object.hasOwn(changes,key)))window.close();
  });
  load().catch(()=>{ /* 计划未开放时保留原有本地入口。 */ });
}
