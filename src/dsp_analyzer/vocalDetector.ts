/**
 * Heuristic vocal-presence detector (no machine learning), run on the analyzer's
 * magnitude spectrum once per hop.
 *
 * A voice is (1) strongly harmonic with a fundamental in roughly 90-900 Hz and (2) never
 * holds its pitch still: vibrato, scoops and speech intonation keep the pitch moving
 * continuously, while most instruments (synth pads, keys, bass) sit on fixed notes and
 * drums are not harmonic at all. So:
 *
 *   harmonicity  = how much of the 150-4000 Hz energy sits on the best f0's harmonics
 *   pitch motion = mean |d pitch / dt| in cents/s of the smoothed f0 track (jumps of a
 *                  note change are ignored)
 *   score        = smoothed(harmonicity x motion), with hysteresis for `active`.
 *
 * It is an approximation: a lead synth with heavy vibrato or pitch bends also reads as a
 * voice, and a very dense mix can hide one.
 */

const F0_MIN = 110;
const F0_MAX = 900;
const F0_STEPS_PER_OCTAVE = 36;
const MAX_HARMONICS = 10;
const BAND_LO = 150;
const BAND_HI = 4000;

const PITCH_TAU = 0.025; // f0 track smoothing (s)
const MOTION_LAG = 0.04; // derivative span (s)
const MOTION_TAU = 0.25; // motion averaging (s)
const SCORE_TAU = 0.3;
const MAX_STEP_CENTS = 80;
/** Candidates this close to the strongest one may win by pitch continuity. */
const CONTINUITY_SHARE = 0.6; // larger per-hop pitch changes are note changes, not motion

const ON_LEVEL = 0.35;
const OFF_LEVEL = 0.2;
const ON_HOLD = 0.15;
const OFF_HOLD = 0.6;

export class VocalDetector {
  /** Smoothed vocal likelihood 0..1. */
  score = 0;
  /** Debounced vocal on/off. */
  active = false;
  /** Latest f0 estimate in Hz (0 if not harmonic). */
  pitchHz = 0;
  /** Harmonicity 0..1 of the latest hop. */
  harmonicity = 0;
  /** Smoothed pitch motion (cents/s). */
  motion = 0;

  private readonly binHz: number;
  private readonly hop: number;
  private readonly lo: number;
  private readonly hi: number;
  private readonly cands: Float32Array;
  private readonly means: Float32Array;
  private readonly sums: Float32Array;
  private readonly lagHops: number;
  private readonly track: Float32Array;
  private trackHead = 0;
  private trackCount = 0;
  private cents = NaN;
  private held = 0;

  constructor(binHz: number, binCount: number, hopSeconds: number) {
    this.binHz = binHz;
    this.hop = hopSeconds;
    this.lo = Math.max(1, Math.floor(BAND_LO / binHz));
    this.hi = Math.min(binCount - 2, Math.ceil(BAND_HI / binHz));
    const n = Math.floor(Math.log2(F0_MAX / F0_MIN) * F0_STEPS_PER_OCTAVE) + 1;
    this.cands = new Float32Array(n);
    for (let i = 0; i < n; i++) this.cands[i] = F0_MIN * 2 ** (i / F0_STEPS_PER_OCTAVE);
    this.means = new Float32Array(n);
    this.sums = new Float32Array(n);
    this.lagHops = Math.max(1, Math.round(MOTION_LAG / hopSeconds));
    this.track = new Float32Array(this.lagHops + 1);
  }

  reset(): void {
    this.score = 0;
    this.active = false;
    this.pitchHz = 0;
    this.harmonicity = 0;
    this.motion = 0;
    this.cents = NaN;
    this.trackCount = 0;
    this.held = 0;
  }

