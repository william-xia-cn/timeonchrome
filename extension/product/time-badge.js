const palette = {
  study:['学','学习','#2856B8','#fff'],
  composite:['复','复合','#F4C451','#432900'],
  rest:['休','休息','#107868','#fff'],
};

export function badgeReading(kind, local, selection) {
  const rest = kind === 'rest';
  if (!palette[kind] || !selection) return null;
  const [letter,name,background,ink] = palette[kind];
  let seconds = local?.[kind+'Seconds'];
  if (rest) {
    const {balance,plan} = selection;
    const day = plan.restSeconds === null ? Infinity : balance?.dayRemainingSeconds;
    const week = plan.weekRestSeconds === null ? Infinity : balance?.weekRemainingSeconds;
    seconds = day === 0 || week === 0 ? 0 : !balance || day == null || week == null ? null : Math.min(day,week);
  }
  const minutes = seconds === Infinity ? '∞' : !Number.isFinite(seconds) || seconds<0 ? '—' :
    String((rest?Math.ceil:Math.floor)(seconds/60));
  const description = minutes === '∞' ? '不限' : minutes === '—' ? '待同步' : minutes+' 分钟';
  return {letter,background,ink,minutes,rest,title:'TimeOnChrome · '+name+
    (rest?' ↓ 今日可支配休息预算 ':' ↑ 今日网页累计 ')+description};
}

let previous;
export function timeIcon(reading) {
  if (previous?.title === reading.title) return previous.image;
  const image={};
  for (const size of [16,32,48]) {
    const ctx=new OffscreenCanvas(size,size).getContext('2d');
    ctx.scale(size/32,size/32);
    ctx.fillStyle=reading.background;
    ctx.beginPath(); ctx.roundRect(0,0,32,32,5); ctx.fill();
    ctx.fillStyle=ctx.strokeStyle=reading.ink;
    ctx.textAlign='center'; ctx.textBaseline='middle';
    ctx.font='bold 14px "Microsoft YaHei", sans-serif';
    ctx.fillText(reading.letter,10,8.5);
    ctx.lineWidth=2.4; ctx.lineJoin='round'; ctx.lineCap='round';
    const tip=reading.rest?13:3, base=16-tip;
    ctx.beginPath(); ctx.moveTo(23,base); ctx.lineTo(23,tip);
    ctx.moveTo(19,8); ctx.lineTo(23,tip); ctx.lineTo(27,8); ctx.stroke();
    ctx.font='bold 16px Arial, sans-serif';
    ctx.fillText(reading.minutes,16,24.5,30);
    image[size]=ctx.getImageData(0,0,size,size);
  }
  previous={title:reading.title,image};
  return image;
}
