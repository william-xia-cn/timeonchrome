/* Cloud-only display. This module never merges or re-settles source statistics. */
(function(root){
'use strict';
const webBuckets=typeof module==='object'?require('../app-runtime-management/console/web-usage-buckets.js'):root.WebUsageBuckets;
const labels={study:'学习',composite:'复合',restrictedEntertainment:'受限娱乐',unclassified:'未归类',blocked:'黑名单',unknown:'历史分类未知',historicalUnknown:'历史分类未知',rest:'娱乐',other:'其他',video:'视频',audio:'音频'};
const reasons={WEB_ACCOUNT_UNAVAILABLE:'网页权威统计尚不可用',WEB_SOURCE_UNAVAILABLE:'网页来源读取失败',APPLICATION_SOURCE_UNAVAILABLE:'应用来源读取失败',APPLICATION_SERVICE_UNAVAILABLE:'应用服务未连接',APPLICATION_EVIDENCE_UNAVAILABLE:'应用区间证据不可用',SOURCE_VERSION_CHANGED:'来源正在更新，请重试',WEB_EVIDENCE_LIMIT:'网页证据超出本次查询上限',APPLICATION_EVIDENCE_LIMIT:'应用证据超出本次查询上限',WEB_CREDIT_EVIDENCE_MISMATCH:'网页区间证据与原统计不一致',APPLICATION_TOTAL_EVIDENCE_MISMATCH:'应用区间证据与原统计不一致',APPLICATION_SOURCE_OVERLAP:'应用来源存在不可唯一合并的重叠',PARTIAL_WEB_CREDIT_OVERLAP_AMBIGUOUS:'网页部分计秒的重叠无法唯一确定'};
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
Object.assign(reasons,{OVERLAP_AMBIGUOUS:'重叠的有效计秒无法唯一确定',WEB_TOTAL_EVIDENCE_MISMATCH:'网页区间证据与原总量不一致',WEB_CATEGORY_EVIDENCE_MISMATCH:'网页分类证据与原分类统计不一致',APPLICATION_CATEGORY_EVIDENCE_MISMATCH:'应用分类证据与原分类统计不一致',APPLICATION_CLOCK_EVIDENCE_INCOMPLETE:'应用时钟证据不完整',LEGACY_APPLICATION_BEST_EFFORT:'旧版应用历史按原口径尽力读取，不证明精确重叠',LEGACY_APPLICATION_SOURCE_UNAVAILABLE:'旧版应用历史读取失败，其余可读来源仍保留'});
function duration(ms){if(ms===null||ms===undefined)return '不可用';const n=Math.max(0,ms);return (Math.floor(n/3600000)?Math.floor(n/3600000)+'小时 ':'')+Math.floor(n%3600000/60000)+'分 '+Math.floor(n%60000/1000)+'秒'+(n%1000?' '+n%1000+'毫秒':'');}
function durationSeconds(value){if(value===null||value===undefined)return '不可用';if(!Number.isSafeInteger(value)||value<0)throw new Error('INVALID_STATISTICS_SECONDS');const h=Math.floor(value/3600),m=Math.floor(value%3600/60);return (h?h+'小时 ':'')+m+'分 '+value%60+'秒';}
Object.assign(reasons,{HISTORICAL_SOURCE_BEST_EFFORT:'旧版历史尚无精确合并证据',APPLICATION_SOURCE_INCOMPLETE:'应用来源不足以确认精确合并',APPLICATION_SOURCE_MISSING:'该来源缺少对应应用证据',WEB_SOURCE_MISSING:'该来源缺少对应网页证据',WEB_ACCOUNT_INCOMPLETE:'网页权威统计不完整'});
Object.assign(reasons,{APPLICATION_DATABASE_MEMORY_LIMIT:'应用查询超出数据库内存限制',APPLICATION_CHILD_UNAVAILABLE:'应用来源中尚无该孩子',APPLICATION_SCHEMA_UNAVAILABLE:'应用数据库结构暂不可用',APPLICATION_RPC_UNAVAILABLE:'应用读取接口暂不可用'});
const time=ms=>ms===null?'未报告':new Date(ms).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'});
// Display adapters only. Never derive buckets from total/all-app classifications.
const bucketColors={study:'#1d6ff2',composite:'#f59e0b',rest:'#37b7b7',other:'#b6b8bb'};
const validSeconds=value=>Number.isSafeInteger(value)&&value>=0;
function applicationBuckets(snapshot){
  return webBuckets.application(snapshot);
}
function applicationStamp(snapshot){
  const dates=snapshot?.statistics?.settledThroughByDate||snapshot?.days||[];
  return '<p class="usage-source-stamp">应用统计截止：'+(dates.length?dates.map(day=>esc(day.date)+' '+esc(Number.isSafeInteger(day.settledThroughMs)?time(day.settledThroughMs):'未提供')).join('；'):'未提供')+'</p>'+
    '<details><summary>应用来源版本</summary><code>'+esc(snapshot?.revision||snapshot?.statistics?.revision||'未提供')+'</code></details>';
}
function bucketSummary(result,note='',inline=false){
  const tag=inline?'div':'section';
  return '<'+tag+' class="usage-bucket-summary"><h3>时间桶用量</h3><div class="usage-four-buckets">'+
    Object.keys(webBuckets.labels).map(key=>'<div data-display-bucket="'+key+'"><b><i style="background:'+bucketColors[key]+'"></i>'+
      webBuckets.labels[key]+'</b><p>'+(result.values?durationSeconds(result.values[key]):'暂不可用')+'</p></div>').join('')+
    '</div>'+(!result.values?'<p>桶用量暂不可用；当前读取结果没有可确认的时间桶数据。</p>':
      !result.complete?'<p>桶用量不完整；仅显示已知部分，原统计总量保持不变。</p>':'')+
    (note?'<p>'+esc(note)+'</p>':'')+'</'+tag+'>';
}
function usageStyle(){
  return `<style>
  .computer-view{display:grid;gap:20px;min-width:0;color:#203b35}
  .computer-view section{min-width:0;background:#fff;border:1px solid #dce7e3;border-radius:14px;padding:22px}
  .computer-view h3{font-size:18px;margin:0 0 16px}.computer-view p{line-height:1.6;color:#697d78}
  .usage-four-buckets{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:20px}
  .usage-four-buckets b{display:flex;align-items:center;gap:8px}.usage-four-buckets i{width:13px;height:13px;display:inline-block;border-radius:4px}
  .usage-four-buckets p{margin:8px 0 0 21px}.usage-chart-scroll{overflow-x:auto}
  .usage-time-bars{display:flex;gap:8px;height:208px;align-items:stretch;min-width:620px;padding-top:12px}
  .usage-time-column{flex:1;min-width:16px;display:flex;flex-direction:column;align-items:stretch;justify-content:flex-end;text-align:center}
  .usage-bar-track{height:170px;display:flex;align-items:flex-end;border-bottom:1px solid #dce7e3}
  .usage-bar-fill{width:100%;background:#64748b;border-radius:4px 4px 0 0}
  .usage-total-legend{display:flex;align-items:center;gap:8px}
  .usage-total-legend i{width:13px;height:13px;background:#64748b;border-radius:4px}
  .usage-overview strong{display:block;font-size:36px;margin:8px 0}
  .usage-source-list{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px}
  .usage-source-list dt{color:#697d78}.usage-source-list dd{margin:8px 0;font-size:20px;font-weight:600}
  .usage-detail-actions{display:flex;gap:12px;flex-wrap:wrap}
  @media(max-width:600px){.usage-source-list{grid-template-columns:1fr}.usage-overview strong{font-size:30px}}
  .usage-bar-track.is-missing{background:repeating-linear-gradient(135deg,#f0f3f2,#f0f3f2 4px,#fff 4px,#fff 8px)}
  .usage-time-column small{display:block;margin-top:8px;font-size:12px;white-space:nowrap}
  .usage-app-toolbar{display:flex;gap:14px;align-items:center;justify-content:space-between;flex-wrap:wrap}
  .usage-app-toolbar input{font:inherit;padding:10px 12px;border:1px solid #c9ddd6;border-radius:10px;max-width:100%;box-sizing:border-box}
  .usage-app-list{display:grid}.usage-app-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:18px;padding:16px 0;border-bottom:1px solid #e7eeeb}
  .usage-app-row strong,.usage-app-row small{overflow-wrap:anywhere}.usage-app-row small{display:block;color:#697d78;margin-top:5px}
  .computer-view button{font:inherit;min-height:42px;padding:8px 14px;border:1px solid #c9ddd6;border-radius:9px;background:white;cursor:pointer}
  .computer-view button:focus-visible,.computer-view input:focus-visible{outline:2px solid #168d72;outline-offset:2px}
  .computer-toolbar{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
  .computer-view .computer-metric strong{font-size:30px;display:block;margin-top:10px}
  .computer-view .computer-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(155px,1fr));gap:12px}
  .computer-view .computer-metric{padding:20px;background:white;border:1px solid #dce7e3;border-radius:14px}
  .computer-view [hidden]{display:none!important}
  .computer-view section.usage-analysis-card{background:var(--card,#fff);border:1px solid var(--border,#dce7e3);border-radius:10px;padding:18px 20px}
  .computer-view .usage-card-head{display:flex;justify-content:space-between;align-items:flex-start;gap:18px;margin-bottom:16px}
  .computer-view .usage-total-label{font-size:13px;margin-bottom:6px}
  .computer-view .usage-total-value{font-size:28px;font-weight:800;letter-spacing:0}
  .computer-view .usage-date-nav{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:8px;font-size:15px;font-weight:650}
  .computer-view .usage-date-nav button{border-radius:8px;min-height:0;padding:7px 11px;font-size:13px;font-weight:650}
  .computer-view .usage-analysis-card .usage-bucket-summary h3{font-size:13px;font-weight:400;color:var(--muted,#697d78)}
  .computer-view .usage-source-table{width:100%;border-collapse:collapse;text-align:left;font-size:14px}
  .computer-view .usage-source-table th,.computer-view .usage-source-table td{padding:12px;border-bottom:1px solid var(--border,#dce7e3)}
  .computer-view .usage-source-table th{background:var(--bg,#f6f9f8);color:var(--muted,#697d78)}
  .computer-view .usage-source-table td:last-child{text-align:right;white-space:nowrap}
  .computer-view .usage-distribution{min-width:0}
  .computer-view .usage-distribution h3{font-size:13px;font-weight:400;color:var(--muted,#697d78)}
  .computer-view .usage-list-toolbar{display:flex;justify-content:space-between;align-items:center;gap:14px;margin-bottom:12px}
  .computer-view .usage-list-toolbar h3{margin:0}
  .computer-view .usage-secondary-details{border-top:1px solid var(--border,#dce7e3);margin-top:16px}
  @media(max-width:600px){.computer-view section.usage-analysis-card{padding:14px}.computer-view .usage-card-head{display:grid;gap:14px}.computer-view .usage-date-nav{justify-content:flex-start}.computer-view .usage-date-nav>span{width:100%}.computer-view .usage-total-value{font-size:26px}}
  @media(max-width:600px){.computer-view section{padding:16px}.computer-view .computer-metrics{grid-template-columns:1fr}.computer-view .computer-metric strong{font-size:26px}.usage-four-buckets{grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}.usage-app-toolbar input{width:100%}.usage-app-row{grid-template-columns:minmax(0,1fr);gap:6px}}
  .usage-application-view{font-family:inherit;font-size:14px}
  .computer-view.usage-application-view .usage-analysis-card{padding:18px 20px}
  .computer-view.usage-application-view .usage-total-value{font-size:32px;line-height:1.3}
  .usage-application-view .usage-source-stamp{font-size:12px;margin:0 0 12px}
  .computer-view .usage-chart-note{font-size:12px;margin:10px 0 16px}
  .usage-application-view .usage-bucket-summary{margin-top:16px}
  .usage-application-view .usage-bucket-summary h3{display:none}
  .usage-application-view .usage-four-buckets p{font-size:15px}
  .usage-application-view .usage-app-toolbar label{margin-left:auto}
  .usage-search-label{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
  .computer-view .usage-object-button{border:0;background:transparent;text-align:left;padding:0;min-height:32px;font-weight:650;overflow-wrap:anywhere;color:inherit}
  .usage-object-detail{margin-top:14px;padding:16px;background:#f7faf9;border:1px solid #dce7e3;border-radius:10px;overflow-wrap:anywhere}
  .usage-object-detail header{display:flex;justify-content:space-between;align-items:center;gap:12px}
  .usage-object-detail code{white-space:normal}
  @media(max-width:600px){.usage-application-view .usage-app-toolbar label{margin-left:0;width:100%;order:3}.usage-application-view .usage-app-toolbar input{width:100%}.usage-application-view .usage-four-buckets p{font-size:13px}}
  .usage-application-view .usage-card-head{margin-bottom:12px}
  .app-usage-chart-title{font-size:12px;color:var(--muted,#697d78);margin:10px 0 8px}
  .app-usage-week{display:flex;align-items:end;gap:8px;height:120px;border-bottom:1px solid var(--border,#dce7e3);padding-top:6px}
  .app-usage-date{flex:1;min-width:0;height:100%;display:flex;flex-direction:column;justify-content:flex-end;gap:2px;text-align:center}
  .app-usage-date small{font-size:10px}
  .app-usage-week-bar{display:flex;flex-direction:column-reverse;min-height:2px;border-radius:4px 4px 0 0;overflow:hidden;background:#f1f2f1}
  .app-usage-week-bar.is-missing{background:#e9efed;border:1px dashed #8b9c97}
  .app-usage-week-bar.is-partial{outline:1px dashed #697d78}
  .app-usage-scroll{overflow:auto;overscroll-behavior-x:contain;max-height:560px}
  .app-usage-grid{min-width:880px;display:grid;grid-template-columns:28px minmax(0,1fr);gap:8px}
  .app-usage-hours{display:grid;grid-template-columns:repeat(24,minmax(0,1fr));gap:3px}
  .app-usage-axis,.app-usage-hour{position:relative;min-width:0;height:calc(var(--plot-height) + 22px)}
  .app-usage-axis span,.app-usage-hour-label{position:absolute;font-size:11px;color:var(--muted,#697d78)}
  .app-usage-axis span{right:0;transform:translateY(50%)}
  .app-usage-hour-label{bottom:0;width:100%;text-align:center}
  .app-usage-track{position:absolute;inset:0 0 22px;border-left:1px solid var(--border,#dce7e3);background:repeating-linear-gradient(to top,#00b89422 0 1px,transparent 1px 25px)}
  .app-usage-track.is-missing{border:1px dashed #8b9c97;background-color:#f4f6f5}
  .app-usage-track.is-future{background-color:#fafbfa}
  .app-usage-sixty{position:absolute;left:0;right:0;bottom:300px;border-top:1px solid #9eb8b0;pointer-events:none}
  .app-usage-overflow{position:absolute;right:0;top:0;z-index:4;background:#fff;color:#74460e;font-size:10px;white-space:nowrap;padding:0 2px}
  .app-usage-mark{position:absolute;left:10%;right:10%;min-height:1px;z-index:1;border-radius:3px;background:#64748b}
  .app-usage-mark.is-selected{outline:2px solid var(--text,#203b35);outline-offset:1px;z-index:3}
  .app-usage-mark.is-muted{opacity:.18}
  .app-usage-mark.special,.app-usage-legend .special{background:repeating-linear-gradient(135deg,#edf5f3 0 6px,#55988e 6px 7px,#edf5f3 7px 12px);box-shadow:inset 0 0 0 1px #83a9a3}
  .app-usage-legend{display:flex;flex-wrap:wrap;gap:8px 16px;margin:10px 0 0;font-size:12px}
  .app-usage-legend span{display:inline-flex;align-items:center;gap:6px}
  .app-usage-legend i{width:10px;height:10px;display:inline-block;border-radius:2px;background:#64748b}
  .app-usage-mark:focus-visible{outline:2px solid var(--text,#203b35);z-index:4}
  .app-usage-sort{display:inline-flex;border:1px solid var(--border,#dce7e3);border-radius:8px;overflow:hidden}
  .computer-view .app-usage-sort button{border:0;border-radius:0;font-size:13px;font-weight:650;color:var(--muted,#697d78)}
  .computer-view .app-usage-sort button[aria-pressed="true"]{background:#2563eb;color:#fff}
  .app-usage-list-bar{margin-bottom:12px}
  .computer-view .app-usage-table{width:100%;border-collapse:collapse;font-size:13px;text-align:left}
  .app-usage-table th{font-weight:650;color:var(--muted,#697d78);background:rgba(0,0,0,.025)}
  .app-usage-table th,.app-usage-table td{padding:9px 10px;border-bottom:1px solid var(--border,#dce7e3);vertical-align:middle;overflow-wrap:anywhere}
  .app-usage-table tbody tr{cursor:pointer}
  .app-usage-table tbody tr:hover{background:#2563eb09}
  .app-usage-table .is-selected{background:#2563eb10;box-shadow:inset 3px 0 #2563eb}
  .app-usage-name-icon{display:inline-grid;place-items:center;width:24px;height:24px;border-radius:7px;background:#2563eb1a;color:#1d6ff2;margin-right:8px}
  .app-usage-range-stamp{font-size:12px;margin:5px 0}
  @media(max-width:600px){
    .computer-view.usage-application-view .usage-analysis-card{padding:14px}
    .app-usage-sort{flex:1}.app-usage-sort button{flex:1}
    .app-usage-table,.app-usage-table tbody,.app-usage-table tr,.app-usage-table td{display:block;width:100%;box-sizing:border-box}
    .app-usage-table thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
    .app-usage-table tr{padding:8px 10px;margin-bottom:8px;border:1px solid var(--border,#dce7e3);border-radius:9px}
    .app-usage-table td{display:grid;grid-template-columns:84px minmax(0,1fr);gap:8px;border:0;padding:5px 0;text-align:left}
    .app-usage-table td::before{content:attr(data-label);color:var(--muted,#697d78);font-weight:650}
    .app-usage-table td:first-child{display:block;margin-bottom:4px;border-bottom:1px solid var(--border,#dce7e3)}
    .app-usage-table td:first-child::before{display:none}
    .computer-view .usage-date-nav button{min-height:44px}
  }
  .website-frame{
    --edge:#51867b;
    background:repeating-linear-gradient(135deg,#edf5f3 0 6px,#55988e 6px 7px,#edf5f3 7px 12px);
    border-radius:4px;
  }
  .app-usage-track>.website-frame{
    position:absolute;left:10%;right:10%;z-index:2;min-height:1px;
  }
  .website-frame::after{
    content:"";position:absolute;inset:0 -1px;pointer-events:none;border-radius:inherit;
    box-shadow:inset 0 0 0 2px var(--edge);z-index:4;
  }
  .website-frame>.app-usage-mark{
    left:15%;right:15%;border-radius:1px;
  }
  .website-frame>.app-usage-mark.is-selected,
  .website-frame>.app-usage-mark:focus-visible{
    outline:2px solid #173a33;outline-offset:-1px;z-index:5;
  }
  .app-usage-track>.website-frame:has(.is-selected){--edge:#29665a}
  .app-usage-hours:has(.is-selected) .website-frame:not(:has(.is-selected)){
    background:repeating-linear-gradient(135deg,#f6faf9 0 6px,#cfe3dd 6px 7px,#f6faf9 7px 12px);
    --edge:#c6ded8;
  }
  .app-usage-legend .source-key{border-left:1px solid #c9ddd6;padding-left:16px}
  .app-usage-legend i.plain-key,.app-usage-legend i.website-frame{
   width:30px;height:18px;display:inline-block;position:relative;border-radius:3px;
  }
  .app-usage-legend i.plain-key,.app-usage-legend .website-frame b{background:#1d6ff2}
  .app-usage-legend i.website-frame{background:repeating-linear-gradient(135deg,#edf5f3 0 6px,#55988e 6px 7px,#edf5f3 7px 12px)}
  .app-usage-legend .website-frame b{position:absolute;inset:0 15%}
  .app-usage-track>.website-frame:has(>.neutral){--edge:#819791}

  .website-frame>.app-usage-mark+.app-usage-mark{box-shadow:0 -1px 0 #fff}
  .app-usage-track>.website-frame.tiny::after{inset:0;box-shadow:0 0 0 2px var(--edge)}
  @media(max-width:760px){
    .app-usage-legend .source-key{border:0;padding:0}
    .app-usage-legend:has(.source-key){display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px 4px}
    .app-usage-legend:has(.source-key) span:nth-child(n+5){grid-column:span 2}
    .app-usage-legend i.website-frame,.app-usage-legend i.plain-key{flex-shrink:0}
  }
  .computer-combined .app-usage-date{position:relative;cursor:pointer}
  .computer-combined .app-usage-date[aria-disabled]{cursor:default}
  .computer-combined .app-usage-date.active-date{background:#edf4ff}
  .computer-combined .day-n{position:absolute;bottom:18px;align-self:center;background:white;font-size:11px}
  .computer-combined .app-usage-axis{position:sticky;left:0;background:white;z-index:6}
  .computer-combined .app-usage-grid{padding-top:6px}
  .computer-combined [data-app-hour-object]{cursor:pointer}
  .computer-combined .app-usage-table .site-unlinked{cursor:default}
  .computer-combined [data-computer-focus]{padding:8px 12px;margin-top:10px;background:#f1f7ff;overflow-wrap:anywhere}
  .computer-combined .app-usage-legend .website-frame.neutral b{background:#64748b}
  .computer-combined .usage-source-stamp{overflow-wrap:anywhere}
  .computer-combined .usage-analysis-card{overflow-wrap:anywhere}
  .computer-combined [data-computer-list]{margin-bottom:14px}
  .computer-combined .usage-object-button{max-width:100%}
  </style>`;
}
function timeDistribution(snapshot,inline=false){
  const tag=inline?'div':'section';
  const hourly=snapshot.fromDate===snapshot.toDate,rows=snapshot.buckets||[];
  const max=Math.max(1,...rows.map(row=>validSeconds(row.duration)?row.duration:0));
  return '<'+tag+' class="usage-distribution"><h3>'+(hourly?'每小时使用':'每日使用')+'</h3><p class="usage-total-legend"><i aria-hidden="true"></i>总用量（不分桶）</p><p>北京时间 · 当前时间分布仅提供总量，不按四桶着色；不表示连续使用的起止位置。</p>'+
    (rows.length?'<div class="usage-chart-scroll"><div class="usage-time-bars">'+rows.map(row=>{
      const known=validSeconds(row.duration),date=new Date(row.startAtMs);
      const caption=Number.isFinite(date.getTime())?date.toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',...(hourly?{hour:'2-digit',hourCycle:'h23'}:{month:'2-digit',day:'2-digit'})}):'时间未提供';
      const description=caption+' · '+(known?durationSeconds(row.duration):'统计缺失');
      return '<div class="usage-time-column" title="'+esc(description)+'" aria-label="'+esc(description)+'"><div class="usage-bar-track'+(known?'':' is-missing')+'">'+
        (known?'<div class="usage-bar-fill" style="height:'+row.duration/max*100+'%"></div>':'')+'</div><small>'+esc(caption)+'</small></div>';
    }).join('')+'</div></div>':'<p>当前范围暂无可用时间分布。</p>')+
    (rows.some(row=>!validSeconds(row.duration))?'<p>斜纹表示统计缺失，不代表零用量。</p>':'')+'</'+tag+'>';
}
const dayMs=86400000, hourMs=3600000;
const beijingStart=date=>Date.parse(date+'T00:00:00+08:00');
const beijingDate=ms=>new Date(ms+8*hourMs).toISOString().slice(0,10);
const bucketKeys=Object.keys(bucketColors);
const appCategoryBucket={study:'study',composite:'composite',unclassified:'composite',
  restrictedEntertainment:'rest',other:'other',blocked:'other'};
const objectKey=target=>typeof target?.machineId==='string'&&typeof target.nativeId==='string'
  ?JSON.stringify([target.machineId,target.nativeId]):null;
const colorStyle=key=>bucketColors[key]?'background:'+bucketColors[key]:'';
const displaySeconds=value=>validSeconds(value)?durationSeconds(value):'暂不可用';

function applicationPolicyEntries(policy){
  if(!Number.isSafeInteger(policy?.version)||policy.version<0)return null;
  if(policy.nativeApplications===undefined)return new Map();
  if(!Array.isArray(policy.nativeApplications))return null;
  const entries=new Map();
  for(const row of policy.nativeApplications){
    const key=objectKey(row?.target);
    if(!key||entries.has(key))return null;
    entries.set(key,row);
  }
  return entries;
}

// Enrich only the presentation. Supplemental snapshots never replace the primary statistics.
async function readApplicationDisplay(snapshot,{readRange,readPolicy,isCurrent=()=>true,now=Date.now(),withinWeek=false}){
  const start=beijingStart(snapshot.fromDate),hourly=snapshot.fromDate===snapshot.toDate;
  const monday=start-((new Date(start+8*hourMs).getUTCDay()+6)%7)*dayMs;
  const dates=Array.from({length:7},(_,i)=>beijingDate(monday+i*dayMs));
  const today=beijingDate(now),dayDate=hourly?snapshot.fromDate:withinWeek&&!dates.includes(today)?dates[0]:today;
  const already=new Map([[snapshot.fromDate+'/'+snapshot.toDate,snapshot]]);
  const requireCurrent=()=>{if(!isCurrent())throw new Error('SELECTION_CHANGED');};
  const optional=async(from,to=from)=>{
    requireCurrent();
    const key=from+'/'+to;
    if(!already.has(key))already.set(key,Promise.resolve().then(()=>readRange(from,to)).then(value=>
      value?.durationUnit==='seconds'&&value.fromDate===from&&value.toDate===to?value:null,
      error=>{if([401,403].includes(error?.status)||error?.code==='AUTH_RECOVERY_FAILED')throw error;return null;}));
    return already.get(key);
  };
  const policyRead=Promise.resolve().then(()=>{requireCurrent();return readPolicy();}).then(applicationPolicyEntries,
    error=>{if([401,403].includes(error?.status)||error?.code==='AUTH_RECOVERY_FAILED')throw error;return null;});
  // 每日明细属于同一份周发布，禁止按七个日期回查或从小时图重算。
  const [policy,week,outside]=await Promise.all([policyRead,optional(dates[0],dates.at(-1)),
    !dates.includes(dayDate)&&dayDate<=today?optional(dayDate):null]);
  requireCurrent();
  const application=week?.applicationSnapshot||week;
  const selected=hourly?(snapshot.applicationSnapshot||snapshot).days?.find(d=>d.date===dayDate):null;
  const peer=application?.days?.find(d=>d.date===dayDate);
  const mismatch=hourly&&week&&(
    (selected?.display?.revision!==peer?.display?.revision)||
    (snapshot.webDisplay&&week.webDisplay&&snapshot.webDisplay.effectiveRevision!==week.webDisplay.effectiveRevision)||
    (snapshot.webDayVersions&&week.webDayVersions&&snapshot.webDayVersions[dayDate]!==week.webDayVersions[dayDate]));
  function inWeek(date){
    if(hourly&&date===dayDate)return snapshot;
    if(!week||mismatch)return null;
    const record=application?.days?.find(d=>d.date===date);
    const display=record?.display;
    const totals=week.daily?.[date];
    const app=display?{...display,durationUnit:application.durationUnit,fromDate:date,toDate:date,days:[record],complete:record.complete,
      totalDuration:record.complete?record.totalDuration:null,availableTotalDuration:record.totalDuration}:null;
    return totals?{...totals,fromDate:date,toDate:date,applicationSnapshot:app}:app;
  }
  const weekDays=dates.map(date=>({date,value:date>today?null:inWeek(date),future:date>today}));
  return {policy,day:outside||weekDays.find(d=>d.date===dayDate)?.value||null,
    week:mismatch?null:week,dayDate,today,weekDays,mismatch};
}

function applicationSpecial(entries,key){
  if(!entries||!key)return null;
  const entry=entries.get(key);
  return !entry?false:typeof entry.specialApplication==='boolean'?entry.specialApplication:null;
}

// 字段缺席才允许沿用旧页面口径。明确的 null 或无效拆分不能再从当前策略反推。
function effectiveParts(row){
  const usage=row.effectiveUsage;
  if(!usage||!usage.buckets||!validSeconds(row.duration)||!validSeconds(usage.specialSeconds)||
    Object.keys(usage.buckets).length!==bucketKeys.length||
    !bucketKeys.every(key=>Object.hasOwn(usage.buckets,key)&&validSeconds(usage.buckets[key])))return null;
  const parts=bucketKeys.map(color=>({color,seconds:usage.buckets[color],special:false,note:webBuckets.labels[color]}));
  parts.push({color:'special',seconds:usage.specialSeconds,special:true,note:'特殊应用（已核实）'});
  return parts.reduce((n,part)=>n+part.seconds,0)===row.duration?parts.filter(part=>part.seconds>0):null;
}

// 这里只归并同一对象的已确认普通秒数，网站和去重总量始终使用各自的统计来源。
function computerApplicationRows(app,policy){
  const entries=new Map();
  for(const day of app?.days||[])for(const row of day.hours||[]){
    if(row.kind!=='subject')continue;
    if(!entries.has(row.subjectKey))entries.set(row.subjectKey,[]);
    entries.get(row.subjectKey).push(row);
  }
  const applications=[];
  let partial=!app||app.complete!==true;
  for(const item of app?.applications||[]){
    const rows=entries.get(item.subjectKey)||[];
    const legacy=applicationSpecial(policy,objectKey(item.target));
    let duration=0;
    if(!rows.some(row=>Object.hasOwn(row,'effectiveUsage'))){
      if(legacy===null)partial=true;
      if(legacy!==false)continue;
      duration=item.duration;
    }else{
      if(!validSeconds(item.duration)||rows.some(row=>!validSeconds(row.duration)||
        !Number.isInteger(row.hour)||row.hour<0||row.hour>23)||
        rows.reduce((n,row)=>n+row.duration,0)!==item.duration){partial=true;continue;}
      for(const row of rows){
        if(!Object.hasOwn(row,'effectiveUsage')){
          if(legacy===null)partial=true;
          if(legacy===false)duration+=row.duration;
          continue;
        }
        const parts=effectiveParts(row);
        if(!parts){partial=true;continue;}
        for(const part of parts)if(!part.special)duration+=part.seconds;
      }
      if(!duration)continue;
    }
    applications.push({...item,subjectKey:'app:'+item.subjectKey,duration});
  }
  return {applications,partial};
}

function applicationHourSlots(snapshot,now){
  const date=snapshot.fromDate,start=beijingStart(date),day=snapshot.days?.find(row=>row.date===date);
  const targets=new Map((snapshot.applications||[]).map(item=>[item.subjectKey,objectKey(item.target)]));
  const slots=Array.from({length:24},(_,hour)=>({hour,label:String(hour).padStart(2,'0'),future:start+hour*hourMs>now,
    reported:null,marks:[],total:0}));
  for(const row of day?.hours||[]){
    const slot=slots[row.hour];
    if(!Number.isInteger(row.hour)||!slot||!validSeconds(row.duration))continue;
    if(row.kind==='total'){slot.reported=row.duration;continue;}
    if(row.kind!=='subject'||typeof row.subjectKey!=='string'||!row.subjectKey||row.duration===0)continue;
    if(Object.hasOwn(row,'effectiveUsage')){
      const parts=effectiveParts(row)??[{seconds:row.duration,special:null,color:'neutral',note:'有效用量待核实'}];
      for(const part of parts)slot.marks.push({key:row.subjectKey,name:row.displayName||'未命名应用',...part});
      slot.total+=row.duration;
      continue;
    }
    const special=applicationSpecial(snapshot.applicationDisplay?.policy,objectKey(row.target)||targets.get(row.subjectKey));
    const classes=Array.isArray(row.classifications)?row.classifications:[];
    const buckets=new Set(classes.map(key=>Object.hasOwn(appCategoryBucket,key)?appCategoryBucket[key]:null));
    const bucket=buckets.size===1?[...buckets][0]:null;
    slot.marks.push({key:row.subjectKey,name:row.displayName||'未命名应用',seconds:row.duration,special,
      color:special===true?'special':special===false&&bucket?bucket:'neutral',
      note:special===true?'特殊应用（按当前设置）':special===null?'特殊状态未知':
        bucket?webBuckets.labels[bucket]:buckets.size>1?'分类无法拆分':'分类信息缺失'});
    slot.total+=row.duration;
  }
  for(const row of snapshot.buckets||[]){
    const hour=(row.startAtMs-start)/hourMs;
    if(Number.isInteger(hour)&&slots[hour]&&slots[hour].reported===null&&validSeconds(row.duration))slots[hour].reported=row.duration;
  }
  for(const slot of slots){
    slot.marks.sort((a,b)=>a.key.localeCompare(b.key));
    if(!slot.marks.length&&slot.reported>0){
      slot.marks.push({key:null,name:'该小时总用量',seconds:slot.reported,color:'neutral',note:'对象小时明细暂不可用'});
      slot.total=slot.reported;
    }
    if(slot.total>0||slot.reported>0)slot.future=false;
  }
  return slots;
}

function applicationWeekChart(snapshot,now){
  const start=beijingStart(snapshot.fromDate);
  if(!Number.isFinite(start))return '';
  const monday=start-((new Date(start+8*hourMs).getUTCDay()+6)%7)*dayMs;
  const days=snapshot.applicationDisplay?.weekDays||Array.from({length:7},(_,i)=>{
    const date=beijingDate(monday+i*dayMs);
    return {date,value:snapshot.fromDate===date&&snapshot.toDate===date?snapshot:null,future:date>beijingDate(now)};
  });
  const columns=days.map(({date,value,future})=>{
    const result=value?(snapshot.computer?value.displayBuckets:applicationBuckets(value)):null;
    const empty=value?.complete===true&&value.totalDuration===0;
    const values=result?.values||(empty?webBuckets.empty():null);
    return {date,future,values,complete:empty||result?.complete===true,
      cutoff:value?.days?.find(day=>day.date===date)?.settledThroughMs,
      total:values?Object.values(values).reduce((sum,n)=>sum+n,0):0};
  });
  const max=Math.max(1,...columns.map(day=>day.total));
  return '<div class="app-usage-chart-title">本周每日结构</div><div class="app-usage-week">'+columns.map(day=>{
    const label=day.date.slice(5);
    const status=day.future?'尚未到来':!day.values?'四桶暂不可用':
      bucketKeys.map(key=>webBuckets.labels[key]+' '+durationSeconds(day.values[key])).join(' ／ ')+
      (day.complete?'':'（已知部分）')+(Number.isSafeInteger(day.cutoff)?' · 截止 '+time(day.cutoff):'');
    const description=esc(label+' · '+status);
    return '<div class="app-usage-date" data-week-date="'+day.date+'" tabindex="0" title="'+description+'" aria-label="'+description+'">'+
      '<div class="app-usage-week-bar'+(!day.values&&!day.future?' is-missing':day.values&&!day.complete?' is-partial':'')+
      '" style="height:'+Math.max(2,day.total/max*100)+'%">'+
      (day.total?bucketKeys.filter(key=>day.values[key]>0).map(key=>'<span style="'+colorStyle(key)+';height:'+day.values[key]/day.total*100+'%"></span>').join(''):'')+
      '</div><small>'+label+'</small></div>';
  }).join('')+'</div>'+
    (columns.some(day=>!day.future&&(!day.values||!day.complete))?'<p class="usage-chart-note">虚线标示四桶缺失或仅有部分读数。</p>':'');
}

function applicationDistribution(snapshot,now=Date.now()){
  if(snapshot.fromDate!==snapshot.toDate)return applicationWeekChart(snapshot,now);
  if(!Number.isFinite(beijingStart(snapshot.fromDate)))return '';
  const slots=snapshot.computer?snapshot.slots:applicationHourSlots(snapshot,now);
  const largest=Math.max(3600,...slots.map(slot=>slot.total));
  // The first 60 minutes use the webpage's 300px plot. Very large values can scroll within this chart.
  const height=Math.ceil(largest/300)*25+(largest>3600?16:0);
  const ticks=[0,15,30,45,60];
  const legend=bucketKeys.map(key=>'<span><i style="'+colorStyle(key)+'"></i>'+webBuckets.labels[key]+'</span>').join('');
  return '<div class="app-usage-chart-title">24 小时累计用量</div><div class="app-usage-scroll" tabindex="0" aria-label="'+(snapshot.computer?'电脑':'应用')+'小时图，可滚动">'+
    '<div class="app-usage-grid" style="--plot-height:'+height+'px"><div class="app-usage-axis" aria-hidden="true">'+
    ticks.map(n=>'<span style="bottom:'+(22+n*5)+'px">'+n+'</span>').join('')+
    '</div><div class="app-usage-hours">'+slots.map(slot=>{
      const known=slot.reported!==null||slot.marks.length;
      const status=slot.future?'尚未到来':known?durationSeconds(slot.total):'数据缺失';
      const description=esc(slot.label+'时 · '+status);
      let bottom=0;
      function draw(mark){
        const label=esc(slot.label+'时 · '+mark.name+' · '+durationSeconds(mark.seconds)+' · '+mark.note);
        const style='bottom:'+bottom/12+'px;height:'+mark.seconds/12+'px;'+colorStyle(mark.color);
        bottom+=mark.seconds;
        return '<span class="app-usage-mark '+mark.color+'" tabindex="0"'+
          (mark.key?' data-app-hour-object="'+esc(mark.key)+'"':'')+
          ' title="'+label+'" aria-label="'+label+'" style="'+style+'"></span>';
      }
      const sites=slot.marks.filter(mark=>mark.website);
      let marks=slot.marks.filter(mark=>!mark.website).map(draw).join('');
      if(sites.length){
        const start=bottom;
        bottom=0;
        const content=sites.map(draw).join('');
        const label=slot.label+'时 · 网页累计 '+durationSeconds(bottom);
        marks+='<div class="website-frame'+(bottom<72?' tiny':'')+'" role="group" aria-label="'+label+'" title="'+label+
          '" style="bottom:'+start/12+'px;height:'+bottom/12+'px">'+content+'</div>';
      }
      return '<div class="app-usage-hour" data-time-slot="'+slot.label+'" title="'+description+'" aria-label="'+description+'">'+
        '<div class="app-usage-track'+(slot.future?' is-future':!known?' is-missing':'')+'">'+marks+
        (largest>3600?'<i class="app-usage-sixty" aria-hidden="true"></i>':'')+
        (slot.total>3600?'<span class="app-usage-overflow" title="'+esc('超出 '+durationSeconds(slot.total-3600))+'">+'+
          esc(durationSeconds(slot.total-3600).replace('小时 ','时').replace('分 ','分'))+'</span>':'')+
        '</div><span class="app-usage-hour-label">'+slot.label+'</span></div>';
    }).join('')+'</div></div></div><p class="usage-chart-note">北京时间 · 每格 5 分钟 · '+(snapshot.computer?'按对象累计，网页合框展示，不指向特定浏览器。':'按应用累计，可能重叠。')+'色块从底部排列，不表示实际起止和先后。'+
    (slots.some(slot=>slot.future)?' 浅色列表示尚未到来。':'')+
    (slots.some(slot=>!slot.future&&slot.reported===null&&!slot.marks.length)?' 虚线列表示小时数据缺失。':'')+
    '</p><div class="app-usage-legend">'+legend+
    (snapshot.computer?'<span class="source-key"><i class="plain-key"></i>普通应用</span><span><i class="website-frame'+
      (snapshot.independent?' neutral':'')+'"><b></b></i>特殊应用内的网站</span>':'<span><i class="special"></i>特殊应用</span>')+
    (!snapshot.computer||slots.some(s=>s.marks.some(m=>m.color==='neutral'&&(!m.website||!snapshot.independent)))?'<span><i></i>未能分色</span>':'')+'</div><p data-app-hour-selection role="status" hidden></p>';
}
function applicationCutoff(snapshot){
  const days=snapshot.statistics?.settledThroughByDate||snapshot.days||[];
  const values=days.map(day=>day.settledThroughMs).filter(Number.isSafeInteger);
  return '<p class="usage-source-stamp">统计截止：'+esc(values.length?time(Math.max(...values)):'未提供')+(snapshot.fromDate!==snapshot.toDate&&values.length?'（各日截止见详情）':'')+'</p>';
}
function applicationDateLabel(snapshot){
  if(snapshot.fromDate!==snapshot.toDate)return snapshot.fromDate+' — '+snapshot.toDate;
  const start=beijingStart(snapshot.fromDate);
  return Number.isFinite(start)?snapshot.fromDate+' '+new Date(start).toLocaleDateString('zh-CN',{weekday:'short',timeZone:'Asia/Shanghai'}):snapshot.fromDate;
}
function applicationRows(snapshot,search='',sort='today'){
  const display=snapshot.applicationDisplay;
  const entries=new Map();
  for(const source of [snapshot,display?.day,display?.week]){
    for(const item of source?.applications||[])if(!entries.has(item.subjectKey))entries.set(item.subjectKey,item);
  }
  function rangeAmounts(source){
    const amounts=new Map((source?.applications||[]).map(item=>[item.subjectKey,item.duration]));
    return key=>amounts.get(key)??(source?.complete===true&&source.productStatus?.complete!==false?0:null);
  }
  const today=rangeAmounts(display?display.day:snapshot),week=rangeAmounts(display?.week);
  const query=search.trim().toLocaleLowerCase();
  return [...entries.values()].map(item=>({item,today:today(item.subjectKey),week:week(item.subjectKey)}))
    .filter(({item})=>String(item.displayName||'').toLocaleLowerCase().includes(query))
    .sort((a,b)=>(b[sort]??-1)-(a[sort]??-1)||a.item.subjectKey.localeCompare(b.item.subjectKey));
}
function classificationLabel(item){
  return (item.classifications||[]).map(key=>Object.hasOwn(labels,key)?labels[key]:'分类信息缺失').join('／')||'分类信息缺失';
}
function applicationLimit(display,item){
  const key=objectKey(item.target),entries=display?.policy;
  if(!entries||!key)return '暂不可用';
  const entry=entries.get(key);
  if(!entry||entry.dailyQuotaMinutes===null)return '不设单应用限额';
  const minutes=entry.dailyQuotaMinutes;
  return validSeconds(minutes)&&minutes<=1440?minutes+' 分钟':'暂不可用';
}
function applicationRangeLabel(value,source){
  return displaySeconds(value)+(validSeconds(value)&&source?.complete===false?'（已知）':'');
}
function applicationUseKinds(snapshot){
  const kinds=new Map(),display=snapshot.applicationDisplay;
  for(const source of new Set([snapshot,display?.day,display?.week])){
    for(const day of source?.days||[])for(const row of day.hours||[]){
      if(row.kind!=='subject'||!Object.hasOwn(row,'effectiveUsage'))continue;
      const status=kinds.get(row.subjectKey)||new Set();
      kinds.set(row.subjectKey,status);
      const parts=effectiveParts(row);
      if(!parts)status.add('pending');
      else for(const part of parts)status.add(part.special?'special':'ordinary');
    }
  }
  return kinds;
}
function applicationUseNote(display,item,status){
  if(status){
    if(status.has('pending'))return '有效用量待核实';
    if(status.size===2)return '含已核实的普通和特殊用量';
    if(status.has('special'))return '已核实特殊用量';
    return status.has('ordinary')?'已核实普通用量':'未记录用量';
  }
  const special=applicationSpecial(display?.policy,objectKey(item.target));
  return special===true?'特殊应用（当前）':special===null?'特殊状态未知':'已发布应用用量';
}
function applicationList(snapshot,search='',selected=null,sort='today'){
  const rows=applicationRows(snapshot,search,sort),display=snapshot.applicationDisplay;
  const kinds=applicationUseKinds(snapshot);
  const columns=['管理对象','分类','今日时间','本周时间','单应用日限额','用量说明'];
  if(!rows.length)return '<p>'+(search?'没有匹配的应用':snapshot.complete?'暂无使用记录':'尚无可用应用明细')+'</p>';
  return '<table class="app-usage-table"><thead><tr>'+columns.map(label=>'<th scope="col">'+label+'</th>').join('')+
    '</tr></thead><tbody>'+rows.map(({item,today,week})=>{
      const key=esc(item.subjectKey),isSelected=selected===item.subjectKey;
      const name='<button class="usage-object-button" data-application-select="'+key+'" aria-pressed="'+isSelected+'">'+
        '<span class="app-usage-name-icon" aria-hidden="true">▣</span>'+esc(item.displayName||'未命名应用')+'</button>';
      const cells=[name,...[classificationLabel(item),applicationRangeLabel(today,display?.day),
        applicationRangeLabel(week,display?.week),applicationLimit(display,item),applicationUseNote(display,item,kinds.get(item.subjectKey))].map(esc)];
      return '<tr data-application-key="'+key+'"'+(isSelected?' class="is-selected"':'')+'>'+
        cells.map((cell,i)=>'<td data-label="'+columns[i]+'"><span>'+cell+'</span></td>').join('')+'</tr>';
    }).join('')+'</tbody></table>';
}
function applicationRangeStamp(display){
  if(!display)return '';
  const stamp=(range,date)=>{
    const values=(range?.days||[]).map(day=>day.settledThroughMs).filter(Number.isSafeInteger);
    return date+' · '+(range?(values.length?'截止 '+time(Math.max(...values)):'截止未提供')+
      (range.complete===false?' · 统计不完整':''):'暂不可用');
  };
  const dates=display.weekDays;
  return '<p class="app-usage-range-stamp">今日列 '+esc(stamp(display.day,display.dayDate))+'　／　本周列 '+
    esc(stamp(display.week,dates[0].date+' — '+dates.at(-1).date))+'</p>';
}
function applicationSummary(snapshot){
  const total=snapshot.totalDuration??snapshot.availableTotalDuration;
  const partial=snapshot.complete!==true,usage=snapshot.applicationUsage;
  const hasTotal=validSeconds(total),days=snapshot.days||[];
  const noRecords=days.filter(day=>(day.reasonCodes||[]).includes('APPLICATION_V3_RECORDS_NOT_AVAILABLE')).map(day=>day.date);
  return usageStyle()+'<section class="usage-analysis-card"><div class="usage-card-head"><div><div class="usage-total-label">应用使用'+(partial?'已知小计':'时间')+'</div><div class="usage-total-value"><strong>'+durationSeconds(total)+'</strong></div></div><div class="usage-date-nav computer-toolbar"><span>'+esc(applicationDateLabel(snapshot))+'</span></div></div>'+
    applicationCutoff(snapshot)+
    (snapshot.applicationDisplay?.mismatch?'<p>本周数据正在更新，请刷新后查看周图。</p>':'')+
    (snapshot.displayStatus?'<p role="status">'+esc(snapshot.displayStatus)+'</p>':'')+
    (partial?'<p>统计不完整；保留已有有效读数，缺失不代表零用量。</p>':'')+
    (snapshot.productStatus?.complete===false?'<p>应用明细尚不完整；'+(hasTotal?'基础用量仍有效。':'基础用量尚不可用。')+'</p>':'')+
    (snapshot.statistics?.stale&&hasTotal?'<p>更新中，保留已有有效读数。</p>':'')+
    (noRecords.length?'<p>无新版应用记录：'+esc(noRecords.join('、'))+'；尚无已发布记录，空白不代表零用量。</p>':partial&&hasTotal?'<p>部分统计可用。</p>':'')+
    applicationWeekChart(snapshot,Date.now())+
    (snapshot.fromDate===snapshot.toDate?applicationDistribution(snapshot):'')+
    bucketSummary(applicationBuckets(snapshot),'',true)+
    '<p class="usage-chart-note">特殊应用：'+durationSeconds(usage?.specialTotal)+'（已含在总量中）；四桶仅含非特殊应用。</p>'+
    '</section><section class="usage-analysis-card"><div class="usage-app-toolbar app-usage-list-bar">'+
    '<div class="app-usage-sort" role="group" aria-label="管理对象排序"><button data-app-sort="today" aria-pressed="true">今日使用</button><button data-app-sort="week" aria-pressed="false">本周使用</button></div>'+
    '<label><span class="usage-search-label">搜索管理对象</span><input type="search" data-application-search placeholder="搜索管理对象" aria-label="搜索管理对象"></label>'+
    '<button data-independent-retry>刷新</button></div>'+applicationRangeStamp(snapshot.applicationDisplay)+
    '<div class="usage-app-list" data-application-list>'+applicationList(snapshot)+'</div><div data-application-detail></div>'+
    '<details class="usage-secondary-details"><summary>应用分类明细（不是时间桶）</summary><p>保留原分类统计，可能重叠，不相加生成总量。</p>'+
    (snapshot.categories||[]).map(row=>'<p>'+esc(labels[row.classification]||'分类信息缺失')+' · '+durationSeconds(row.duration)+'</p>').join('')+'</details>'+
    ((snapshot.instances||[]).length?'<details><summary>基础程序实例（'+snapshot.instances.length+'）</summary>'+(snapshot.instances||[]).map(row=>'<p>'+esc(row.subjectKey)+' · '+durationSeconds(row.duration)+'</p>').join('')+'</details>':'')+
    '<details><summary>来源状态与诊断详情</summary><p>Service 已发布整数秒统计</p>'+(snapshot.readDisplay?'<p>'+esc(snapshot.readDisplay)+'</p>':'')+applicationStamp(snapshot)+
    (snapshot.statistics?.settledThroughByDate||[]).map(day=>'<p>'+esc(day.date)+' · 结算截止 '+esc(Number.isSafeInteger(day.settledThroughMs)?time(day.settledThroughMs):'未提供')+'</p>').join('')+
    days.map(day=>'<p>'+esc(day.date)+' · '+esc((day.reasonCodes||[]).join(' · '))+'</p>').join('')+
    '<p>'+esc([...(snapshot.productStatus?.reasonCodes||[]),...(usage?.reasonCodes||[])].join(' · ')||'无额外诊断')+'</p></details></section>';
}
function createApplicationPresentation(host,{onRange,onRefresh,onDetail,onCategory}={}){
  let snapshot=null,scope,search='',selected=null,sort='today';
  host.classList.add('computer-view');
  function list(){
    const target=host.querySelector('[data-application-list]');
    if(target)target.innerHTML=applicationList(snapshot,search,selected,sort);
    const detail=host.querySelector('[data-application-detail]');
    const index=(snapshot.applications||[]).findIndex(item=>item.subjectKey===selected);
    const row=selected?applicationRows(snapshot).find(({item})=>item.subjectKey===selected):null;
    if(detail)detail.innerHTML=row?'<div class="usage-object-detail"><header><strong>'+esc(row.item.displayName||'未命名应用')+
      '</strong><button data-application-clear>清除选择</button></header><p>当前范围用量：'+displaySeconds(index>=0?snapshot.applications[index].duration:null)+
      ' · 今日：'+applicationRangeLabel(row.today,snapshot.applicationDisplay?.day)+' · 本周：'+applicationRangeLabel(row.week,snapshot.applicationDisplay?.week)+
      '</p><p>分类：'+esc(classificationLabel(row.item))+' · 当前日限额：'+esc(applicationLimit(snapshot.applicationDisplay,row.item))+
      '</p><details><summary>管理对象标识</summary><code>'+esc(row.item.subjectKey)+'</code></details>'+
      (onDetail&&index>=0?'<button data-application-open="'+index+'">查看使用详情</button>':'')+'</div>':'';
    const matchingHours=new Set();
    for(const mark of host.querySelectorAll?.('.app-usage-mark')||[]){
      const match=selected!==null&&mark.dataset.appHourObject===selected;
      mark.classList.toggle('is-selected',match);
      mark.classList.toggle('is-muted',selected!==null&&!match);
      if(match)matchingHours.add(mark.closest('[data-time-slot]')?.dataset.timeSlot);
    }
    for(const button of host.querySelectorAll?.('[data-app-sort]')||[])button.setAttribute('aria-pressed',String(button.dataset.appSort===sort));
    const status=host.querySelector('[data-app-hour-selection]');
    if(status){
      status.hidden=!row;
      status.textContent=!row?'':matchingHours.size?(row.item.displayName||'未命名应用')+' · '+matchingHours.size+' 个小时有使用记录':
        snapshot.complete?'当前已加载小时中没有该对象的使用记录':'当前数据未显示该对象的小时记录';
    }
  }
  function update(next,nextScope){
    host.classList.add('usage-application-view');
    if(scope!==nextScope){scope=nextScope;search='';selected=null;sort='today';}
    snapshot=next;
    if(!applicationRows(snapshot).some(({item})=>item.subjectKey===selected))selected=null;
    host.innerHTML=applicationSummary(snapshot);
    const input=host.querySelector('[data-application-search]');if(input)input.value=search;
    if(onRange)host.querySelector('.computer-toolbar')?.insertAdjacentHTML('beforeend','<button data-application-period="previous" aria-label="上一周期">‹</button><button data-application-period="today">'+(next.fromDate===next.toDate?'今天':'本周')+'</button><button data-application-period="next" aria-label="下一周期">›</button>');
    if(onCategory){const details=host.querySelector('.usage-secondary-details');if(details)details.innerHTML='<summary>应用分类明细（不是时间桶）</summary><p>保留原分类统计，可能重叠，不相加生成总量。</p>'+(next.categories||[]).map(row=>'<p><button data-application-category="'+esc(row.classification)+'">'+esc(labels[row.classification]||'分类信息缺失')+' · '+durationSeconds(row.duration)+'</button></p>').join('');}
    list();
  }
  host.addEventListener('input',event=>{if(snapshot&&event.target.matches('[data-application-search]')){search=event.target.value;list();}});
  host.addEventListener('click',event=>{
    if(!snapshot)return;
    const button=event.target.closest('button');
    if(button?.hasAttribute('data-application-clear')){selected=null;list();return;}
    if(button?.dataset.appSort){sort=button.dataset.appSort;list();return;}
    if(button?.hasAttribute('data-application-open')){onDetail?.(Number(button.dataset.applicationOpen));return;}
    if(button?.dataset.applicationPeriod){onRange?.(button.dataset.applicationPeriod);return;}
    if(button?.dataset.applicationCategory){onCategory?.(button.dataset.applicationCategory);return;}
    if(button?.hasAttribute('data-independent-retry')){onRefresh?.();return;}
    const row=event.target.closest('[data-application-key]');
    if(row){const key=row.dataset.applicationKey;selected=selected===key?null:key;list();
      if(button)[...(host.querySelectorAll?.('[data-application-select]')||[])].find(item=>item.dataset.applicationSelect===key)?.focus();}
  });
  return {update,clear(){snapshot=null;scope=undefined;selected=null;search='';host.classList.remove?.('usage-application-view');},getSelection:()=>selected};
}
// Supplemental data is for display only. The server's computer totals and four buckets stay authoritative.
function webDisplayRows(data,from,to){
  const items=new Map(),hours=[],independent=data?.source==='web';
  if(independent){
    if(data.fromDate!==from||data.toDate!==to)return null;
    // Runtime has no website key. Each item belongs to a single response only.
    for(const [i,row] of (data.applications||[]).entries()){
      const subjectKey='site-range:'+from+':'+to+':'+i;
      if(validSeconds(row.durationMs/1000)&&row.durationMs>0)items.set(subjectKey,{subjectKey,website:true,unlinked:true,
        displayName:row.displayName,classifications:[row.classification],duration:row.durationMs/1000});
    }
    if(from===to)for(const row of data.buckets||[]){
      const hour=(row.startAtMs-beijingStart(from))/hourMs;
      if(Number.isInteger(hour)&&hour>=0&&hour<24&&validSeconds(row.durationMs/1000)&&row.durationMs>0)
        hours.push({hour,website:true,key:null,name:'网页小时累计',seconds:row.durationMs/1000,color:'neutral',note:'未提供网站小时明细'});
    }
  }else{
    if(!Array.isArray(data?.daily))return null;
    const relevant=r=>r.channel==='active'&&r.date>=from&&r.date<=to&&validSeconds(r.duration)&&r.duration>0;
    for(const row of data.daily.filter(relevant)){
      if(!row.targetKey)continue;
      const subjectKey='site:'+row.targetKey;
      const item=items.get(subjectKey)||{subjectKey,website:true,displayName:row.label,classifications:[],duration:0};
      item.duration+=row.duration;
      const kind=row.targetClassificationAtTime||row.mode;
      const classification=({restricted:'restrictedEntertainment',pending_composite:'unclassified',rejected:'blocked'})[kind]||kind;
      if(!item.classifications.includes(classification))item.classifications.push(classification);
      items.set(subjectKey,item);
    }
    if(from===to)for(const row of (data.hourly||[]).filter(relevant)){
      if(!Number.isInteger(row.hour)||row.hour<0||row.hour>23)continue;
      const bucket=webBuckets.category(row);
      hours.push({hour:row.hour,website:true,key:row.targetKey?'site:'+row.targetKey:null,name:row.label,
        seconds:row.duration,color:bucket||'neutral',note:bucket?webBuckets.labels[bucket]:'未提供时间桶'});
    }
  }
  return {items:[...items.values()],hours,independent,daily:data.daily,hourlyAvailable:Array.isArray(independent?data.buckets:data.hourly)};
}
async function readComputerDisplay(snapshot,{readWeb,readRange,readPolicy,isCurrent,now=Date.now()}){
  const {fromDate:from,toDate:to}=snapshot;
  const ranges=await readApplicationDisplay(snapshot,{readRange,readPolicy,isCurrent,now,withinWeek:true});
  const {policy,dayDate,weekDays}=ranges,first=weekDays[0].date,last=weekDays.at(-1).date;
  async function websites(start,end,batch){
    try{
      if(!batch)return null;
      if(Object.hasOwn(batch,'webDisplay'))return webDisplayRows(batch.webDisplay,start,end);
      return webDisplayRows(await readWeb(start,end),start,end);
    }
    catch(error){if([401,403].includes(error?.status)||error?.code==='AUTH_RECOVERY_FAILED')throw error;return null;}
  }
  const weekly=await websites(first,last,ranges.week);
  const daily=from===to?await websites(dayDate,dayDate,ranges.day):
    weekly?.independent?webDisplayRows(ranges.day?.webDisplay,dayDate,dayDate):
    weekly?webDisplayRows(weekly,dayDate,dayDate):null;
  if(!isCurrent())throw new Error('SELECTION_CHANGED');
  function project(batch,web){
    if(!batch)return null;
    const app=batch.applicationSnapshot;
    const {applications,partial}=computerApplicationRows(app,policy);
    const sites=web?.items||[];
    const webComplete=!!web&&batch.sourceStatus?.web==='complete'&&sites.reduce((n,r)=>n+r.duration,0)===batch.totals.web;
    return {fromDate:batch.fromDate,toDate:batch.toDate,days:app?.days||[],complete:batch.complete,
      applications:[...applications,...sites],partial,webComplete,displayBuckets:batch.displayBuckets,totalDuration:batch.totals.computer};
  }
  const day=project(ranges.day,daily),week=project(ranges.week,weekly);
  const dates=weekDays.map(d=>({...d,value:project(d.value,weekly&&!weekly.independent?
    webDisplayRows(weekly,d.date,d.date):null)}));
  const display={...ranges,day,week,weekDays:dates};
  const selected=from===to?(day||project(snapshot,null)):week;
  const result={...selected,applicationDisplay:display,computer:true,independent:!!(weekly?.independent||daily?.independent)};
  if(from===to){
    const app=snapshot.applicationSnapshot;
    const slots=applicationHourSlots({...app,fromDate:from,applicationDisplay:{policy}},now);
    const allWebHours=daily?.hourlyAvailable&&snapshot.sourceStatus?.web==='complete'
      &&daily.hours.reduce((n,m)=>n+m.seconds,0)===snapshot.totals.web;
    for(const slot of slots){
      const plain=slot.marks.filter(m=>m.key&&m.special===false)
        .map(m=>({...m,key:'app:'+m.key}));
      if(slot.marks.some(m=>!m.key||m.special===null))result.partial=true;
      slot.marks=[...plain,...(daily?.hours||[]).filter(m=>m.hour===slot.hour)];
      slot.total=slot.marks.reduce((n,m)=>n+m.seconds,0);
      if(slot.total>0)slot.future=false;
      slot.reported=slot.total||(allWebHours&&slot.reported===0?0:null);
    }
    result.slots=slots;
    result.webHoursIncomplete=!allWebHours;
  }
  return result;
}
function computerList(model,search,sort,selected){
  const {day,week}=model.applicationDisplay;
  const entries=new Map();
  for(const [period,range] of [['today',day],['week',week]]){
    for(const item of range?.applications||[]){
      if(item.unlinked&&sort!==period)continue;
      const entry=entries.get(item.subjectKey)||{item};
      entry[period]=item.duration;
      entries.set(item.subjectKey,entry);
    }
  }
  const rows=[...entries.values()].filter(({item})=>String(item.displayName).toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))
    .sort((a,b)=>(b[sort]??-1)-(a[sort]??-1)||a.item.subjectKey.localeCompare(b.item.subjectKey));
  const heads=['管理对象','分类','当日时间','本周时间','单项日限额','用量说明'];
  if(!rows.length)return '<p>'+(search?'没有匹配的管理对象':model.partial||!model.webComplete?'明细暂不可用':'暂无使用记录')+'</p>';
  return '<table class="app-usage-table"><thead><tr>'+heads.map(h=>'<th scope="col">'+h+'</th>').join('')+
    '</tr></thead><tbody>'+rows.map(({item,today,week:w})=>{
      const active=selected===item.subjectKey,key=esc(item.subjectKey);
      const name='<span class="app-usage-name-icon" aria-hidden="true">'+(item.website?'◎':'▣')+'</span>'+esc(item.displayName);
      const amount=(value,range)=>validSeconds(value)?durationSeconds(value):
        item.unlinked?'—':range&&(item.website?range.webComplete:!range.partial)?'0分 0秒':'暂不可用';
      const cells=[item.unlinked?name:'<button class="usage-object-button" aria-pressed="'+active+'">'+name+'</button>',
        esc(classificationLabel(item)),amount(today,day),amount(w,week),item.website?'—':applicationLimit(model.applicationDisplay,item),
        item.unlinked?'网页 · 仅当前列':item.website?'网页':'普通应用'];
      return '<tr '+(item.unlinked?'class="site-unlinked"':'data-computer-key="'+key+'"')+(active?' class="is-selected"':'')+'>'+
        cells.map((cell,i)=>'<td data-label="'+heads[i]+'"><span>'+cell+'</span></td>').join('')+'</tr>';
    }).join('')+'</tbody></table>';
}
function computerCharts(model){
  const daily=!!model.slots;
  return applicationWeekChart(model,Date.now())+(daily?applicationDistribution(model):'')+
    '<div data-computer-focus role="status" hidden></div>'+
    (model.independent?'<p class="usage-chart-note">网页仅提供小时总量，无法定位单个网站。网站明细随排序显示当日或本周用量。</p>':'')+
    (model.partial?'<p>应用明细或特殊状态待核实，仅展示已确认的普通应用。</p>':'')+
    (!model.webComplete||model.webHoursIncomplete?'<p>网页明细缺失或与汇总读数不一致，仅显示已读取部分。</p>':'');
}
function computerObjects(model){
  return '<div class="usage-app-toolbar app-usage-list-bar"><div class="app-usage-sort" role="group" aria-label="管理对象排序">'+
    '<button data-computer-sort="today">当日使用</button><button data-computer-sort="week">本周使用</button></div>'+
    '<label><input type="search" data-computer-search placeholder="搜索管理对象" aria-label="搜索管理对象"></label>'+
    '<button data-computer-retry>刷新</button></div><p class="app-usage-range-stamp">当日 '+esc(model.applicationDisplay.dayDate)+' · 所在周 '+esc(model.applicationDisplay.weekDays[0].date)+' — '+esc(model.applicationDisplay.weekDays.at(-1).date)+'</p><div data-computer-list></div>';
}
function computerInteractions(host,onDate){
  let model,selected,sort,search;
  const all=selector=>host.querySelectorAll(selector);
  function list(){
    host.querySelector('[data-computer-list]').innerHTML=computerList(model,search,sort,selected);
    for(const b of all('[data-computer-sort]'))b.setAttribute('aria-pressed',String(b.dataset.computerSort===sort));
  }
  function select(key){
    selected=selected===key?null:key;
    const {day,week,weekDays}=model.applicationDisplay;
    const find=range=>range?.applications.find(row=>row.subjectKey===selected);
    const row=find(day)||find(week);
    const hours=new Set();
    for(const mark of all('.app-usage-mark')){
      const match=!!row&&mark.dataset.appHourObject===selected;
      mark.classList.toggle('is-selected',match);
      if(match)hours.add(mark.closest('[data-time-slot]').dataset.timeSlot);
    }
    for(const mark of all('.app-usage-mark'))mark.classList.toggle('is-muted',hours.size>0&&!mark.classList.contains('is-selected'));
    for(const [index,column] of [...all('[data-week-date]')].entries()){
      const item=find(weekDays[index].value);
      column.classList.toggle('active-date',!!item);
      column.querySelector('.day-n')?.remove();
      if(item)column.insertAdjacentHTML('beforeend','<span class="day-n">'+Math.round(item.duration/60)+'分</span>');
    }
    const detail=host.querySelector('[data-computer-focus]');
    detail.hidden=!row;
    detail.innerHTML=row?'<b>'+esc(row.displayName)+'</b> · '+displaySeconds(find(model)?.duration)+
      (model.slots?' · '+(hours.size?'使用小时 '+[...hours].join('、'):'当前没有可定位的小时记录'):'')+
      ' <button data-computer-clear>清除选择</button>':'';
    list();
    const first=host.querySelector('.app-usage-mark.is-selected')||host.querySelector('.active-date');
    if(row){
      detail.querySelector('button').focus({preventScroll:true});
      (first||detail).scrollIntoView({block:'center',inline:'center'});
    }
  }
  host.addEventListener('input',event=>{
    if(model&&event.target.matches('[data-computer-search]')){search=event.target.value;list();}
  });
  host.addEventListener('click',event=>{
    if(!model)return;
    const el=event.target.closest('[data-computer-key],[data-app-hour-object],[data-week-date],[data-computer-sort],[data-computer-clear]');
    if(!el)return;
    const d=el.dataset;
    if(d.weekDate){if(d.weekDate<=model.applicationDisplay.today)onDate?.(d.weekDate);return;}
    if(d.computerSort){sort=d.computerSort;list();return;}
    select(d.computerKey||d.appHourObject||null);
  });
  host.addEventListener('keydown',event=>{
    if(!model)return;
    if(event.key==='Escape'&&selected)select(null);
    if(['Enter',' '].includes(event.key)&&event.target.matches('[data-week-date],[data-app-hour-object]')){
      event.preventDefault();event.target.click();
    }
  });
  return next=>{
    model=next;selected=null;
    if(!model)return;
    sort=model.slots?'today':'week';search='';
    for(const el of all('[data-week-date]')){
      el.setAttribute('role','button');
      if(el.dataset.weekDate>model.applicationDisplay.today){el.tabIndex=-1;el.setAttribute('aria-disabled','true');}
    }
    list();
    const first=host.querySelector('.app-usage-overflow')||host.querySelector('.app-usage-mark');
    const scroll=host.querySelector('.app-usage-scroll');
    if(first&&scroll&&scroll.scrollWidth>scroll.clientWidth)
      scroll.scrollLeft=first.getBoundingClientRect().left-scroll.getBoundingClientRect().left-48;
  };
}
function summary(snapshot){
const model=snapshot.computerDisplay;
const seconds=snapshot.schemaVersion===2;
if(seconds&&snapshot.durationUnit!=='seconds')throw new Error('INVALID_STATISTICS_SECONDS');
const format=seconds?durationSeconds:duration,totals=snapshot.totals;
const computer=seconds?totals.computer:totals.computerMs,web=seconds?totals.web:totals.webMs,application=seconds?totals.application:totals.applicationMs,special=seconds?totals.specialIncluded:totals.chromeIncludedMs;
const categories=seconds?snapshot.categories:snapshot.categoriesMs,codes=seconds?snapshot.reasonCodes:snapshot.reasons;
const container=seconds?'特殊应用':'Chrome';
const versions=seconds?Object.entries(snapshot.sourceVersions).map(([kind,revision])=>'<li>'+esc(kind==='web'?'网页':'应用')+' · 来源版本 '+esc(revision??'未报告')+'</li>').join(''):snapshot.sourceVersions.map(source=>'<li>'+esc(source.kind==='web'?'网页':'应用')+' · 已结算至 '+esc(time(source.settledAtMs))+'</li>').join('');
const statusLabels={complete:'统计完整',partial:'部分来源可读（当前显示已知小计，不是完整合计）',unavailable:'统计不可用'};
const sourceStatus=snapshot.sourceStatus||{web:'unavailable',application:'unavailable'};
const sourceCategories=kind=>'<div><b>'+esc(kind==='web'?'网页原分类':'应用原分类')+'</b><p>'+Object.entries((seconds?snapshot.sourceCategories:snapshot.sourceCategoriesMs)?.[kind]||{}).map(([category,value])=>esc(labels[category]||category)+' '+format(value)).join(' · ')+'</p></div>';
return '<style>.computer-view{display:grid;gap:16px}.computer-view button,.computer-view select{max-width:100%}.computer-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}.computer-metric{padding:16px;border:1px solid #dce7e3;border-radius:12px;background:#fff}.computer-metric strong{display:block;font-size:22px;margin-top:8px}.computer-view section{padding:18px;background:#fff;border:1px solid #dce7e3;border-radius:12px}.computer-view p{margin:8px 0;color:#697d78;line-height:1.6}.computer-view ul{padding:0;list-style:none}.computer-view li{padding:10px 0;border-bottom:1px solid #e7eeeb;overflow-wrap:anywhere}.computer-view small{color:#697d78}.computer-category-list{display:flex;gap:20px;flex-wrap:wrap}.computer-status{background:#fff5df!important}.computer-toolbar{display:flex;gap:10px;flex-wrap:wrap;align-items:center}.computer-timeline{max-height:500px;overflow:auto}.computer-view details{padding:10px 0}.computer-view [hidden]{display:none!important}</style>'+
'<style>.computer-view button,.computer-view select{min-height:44px;padding:9px 14px;border:1px solid #c9ddd6;border-radius:10px;background:#fff;color:inherit;font:inherit;line-height:1.4}.computer-view button{cursor:pointer}.computer-view button:hover{background:#edf7f3}.computer-view button:disabled{opacity:.55;cursor:default}.computer-view button:focus-visible,.computer-view select:focus-visible{outline:2px solid #168d72;outline-offset:2px}.computer-view summary{cursor:pointer;min-height:44px;display:list-item;padding:10px 0}</style>'+
usageStyle()+'<section class="usage-analysis-card"><div class="usage-card-head"><div><div class="usage-total-label">'+(seconds&&!snapshot.complete?'电脑已知小计（来源累计）':'电脑使用时间')+'</div><div class="usage-total-value">'+format(computer)+'</div></div><div class="usage-date-nav computer-toolbar"><span>'+esc(applicationDateLabel(snapshot))+'</span></div></div>'+
(!snapshot.complete?'<p>来源未齐，当前仅显示可用部分，不是完整合计。</p>':'')+
(model?.applicationDisplay?.mismatch?'<p>本周数据正在更新，请刷新后查看周图。</p>':'')+
(model?applicationCutoff(snapshot.applicationSnapshot||{}).replace('统计截止','应用统计截止')+computerCharts(model):applicationStamp(snapshot.applicationSnapshot))+
bucketSummary(snapshot.displayBuckets||{values:null,complete:false},model?'网页 '+format(web)+' ＋ 应用 '+format(application)+' − 特殊应用 '+format(special)+'。明细展示普通应用和网页。各项用量可能重叠，不能相加作为总量。':'网页桶与非特殊应用桶的已知用量；总量沿用原统计，不从四桶反推。当前没有电脑小时分布。',true)+'</section>'+
'<section class="usage-analysis-card">'+(model?computerObjects(model)+'<details class="usage-secondary-details"><summary>来源明细</summary>':'<div class="usage-list-toolbar"><h3>来源明细</h3><button data-computer-retry>刷新</button></div>')+'<table class="usage-source-table"><thead><tr><th>来源</th><th>使用时间</th></tr></thead><tbody><tr><td>网页主用量</td><td>'+format(web)+'</td></tr><tr><td>应用主用量</td><td>'+format(application)+'</td></tr><tr><td>'+container+' 容器扣除</td><td>'+format(special)+'</td></tr></tbody></table>'+
'<p>电脑使用＝网页＋应用－应用总量中 '+container+' 的贡献。其他应用与网页同时使用仍分别累计。</p>'+(model?'</details>':'')+
'<div class="usage-detail-actions"><button data-computer-detail="products">查看产品</button><button data-computer-detail="timeline">查看时间线</button></div><div data-computer-products></div><div data-computer-timeline class="computer-timeline"></div>'+
'<details class="usage-secondary-details"><summary>分类归集（不是时间桶）</summary><p>排除已确认 '+container+' 容器，分类允许重叠，不能相加为电脑总量。</p><div class="computer-category-list">'+Object.entries(categories).map(([key,value])=>'<p><b>'+esc(labels[key]||key)+'</b><br>'+format(value)+'</p>').join('')+'</div><h4>独立权威分类（原口径）</h4>'+sourceCategories('web')+sourceCategories('application')+'</details>'+
'<details class="usage-secondary-details"><summary>来源状态与诊断详情</summary><p>云端按孩子汇总网页与应用使用；多台设备分别累计，不做跨设备重叠扣除。</p><p>产品与 Chrome 内容：容器只扣除一次；时间线区间宽度不代表网页有效计秒，不用于推算小时分布。</p><p>网页：'+esc(statusLabels[sourceStatus.web])+' · 应用：'+esc(statusLabels[sourceStatus.application])+'</p><p>'+esc(seconds?'权威来源整数秒统计':snapshot.historyStatus==='bestEffort'?'历史数据，尽力还原':'当前来源')+'</p><ul>'+[...new Set(codes)].map(code=>'<li>'+esc(reasons[code]||code)+' <small>'+esc(code)+'</small></li>').join('')+'</ul><ul>'+versions+'</ul></details></section>';
}
function detailRows(kind,rows){
const originalClassification=row=>row.special?'原应用历史归类，仅用于原口径；不贡献统一分类：':'';
const historyLabel=row=>row.historyQuality==='bestEffort'?' · 旧版历史（尽力读取）':'';
const chromeDetails=row=>{
  const content=row.chromeContent||{},child=content.scope==='child';
  return '<details><summary>'+esc(child?'该孩子的网页内容':'该孩子的网页内容')+'</summary>'
    +(child?'<p>该孩子的网页原用量 '+duration(content.webMs)+'。这表示同一孩子的网页明细，不代表全部发生在该 Chrome 容器内；网页内容不作为第二份用量加入总量。</p>'
      :'<p>网页解释 '+duration(content.explainedMs)+' · 内容未识别 '+duration(content.unexplainedMs)+'</p>')
    +'<p>'+Object.entries(content.categoriesMs||{}).map(([category,ms])=>esc(labels[category]||category)+' '+duration(ms)).join(' · ')+'</p>'
    +(!content.complete?'<p>网页统计有缺失，显示可读来源及已知小计，不是完整合计。</p>':'')
    +'<button data-computer-chrome="'+esc(row.key)+'">加载内容时间线</button><div data-computer-chrome-target="'+esc(row.key)+'"></div></details>';
};
return '<ul>'+rows.map(row=>kind==='products'
?'<li><strong>'+esc(row.name)+'</strong> · '+(row.special?'特殊应用（内容决定分类）':esc(row.source==='web'?'网页':'应用'))+' · '+duration(row.durationMs)+historyLabel(row)+'<br><small>'+originalClassification(row)+esc(row.classification.map(c=>labels[c]||c).join(' / '))+'</small>'+(row.special?chromeDetails(row):'')+'</li>'
:'<li><b>'+esc(row.source==='web'?'网页':'应用')+'</b> · '+esc(row.label)+historyLabel(row)+(row.special?' · Chrome 容器':'')+(row.containerRelation==='outsideContainer'?' · 容器外网页（独立来源）':row.containerRelation==='childContent'?' · 该孩子的网页内容（不表示发生于此 Chrome）':'')+'<br>'+esc(time(row.startMs))+' — '+esc(time(row.endMs))+'<br><small>权威有效用量 '+duration(row.creditedMs)+' · '+originalClassification(row)+esc(labels[row.classification]||row.classification)+(row.source==='web'?' · 网页与其他应用分别累计':'')+'</small></li>').join('')+'</ul>';
}
function create(host,read,onRange,getScope,onDate){
const bindComputer=computerInteractions(host,onDate);
let generation=0,snapshot=null,scope,lastMarkup='';
const cache=createReadCache({shouldCache:value=>!(value.schemaVersion===2?value.reasonCodes:value.reasons)?.some(code=>/UNAVAILABLE|PENDING|STALE|SOURCE_VERSION_CHANGED|MEMORY_LIMIT/.test(code))});
const readView=(query,refresh=false)=>cache.read(JSON.stringify([getScope?.()??null,query]),()=>read(query),{refresh});
async function load({refresh=false}={}){
const currentScope=getScope?.();if(currentScope!==scope){scope=currentScope;snapshot=null;lastMarkup='';}
const token=++generation;bindComputer(null);host.innerHTML='<p>正在读取云端电脑使用…</p>';
const preview=result=>{if(token===generation&&currentScope===getScope?.())host.innerHTML=summaryPreview(result);};
try{const result=await read({detail:'summary',durationUnit:'seconds'},{refresh,preview});if(token!==generation||currentScope!==getScope?.())return;
const markup=summary(result);snapshot=result;host.classList.add('computer-view');
if(result.computerDisplay)host.classList.add('usage-application-view','computer-combined');
host.innerHTML=markup;bindComputer(result.computerDisplay);
if(onRange){
  const last=result.toDate>=beijingDate(Date.now());
  host.querySelector('.computer-toolbar').insertAdjacentHTML('beforeend','<button data-computer-period="previous" aria-label="上一日或上一周">‹</button><button data-computer-period="today">'+(result.fromDate===result.toDate?'今天':'本周')+'</button><button data-computer-period="next" aria-label="下一日或下一周"'+(last?' disabled':'')+'>›</button>');
}
lastMarkup=host.innerHTML;}
catch(error){if(token!==generation||currentScope!==getScope?.())return;if(error?.status===401||error?.status===403||error?.code==='AUTH_RECOVERY_FAILED'){cache.clear();snapshot=null;lastMarkup='';}host.innerHTML=lastMarkup?lastMarkup+'<section><p>更新失败，保留本范围上次有效统计；不是当前同步结果。</p><small>'+esc(error?.code||'COMPUTER_USAGE_UNAVAILABLE')+'</small><button data-computer-retry>重试</button></section>':'<section><h3>电脑使用暂不可用</h3><p>独立网页、媒体与应用统计不受影响。请重试。</p><button data-computer-retry>重试</button>'+(onRange?'<button data-computer-period="today">返回当前周期</button>':'')+'</section>';bindComputer(snapshot?.computerDisplay);}
}
async function details(kind,offset=0,product){
if(!snapshot)return;const token=generation,version=snapshot.revision;
const target=product?[...host.querySelectorAll('[data-computer-chrome-target]')].find(element=>element.dataset.computerChromeTarget===product):host.querySelector('[data-computer-'+kind+']');if(!target)return;
const button=host.querySelector('[data-computer-detail="'+kind+'"]');if(button)button.disabled=true;
try{const {value:result}=await readView({detail:kind,revision:version,offset,...(snapshot.schemaVersion===2?{durationUnit:'seconds'}:{}),...(product?{product}:{})});if(token!==generation||snapshot.revision!==version)return;
if(result.revision!==version)throw new Error('COMPUTER_USAGE_VERSION_CHANGED');
if(!offset)target.innerHTML='';target.insertAdjacentHTML('beforeend',detailRows(kind,result[kind]));
target.querySelector('[data-computer-more]')?.remove();
if(result.nextCursor!==null)target.insertAdjacentHTML('beforeend','<button data-computer-more="'+kind+'" data-offset="'+esc(result.nextCursor)+'"'+(product?' data-product="'+esc(product)+'"':'')+'>加载更多</button>');
}catch(error){if(token===generation)target.innerHTML='<p>明细已更新或暂不可用，请刷新汇总后重试。</p><small>'+esc(error?.code||'COMPUTER_USAGE_DETAIL_UNAVAILABLE')+'</small>';}
finally{if(token===generation&&button)button.disabled=false;}
}
host.addEventListener('click',event=>{const button=event.target.closest('button');if(!button)return;if(button.hasAttribute('data-computer-retry')){cache.clear();void load({refresh:true});}if(button.dataset.computerDetail)void details(button.dataset.computerDetail);if(button.dataset.computerChrome)void details('timeline',0,button.dataset.computerChrome);if(button.dataset.computerMore)void details(button.dataset.computerMore,Number(button.dataset.offset),button.dataset.product);if(button.dataset.computerPeriod&&onRange)onRange(button.dataset.computerPeriod);});
return {load,invalidate(){generation++;bindComputer(null);snapshot=null;lastMarkup='';host.innerHTML='';}};
}

// Memory only, scoped by the complete authorized URL. No credentials or ledger
// copies; failures are never cached. Epochs prevent cleared/older reads returning.
function createReadCache({ttlMs=30000,maxEntries=16,now=Date.now,shouldCache=()=>true}={}){
const entries=new Map(),pending=new Map();let epoch=0;
return{clear(){epoch++;entries.clear();pending.clear();},async read(key,loader,{refresh=false}={}){
if(refresh){entries.delete(key);pending.delete(key);}
const entry=entries.get(key);
if(entry&&now()-entry.readAtMs<ttlMs){entries.delete(key);entries.set(key,entry);return {...entry,cached:true};}
if(pending.has(key))return pending.get(key);
const started=epoch;
const request=Promise.resolve().then(loader).then(value=>{
const result={value,readAtMs:now(),cached:false};
if(started===epoch&&pending.get(key)===request&&shouldCache(value)){entries.set(key,result);while(entries.size>maxEntries)entries.delete(entries.keys().next().value);}
return result;
}).catch(error=>{if(error?.status===401||error?.status===403){epoch++;entries.clear();pending.clear();}throw error;})
.finally(()=>{if(pending.get(key)===request)pending.delete(key);});
pending.set(key,request);return request;
}};
}
// 只在当前授权会话中复用已验证的结果。预览不阻止后台核对，迟到响应不能覆盖新版本。
function createUsageReadSession({now=Date.now,maxEntries=24,ttlMs=30000}={}){
  const entries=new Map(),pending=new Map();
  let epoch=0,sequence=0;
  function clear(){epoch++;entries.clear();pending.clear();}
  function save(key,value,id,readAtMs){
    if(entries.get(key)?.id>id)return;
    entries.delete(key);
    if(value?.complete===true){
      entries.set(key,{value,readAtMs,id});
      while(entries.size>maxEntries)entries.delete(entries.keys().next().value);
    }
  }
  async function read(scope,loader,{refresh=false,application=false,web=false,preview,revalidate=false}={}){
    const base=JSON.stringify([scope.accountGeneration,scope.childId,scope.from,scope.to,scope.deviceId||'',scope.filters||'']);
    const kind=web?'web':application?'application':'computer',key=base+kind;
    const cached=entries.get(key);
    if(!refresh&&cached){
      const result={...cached,cached:true};
      if(preview)preview(result);
      else if(!revalidate&&now()-cached.readAtMs<ttlMs)return result;
    }
    if(!refresh&&pending.has(key))return pending.get(key);
    const id=++sequence,start=epoch;
    const request=Promise.resolve().then(loader).then(value=>{
      if(epoch!==start||pending.get(key)!==request)throw Error('SELECTION_CHANGED');
      if(value.fromDate!==scope.from||value.toDate!==scope.to)throw Error('SELECTION_CHANGED');
      const source=application?value:value.applicationSnapshot;
      if(application&&value.model!=='program-instance-v1')throw Error('APPLICATION_MODEL_INVALID');
      if(web&&(!value.complete||!value.revision||!Array.isArray(value.daily)||!Array.isArray(value.hourly)))
        throw Error('WEB_STATISTICS_UNAVAILABLE');
      if(source&&(source.childId!==scope.childId||source.fromDate!==scope.from||source.toDate!==scope.to||
        !source.revision||(!application&&source.revision!==value.sourceVersions?.application)))
        throw Error('APPLICATION_SOURCE_VERSION_MISMATCH');
      if(application&&(!validSeconds(source.totalDuration??source.availableTotalDuration)||source.durationUnit!=='seconds'))
        throw Error('APPLICATION_SOURCE_UNAVAILABLE');
      const readAtMs=now();
      if(kind==='computer'){
        if(entries.get(base+'application')?.id>id&&entries.get(base+'application').value.revision!==value.sourceVersions?.application||
          entries.get(base+'web')?.id>id&&entries.get(base+'web').value.revision!==value.sourceVersions?.web)
          throw Error('SELECTION_CHANGED');
        save(base+'application',source,id,readAtMs);
        if(value.webDisplay?.daily)save(base+'web',{...value.webDisplay,fromDate:scope.from,toDate:scope.to,
          complete:true,revision:value.sourceVersions.web},id,readAtMs);
        else if(!value.webDisplay)save(base+'web',null,id,readAtMs);
      }else{
        const computer=entries.get(base+'computer');
        if(computer&&computer.id<id&&computer.value.sourceVersions[kind]!==value.revision)entries.delete(base+'computer');
      }
      save(key,value,id,readAtMs);
      return {value,readAtMs,cached:false};
    }).catch(error=>{
      if(start===epoch&&pending.get(key)===request)entries.delete(key);
      if(start===epoch&&([401,403].includes(error?.status)||error?.code==='AUTH_RECOVERY_FAILED'))clear();
      throw error;
    }).finally(()=>{if(pending.get(key)===request)pending.delete(key);});
    pending.set(key,request);
    return request;
  }
  return {read,clear};
}

function summaryPreview({value,readAtMs,cached}){
  const computer=value.schemaVersion===2&&value.totals;
  const total=computer?value.totals.computer:value.totalDuration??value.availableTotalDuration;
  const label=(computer?'电脑':'应用')+(value.complete?'使用时间':'已知小计');
  return usageStyle()+'<section class="usage-analysis-card"><div class="usage-card-head"><div><div class="usage-total-label">'+
    label+'</div><div class="usage-total-value">'+durationSeconds(total)+'</div></div><span>'+esc(applicationDateLabel(value))+
    '</span></div><p role="status">'+(cached?'正在更新，显示上次读取结果':'正在加载图表和明细')+' · 读取于 '+
    esc(new Date(readAtMs).toLocaleTimeString('zh-CN'))+'</p>'+
    (computer?applicationCutoff(value.applicationSnapshot||{}).replace('统计截止','应用统计截止'):applicationCutoff(value))+'</section>';
}
function independentSummary(snapshot){
if(snapshot.source==='application'&&snapshot.durationUnit==='seconds')return applicationSummary(snapshot);
const web=snapshot.source==='web';
const quotaRows=snapshot.quotaRows;
const bucketMarkup=web?'<section><h3>时间桶用量</h3><div class="computer-category-list">'+Object.entries(webBuckets.sum(Array.isArray(quotaRows)?quotaRows:[])).map(([key,value])=>'<p><b>'+webBuckets.labels[key]+'</b><br>'+(!Array.isArray(quotaRows)?'不可用':durationSeconds(value))+'</p>').join('')+'</div>'+(!Array.isArray(quotaRows)||quotaRows.some(row=>!webBuckets.category(row))?'<p>时间桶明细不完整；未明确桶的用量保留在原统计总量中，不猜测归属。</p>':'')+'</section>':null;
const seconds=snapshot.durationUnit==='seconds';
const format=seconds?value=>{if(value===null||value===undefined)return '不可用';if(!Number.isSafeInteger(value)||value<0)throw new Error('INVALID_STATISTICS_SECONDS');const h=Math.floor(value/3600),m=Math.floor(value%3600/60),s=value%60;return (h?h+'小时 ':'')+m+'分 '+s+'秒';}:duration;
const valueOf=item=>seconds?item.duration:item.durationMs;
const title={application:'应用使用',web:'网页使用',media:'网页媒体使用'}[snapshot.source];
const stats=snapshot.source==='application'?snapshot.statistics:null;
const identity=snapshot.source==='application'&&snapshot.model==='program-instance-v1';
const hasBaseUsage=(seconds?[snapshot.totalDuration,snapshot.availableTotalDuration]:[snapshot.totalDurationMs,snapshot.availableTotalDurationMs]).some(value=>Number.isFinite(value)&&value>=0);
const partialTotal=seconds&&snapshot.totalDuration==null&&snapshot.availableTotalDuration!=null;
const productNotice=identity&&snapshot.productStatus?.complete===false?'<p>产品／分类投影尚未完整；'+(hasBaseUsage?'基础用量仍有效。':'基础用量尚不可用。')+'未识别不等于未归类。</p>':'';
const instanceDetails=identity?'<section><details><summary>基础程序实例（'+(snapshot.instances||[]).length+'）</summary><p>实例明细可能重叠，不相加生成总量。</p><ul>'+(snapshot.instances||[]).map(item=>'<li><code>'+esc(item.subjectKey)+'</code> · '+format(valueOf(item))+'</li>').join('')+'</ul></details></section>':'';
const sourceLabel={native:'Service 已发布持久化统计','legacy-server':'旧云端兼容统计（非最新 Service 统计）',mixed:'混合来源（部分为旧云端兼容统计）'};
let sourceInfo=snapshot.source==='application'?'<p>统计来源：'+esc(sourceLabel[stats?.producer]||'旧接口未报告来源，不能确认最新 Service 统计')+' · '+esc(stats?.stale?'更新中，保留已有有效读数':'已读取')+'</p><p>统计更新时间：'+esc(Number.isSafeInteger(stats?.computedAtMs)?time(stats.computedAtMs):'未报告')+' · 结算截止：'+esc(stats?.settledThroughByDate?.length?stats.settledThroughByDate.map(item=>item.date+' '+(Number.isSafeInteger(item.settledThroughMs)?time(item.settledThroughMs):'未能确认')).join('；'):'未能确认')+'</p>':'';
if(identity&&!hasBaseUsage){
const codes=[...new Set((snapshot.days||[]).flatMap(day=>day.reasonCodes||[]))];
sourceInfo='<p>统计来源：新版程序实例统计，当前范围尚无可用读数；不代表零用量。</p>'+(codes.length?'<details><summary>来源状态与诊断详情</summary><p>'+codes.map(esc).join('；')+'</p></details>':'');
}
if(snapshot.source==='application'&&snapshot.days?.some(day=>day.reasonCodes?.includes('APPLICATION_V3_RECORDS_NOT_AVAILABLE'))){
if(snapshot.availableTotalDuration==null&&snapshot.availableTotalDurationMs==null)sourceInfo='<p>统计来源：新版应用统计，当前范围尚无已发布记录。</p>';
sourceInfo+='<p>无新版应用记录：'+esc(snapshot.days.filter(day=>day.reasonCodes?.includes('APPLICATION_V3_RECORDS_NOT_AVAILABLE')).map(day=>day.date).join('、'))+'。旧应用账已退出，空白不代表零用量。</p>';
}
return '<style>.computer-view{display:grid;gap:16px}.computer-view[hidden]{display:none!important}.computer-toolbar,.computer-category-list{display:flex;gap:12px;flex-wrap:wrap;align-items:center}.computer-view section,.computer-metric{padding:18px;background:#fff;border:1px solid #dce7e3;border-radius:12px}.computer-metric strong{display:block;font-size:24px;margin-top:8px}.computer-view button{min-height:44px;padding:9px 14px;border:1px solid #c9ddd6;border-radius:10px;background:#fff;font:inherit;cursor:pointer}.computer-view ul{padding:0;list-style:none}.computer-view li{padding:10px 0;border-bottom:1px solid #e7eeeb;overflow-wrap:anywhere}.computer-view p,.computer-view small{color:#697d78;line-height:1.6}</style><div class="computer-toolbar"><b>'+esc(title)+' · '+esc(snapshot.fromDate)+' — '+esc(snapshot.toDate)+'</b><button data-independent-retry>刷新</button></div>'+
(snapshot.readDisplay?'<p>'+esc(snapshot.readDisplay)+'</p>':'')+sourceInfo+(snapshot.compatibility==='legacy'?'<p>旧版兼容统计，尚未采用新版 Service 秒统计。</p>':'')+(seconds&&snapshot.complete===false&&snapshot.availableTotalDuration!=null?'<p>部分统计可用：'+format(snapshot.availableTotalDuration)+'；不完整日期：'+esc(stats?.missingDates?.join('、')||'尚未确认')+'。空白不代表零用量。</p>':'')+'<div class="computer-metrics"><article class="computer-metric"><small>'+esc(title)+(partialTotal?'已知小计':'时间')+'</small><strong>'+format(seconds?(snapshot.totalDuration??snapshot.availableTotalDuration):snapshot.totalDurationMs)+'</strong></article></div>'+
productNotice+instanceDetails+(bucketMarkup||'<section><h3>分类明细</h3><p>独立来源原口径；明细可能重叠，不相加生成总量。</p><div class="computer-category-list">'+snapshot.categories.map(item=>'<p><b>'+esc(labels[item.classification]||item.classification)+'</b><br>'+format(valueOf(item))+'</p>').join('')+'</div></section>')+
'<section><h3>时间分布</h3><ul>'+snapshot.buckets.map(item=>'<li>'+esc(item.label||time(item.startAtMs))+' · '+format(valueOf(item))+'</li>').join('')+'</ul></section>'+
'<section><h3>'+esc(snapshot.source==='application'?'应用明细':'网站明细')+'</h3><ul>'+snapshot.applications.map(item=>'<li><strong>'+esc(item.displayName)+'</strong> · '+esc(item.classifications?.length?item.classifications.map(category=>labels[category]||category).join('／'):labels[item.classification]||item.classification)+' · '+format(valueOf(item))+'</li>').join('')+'</ul></section>';
}
function createIndependent(host,read,onRange,getScope){
let generation=0,lastMarkup='',scope,snapshot=null;
host.classList.add('computer-view');
const application=createApplicationPresentation(host,{onRange});
async function load(refresh=false){
const currentScope=getScope?.();if(currentScope!==scope){scope=currentScope;lastMarkup='';snapshot=null;application.clear();}
const token=++generation;host.innerHTML='<p>正在读取独立使用统计…</p>';
const preview=result=>{if(token===generation&&currentScope===getScope?.())host.innerHTML=summaryPreview(result);};
try{const result=await read({refresh,preview});if(token===generation&&currentScope===getScope?.()){snapshot=result;if(result.source==='application'&&result.durationUnit==='seconds')application.update(result,currentScope);else{application.clear();host.innerHTML=independentSummary(result);if(onRange)host.querySelector('.computer-toolbar')?.insertAdjacentHTML('beforeend','<button data-independent-period="previous" aria-label="上一周期">‹</button><button data-independent-period="today">今天</button><button data-independent-period="next" aria-label="下一周期">›</button>');}lastMarkup=result.source==='application'?host.innerHTML:'';}}
catch(error){if(token===generation&&currentScope===getScope?.()){if(error?.status===401||error?.status===403||error?.code==='AUTH_RECOVERY_FAILED'){lastMarkup='';snapshot=null;application.clear();}if(snapshot?.source==='application'&&snapshot.durationUnit==='seconds'){application.update({...snapshot,displayStatus:'更新失败，显示上次有效统计；请刷新重试。'+(error?.code||'SOURCE_UNAVAILABLE')},currentScope);}else host.innerHTML=lastMarkup?lastMarkup+'<section><p>更新失败，以下为上次有效统计，不代表当前已同步；截止见来源信息。</p><small>'+esc(error?.code||'SOURCE_UNAVAILABLE')+'</small><button data-independent-retry>重试</button></section>':'<section><h3>使用统计暂不可用</h3><p>其他统计和设备管理不受影响。</p><small>'+esc(error?.code||'SOURCE_UNAVAILABLE')+'</small><button data-independent-retry>重试</button></section>';}}
}
host.addEventListener('click',event=>{if(event.target.closest('[data-independent-retry]'))void load(true);const direction=event.target.closest('[data-independent-period]')?.dataset.independentPeriod;if(direction&&onRange)onRange(direction);});
return{load,invalidate(){generation++;lastMarkup='';snapshot=null;application.clear();host.innerHTML='';}};
}
const api={summaryPreview,readComputerDisplay,webDisplayRows,create,createIndependent,createApplicationPresentation,createReadCache,createUsageReadSession,readApplicationDisplay,applicationStamp,summary,independentSummary,detailRows,duration,applicationBuckets,bucketSummary,timeDistribution,applicationDistribution,applicationRows,usageStyle};if(typeof module==='object')module.exports=api;else root.ComputerUsageView=api;
})(typeof globalThis==='object'?globalThis:this);
