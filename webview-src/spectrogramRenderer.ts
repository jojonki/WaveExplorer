import { ColormapName } from './types-webview';
import { COLORMAPS } from './colormaps';

const L = 44;  // left margin (Hz labels) — must match waveformRenderer.ts
const B = 18;  // bottom margin (time labels)
const T = 2;   // top padding
const R = 4;   // right padding

function hzToMel(hz: number): number {
  return 2595 * Math.log10(1 + hz / 700);
}

// Pre-packed 32-bit ABGR (little-endian) colormap LUTs for single-write ImageData fill
const packedLutCache = new Map<ColormapName, Uint32Array>();
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x11223344]).buffer)[0] === 0x44;

function getPackedLut(colormap: ColormapName): Uint32Array {
  let lut32 = packedLutCache.get(colormap);
  if (!lut32) {
    const lut = COLORMAPS[colormap];
    lut32 = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      const [r, g, b] = lut[i];
      lut32[i] = IS_LITTLE_ENDIAN
        ? (255 << 24) | (b << 16) | (g << 8) | r
        : (r << 24) | (g << 16) | (b << 8) | 255;
    }
    packedLutCache.set(colormap, lut32);
  }
  return lut32;
}

// Cache the colorized spectrogram bitmap (rebuilt ONLY when spectroData or colormap changes)
interface ColorizedCache {
  spectroData: Float32Array;
  colormap: ColormapName;
  nFrames: number;
  nFreqBins: number;
  canvas: OffscreenCanvas;
}

let colorizedCache: ColorizedCache | null = null;

function getColorizedSpectrogram(
  spectroData: Float32Array,
  nFrames: number,
  nFreqBins: number,
  colormap: ColormapName,
  precomputedMin?: number,
  precomputedMax?: number
): OffscreenCanvas {
  if (
    colorizedCache &&
    colorizedCache.spectroData === spectroData &&
    colorizedCache.colormap === colormap &&
    colorizedCache.nFrames === nFrames &&
    colorizedCache.nFreqBins === nFreqBins
  ) {
    return colorizedCache.canvas;
  }

  let globalMin = precomputedMin ?? Infinity;
  let globalMax = precomputedMax ?? -Infinity;
  if (precomputedMin === undefined || precomputedMax === undefined) {
    for (let i = 0; i < spectroData.length; i++) {
      const v = spectroData[i];
      if (v < globalMin) { globalMin = v; }
      if (v > globalMax) { globalMax = v; }
    }
  }
  const invRange = 255 / (globalMax - globalMin || 1);
  const lut32 = getPackedLut(colormap);

  const offscreen = new OffscreenCanvas(nFrames, nFreqBins);
  const offCtx = offscreen.getContext('2d')!;
  const imageData = offCtx.createImageData(nFrames, nFreqBins);
  const pixels32 = new Uint32Array(imageData.data.buffer);

  // Write row-major (m outer, t inner) for cache-friendly writes into pixels32
  for (let m = 0; m < nFreqBins; m++) {
    const rowOffset = (nFreqBins - 1 - m) * nFrames;
    for (let t = 0; t < nFrames; t++) {
      const value = spectroData[t * nFreqBins + m];
      let idx = ((value - globalMin) * invRange) | 0;
      if (idx < 0) { idx = 0; }
      else if (idx > 255) { idx = 255; }
      pixels32[rowOffset + t] = lut32[idx];
    }
  }

  offCtx.putImageData(imageData, 0, 0);
  colorizedCache = { spectroData, colormap, nFrames, nFreqBins, canvas: offscreen };
  return offscreen;
}

// Cache the static viewport rendering (background + scaled spectrogram + axes)
// so 60fps playhead animation and region selection drags only blit + draw overlays.
interface ViewCache {
  canvas: OffscreenCanvas;
  colorCanvas: OffscreenCanvas;
  W: number;
  H: number;
  dpr: number;
  vs: number;
  ve: number;
  duration: number;
  fMin: number;
  fMax: number;
  useMel: boolean;
}

let viewCache: ViewCache | null = null;

/**
 * Render a mel spectrogram with axis labels.
 * spectroData: flat Float32Array [nFrames * nFreqBins], log energy values.
 */
export interface SpectroRegion {
  startS: number;
  endS: number;
}

