export interface Region {
  startS: number;
  endS: number;
}

const L = 44;  // left margin (Y-axis labels)
const B = 18;  // bottom margin (time labels)
const T = 2;   // top padding
const R = 4;   // right padding

// Multi-resolution min/max peak pyramid for O(drawW) rendering on arbitrarily long files
const BLOCK_L1 = 256;
const BLOCK_L2 = 4096;

interface PeakPyramid {
  samples: Float32Array;
  l1Min: Float32Array;
  l1Max: Float32Array;
  l2Min: Float32Array;
  l2Max: Float32Array;
}

let cachedPyramid: PeakPyramid | null = null;

function getPeakPyramid(samples: Float32Array): PeakPyramid {
  if (cachedPyramid && cachedPyramid.samples === samples) {
    return cachedPyramid;
  }

  const len = samples.length;
  const n1 = Math.ceil(len / BLOCK_L1);
  const l1Min = new Float32Array(n1);
  const l1Max = new Float32Array(n1);

  for (let b = 0; b < n1; b++) {
    const start = b * BLOCK_L1;
    const end = Math.min(start + BLOCK_L1, len);
    let mn = 1.0;
    let mx = -1.0;
    for (let i = start; i < end; i++) {
      const v = samples[i];
      if (v < mn) { mn = v; }
      if (v > mx) { mx = v; }
    }
    l1Min[b] = mn;
    l1Max[b] = mx;
  }

  const ratio = BLOCK_L2 / BLOCK_L1; // 16
  const n2 = Math.ceil(n1 / ratio);
  const l2Min = new Float32Array(n2);
  const l2Max = new Float32Array(n2);

  for (let b = 0; b < n2; b++) {
    const start = b * ratio;
    const end = Math.min(start + ratio, n1);
    let mn = 1.0;
    let mx = -1.0;
    for (let i = start; i < end; i++) {
      const vMin = l1Min[i];
      const vMax = l1Max[i];
      if (vMin < mn) { mn = vMin; }
      if (vMax > mx) { mx = vMax; }
    }
    l2Min[b] = mn;
    l2Max[b] = mx;
  }

  cachedPyramid = { samples, l1Min, l1Max, l2Min, l2Max };
  return cachedPyramid;
}

// Static layer cache (background + axes + waveform) so 60fps playhead & region drag are instant
interface WaveformBaseCache {
  canvas: OffscreenCanvas;
  samples: Float32Array;
  W: number;
  H: number;
  dpr: number;
  color: string;
  vs: number;
  ve: number;
  duration: number;
}

let baseCache: WaveformBaseCache | null = null;

