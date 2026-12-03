/**
 * Time-constant based smoothing. All followers take the elapsed time per step, so they
 * behave identically regardless of hop size or frame rate.
 *
 * Coefficient for one-pole smoothing: a = exp(-dt / tau); y += (1 - a) * (x - y).
 * After `tau` seconds a step input has covered 1 - 1/e (~63%) of the distance.
 */
export function smoothingCoefficient(tauMs: number, dtSec: number): number {
  if (tauMs <= 0) return 0;
  return Math.exp(-dtSec / (tauMs / 1000));
}

/** Asymmetric one-pole follower: separate attack (rising) and release (falling) times. */
export class EnvelopeFollower {
  value = 0;
  constructor(
    public attackMs: number,
    public releaseMs: number,
  ) {}

  process(x: number, dtSec: number): number {
    const tau = x > this.value ? this.attackMs : this.releaseMs;
    const a = smoothingCoefficient(tau, dtSec);
    this.value = x + a * (this.value - x);
    return this.value;
  }

  reset(v = 0): void {
    this.value = v;
  }
}

/** Vectorised attack/release follower over a Float32Array (e.g. spectrum bars). */
export class EnvelopeBank {
  readonly values: Float32Array;
  constructor(
    size: number,
    public attackMs: number,
    public releaseMs: number,
  ) {
    this.values = new Float32Array(size);
  }

  process(input: Float32Array, dtSec: number): Float32Array {
    const up = smoothingCoefficient(this.attackMs, dtSec);
    const down = smoothingCoefficient(this.releaseMs, dtSec);
    const v = this.values;
    for (let i = 0; i < v.length; i++) {
      const x = input[i];
      const a = x > v[i] ? up : down;
      v[i] = x + a * (v[i] - x);
    }
    return v;
  }
}

/** Peak-hold caps that fall linearly at `fallPerSec` (normalised units / second). */
export class PeakHoldBank {
  readonly values: Float32Array;
  constructor(
    size: number,
    public fallPerSec: number,
  ) {
    this.values = new Float32Array(size);
  }

  process(input: Float32Array, dtSec: number): Float32Array {
    const fall = this.fallPerSec * dtSec;
    const v = this.values;
    for (let i = 0; i < v.length; i++) v[i] = Math.max(input[i], v[i] - fall);
    return v;
  }
}

export interface TransientSustainConfig {
  attackMs: number;
  transientReleaseMs: number;
  sustainAttackMs: number;
  sustainReleaseMs: number;
}

/**
 * Splits a level signal into a "transient" part (fast envelope minus slow envelope, i.e.
 * how far the signal currently pokes above its recent body) and a "sustain" part (the
 * slow envelope). Visuals drive punch from transients and body from sustain, which reads
 * as tight rather than jittery.
 */
export class TransientSustainSplitter {
  private readonly fast: EnvelopeFollower;
  private readonly slow: EnvelopeFollower;
  transient = 0;
  sustain = 0;

  constructor(cfg: TransientSustainConfig, private readonly transientGain = 2.5) {
    this.fast = new EnvelopeFollower(cfg.attackMs, cfg.transientReleaseMs);
    this.slow = new EnvelopeFollower(cfg.sustainAttackMs, cfg.sustainReleaseMs);
  }

  configure(cfg: TransientSustainConfig): void {
    this.fast.attackMs = cfg.attackMs;
    this.fast.releaseMs = cfg.transientReleaseMs;
    this.slow.attackMs = cfg.sustainAttackMs;
    this.slow.releaseMs = cfg.sustainReleaseMs;
  }

  process(x: number, dtSec: number): void {
    const f = this.fast.process(x, dtSec);
    const s = this.slow.process(x, dtSec);
    this.sustain = s;
    const t = (f - s) * this.transientGain;
    this.transient = t < 0 ? 0 : t > 1 ? 1 : t;
  }
}

/** Decaying flash envelope: trigger() jumps to 1, then exponential decay. */
export class PulseEnvelope {
  value = 0;
  constructor(public decayMs: number) {}
  trigger(level = 1): void {
    this.value = Math.max(this.value, level);
  }
  process(dtSec: number): number {
    this.value *= smoothingCoefficient(this.decayMs, dtSec);
    return this.value;
  }
}

/**
 * Automatic level normalisation for display values on a 0..1 (dB-mapped) scale. Tracks
 * the recent loudness peak with instant attack / slow release, and returns an additive
 * offset (equivalent to a dB gain) that brings that peak to `target`. Boost only, bounded.
 */
export class AutoGain {
  private peak = 0;
  offset = 0;
  constructor(
    public target = 0.85,
    public releaseMs = 4000,
    public maxBoost = 0.45,
  ) {}

  process(level: number, dtSec: number): number {
    if (level > this.peak) this.peak = level;
    else this.peak = level + smoothingCoefficient(this.releaseMs, dtSec) * (this.peak - level);
    // Do not chase silence: below a floor, hold the previous offset.
    if (this.peak > 0.05) {
      const want = this.target - this.peak;
      this.offset = want < 0 ? 0 : want > this.maxBoost ? this.maxBoost : want;
    }
    return this.offset;
  }
}
