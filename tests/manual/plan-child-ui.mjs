import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve, sep, extname } from 'node:path';
import { addDays } from '../../workers/src/services/usagePlanCalendar.mjs';
import { dayRules } from '../../workers/src/services/usagePlan.mjs';
import { adjustUsagePlanWeek } from '../../workers/src/services/usagePlanWeek.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(resolve(process.env.USAGE_PLAN_DEPS || 'node_modules','playwright'));
const today = '2026-12-19';
const weekStart = '2026-12-14';
const nextWeek = addDays(weekStart,7);
const time = {today, week:weekStart, minute:745};
const sleep = {name:'睡觉时间',open:[],icon:'◷',color:'#224848',adjustable:false};
const study = {name:'学习时间',open:['composite'],icon:'◷',color:'#224848',adjustable:true};
const free = {...study,name:'自由时间',open:['composite','rest']};
const defaultRoutine = {...study,name:'默认例程',adjustable:false};
const dayTemplate = {
  routines: [
    {id:'sleep',...sleep,start:0,end:420},
    {id:'study',...study,start:420,end:745},
    {id:'lunch',...free,start:745,end:805},
    {id:'afternoon',...study,start:805,end:1020},
    {id:'evening',...free,start:1020,end:1140},
    {id:'study2',...study,start:1140,end:1260},
    {id:'night',...free,start:1260,end:1440},
  ],
  allow:[{start:420,end:1440,open:['composite','rest']}], maxAdded:60,
};
const band = {min:120,standard:180,max:240,adjustable:true};
const templates = {routines:[{start:'2026-12-07',value:{default:defaultRoutine,days:Array(7).fill(dayTemplate)}}]};
const week = start => ({weekStart:start,weekRest:1260,days:Array.from({length:7},(_,i) => ({
  date:addDays(start,i),
  routines:dayTemplate.routines.map(row=>({...row,id:i+':'+row.id,templateId:i+':'+row.id,source:'template'})),
  budgets:{rest:{...band},composite:{min:60,standard:60,max:60,adjustable:false}},
  budgetSource:{rest:'template',composite:'template'},
}))});
let state = {templates,weeks:Object.fromEntries(['2026-12-07',weekStart,nextWeek].map(start=>[start,week(start)]))};
let revision = 12, block = false, use = 180, preview;
const calls = [];
const evidence = () => ({days:Object.fromEntries(Array.from({length:6},(_,i) => [addDays(weekStart,i),
  i===5 && use===null ? {status:'unconfirmed'} : {
  status:'confirmed',actualCompositeSeconds:3660,actualRestSeconds:i===5 ? use-60 : 0,explicitCompositeSeconds:0,
}]))});
function snapshot(start, source=state) {
  const cursor = {childId:'child',bindingId:'test',revision};
  const days = source.weeks[start].days.map(row=>({...row,...dayRules(source.templates,row),
    usedRestSeconds:row.date===today && use!==null ? use-60 : null, budgetUsedSeconds:row.date===today ? use : null}));
  return {cursor,today,minute:time.minute,weekStart:start,week:source.weeks[start],days,
    usage:{[today]:{web:[{hour:10,compositeSeconds:1800,restSeconds:0}], application:null, computerStudySeconds:200}},
    balance:{date:today,confirmed:true,dayRemainingSeconds:10620,weekRemainingSeconds:0,weekUsedRestSeconds:null},
    occupancy:{days:{[today]:{actualCompositeSeconds:3660,borrowedSeconds:60}}},defaultRoutine};
}
function message({type,method,weekStart:start=weekStart,body}) {
  if (type !== 'TIME_PLAN_WEEK') return {};
  calls.push({method,start,body});
  if (block) return {ok:false,code:'PLAN_SCOPE_UNAVAILABLE'};
  if (!state.weeks[start]) return {ok:false,code:'WEEK_NOT_STORED'};
  if (method==='GET') return {ok:true,value:snapshot(start)};
  if (body.expected.revision!==revision) return {ok:false,code:'PLAN_PREVIEW_CHANGED'};
  try {
    const {next,blockers} = adjustUsagePlanWeek(state,start,body.operations,time,evidence());
    if (method==='POST') {
      preview = JSON.stringify(body.operations);
      return {ok:true,value:{...snapshot(start,next),proof:preview,canSave:!blockers.length,blockers}};
    }
    assert.equal(body.proof,preview);
    assert.equal(preview,JSON.stringify(body.operations));
    assert.equal(blockers.length,0);
    state = next;
    revision++;
    return {ok:true,value:snapshot(start),adoption:'pending'};
  } catch (error) {
    if (!error.code) throw error;
    return {ok:false,code:error.code};
  }
}

