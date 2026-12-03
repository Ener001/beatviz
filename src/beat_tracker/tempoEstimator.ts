/**
 * Tempo estimation by autocorrelation of the onset detection function.
 *
 * 1. Keep the last `tempoWindowSec` of ODF values; subtract the mean.
 * 2. Unbiased autocorrelation r(L) for lags covering [minBpm, maxBpm] and their doubles.
 * 3. Score(L) = (r(L) + 0.5 r(2L)) * prior(bpm(L)); the comb term rewards lags whose
 *    multiples also correlate, and a log-Gaussian prior around `preferredBpm` resolves
 *    the half/double-tempo (octave) ambiguity.
 * 4. Parabolic interpolation around the best lag gives sub-frame period resolution.
 * Confidence = r(best) / r(0) (normalised periodicity). Stability = consistency of the
 * last few raw estimates. The reported BPM has hysteresis: small drifts are smoothed,
 * large jumps (e.g. octave flips) are only accepted after persisting several updates.
 */
import type { BeatConfig, TempoEstimate } from '../config/types';

const STABILITY_HISTORY = 8;
const SWITCH_PERSISTENCE = 3;
const SAME_TEMPO_TOLERANCE = 0.04;

export class TempoEstimator {
  readonly frameRate: number;
  private cfg: BeatConfig;
  private readonly history: Float64Array;
  private head = 0;
  private filled = 0;
  private readonly x: Float64Array;
  private readonly acf: Float64Array;
  private readonly score: Float64Array;
  private minLag: number;
  private maxLag: number;

  private readonly recent: number[] = [];
  private reported: TempoEstimate | null = null;
  private pendingBpm = 0;
  private pendingCount = 0;
  /** Raw (unsmoothed) estimate from the last update, for diagnostics. */
  lastRaw: TempoEstimate | null = null;

  constructor(cfg: BeatConfig, frameRate: number) {
    this.cfg = cfg;
    this.frameRate = frameRate;
    const len = Math.round(cfg.tempoWindowSec * frameRate);
    this.history = new Float64Array(len);
    this.x = new Float64Array(len);
    this.minLag = Math.max(2, Math.floor((60 * frameRate) / cfg.maxBpm));
    this.maxLag = Math.ceil((60 * frameRate) / cfg.minBpm);
    if (len < 2 * this.maxLag + 2) throw new Error('tempoWindowSec too short for minBpm');
    this.acf = new Float64Array(2 * this.maxLag + 3);
    this.score = new Float64Array(this.maxLag + 2);
  }

  configure(cfg: BeatConfig): void {
    // Only parameters that do not change buffer sizes may be updated live.
    this.cfg = { ...cfg, minBpm: this.cfg.minBpm, maxBpm: this.cfg.maxBpm, tempoWindowSec: this.cfg.tempoWindowSec };
  }

  get current(): TempoEstimate | null {
    return this.reported;
  }

  push(odf: number): void {
    this.history[this.head] = odf;
    this.head = (this.head + 1) % this.history.length;
    if (this.filled < this.history.length) this.filled++;
  }

  /** Recompute the estimate from the current history. Returns the reported estimate. */
  update(): TempoEstimate | null {
    const raw = this.computeRaw();
    this.lastRaw = raw;
    if (!raw) {
      // Silence / no periodicity: keep the last tempo but let confidence decay.
      if (this.reported) {
        this.reported.confidence *= 0.85;
        if (this.reported.confidence < 0.02) this.reported = null;
      }
      return this.reported;
    }

    this.recent.push(raw.bpm);
    if (this.recent.length > STABILITY_HISTORY) this.recent.shift();
    const stability = this.computeStability();

    const rep = this.reported;
    if (!rep) {
      this.reported = { bpm: raw.bpm, confidence: raw.confidence, stability };
      return this.reported;
    }
    const rel = Math.abs(raw.bpm - rep.bpm) / rep.bpm;
    if (rel <= SAME_TEMPO_TOLERANCE) {
      rep.bpm += 0.35 * (raw.bpm - rep.bpm);
      this.pendingCount = 0;
    } else {
      // Candidate jump: require persistence before switching.
      if (this.pendingCount > 0 && Math.abs(raw.bpm - this.pendingBpm) / this.pendingBpm <= SAME_TEMPO_TOLERANCE) {
        this.pendingCount++;
      } else {
        this.pendingBpm = raw.bpm;
        this.pendingCount = 1;
      }
      if (this.pendingCount >= SWITCH_PERSISTENCE) {
        rep.bpm = raw.bpm;
        this.pendingCount = 0;
      }
    }
    rep.confidence += 0.5 * (raw.confidence - rep.confidence);
    rep.stability = stability;
    return rep;
  }

  reset(): void {
    this.head = 0;
    this.filled = 0;
    this.recent.length = 0;
    this.reported = null;
    this.pendingCount = 0;
    this.lastRaw = null;
  }

  private computeStability(): number {
    const r = this.recent;
    if (r.length < 2) return 0;
    const mean = r.reduce((s, v) => s + v, 0) / r.length;
    const sd = Math.sqrt(r.reduce((s, v) => s + (v - mean) * (v - mean), 0) / r.length);
    const cv = sd / mean;
    const fill = r.length / STABILITY_HISTORY;
    return Math.max(0, Math.min(1, 1 - cv * 25)) * fill;
  }

  private computeRaw(): TempoEstimate | null {
    const n = this.filled;
    const maxLagNeeded = 2 * this.maxLag + 2;
    if (n < maxLagNeeded + 8) return null;

    // Chronological copy, mean removed.
    const x = this.x;
    const len = this.history.length;
    const start = (this.head - n + len) % len;
    let mean = 0;
    for (let i = 0; i < n; i++) {
      const v = this.history[(start + i) % len];
      x[i] = v;
      mean += v;
    }
    mean /= n;
    let energy = 0;
    for (let i = 0; i < n; i++) {
      x[i] -= mean;
      energy += x[i] * x[i];
    }
    const r0 = energy / n;
    if (r0 < 1e-12) return null;

    const acf = this.acf;
    for (let lag = 1; lag <= maxLagNeeded; lag++) {
      let s = 0;
      for (let i = 0; i + lag < n; i++) s += x[i] * x[i + lag];
      acf[lag] = s / (n - lag);
    }

    const { preferredBpm, tempoPriorOctaves } = this.cfg;
    const score = this.score;
    let best = -1;
    let bestScore = -Infinity;
    for (let lag = this.minLag - 1; lag <= this.maxLag + 1; lag++) {
      const bpm = (60 * this.frameRate) / lag;
      const z = Math.log2(bpm / preferredBpm) / tempoPriorOctaves;
      const prior = Math.exp(-0.5 * z * z);
      const s = (Math.max(0, acf[lag]) + 0.5 * Math.max(0, acf[2 * lag])) * prior;
      score[lag] = s;
      if (lag >= this.minLag && lag <= this.maxLag && s > bestScore) {
        bestScore = s;
        best = lag;
      }
    }
    if (best < 0 || bestScore <= 0) return null;

    // Parabolic refinement on the raw autocorrelation (the prior is smooth over one lag).
    let lag = best;
    const a = acf[best - 1];
    const b = acf[best];
    const c = acf[best + 1];
    const denom = a - 2 * b + c;
    if (denom < 0) {
      const delta = (0.5 * (a - c)) / denom;
      if (Math.abs(delta) <= 1) lag = best + delta;
    }
    const bpm = (60 * this.frameRate) / lag;
    const confidence = Math.max(0, Math.min(1, acf[best] / r0));
    return { bpm, confidence, stability: 0 };
  }
}