function getOrRenderBase(
  samples: Float32Array,
  duration: number,
  color: string,
  W: number,
  H: number,
  dpr: number,
  vs: number,
  ve: number
): OffscreenCanvas {
  if (
    baseCache &&
    baseCache.samples === samples &&
    baseCache.W === W &&
    baseCache.H === H &&
    baseCache.dpr === dpr &&
    baseCache.color === color &&
    baseCache.vs === vs &&
    baseCache.ve === ve &&
    baseCache.duration === duration
  ) {
    return baseCache.canvas;
  }

  const off = baseCache && baseCache.W === W && baseCache.H === H
    ? baseCache.canvas
    : new OffscreenCanvas(W, H);
  const ctx = off.getContext('2d')!;

  const viewSpan = ve - vs;
  const x0 = L * dpr;
  const y0 = T * dpr;
  const drawW = W - x0 - R * dpr;
  const drawH = H - y0 - B * dpr;

  ctx.fillStyle = '#1e1e1e';
  ctx.fillRect(0, 0, W, H);

  if (samples.length > 0 && drawW > 0 && drawH > 0 && viewSpan > 0) {
    // ---- Y-axis (amplitude) ----
    const yMajor = new Set([-1, -0.5, 0, 0.5, 1]);
    const yTicks = [-1, -0.75, -0.5, -0.25, 0, 0.25, 0.5, 0.75, 1];
    ctx.font = `${10 * dpr}px monospace`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';

    for (const v of yTicks) {
      const y = y0 + ((1 - v) / 2) * drawH;
      const isMajor = yMajor.has(v);
      ctx.strokeStyle = v === 0 ? '#3a3a3a' : isMajor ? '#2c2c2c' : '#252525';
      ctx.lineWidth = dpr;
      ctx.setLineDash(isMajor ? [] : [2 * dpr, 4 * dpr]);
      ctx.beginPath();
      ctx.moveTo(x0, y);
      ctx.lineTo(x0 + drawW, y);
      ctx.stroke();
      ctx.setLineDash([]);
      if (isMajor) {
        ctx.fillStyle = '#666';
        ctx.fillText(v === 0 ? '0' : v.toFixed(1), (L - 4) * dpr, y);
      }
    }

    // ---- X-axis (time) ----
    const { major: timeMajor, minor: timeMinor } = niceTimeTicks(vs, ve);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';

    for (const t of timeMinor) {
      const x = x0 + ((t - vs) / viewSpan) * drawW;
      ctx.strokeStyle = '#252525';
      ctx.lineWidth = dpr;
      ctx.setLineDash([2 * dpr, 4 * dpr]);
      ctx.beginPath();
      ctx.moveTo(x, y0);
      ctx.lineTo(x, y0 + drawH);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    for (const t of timeMajor) {
      const x = x0 + ((t - vs) / viewSpan) * drawW;
      ctx.strokeStyle = '#2c2c2c';
      ctx.lineWidth = dpr;
      ctx.beginPath();
      ctx.moveTo(x, y0);
      ctx.lineTo(x, y0 + drawH);
      ctx.stroke();
      ctx.fillStyle = '#666';
      ctx.fillText(formatTime(t), x, y0 + drawH + 3 * dpr);
    }

    // Axis lines
    ctx.strokeStyle = '#444';
    ctx.lineWidth = dpr;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x0, y0 + drawH);
    ctx.lineTo(x0 + drawW, y0 + drawH);
    ctx.stroke();

    // Waveform envelope (min/max per pixel column) using peak pyramid + single batched path
    const startSample = Math.max(0, Math.floor((vs / duration) * samples.length));
    const endSample = Math.min(samples.length, Math.ceil((ve / duration) * samples.length));
    const visibleSamples = Math.max(1, endSample - startSample);
    const samplesPerPixel = visibleSamples / drawW;
    const cols = Math.floor(drawW);

    const pyramid = samplesPerPixel >= BLOCK_L1 ? getPeakPyramid(samples) : null;
    const halfDrawH = drawH * 0.5;

    ctx.strokeStyle = color;
    ctx.lineWidth = dpr;
    ctx.beginPath();

    if (pyramid && samplesPerPixel >= BLOCK_L2) {
      const { l2Min, l2Max } = pyramid;
      const maxBlock = l2Min.length;
      for (let px = 0; px < cols; px++) {
        const si = startSample + Math.floor(px * samplesPerPixel);
        const ei = Math.min(startSample + Math.ceil((px + 1) * samplesPerPixel), endSample);
        const bStart = Math.floor(si / BLOCK_L2);
        const bEnd = Math.min(maxBlock, Math.max(bStart + 1, Math.ceil(ei / BLOCK_L2)));
        let min = 1.0;
        let max = -1.0;
        for (let b = bStart; b < bEnd; b++) {
          if (l2Min[b] < min) { min = l2Min[b]; }
          if (l2Max[b] > max) { max = l2Max[b]; }
        }
        min = Math.max(-1, Math.min(1, min));
        max = Math.max(-1, Math.min(1, max));
        const yMin = y0 + (1 - max) * halfDrawH;
        const yMax = y0 + (1 - min) * halfDrawH;
        const screenX = x0 + px + 0.5;
        ctx.moveTo(screenX, yMin);
        ctx.lineTo(screenX, Math.max(yMax, yMin + dpr));
      }
    } else if (pyramid && samplesPerPixel >= BLOCK_L1) {
      const { l1Min, l1Max } = pyramid;
      const maxBlock = l1Min.length;
      for (let px = 0; px < cols; px++) {
        const si = startSample + Math.floor(px * samplesPerPixel);
        const ei = Math.min(startSample + Math.ceil((px + 1) * samplesPerPixel), endSample);
        const bStart = Math.floor(si / BLOCK_L1);
        const bEnd = Math.min(maxBlock, Math.max(bStart + 1, Math.ceil(ei / BLOCK_L1)));
        let min = 1.0;
        let max = -1.0;
        for (let b = bStart; b < bEnd; b++) {
          if (l1Min[b] < min) { min = l1Min[b]; }
          if (l1Max[b] > max) { max = l1Max[b]; }
        }
        min = Math.max(-1, Math.min(1, min));
        max = Math.max(-1, Math.min(1, max));
        const yMin = y0 + (1 - max) * halfDrawH;
        const yMax = y0 + (1 - min) * halfDrawH;
        const screenX = x0 + px + 0.5;
        ctx.moveTo(screenX, yMin);
        ctx.lineTo(screenX, Math.max(yMax, yMin + dpr));
      }
    } else {
      for (let px = 0; px < cols; px++) {
        const si = startSample + Math.floor(px * samplesPerPixel);
        const ei = Math.min(startSample + Math.ceil((px + 1) * samplesPerPixel), endSample);
        let min = 1.0;
        let max = -1.0;
        for (let i = si; i < ei; i++) {
          const v = samples[i];
          if (v < min) { min = v; }
          if (v > max) { max = v; }
        }
        min = Math.max(-1, Math.min(1, min));
        max = Math.max(-1, Math.min(1, max));
        const yMin = y0 + (1 - max) * halfDrawH;
        const yMax = y0 + (1 - min) * halfDrawH;
        const screenX = x0 + px + 0.5;
        ctx.moveTo(screenX, yMin);
        ctx.lineTo(screenX, Math.max(yMax, yMin + dpr));
      }
    }

    ctx.stroke();
  }

  baseCache = { canvas: off, samples, W, H, dpr, color, vs, ve, duration };
  return off;
}

