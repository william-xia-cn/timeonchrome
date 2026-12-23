import { usagePlanFacts } from '../core/usage-plan-execution.js';

const palette = {
  study:['学','学习','#2856B8','#fff'],
  composite:['复','复合','#F4C451','#432900'],
  rest:['休','休息','#107868','#fff'],
};

export function badgeReading(kind, local, selection, pending = null) {
  const rest = kind === 'rest';
  if (!palette[kind] || (!selection && !pending)) return null;
  const [letter,name,background,ink] = palette[kind];
  let seconds = local?.[kind+'Seconds'];
  if (rest && pending) {
    seconds = pending.exhausted ? 0 : null;
  } else if (rest) {
    const {balance,plan} = selection;
    const day = plan.restSeconds === null ? Infinity : balance?.dayRemainingSeconds;
    const week = plan.weekRestSeconds === null ? Infinity : balance?.weekRemainingSeconds;
    const reached = selection.proof && usagePlanFacts(selection, 'rest').reasons.length > 0;
    seconds = reached || day === 0 || week === 0 ? 0 : !balance || day == null || week == null ? null : Math.min(day,week);
  }
  const minutes = seconds === Infinity ? '∞' : !Number.isFinite(seconds) || seconds<0 ? '—' :
    String((rest?Math.ceil:Math.floor)(seconds/60));
  const description = minutes === '∞' ? '不限' : minutes === '—' ? '待同步' : minutes+' 分钟';
  return {letter,background,ink,minutes,rest,title:'TimeOnChrome · '+name+
    (rest?' ↓ 今日可支配休息预算 ':' ↑ 今日网页累计 ')+description};
}

const badgeColors = {
  study: { background: '#DCEAFF', ink: '#173878' },
  composite: { background: '#FFF0C8', ink: '#714200' },
  rest: { background: '#D4F4ED', ink: '#09584C' },
  exhausted: { background: '#FFE2E2', ink: '#8A1C26' },
  unknown: { background: '#E8EDF1', ink: '#334155' },
};

const iconColors = {
  open: { background: [0, 184, 148], mark: [255, 255, 255] },
  closed: { background: [114, 155, 241], mark: [255, 255, 255] },
  unknown: { background: [224, 230, 235], mark: [48, 61, 74] },
};

const sizes = [16, 20, 24, 32, 48];
const decodedIcons = new Map();
const recoloredIcons = new Map();

function loadBrandPixels(sourceSize) {
  if (!decodedIcons.has(sourceSize)) {
    const pending = (async () => {
      const path = 'icons/icon' + sourceSize + '.png';
      const response = await fetch(chrome.runtime.getURL(path));
      if (!response.ok) throw new Error('Cannot load toolbar icon ' + path);
      const bitmap = await createImageBitmap(await response.blob());
      const canvas = new OffscreenCanvas(sourceSize, sourceSize);
      try {
        canvas.getContext('2d').drawImage(bitmap, 0, 0);
        return canvas;
      } finally {
        bitmap.close();
      }
    })().catch(error => {
      if (decodedIcons.get(sourceSize) === pending) decodedIcons.delete(sourceSize);
      throw error;
    });
    decodedIcons.set(sourceSize, pending);
  }
  return decodedIcons.get(sourceSize);
}

async function recolorIcons({ background, mark }) {
  const variants = await Promise.all(sizes.map(async size => {
    const source = await loadBrandPixels(size === 16 ? 16 : size === 48 ? 48 : 32);
    const context = new OffscreenCanvas(size, size).getContext('2d', { willReadFrequently: true });
    context.drawImage(source, 0, 0, size, size);
    const imageData = context.getImageData(0, 0, size, size);
    const pixels = imageData.data;
    for (let offset = 0; offset < pixels.length; offset += 4) {
      if (pixels[offset + 3] === 0) continue;
      const whiteCoverage = pixels[offset] / 255;
      for (let channel = 0; channel < 3; channel++) {
        pixels[offset + channel] = background[channel] +
          (mark[channel] - background[channel]) * whiteCoverage;
      }
    }
    return [size, imageData];
  }));
  return Object.fromEntries(variants);
}

async function brandForState(state) {
  const variant = state === 'open' || state === 'unknown' ? state : 'closed';
  if (!recoloredIcons.has(variant)) {
    const pending = recolorIcons(iconColors[variant]).catch(error => {
      if (recoloredIcons.get(variant) === pending) recoloredIcons.delete(variant);
      throw error;
    });
    recoloredIcons.set(variant, pending);
  }
  return recoloredIcons.get(variant);
}

const compactNumber = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 0 });

function compactMinutes(minutes) {
  if (minutes.length <= 3) return minutes;
  const formatted = compactNumber.format(Number(minutes)).toLowerCase();
  return formatted.length <= 3 ? formatted : '99' + formatted.at(-1);
}