  process(mags: Float32Array): void {
    const dt = this.hop;
    const { lo, hi } = this;
    let total = 0;
    for (let b = lo; b <= hi; b++) total += mags[b];

    // ---- best f0 by mean harmonic peak height ----------------------------------
    // In a mix several sources are harmonic; among the strong candidates prefer the one
    // continuing the current pitch track, so the voice is followed rather than whatever
    // instrument happens to be loudest in this hop.
    let bestMean = 0;
    let bestF0 = 0;
    let bestSum = 0;
    if (total > 1e-7) {
      const means = this.means;
      const sums = this.sums;
      for (let c = 0; c < this.cands.length; c++) {
        const f0 = this.cands[c];
        let sum = 0;
        let k = 1;
        for (; k <= MAX_HARMONICS; k++) {
          const bin = Math.round((k * f0) / this.binHz);
          if (bin > hi) break;
          sum += Math.max(mags[bin - 1], mags[bin], mags[bin + 1]);
        }
        const count = k - 1;
        means[c] = count >= 3 ? sum / count : 0;
        sums[c] = sum;
        if (means[c] > bestMean) {
          bestMean = means[c];
          bestF0 = f0;
          bestSum = sum;
        }
      }
      if (!Number.isNaN(this.cents) && bestMean > 0) {
        let bestDist = Infinity;
        for (let c = 0; c < this.cands.length; c++) {
          if (means[c] < CONTINUITY_SHARE * bestMean) continue;
          const dist = Math.abs(1200 * Math.log2(this.cands[c] / 440) - this.cents);
          if (dist < bestDist) {
            bestDist = dist;
            bestF0 = this.cands[c];
            bestSum = sums[c];
          }
        }
      }
    }
    // A clean harmonic tone puts ~1/3 of the band's magnitude sum on the harmonic peak
    // bins (window main lobe); broadband noise puts ~0.1 there.
    const ratio = total > 1e-7 ? bestSum / total : 0;
    const harm = Math.min(1, Math.max(0, (ratio - 0.12) / 0.18));
    this.harmonicity = harm;

    // ---- refine f0 on the strongest harmonic, track pitch motion --------------------
    let moving = 0;
    if (harm > 0.3 && bestF0 > 0) {
      const f0 = this.refine(mags, bestF0);
      this.pitchHz = f0;
      const c = 1200 * Math.log2(f0 / 440);
      if (Number.isNaN(this.cents) || Math.abs(c - this.cents) > MAX_STEP_CENTS) {
        this.cents = c; // new note: restart the track
        this.trackCount = 0;
      } else {
        this.cents += (c - this.cents) * (1 - Math.exp(-dt / PITCH_TAU));
      }
      this.track[this.trackHead] = this.cents;
      const lagged = this.track[(this.trackHead + 1) % this.track.length];
      this.trackHead = (this.trackHead + 1) % this.track.length;
      this.trackCount++;
      if (this.trackCount > this.lagHops) moving = Math.abs(this.cents - lagged) / (this.lagHops * dt);
    } else {
      this.pitchHz = 0;
      this.cents = NaN;
      this.trackCount = 0;
    }
    this.motion += (moving - this.motion) * (1 - Math.exp(-dt / MOTION_TAU));

    // ---- score and hysteresis ---------------------------------------------------------
    const motionScore = Math.min(1, Math.max(0, (this.motion - 120) / 380));
    const raw = harm * motionScore;
    this.score += (raw - this.score) * (1 - Math.exp(-dt / SCORE_TAU));
    if (!this.active) {
      this.held = this.score > ON_LEVEL ? this.held + dt : 0;
      if (this.held >= ON_HOLD) {
        this.active = true;
        this.held = 0;
      }
    } else {
      this.held = this.score < OFF_LEVEL ? this.held + dt : 0;
      if (this.held >= OFF_HOLD) {
        this.active = false;
        this.held = 0;
      }
    }
  }

  /** Sub-bin f0 from the strongest of the first harmonics (parabolic on log magnitude). */
  private refine(mags: Float32Array, f0: number): number {
    let bestK = 1;
    let bestBin = 0;
    let bestMag = -1;
    for (let k = 1; k <= 6; k++) {
      const centre = Math.round((k * f0) / this.binHz);
      if (centre + 1 > this.hi) break;
      for (let b = centre - 1; b <= centre + 1; b++) {
        if (mags[b] > bestMag) {
          bestMag = mags[b];
          bestBin = b;
          bestK = k;
        }
      }
    }
    const a = Math.log(mags[bestBin - 1] + 1e-12);
    const b = Math.log(mags[bestBin] + 1e-12);
    const c = Math.log(mags[bestBin + 1] + 1e-12);
    const den = a - 2 * b + c;
    const delta = den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : 0;
    return ((bestBin + delta) * this.binHz) / bestK;
  }
}
