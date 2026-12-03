/**
 * Onset detection function (ODF): log-compressed, half-wave-rectified spectral flux.
 *
 *   L_k(n)  = log(1 + C * |X_k(n)|)
 *   ODF(n)  = mean_k max(0, L_k(n) - L_k(n-1))      over [loHz, hiHz]
 *
 * Runs on its own short frame (the newest `size` samples), independent of the display FFT
 * size, so a transient shows up within ~one hop regardless of display resolution. Log
 * compression makes the function roughly level-independent and emphasises percussive
 * broadband energy over sustained tonal content.
 */
import { MagnitudeSpectrum } from './fft';
import { makeWindow } from './window';

export interface OnsetFeatureOptions {
  size: number;
  sampleRate: number;
  compression?: number;
  loHz?: number;
  hiHz?: number;
  /** Upper edge of the low-frequency (kick) flux. */
  lowBandHz?: number;
}

export class OnsetFeature {
  readonly size: number;
  /** Full-band flux of the last frame. */
  flux = 0;
  /** Low-frequency (kick-range) flux of the last frame. */
  lowFlux = 0;

  private readonly spectrum: MagnitudeSpectrum;
  private readonly mags: Float32Array;
  private readonly prev: Float32Array;
  private readonly compression: number;
  private readonly lo: number;
  private readonly hi: number;
  private readonly lowHi: number;
  private primed = false;

  constructor(opts: OnsetFeatureOptions) {
    this.size = opts.size;
    this.spectrum = new MagnitudeSpectrum(opts.size, makeWindow('hann', opts.size));
    this.mags = new Float32Array(this.spectrum.binCount);
    this.prev = new Float32Array(this.spectrum.binCount);
    this.compression = opts.compression ?? 100;
    const binHz = opts.sampleRate / opts.size;
    const last = opts.size / 2;
    this.lo = Math.max(1, Math.round((opts.loHz ?? 30) / binHz));
    this.hi = Math.min(last, Math.round((opts.hiHz ?? 16000) / binHz));
    this.lowHi = Math.max(this.lo + 1, Math.min(this.hi, Math.round((opts.lowBandHz ?? 200) / binHz)));
  }

  /** `frame` must hold at least `size` samples; the newest `size` are analysed. */
  process(frame: Float32Array, gain = 1): number {
    const src = frame.length === this.size ? frame : frame.subarray(frame.length - this.size);
    this.spectrum.compute(src, this.mags, gain);
    const c = this.compression;
    const { mags, prev, lo, hi, lowHi } = this;
    let sum = 0;
    let lowSum = 0;
    for (let k = lo; k <= hi; k++) {
      const l = Math.log1p(c * mags[k]);
      const d = l - prev[k];
      if (d > 0) {
        sum += d;
        if (k < lowHi) lowSum += d;
      }
      prev[k] = l;
    }
    if (!this.primed) {
      // First frame has no predecessor; report no flux rather than a spurious spike.
      this.primed = true;
      sum = 0;
      lowSum = 0;
    }
    this.flux = sum / (hi - lo + 1);
    this.lowFlux = lowSum / (lowHi - lo);
    return this.flux;
  }

  reset(): void {
    this.prev.fill(0);
    this.primed = false;
    this.flux = 0;
    this.lowFlux = 0;
  }
}