export function renderWaveform(
  canvas: HTMLCanvasElement,
  samples: Float32Array,
  duration: number,
  color: string,
  region: Region | null,
  playheadS: number | null,
  viewStart = 0,
  viewEnd?: number
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) { return; }

  const vs = viewStart;
  const ve = viewEnd ?? duration;
  const viewSpan = ve - vs;

  const dpr = window.devicePixelRatio || 1;
  const W = canvas.width;
  const H = canvas.height;
  if (W <= 0 || H <= 0) { return; }

  const x0 = L * dpr;
  const y0 = T * dpr;
  const drawW = W - x0 - R * dpr;
  const drawH = H - y0 - B * dpr;

  // Blit cached static waveform + axes
  const base = getOrRenderBase(samples, duration, color, W, H, dpr, vs, ve);
  ctx.drawImage(base, 0, 0);

  if (samples.length === 0 || drawW <= 0 || drawH <= 0 || viewSpan <= 0) { return; }

  // Region highlight
  if (region) {
    const rx0 = x0 + ((region.startS - vs) / viewSpan) * drawW;
    const rx1 = x0 + ((region.endS - vs) / viewSpan) * drawW;
    const clampedRx0 = Math.max(x0, rx0);
    const clampedRx1 = Math.min(x0 + drawW, rx1);
    if (clampedRx1 > clampedRx0) {
      ctx.fillStyle = 'rgba(79, 195, 247, 0.15)';
      ctx.fillRect(clampedRx0, y0, clampedRx1 - clampedRx0, drawH);
      ctx.strokeStyle = 'rgba(79, 195, 247, 0.6)';
      ctx.lineWidth = dpr;
      ctx.beginPath();
      if (rx0 >= x0 && rx0 <= x0 + drawW) {
        ctx.moveTo(rx0 + 0.5, y0);
        ctx.lineTo(rx0 + 0.5, y0 + drawH);
      }
      if (rx1 >= x0 && rx1 <= x0 + drawW) {
        ctx.moveTo(rx1 + 0.5, y0);
        ctx.lineTo(rx1 + 0.5, y0 + drawH);
      }
      ctx.stroke();
    }
  }

  // Playhead
  if (playheadS !== null && viewSpan > 0) {
    const px = x0 + ((playheadS - vs) / viewSpan) * drawW;
    if (px >= x0 && px <= x0 + drawW) {
      ctx.strokeStyle = '#f44336';
      ctx.lineWidth = 1.5 * dpr;
      ctx.beginPath();
      ctx.moveTo(px + 0.5, y0);
      ctx.lineTo(px + 0.5, y0 + drawH);
      ctx.stroke();
    }
  }
}

function niceTimeTicks(viewStart: number, viewEnd: number): { major: number[]; minor: number[] } {
  const viewSpan = viewEnd - viewStart;
  const majorSteps = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120, 300];
  const majorStep = majorSteps.find(s => viewSpan / s <= 8) ?? 300;
  const minorStep = majorStep / 4;

  const major: number[] = [];
  const minor: number[] = [];
  const eps = minorStep * 0.01;

  const firstT = Math.ceil(viewStart / minorStep) * minorStep;
  for (let t = firstT; t < viewEnd - eps; t += minorStep) {
    const rounded = parseFloat(t.toFixed(10));
    const isMajor = Math.abs(rounded % majorStep) < eps || Math.abs(rounded % majorStep - majorStep) < eps;
    if (isMajor) {
      major.push(rounded);
    } else {
      minor.push(rounded);
    }
  }
  return { major, minor };
}

function formatTime(s: number): string {
  if (s >= 60) {
    const m = Math.floor(s / 60);
    const sec = s % 60;
    return `${m}:${String(Math.round(sec)).padStart(2, '0')}`;
  }
  if (s < 0.1) { return `${(s * 1000).toFixed(1)}ms`; }
  if (s < 1) { return `${(s * 1000).toFixed(0)}ms`; }
  if (s < 10) { return `${s.toFixed(2)}s`; }
  return `${s.toFixed(1)}s`;
}