const root = resolve('extension');
const server = createServer(async (request,response) => {
  const file = resolve(root,'.'+new URL(request.url,'http://localhost').pathname);
  if (!file.startsWith(root+sep)) return response.writeHead(403).end();
  try {
    const mime = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'}[extname(file)];
    if (mime) response.setHeader('Content-Type',mime+'; charset=utf-8');
    response.end(await readFile(file));
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
let browser;
try {
  browser = await chromium.launch({executablePath:process.env.USAGE_PLAN_CHROME,headless:true});
  const origin = 'http://127.0.0.1:'+server.address().port;
  const page = await browser.newPage({viewport:{width:1440,height:1024}});
  const errors = [];
  page.on('pageerror',error=>errors.push(error.message));
  const output = process.env.USAGE_PLAN_PICTURES;
  if (output) await mkdir(output,{recursive:true});
  await page.route(url=>url.origin!==origin,route=>route.abort());
  await page.exposeFunction('fixtureMessage',message);
  await page.addInitScript(() => {
    const listeners = [];
    const data = {cloud_device_token:'fixture',cloud_profile_id:'child',cloud_profile_name:'测试'};
    window.fixtureBindingChange = () => listeners.forEach(listener=>listener({cloud_profile_id:{}},'local'));
    window.chrome = {runtime:{sendMessage:window.fixtureMessage,onMessage:{addListener() {}},getURL:path=>'/'+path},
      storage:{local:{get(_keys,callback) { if (callback) callback(data); else return Promise.resolve(data); }},
        onChanged:{addListener(callback) { listeners.push(callback); }}}};
  });
  await page.goto(origin+'/admin/admin.html?view=time&adjust=1');
  const frame = page.frameLocator('#page-time iframe');
  const shown = selector => frame.locator(selector).waitFor({state:'visible'});
  const readBudget = i => frame.locator('[data-budget="'+i+'"] .time-meter b').innerText();
  await shown('[data-action="apply"]');
  assert.equal(await page.locator('.nav-item').first().innerText(),'我的时间');
  assert.deepEqual(calls.map(row=>row.method),['GET']);
  assert.match(await frame.locator('.today-hero').innerText(),/12月19日/);
  assert.match(await frame.locator('.today-reason').innerText(),/本周休息预算已用完/);
  assert.equal(await frame.locator('.heads button').count(),7);
  assert.equal(await frame.locator('[data-source="745"]').count(),1);
  assert.equal(await frame.locator('[data-source="775"]').count(),1);
  assert.match(await frame.locator('.usage-measure[title^="10:00 · 复合"]').last().getAttribute('title'),
    /网页 30 分钟，应用 缺数/);
  await frame.locator('[data-source="745"]').press('Enter');
  await frame.locator('[data-target="840"]').scrollIntoViewIfNeeded();
  const source = await frame.locator('[data-source="745"]').boundingBox();
  const target = await frame.locator('[data-target="840"]').boundingBox();
  await page.mouse.move(source.x+source.width/2,source.y+source.height/2);
  await page.mouse.down();
  await page.mouse.move(target.x+target.width/2,target.y+target.height/2,{steps:8});
  await page.mouse.up();
  assert.equal(await frame.locator('[data-source="840"]').count(),1);
  await frame.locator('[data-source="775"]').press('Enter');
  await frame.locator('[data-target="870"]').press('Enter');
  await frame.locator('[data-source="870"]').press('Enter');
  await frame.locator('[data-target="900"]').press('Enter');
  assert.equal(await frame.locator('[data-source="900"]').count(),1);
  await frame.locator('[data-action="undo"]').click();
  assert.equal(await frame.locator('[data-source="870"]').count(),1);
  await frame.locator('[data-budget="5"] [data-shift="5"]').click();
  assert.equal(await readBudget(5),'185');
  assert.equal(await readBudget(6),'175');
  await frame.locator('[data-action="apply"]').click();
  await frame.getByText('整周调整已保存，当前控件的采用状态待核实。').waitFor();
  assert.deepEqual(calls.map(row=>row.method),['GET','POST','PUT']);
  assert.equal(calls.at(-1).body.operations.filter(row=>row.kind==='move').length,2);
  if (output) await page.screenshot({path:resolve(output,'child-desktop.png'),fullPage:true});

  await frame.getByRole('button',{name:'下一周'}).click();
  await frame.getByText('下周休息预算').waitFor();
  await frame.locator('[data-action="edit"]').click();
  await frame.locator('[data-pin="6"]').click();
  await frame.locator('[data-day="4"]').first().click();
  await frame.locator('[data-budget="4"] [data-shift="5"]').click();
  assert.equal(await readBudget(4),'185');
  assert.equal(await readBudget(5),'175');
  assert.equal(await readBudget(6),'180');
  await frame.locator('[data-day="2"]').first().click();
  await frame.locator('[data-source="745"]').press('Enter');
  await frame.locator('[data-target="805"]').press('Enter');
  await page.setViewportSize({width:400,height:880});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  if (output) await page.screenshot({path:resolve(output,'child-narrow-edit.png'),fullPage:true});
  await frame.locator('[data-action="apply"]').click();
  await frame.getByText('整周调整已保存，当前控件的采用状态待核实。').waitFor();
  assert.deepEqual(calls.at(-1).body.operations[0].pinned,[addDays(nextWeek,6)]);
  await frame.getByRole('button',{name:'回到本周'}).click();
  await frame.getByText('本周休息预算',{exact:true}).last().waitFor();
  await frame.getByRole('button',{name:'上一周'}).click();
  await frame.getByText('上周休息预算').waitFor();
  assert.equal(await frame.locator('[data-action="edit"]').isDisabled(),true);
  use = null;
  await frame.getByRole('button',{name:'回到本周'}).click();
  await frame.locator('[data-action="edit"]').click();
  await frame.locator('[data-budget="5"] [data-shift="5"]').click();
  await frame.locator('[data-source="870"]').press('Enter');
  await frame.locator('[data-target="900"]').press('Enter');
  await frame.locator('[data-action="apply"]').click();
  await frame.getByText('今日预算用量待核实',{exact:false}).last().waitFor();
  assert.equal(calls.at(-1).method,'POST');
  await frame.locator('[data-action="omit"]').click();
  assert.equal(await readBudget(5),'185');
  assert.equal(await readBudget(6),'175');
  await frame.locator('[data-action="apply"]').click();
  await frame.getByText('整周调整已保存，当前控件的采用状态待核实。').waitFor();
  assert.deepEqual(calls.at(-1).body.operations.map(row=>row.kind),['move']);
  use = 181;
  await frame.getByRole('button',{name:'回到本周'}).click();
  await frame.locator('[data-action="edit"]').click();
  assert.equal(await frame.locator('[data-budget="5"] input').count(),0);
  const liveFrame = page.frames().find(candidate=>candidate.url().includes('/time-management/'));
  block = true;
  await liveFrame.evaluate(()=>window.fixtureBindingChange());
  await frame.getByText('当前设备无法读取时间计划').waitFor();
  assert.equal(await frame.locator('.today-hero').count(),0);
  await page.locator('.nav-item[data-page="stats"]').click();
  assert.equal(await page.locator('#page-time iframe').count(),0);
  assert.equal(await page.locator('#page-stats.active').count(),1);
  assert.deepEqual(errors,[]);
  console.log('孩子周表 Chrome 专项通过：直达、导航、时段重排、整周提交、预算联动、缺证、换档、窄屏。');
} finally {
  await browser?.close();
  await new Promise(resolve=>server.close(resolve));
}