export function renderSpectrogram(
  canvas: HTMLCanvasElement,
  spectroData: Float32Array,
  nFrames: number,
  nFreqBins: number,
  colormap: ColormapName,
  duration: number,
  fMin: number,
  fMax: number,
  useMel: boolean,
  region: SpectroRegion | null = null,
  playheadS: number | null = null,
  viewStart = 0,
  viewEnd?: number,
  precomputedMin?: number,
  precomputedMax?: number
): void {
  if (nFrames === 0 || nFreqBins === 0) { return; }

  const vs = viewStart;
  const ve = viewEnd ?? duration;
  const viewSpan = ve - vs;
  if (viewSpan <= 0) { return; }

  const dpr = window.devicePixelRatio || 1;

  // Set canvas pixel size only when it actually changes
  const cssW = canvas.clientWidth || 600;
  const cssH = canvas.clientHeight || 220;
  const W = Math.round(cssW * dpr);
  const H = Math.round(cssH * dpr);
  if (canvas.width !== W || canvas.height !== H) {
    canvas.width = W;
    canvas.height = H;
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) { return; }

  const x0 = L * dpr;
  const y0 = T * dpr;
  const drawW = W - x0 - R * dpr;
  const drawH = H - y0 - B * dpr;

  if (drawW <= 0 || drawH <= 0) {
    ctx.fillStyle = '#1e1e1e';
    ctx.fillRect(0, 0, W, H);
    return;
  }

  const colorCanvas = getColorizedSpectrogram(
    spectroData, nFrames, nFreqBins, colormap, precomputedMin, precomputedMax
  );

  // Reuse or render static viewport cache
  let staticCanvas: OffscreenCanvas;
  if (
    viewCache &&
    viewCache.colorCanvas === colorCanvas &&
    viewCache.W === W &&
    viewCache.H === H &&
    viewCache.dpr === dpr &&
    viewCache.vs === vs &&
    viewCache.ve === ve &&
    viewCache.duration === duration &&
    viewCache.fMin === fMin &&
    viewCache.fMax === fMax &&
    viewCache.useMel === useMel
  ) {
    staticCanvas = viewCache.canvas;
  } else {
    staticCanvas = viewCache && viewCache.W === W && viewCache.H === H
      ? viewCache.canvas
      : new OffscreenCanvas(W, H);
    const sCtx = staticCanvas.getContext('2d')!;

    sCtx.fillStyle = '#1e1e1e';
    sCtx.fillRect(0, 0, W, H);

    // Scale-draw cached colorized spectrogram (crop to view range)
    const srcX = (vs / duration) * nFrames;
    const srcW = Math.max(1, (viewSpan / duration) * nFrames);
    sCtx.imageSmoothingEnabled = false;
    sCtx.drawImage(colorCanvas, srcX, 0, srcW, nFreqBins, x0, y0, drawW, drawH);

    // ---- Y-axis (frequency in Hz) ----
    const melMin = hzToMel(fMin === 0 ? 20 : fMin);
    const melMax = hzToMel(fMax);

    const freqToYPos = (hz: number): number =>
      useMel
        ? (hzToMel(hz) - melMin) / (melMax - melMin)
        : (hz - fMin) / (fMax - fMin);

    const { labeled: freqLabeled, unlabeled: freqMinor } = niceFreqTicks(
      fMin, fMax, melMin, melMax, drawH, dpr, useMel
    );

    sCtx.font = `${10 * dpr}px monospace`;
    sCtx.textAlign = 'right';
    sCtx.textBaseline = 'middle';

    // Minor grid lines (no label)
    for (const hz of freqMinor) {
      const y = y0 + (1 - freqToYPos(hz)) * drawH;
      sCtx.strokeStyle = 'rgba(255,255,255,0.06)';
      sCtx.lineWidth = dpr;
      sCtx.setLineDash([2 * dpr, 4 * dpr]);
      sCtx.beginPath();
      sCtx.moveTo(x0, y);
      sCtx.lineTo(x0 + drawW, y);
      sCtx.stroke();
      sCtx.setLineDash([]);
    }

    // Major grid lines (with label)
    for (const hz of freqLabeled) {
      const y = y0 + (1 - freqToYPos(hz)) * drawH;
      sCtx.strokeStyle = 'rgba(255,255,255,0.14)';
      sCtx.lineWidth = dpr;
      sCtx.beginPath();
      sCtx.moveTo(x0, y);
      sCtx.lineTo(x0 + drawW, y);
      sCtx.stroke();
      sCtx.fillStyle = '#888';
      sCtx.fillText(formatHz(hz), (L - 4) * dpr, y);
    }

    // ---- X-axis (time) ----
    const { major: timeMajor, minor: timeMinor } = niceTimeTicks(vs, ve);
    sCtx.textAlign = 'center';
    sCtx.textBaseline = 'top';

    for (const t of timeMinor) {
      const x = x0 + ((t - vs) / viewSpan) * drawW;
      sCtx.strokeStyle = 'rgba(255,255,255,0.06)';
      sCtx.lineWidth = dpr;
      sCtx.setLineDash([2 * dpr, 4 * dpr]);
      sCtx.beginPath();
      sCtx.moveTo(x, y0);
      sCtx.lineTo(x, y0 + drawH);
      sCtx.stroke();
      sCtx.setLineDash([]);
    }

    for (const t of timeMajor) {
      const x = x0 + ((t - vs) / viewSpan) * drawW;
      sCtx.strokeStyle = 'rgba(255,255,255,0.14)';
      sCtx.lineWidth = dpr;
      sCtx.beginPath();
      sCtx.moveTo(x, y0);
      sCtx.lineTo(x, y0 + drawH);
      sCtx.stroke();
      sCtx.fillStyle = '#888';
      sCtx.fillText(formatTime(t), x, y0 + drawH + 3 * dpr);
    }

    // Axis border
    sCtx.strokeStyle = '#444';
    sCtx.lineWidth = dpr;
    sCtx.beginPath();
    sCtx.moveTo(x0, y0);
    sCtx.lineTo(x0, y0 + drawH);
    sCtx.lineTo(x0 + drawW, y0 + drawH);
    sCtx.stroke();

    viewCache = {
      canvas: staticCanvas,
      colorCanvas,
      W, H, dpr, vs, ve, duration, fMin, fMax, useMel,
    };
  }

  // Blit cached static spectrogram + axes
  ctx.drawImage(staticCanvas, 0, 0);

  // Region overlay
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
        ctx.moveTo(rx0 + 0.5, y0); ctx.lineTo(rx0 + 0.5, y0 + drawH);
      }
      if (rx1 >= x0 && rx1 <= x0 + drawW) {
        ctx.moveTo(rx1 + 0.5, y0); ctx.lineTo(rx1 + 0.5, y0 + drawH);
      }
      ctx.stroke();
    }
  }

  // Playhead
  if (playheadS !== null) {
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

function niceFreqTicks(
  fMin: number, fMax: number,
  melMin: number, melMax: number,
  drawH: number, dpr: number,
  useMel: boolean
): { labeled: number[]; unlabeled: number[] } {
  const allCandidates = [
    20, 30, 50, 70, 100, 150, 200, 300, 500, 700,
    1000, 1500, 2000, 3000, 4000, 6000, 8000, 10000, 12000, 16000, 20000
  ];
  const labeledSet = new Set([100, 200, 500, 1000, 2000, 4000, 8000, 12000, 16000, 20000]);

  const inRange = allCandidates.filter(f => f > Math.max(fMin, 0) && f < fMax);

  const minPxGap = 14 * dpr;
  const labeled: number[] = [];
  let lastY = -Infinity;

  const inRangeLabeled = inRange.filter(f => labeledSet.has(f)).reverse();
  for (const hz of inRangeLabeled) {
    const pos = useMel
      ? (hzToMel(hz) - melMin) / (melMax - melMin)
      : (hz - fMin) / (fMax - fMin);
    const y = (1 - pos) * drawH;
    if (Math.abs(y - lastY) >= minPxGap) {
      labeled.push(hz);
      lastY = y;
    }
  }

  const labeledSetFinal = new Set(labeled);
  const unlabeled = inRange.filter(f => !labeledSetFinal.has(f));

  return { labeled, unlabeled };
}

function formatHz(hz: number): string {
  if (hz >= 1000) { return `${hz / 1000}k`; }
  return `${hz}`;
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
