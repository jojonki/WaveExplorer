function hzToMel(hz: number): number {
  return 2595 * Math.log10(1 + hz / 700);
}

function melToHz(mel: number): number {
  return 700 * (Math.pow(10, mel / 2595) - 1);
}

/**
 * Sparse representation of a triangular mel filterbank.
 * Each mel band only stores its contiguous non-zero FFT bin range,
 * avoiding ~98.5% of wasted zero multiplications.
 */
export interface SparseMelFilterbank {
  nMels: number;
  bandStart: Int32Array;
  bandLen: Int32Array;
  weightOffsets: Int32Array;
  weights: Float32Array;
}

export function buildSparseMelFilterbank(
  nMels: number,
  nFFT: number,
  sampleRate: number,
  fMin: number,
  fMax: number
): SparseMelFilterbank {
  const nBins = (nFFT >> 1) + 1;
  const melMin = hzToMel(fMin);
  const melMax = hzToMel(fMax);

  const binIndices = new Int32Array(nMels + 2);
  for (let i = 0; i < nMels + 2; i++) {
    const f = melToHz(melMin + (i / (nMels + 1)) * (melMax - melMin));
    binIndices[i] = Math.floor(((nFFT + 1) * f) / sampleRate);
  }

  const bandStart = new Int32Array(nMels);
  const bandLen = new Int32Array(nMels);
  const weightOffsets = new Int32Array(nMels);

  // First pass: count total non-zero weights
  let totalWeights = 0;
  for (let m = 0; m < nMels; m++) {
    const lo = Math.max(0, binIndices[m]);
    const hi = Math.min(nBins - 1, binIndices[m + 2]);
    weightOffsets[m] = totalWeights;
    if (hi >= lo) {
      bandStart[m] = lo;
      bandLen[m] = hi - lo + 1;
      totalWeights += hi - lo + 1;
    } else {
      bandStart[m] = 0;
      bandLen[m] = 0;
    }
  }

  // Second pass: fill weights identically to dense triangular filterbank
  const weights = new Float32Array(totalWeights);
  for (let m = 0; m < nMels; m++) {
    const lo = binIndices[m];
    const center = binIndices[m + 1];
    const hi = binIndices[m + 2];
    const start = bandStart[m];
    const len = bandLen[m];
    if (len === 0) { continue; }
    const wOff = weightOffsets[m];

    for (let k = lo; k < center; k++) {
      if (k >= 0 && k < nBins && center > lo) {
        weights[wOff + (k - start)] = (k - lo) / (center - lo);
      }
    }
    for (let k = center; k <= hi; k++) {
      if (k >= 0 && k < nBins && hi > center) {
        weights[wOff + (k - start)] = (hi - k) / (hi - center);
      }
    }
  }

  return { nMels, bandStart, bandLen, weightOffsets, weights };
}