const pixelGlyphs = {
  '0': [7, 5, 5, 5, 7], '1': [2, 6, 2, 2, 7], '2': [7, 1, 7, 4, 7],
  '3': [7, 1, 7, 1, 7], '4': [5, 5, 7, 1, 1], '5': [7, 4, 7, 1, 7],
  '6': [7, 4, 7, 5, 7], '7': [7, 1, 2, 2, 2], '8': [7, 5, 7, 5, 7],
  '9': [7, 5, 7, 1, 7], k: [4, 5, 6, 5, 5], m: [0, 0, 7, 7, 5],
  b: [4, 4, 6, 5, 6], t: [2, 7, 2, 2, 3],
  '∞': [0, 0, 5, 7, 5], '—': [0, 0, 7, 0, 0], '?': [7, 1, 3, 0, 2],
};

function paintPixelText(context, text, left, top) {
  [...text].forEach((letter, index) => {
    const glyph = pixelGlyphs[letter] ?? pixelGlyphs['?'];
    glyph.forEach((row, y) => {
      for (let x = 0; x < 3; x++) {
        if (row & (4 >> x)) context.fillRect(left + index * 4 + x, top + y, 1, 1);
      }
    });
  });
}

function drawBadge(context, size, text, colors, reading) {
  const pixelText = size <= 24;
  const textWidth = text.length * 4 - 1;
  const minimumWidth = pixelText ? textWidth + (size === 16 ? 0 : 2) : 0;
  const width = Math.max(Math.round(size * (text.length === 3 ? 0.60 : 0.46)), minimumWidth);
  // Keep one clear row between the two-row arrow and the five-row digits.
  const height = Math.max(Math.round(size * 0.34), pixelText && reading ? 8 : 0);
  const left = size - width;
  const top = size - height;
  const center = left + width / 2;
  context.fillStyle = colors.background;
  context.beginPath();
  context.roundRect(left, top, width, height, size * 0.055);
  context.fill();

  context.fillStyle = colors.ink;
  if (pixelText) {
    if (reading) {
      const arrowCenter = Math.floor(center);
      const halfWidth = size === 16 ? 1 : 2;
      context.fillRect(arrowCenter, size - (reading.rest ? 7 : 8), 1, 1);
      context.fillRect(arrowCenter - halfWidth, size - (reading.rest ? 8 : 7), 2 * halfWidth + 1, 1);
    }
    paintPixelText(context, text, Math.round(center - textWidth / 2), size - 5);
    return;
  }
  if (reading) {
    const halfWidth = size * 0.12;
    const arrowTop = top + size * 0.021;
    const arrowBottom = arrowTop + size * 0.07;
    context.beginPath();
    context.moveTo(center, reading.rest ? arrowBottom : arrowTop);
    context.lineTo(center - halfWidth, reading.rest ? arrowTop : arrowBottom);
    context.lineTo(center + halfWidth, reading.rest ? arrowTop : arrowBottom);
    context.closePath();
    context.fill();
  }
  context.font = '700 ' + size * 0.245 + 'px Arial, sans-serif';
  context.textAlign = 'center';
  context.textBaseline = 'bottom';
  context.fillText(text, center, size + (size === 32 ? 1 : size * 0.006), width * 0.94);
}

let lastBadge;

function iconWithBadge(base, text, colors, reading) {
  const rest = reading?.rest;
  if (lastBadge?.base === base && lastBadge.text === text &&
      lastBadge.colors === colors && lastBadge.rest === rest) {
    return lastBadge.imageData;
  }
  const imageData = Object.fromEntries(sizes.map(size => {
    const context = new OffscreenCanvas(size, size).getContext('2d', { willReadFrequently: true });
    context.putImageData(base[size], 0, 0);
    drawBadge(context, size, text, colors, reading);
    return [size, context.getImageData(0, 0, size, size)];
  }));
  lastBadge = { base, text, colors, rest, imageData };
  return imageData;
}

export async function paintRestBadge(reading, status, isCurrent, signal) {
  const state = status?.state || 'unknown';
  let text = state === 'unknown' ? '?' : '—';
  let colors = badgeColors.unknown;
  if (reading) {
    const kind = reading.rest ? 'rest' : reading.letter === '学' ? 'study' : 'composite';
    text = compactMinutes(reading.minutes);
    colors = badgeColors[reading.rest && reading.minutes === '0' ? 'exhausted' : kind];
  }
  const title = [
    reading?.title ?? (state === 'unknown' ? 'TimeOnChrome' : 'TimeOnChrome · 当前页面无分类读数'),
    status?.label,
    status?.detail,
  ].filter(Boolean).join('\n');
  const base = await brandForState(state);
  if (signal?.aborted) return;
  const imageData = iconWithBadge(base, text, colors, reading);
  const valid = !isCurrent || await isCurrent();
  if (signal?.aborted) return;
  if (!valid) {
    return paintRestBadge(null, { state: 'unknown', label: '暂时无法确认能否休息' }, null, signal);
  }
  await Promise.all([
    chrome.action.setIcon({ imageData }),
    chrome.action.setBadgeText({ text: '' }),
    chrome.action.setTitle({ title }),
  ]);
}

// The packaged startup image works even when decoding a dynamic icon stalled.
export function paintPendingBadge() {
  decodedIcons.clear();
  recoloredIcons.clear();
  lastBadge = null;
  return Promise.all([
    chrome.action.setIcon({ path: chrome.runtime.getManifest().action.default_icon }),
    chrome.action.setBadgeText({ text: '' }),
    chrome.action.setTitle({ title: 'TimeOnChrome · 正在更新当前页面状态' }),
  ]);
}
