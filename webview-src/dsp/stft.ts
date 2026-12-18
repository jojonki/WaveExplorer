import { RealFFT } from './fft';
import { buildSparseMelFilterbank } from './melFilterbank';
import { MelConfig, WindowType } from '../types-webview';

export function makeWindow(type: WindowType, n: number): Float32Array {
  const w = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    switch (type) {
      case 'hann':
        w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1)));
        break;
      case 'hamming':
        w[i] = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (n - 1));
        break;
      case 'blackman':
        w[i] =
          0.42 -
          0.5 * Math.cos((2 * Math.PI * i) / (n - 1)) +
          0.08 * Math.cos((4 * Math.PI * i) / (n - 1));
        break;
      case 'rectangular':
        w[i] = 1.0;
        break;
    }
  }
  return w;
}

export interface SpectrogramResult {
  data: Float32Array;
  nFrames: number;
  nBins: number;
  minVal: number;
  maxVal: number;
}

// Cap frame count so very long files stay fast, memory-safe, and within OffscreenCanvas max width.
const MAX_MEL_FRAMES = 8192;
const MAX_LINEAR_FRAMES = 4096;

/**
 * Fused streaming STFT + (optional) sparse Mel filterbank + log compression.
 * Avoids allocating a giant intermediate [nFrames * nBins] STFT buffer and
 * skips unnecessary sqrt() calls by computing power spectra directly.
 */
export function computeSpectrogram(
  samples: Float32Array,
  config: MelConfig,
  sampleRate: number,
  useMel: boolean,
  onProgress?: (percent: number) => void
): SpectrogramResult {
  const { nFFT, hopLength, nMels, fMin, windowType } = config;
  const fMax = config.fMax ?? sampleRate / 2;
  const nBins = (nFFT >> 1) + 1;
  const outBins = useMel ? nMels : nBins;

  if (samples.length < nFFT) {
    return { data: new Float32Array(0), nFrames: 0, nBins: outBins, minVal: 0, maxVal: 0 };
  }

  const maxFrames = useMel ? MAX_MEL_FRAMES : MAX_LINEAR_FRAMES;
  const rawFrames = Math.floor((samples.length - nFFT) / hopLength) + 1;
  const effectiveHop = rawFrames > maxFrames
    ? Math.ceil((samples.length - nFFT) / maxFrames)
    : hopLength;
  const nFrames = Math.floor((samples.length - nFFT) / effectiveHop) + 1;

  const win = makeWindow(windowType, nFFT);
  const realFft = new RealFFT(nFFT);
  const powerBuf = new Float32Array(nBins);
  const data = new Float32Array(nFrames * outBins);

  let minVal = Infinity;
  let maxVal = -Infinity;

  const sparseFb = useMel
    ? buildSparseMelFilterbank(nMels, nFFT, sampleRate, fMin, fMax)
    : null;

  const progressCheckInterval = 128;
  let lastProgressTime = typeof performance !== 'undefined' ? performance.now() : 0;

  if (sparseFb) {
    const { bandStart, bandLen, weightOffsets, weights } = sparseFb;

    for (let frame = 0; frame < nFrames; frame++) {
      realFft.computePowerSpectrum(samples, frame * effectiveHop, win, powerBuf);

      const outOffset = frame * nMels;
      for (let m = 0; m < nMels; m++) {
        const len = bandLen[m];
        let energy = 0;
        if (len > 0) {
          const start = bandStart[m];
          const wOff = weightOffsets[m];
          for (let j = 0; j < len; j++) {
            energy += powerBuf[start + j] * weights[wOff + j];
          }
        }
        const val = Math.log(energy + 1e-9);
        data[outOffset + m] = val;
        if (val < minVal) { minVal = val; }
        if (val > maxVal) { maxVal = val; }
      }

      if (onProgress && (frame & (progressCheckInterval - 1)) === progressCheckInterval - 1) {
        const now = typeof performance !== 'undefined' ? performance.now() : 0;
        if (now - lastProgressTime >= 60) {
          lastProgressTime = now;
          onProgress(Math.min(99, Math.round(((frame + 1) / nFrames) * 100)));
        }
      }
    }
  } else {
    for (let frame = 0; frame < nFrames; frame++) {
      realFft.computePowerSpectrum(samples, frame * effectiveHop, win, powerBuf);

      const outOffset = frame * nBins;
      for (let k = 0; k < nBins; k++) {
        const val = Math.log(powerBuf[k] + 1e-9);
        data[outOffset + k] = val;
        if (val < minVal) { minVal = val; }
        if (val > maxVal) { maxVal = val; }
      }

      if (onProgress && (frame & (progressCheckInterval - 1)) === progressCheckInterval - 1) {
        const now = typeof performance !== 'undefined' ? performance.now() : 0;
        if (now - lastProgressTime >= 60) {
          lastProgressTime = now;
          onProgress(Math.min(99, Math.round(((frame + 1) / nFrames) * 100)));
        }
      }
    }
  }

  if (nFrames === 0) {
    minVal = 0;
    maxVal = 0;
  }

  return { data, nFrames, nBins: outBins, minVal, maxVal };
}
