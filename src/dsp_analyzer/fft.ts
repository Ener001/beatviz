/**
 * In-place iterative radix-2 complex FFT with precomputed twiddle and bit-reversal tables.
 * Allocation-free after construction. Forward transform uses the e^{-i 2 pi k n / N} kernel.
 */
export class FFT {
  readonly size: number;
  private readonly rev: Uint32Array;
  private readonly cos: Float64Array;
  private readonly sin: Float64Array;

  constructor(size: number) {
    if (size < 2 || (size & (size - 1)) !== 0) throw new Error('FFT size must be a power of two >= 2');
    this.size = size;
    const bits = Math.log2(size);
    this.rev = new Uint32Array(size);
    for (let i = 0; i < size; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >>> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
    const half = size / 2;
    this.cos = new Float64Array(half);
    this.sin = new Float64Array(half);
    for (let i = 0; i < half; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / size);
      this.sin[i] = Math.sin((2 * Math.PI * i) / size);
    }
  }

  /** In-place forward transform of (re, im). Both arrays must have length `size`. */
  forward(re: Float64Array, im: Float64Array): void {
    const n = this.size;
    const rev = this.rev;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i];
        re[i] = re[j];
        re[j] = t;
        t = im[i];
        im[i] = im[j];
        im[j] = t;
      }
    }
    const cos = this.cos;
    const sin = this.sin;
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >>> 1;
      const step = n / len;
      for (let start = 0; start < n; start += len) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const a = start + j;
          const b = a + half;
          const c = cos[k];
          const s = sin[k];
          const tre = re[b] * c + im[b] * s;
          const tim = im[b] * c - re[b] * s;
          re[b] = re[a] - tre;
          im[b] = im[a] - tim;
          re[a] += tre;
          im[a] += tim;
        }
      }
    }
  }
}

/**
 * Windowed real-input magnitude spectrum with amplitude normalization: a sine of amplitude
 * A centred on a bin reads as A at that bin, for any window.
 */
export class MagnitudeSpectrum {
  readonly size: number;
  readonly binCount: number;
  private readonly fft: FFT;
  private readonly re: Float64Array;
  private readonly im: Float64Array;
  private window: Float32Array;
  private norm = 1;

  constructor(size: number, window: Float32Array) {
    this.size = size;
    this.binCount = size / 2 + 1;
    this.fft = new FFT(size);
    this.re = new Float64Array(size);
    this.im = new Float64Array(size);
    this.window = window;
    this.setWindow(window);
  }

  setWindow(window: Float32Array): void {
    if (window.length !== this.size) throw new Error('window length must equal FFT size');
    this.window = window;
    let sum = 0;
    for (let i = 0; i < window.length; i++) sum += window[i];
    this.norm = 2 / sum; // single-sided amplitude, corrected for coherent gain
  }

  /**
   * Compute magnitudes of `frame` (length = size) scaled by `gain` into `out`
   * (length = binCount).
   */
  compute(frame: Float32Array, out: Float32Array, gain = 1): void {
    const { re, im, window, size } = this;
    for (let i = 0; i < size; i++) {
      re[i] = frame[i] * window[i] * gain;
      im[i] = 0;
    }
    this.fft.forward(re, im);
    const norm = this.norm;
    const last = size / 2;
    for (let k = 0; k <= last; k++) {
      const m = Math.sqrt(re[k] * re[k] + im[k] * im[k]) * norm;
      out[k] = k === 0 || k === last ? m * 0.5 : m; // DC / Nyquist are not doubled
    }
  }
}
