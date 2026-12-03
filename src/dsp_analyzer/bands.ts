/**
 * Mapping of linear FFT bins onto perceptual representations:
 *  - named bands (sub-bass .. treble), energy-preserving
 *  - logarithmically spaced display bins (max-pooled, interpolated where sparser than FFT)
 *  - mel-spaced triangular filterbank
 * All mappings are precomputed once per (fftSize, sampleRate) and applied allocation-free.
 */
import type { BandDef } from '../config/types';

export function binFrequency(bin: number, sampleRate: number, fftSize: number): number {
  return (bin * sampleRate) / fftSize;
}

export function frequencyToBin(hz: number, sampleRate: number, fftSize: number): number {
  return (hz * fftSize) / sampleRate;
}

export const hzToMel = (hz: number): number => 2595 * Math.log10(1 + hz / 700);
export const melToHz = (mel: number): number => 700 * (10 ** (mel / 2595) - 1);

export function amplitudeToDb(a: number): number {
  return 20 * Math.log10(a > 1e-12 ? a : 1e-12);
}

/** Map dB to 0..1 over [minDb, maxDb], clamped. */
export function normalizeDb(db: number, minDb: number, maxDb: number): number {
  const v = (db - minDb) / (maxDb - minDb);
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export interface BinRange {
  /** First bin (inclusive). */
  start: number;
  /** Last bin (exclusive). */
  end: number;
}

/**
 * Bin range per band. Bins are assigned by centre frequency in [lowHz, highHz); a band
 * narrower than one bin gets the single nearest bin so it is never empty.
 */
export function bandBinRanges(bands: readonly BandDef[], sampleRate: number, fftSize: number): BinRange[] {
  const nyquistBin = fftSize / 2;
  return bands.map((b) => {
    const lo = Math.max(1, Math.ceil(frequencyToBin(b.lowHz, sampleRate, fftSize)));
    const hi = Math.min(nyquistBin + 1, Math.ceil(frequencyToBin(b.highHz, sampleRate, fftSize)));
    if (hi > lo) return { start: lo, end: hi };
    const centre = Math.sqrt(b.lowHz * Math.min(b.highHz, sampleRate / 2));
    const k = Math.min(nyquistBin, Math.max(1, Math.round(frequencyToBin(centre, sampleRate, fftSize))));
    return { start: k, end: k + 1 };
  });
}

/**
 * Band amplitudes from an amplitude spectrum, energy-preserving: a sinusoid of amplitude A
 * entirely inside a band yields A (sum of squared bins divided by the window's ENBW).
 */
export function computeBandAmplitudes(
  magnitudes: Float32Array,
  ranges: readonly BinRange[],
  enbw: number,
  out: Float32Array,
): void {
  for (let b = 0; b < ranges.length; b++) {
    const { start, end } = ranges[b];
    let e = 0;
    for (let k = start; k < end; k++) e += magnitudes[k] * magnitudes[k];
    out[b] = Math.sqrt(e / enbw);
  }
}

/** One logarithmic display bin: either a pooled bin range or an interpolation point. */
interface LogBin {
  start: number;
  end: number;
  /** Fractional FFT bin to interpolate at when the range is empty. */
  at: number;
}

export class LogBinMapper {
  readonly count: number;
  /** Band-edge frequencies (count + 1 entries). */
  readonly edgesHz: Float64Array;
  private readonly bins: LogBin[];

  constructor(count: number, minHz: number, maxHz: number, sampleRate: number, fftSize: number) {
    this.count = count;
    const top = Math.min(maxHz, sampleRate / 2);
    this.edgesHz = new Float64Array(count + 1);
    const ratio = Math.log(top / minHz);
    for (let i = 0; i <= count; i++) this.edgesHz[i] = minHz * Math.exp((ratio * i) / count);
    const last = fftSize / 2;
    this.bins = [];
    for (let i = 0; i < count; i++) {
      const lo = frequencyToBin(this.edgesHz[i], sampleRate, fftSize);
      const hi = frequencyToBin(this.edgesHz[i + 1], sampleRate, fftSize);
      const start = Math.min(last, Math.ceil(lo));
      const end = Math.min(last + 1, Math.ceil(hi));
      const at = Math.min(last, Math.sqrt(lo * hi));
      this.bins.push({ start, end: Math.max(start, end), at });
    }
  }

  /** Max-pool magnitudes into display bins (linear interpolation where no FFT bin lands). */
  map(magnitudes: Float32Array, out: Float32Array): void {
    for (let i = 0; i < this.count; i++) {
      const b = this.bins[i];
      if (b.end > b.start) {
        let m = 0;
        for (let k = b.start; k < b.end; k++) if (magnitudes[k] > m) m = magnitudes[k];
        out[i] = m;
      } else {
        const k0 = Math.floor(b.at);
        const k1 = Math.min(k0 + 1, magnitudes.length - 1);
        const f = b.at - k0;
        out[i] = magnitudes[k0] * (1 - f) + magnitudes[k1] * f;
      }
    }
  }
}

/** Triangular mel filterbank (HTK mel scale), applied to the power spectrum. */
export class MelFilterbank {
  readonly count: number;
  readonly centersHz: Float64Array;
  private readonly starts: Int32Array;
  private readonly weights: Float32Array[];

  constructor(count: number, minHz: number, maxHz: number, sampleRate: number, fftSize: number) {
    this.count = count;
    const top = Math.min(maxHz, sampleRate / 2);
    const mLo = hzToMel(minHz);
    const mHi = hzToMel(top);
    const pts = new Float64Array(count + 2);
    for (let i = 0; i < count + 2; i++) pts[i] = melToHz(mLo + ((mHi - mLo) * i) / (count + 1));
    this.centersHz = pts.slice(1, count + 1);
    this.starts = new Int32Array(count);
    this.weights = [];
    const last = fftSize / 2;
    for (let m = 0; m < count; m++) {
      const l = frequencyToBin(pts[m], sampleRate, fftSize);
      const c = frequencyToBin(pts[m + 1], sampleRate, fftSize);
      const r = frequencyToBin(pts[m + 2], sampleRate, fftSize);
      const k0 = Math.max(0, Math.ceil(l));
      const k1 = Math.min(last, Math.floor(r));
      const w: number[] = [];
      for (let k = k0; k <= k1; k++) {
        const v = k <= c ? (k - l) / (c - l) : (r - k) / (r - c);
        w.push(Math.max(0, v));
      }
      const sum = w.reduce((s, v) => s + v, 0);
      let start = k0;
      if (sum <= 1e-9) {
        // Filter narrower than the bin spacing: use the nearest bin.
        start = Math.min(last, Math.round(c));
        w.length = 0;
        w.push(1);
      }
      this.starts[m] = start;
      this.weights.push(Float32Array.from(w));
    }
  }

  /**
   * Weighted power per filter, returned as an amplitude: a sinusoid of amplitude A at a
   * filter centre reads approximately A (power divided by the window's ENBW).
   */
  apply(magnitudes: Float32Array, enbw: number, out: Float32Array): void {
    for (let m = 0; m < this.count; m++) {
      const w = this.weights[m];
      const s = this.starts[m];
      let e = 0;
      for (let j = 0; j < w.length; j++) {
        const a = magnitudes[s + j];
        e += w[j] * a * a;
      }
      out[m] = Math.sqrt(e / enbw);
    }
  }
}
