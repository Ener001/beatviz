/**
 * Harmonic analysis: chromagram (12 pitch-class energies) and musical key estimation.
 *
 * Chroma runs on its own long frame (default 8192 samples, ~5.9 Hz bins at 48 kHz),
 * independent of the display FFT, because pitch needs far finer low-frequency resolution
 * than visuals do. It is recomputed every `intervalSec` (default 50 ms), not every hop.
 * Each bin between minHz and maxHz is assigned to its nearest semitone with a cos^2
 * weight that falls to zero halfway between semitones (suppresses window leakage); the
 * lower limit is raised until semitones are wider than ~1.4 bins.
 *
 * Key: long-term (EMA) chroma correlated (Pearson) against the 24 rotations of the
 * Krumhansl-Kessler major/minor key profiles. Reported with its Camelot code.
 */
import type { KeyEstimate } from '../config/types';
import { MagnitudeSpectrum } from './fft';
import { makeWindow } from './window';

export const PITCH_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'] as const;

const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

/** Camelot wheel code, e.g. C major = 8B, A minor = 8A. */
export function camelotCode(tonic: number, minor: boolean): string {
  const majorTonic = minor ? (tonic + 3) % 12 : tonic;
  const n = ((majorTonic * 7) % 12) + 8;
  return `${((n - 1) % 12) + 1}${minor ? 'A' : 'B'}`;
}

function pearson(a: ArrayLike<number>, b: ArrayLike<number>, shift: number): number {
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < 12; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= 12;
  mb /= 12;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < 12; i++) {
    const x = a[(i + shift) % 12] - ma;
    const y = b[i] - mb;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : 0;
}

/** Best key for a 12-bin chroma vector, or null if the vector is flat/empty. */
export function estimateKey(chroma: ArrayLike<number>): KeyEstimate | null {
  let best = -2;
  let second = -2;
  let tonic = 0;
  let minor = false;
  for (let t = 0; t < 12; t++) {
    for (const isMinor of [false, true]) {
      const r = pearson(chroma, isMinor ? MINOR_PROFILE : MAJOR_PROFILE, t);
      if (r > best) {
        second = best;
        best = r;
        tonic = t;
        minor = isMinor;
      } else if (r > second) {
        second = r;
      }
    }
  }
  if (best <= 0) return null;
  return {
    tonic,
    minor,
    name: `${PITCH_NAMES[tonic]} ${minor ? 'minor' : 'major'}`,
    camelot: camelotCode(tonic, minor),
    correlation: best,
    // Margin over the runner-up, scaled into a 0..1 confidence.
    confidence: Math.max(0, Math.min(1, (best - second) * 8 + (best - 0.5))),
  };
}

export interface ChromaOptions {
  frameSize?: number;
  intervalSec?: number;
  minHz?: number;
  maxHz?: number;
  /** Time constant of the long-term chroma used for key estimation. */
  keyTauSec?: number;
}

export class ChromaAnalyzer {
  /** Instantaneous chroma, normalised so the strongest pitch class is 1. */
  readonly chroma = new Float32Array(12);
  /** Long-term chroma profile (sums to ~1). */
  readonly profile = new Float64Array(12);
  private readonly bins: Int32Array;
  private readonly classes: Uint8Array;
  private readonly weights: Float32Array;
  private readonly frame = new Float64Array(12);
  private readonly keyTau: number;
  private readonly buffer: Float32Array;
  private readonly spectrum: MagnitudeSpectrum;
  private readonly mags: Float32Array;
  private readonly intervalSamples: number;
  private readonly sampleRate: number;
  private sinceUpdate = 0;
  private filled = 0;
  private primed = false;

  constructor(sampleRate: number, opts: ChromaOptions = {}) {
    const frameSize = opts.frameSize ?? 8192;
    this.sampleRate = sampleRate;
    this.buffer = new Float32Array(frameSize);
    this.spectrum = new MagnitudeSpectrum(frameSize, makeWindow('hann', frameSize));
    this.mags = new Float32Array(this.spectrum.binCount);
    this.intervalSamples = Math.round((opts.intervalSec ?? 0.05) * sampleRate);
    const binHz = sampleRate / frameSize;
    // Semitone width f * (2^(1/12) - 1) must exceed ~1.4 bins.
    const resolvable = (1.4 * binHz) / (2 ** (1 / 12) - 1);
    const minHz = Math.max(opts.minHz ?? 65, resolvable);
    const maxHz = Math.min(opts.maxHz ?? 5000, sampleRate / 2);
    this.keyTau = opts.keyTauSec ?? 8;
    const bins: number[] = [];
    const classes: number[] = [];
    const weights: number[] = [];
    for (let k = Math.ceil(minHz / binHz); k * binHz <= maxHz; k++) {
      const midi = 69 + 12 * Math.log2((k * binHz) / 440);
      const nearest = Math.round(midi);
      const w = Math.cos(Math.PI * (midi - nearest)) ** 2;
      if (w < 0.05) continue;
      bins.push(k);
      classes.push(((nearest % 12) + 12) % 12);
      weights.push(w);
    }
    this.bins = Int32Array.from(bins);
    this.classes = Uint8Array.from(classes);
    this.weights = Float32Array.from(weights);
  }

  /** Number of FFT bins contributing to the chroma (diagnostics). */
  get binCount(): number {
    return this.bins.length;
  }

  /** Feed new samples; recomputes chroma when the update interval has elapsed. */
  push(samples: Float32Array, gain = 1): void {
    const buf = this.buffer;
    const n = samples.length;
    if (n >= buf.length) buf.set(samples.subarray(n - buf.length));
    else {
      buf.copyWithin(0, n);
      buf.set(samples, buf.length - n);
    }
    this.filled = Math.min(buf.length, this.filled + n);
    this.sinceUpdate += n;
    if (this.sinceUpdate >= this.intervalSamples && this.filled >= buf.length / 2) {
      const dt = this.sinceUpdate / this.sampleRate;
      this.sinceUpdate = 0;
      this.spectrum.compute(buf, this.mags, gain);
      this.processSpectrum(this.mags, dt);
    }
  }

  /** Update from an amplitude spectrum computed with this analyzer's frame size. */
  processSpectrum(magnitudes: Float32Array, dtSec: number): void {
    const f = this.frame;
    f.fill(0);
    for (let i = 0; i < this.bins.length; i++) {
      const m = magnitudes[this.bins[i]];
      f[this.classes[i]] += this.weights[i] * m * m;
    }
    let max = 0;
    let sum = 0;
    for (let c = 0; c < 12; c++) {
      if (f[c] > max) max = f[c];
      sum += f[c];
    }
    for (let c = 0; c < 12; c++) this.chroma[c] = max > 0 ? f[c] / max : 0;
    if (sum < 1e-10) return; // silence: keep the existing profile
    const a = this.primed ? Math.exp(-dtSec / this.keyTau) : 0;
    this.primed = true;
    for (let c = 0; c < 12; c++) this.profile[c] = a * this.profile[c] + (1 - a) * (f[c] / sum);
  }

  key(): KeyEstimate | null {
    return this.primed ? estimateKey(this.profile) : null;
  }

  reset(): void {
    this.profile.fill(0);
    this.chroma.fill(0);
    this.buffer.fill(0);
    this.filled = 0;
    this.sinceUpdate = 0;
    this.primed = false;
  }
}
