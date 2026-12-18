/**
 * In-place radix-2 Cooley-Tukey FFT.
 * re and im must be the same length, which must be a power of 2.
 */
export function fft(re: Float32Array, im: Float32Array): void {
  const N = re.length;

  // Bit-reversal permutation
  let j = 0;
  for (let i = 1; i < N; i++) {
    let bit = N >> 1;
    for (; j & bit; bit >>= 1) {
      j ^= bit;
    }
    j ^= bit;
    if (i < j) {
      let tmp = re[i]; re[i] = re[j]; re[j] = tmp;
      tmp = im[i]; im[i] = im[j]; im[j] = tmp;
    }
  }

  // Butterfly stages
  for (let len = 2; len <= N; len <<= 1) {
    const halfLen = len >> 1;
    const angle = -2 * Math.PI / len;
    const wBaseRe = Math.cos(angle);
    const wBaseIm = Math.sin(angle);

    for (let i = 0; i < N; i += len) {
      let wRe = 1.0;
      let wIm = 0.0;
      for (let k = 0; k < halfLen; k++) {
        const uRe = re[i + k];
        const uIm = im[i + k];
        const vRe = re[i + k + halfLen] * wRe - im[i + k + halfLen] * wIm;
        const vIm = re[i + k + halfLen] * wIm + im[i + k + halfLen] * wRe;

        re[i + k]           = uRe + vRe;
        im[i + k]           = uIm + vIm;
        re[i + k + halfLen] = uRe - vRe;
        im[i + k + halfLen] = uIm - vIm;

        const nextWRe = wRe * wBaseRe - wIm * wBaseIm;
        wIm = wRe * wBaseIm + wIm * wBaseRe;
        wRe = nextWRe;
      }
    }
  }
}

/**
 * Reusable Real-to-Complex FFT plan with precomputed bit-reversal and twiddle tables.
 * Packs a length-N real input into a length-(N/2) complex FFT (~2x faster than complex FFT).
 */
export class RealFFT {
  public readonly N: number;
  private readonly halfN: number;
  private readonly bitRev: Uint32Array;
  private readonly twiddleCos: Float32Array;
  private readonly twiddleSin: Float32Array;
  private readonly unpackCos: Float32Array;
  private readonly unpackSin: Float32Array;
  private readonly re: Float32Array;
  private readonly im: Float32Array;

  constructor(N: number) {
    this.N = N;
    const halfN = N >> 1;
    this.halfN = halfN;

    // Precompute bit-reversal table for length halfN
    const bitRev = new Uint32Array(halfN);
    let bits = 0;
    for (let t = halfN; t > 1; t >>= 1) { bits++; }
    for (let i = 0; i < halfN; i++) {
      let x = i;
      let r = 0;
      for (let b = 0; b < bits; b++) {
        r = (r << 1) | (x & 1);
        x >>= 1;
      }
      bitRev[i] = r;
    }
    this.bitRev = bitRev;

    // Precompute twiddle factors for radix-2 FFT of length halfN
    const twiddleCos = new Float32Array(halfN >> 1);
    const twiddleSin = new Float32Array(halfN >> 1);
    for (let k = 0; k < (halfN >> 1); k++) {
      const angle = (-2 * Math.PI * k) / halfN;
      twiddleCos[k] = Math.cos(angle);
      twiddleSin[k] = Math.sin(angle);
    }
    this.twiddleCos = twiddleCos;
    this.twiddleSin = twiddleSin;

    // Precompute unpack twiddle factors W_N^k for k = 0..halfN/2
    const quarterN = halfN >> 1;
    const unpackCos = new Float32Array(quarterN + 1);
    const unpackSin = new Float32Array(quarterN + 1);
    for (let k = 0; k <= quarterN; k++) {
      const angle = (-2 * Math.PI * k) / N;
      unpackCos[k] = Math.cos(angle);
      unpackSin[k] = Math.sin(angle);
    }
    this.unpackCos = unpackCos;
    this.unpackSin = unpackSin;

    this.re = new Float32Array(halfN);
    this.im = new Float32Array(halfN);
  }

  /**
   * Apply window to samples[offset .. offset+N-1], run real FFT,
   * and write power spectrum (|X[k]|^2) for k = 0..N/2 into outPower.
   */
  computePowerSpectrum(
    samples: Float32Array,
    offset: number,
    window: Float32Array,
    outPower: Float32Array
  ): void {
    const halfN = this.halfN;
    const re = this.re;
    const im = this.im;
    const bitRev = this.bitRev;
    const twCos = this.twiddleCos;
    const twSin = this.twiddleSin;

    // Fused windowing + even/odd packing + bit-reversal in a single pass
    for (let k = 0; k < halfN; k++) {
      const rev = bitRev[k];
      const idx = k << 1;
      re[rev] = samples[offset + idx] * window[idx];
      im[rev] = samples[offset + idx + 1] * window[idx + 1];
    }

    // Radix-2 butterfly stages on length halfN
    for (let len = 2; len <= halfN; len <<= 1) {
      const halfLen = len >> 1;
      const step = halfN / len;
      for (let i = 0; i < halfN; i += len) {
        let twIdx = 0;
        for (let k = 0; k < halfLen; k++) {
          const wRe = twCos[twIdx];
          const wIm = twSin[twIdx];
          twIdx += step;

          const idx1 = i + k;
          const idx2 = idx1 + halfLen;
          const r2 = re[idx2];
          const i2 = im[idx2];
          const vRe = r2 * wRe - i2 * wIm;
          const vIm = r2 * wIm + i2 * wRe;

          const uRe = re[idx1];
          const uIm = im[idx1];
          re[idx1] = uRe + vRe;
          im[idx1] = uIm + vIm;
          re[idx2] = uRe - vRe;
          im[idx2] = uIm - vIm;
        }
      }
    }

    // Unpack length-(N/2) complex spectrum into length-(N/2 + 1) real power spectrum
    const r0 = re[0];
    const i0 = im[0];
    const dc = r0 + i0;
    const nyq = r0 - i0;
    outPower[0] = dc * dc;
    outPower[halfN] = nyq * nyq;

    const quarterN = halfN >> 1;
    const uCos = this.unpackCos;
    const uSin = this.unpackSin;

    for (let k = 1; k < quarterN; k++) {
      const m = halfN - k;
      const rk = re[k];
      const ik = im[k];
      const rm = re[m];
      const imM = im[m];

      const eRe = 0.5 * (rk + rm);
      const eIm = 0.5 * (ik - imM);
      const oRe = 0.5 * (ik + imM);
      const oIm = 0.5 * (rm - rk);

      const c = uCos[k];
      const s = uSin[k];
      const tRe = oRe * c - oIm * s;
      const tIm = oRe * s + oIm * c;

      const xkRe = eRe + tRe;
      const xkIm = eIm + tIm;
      outPower[k] = xkRe * xkRe + xkIm * xkIm;

      const xmRe = eRe - tRe;
      const xmIm = eIm - tIm;
      outPower[m] = xmRe * xmRe + xmIm * xmIm;
    }

    // Center bin k = quarterN
    if (quarterN > 0) {
      const rq = re[quarterN];
      const iq = im[quarterN];
      outPower[quarterN] = rq * rq + iq * iq;
    }
  }
}
