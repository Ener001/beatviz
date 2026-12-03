/**
 * Deterministic synthetic signal generators. Used by unit tests, the headless CLI and the
 * in-app "Synthetic test loop" source, so the exact same signals drive every layer.
 */

/** Small, fast, seedable PRNG (mulberry32). Returns floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TWO_PI = Math.PI * 2;

export function silence(seconds: number, sampleRate: number): Float32Array {
  return new Float32Array(Math.round(seconds * sampleRate));
}

export function sine(
  freq: number,
  seconds: number,
  sampleRate: number,
  amplitude = 1,
  phase = 0,
): Float32Array {
  const n = Math.round(seconds * sampleRate);
  const out = new Float32Array(n);
  const w = (TWO_PI * freq) / sampleRate;
  for (let i = 0; i < n; i++) out[i] = amplitude * Math.sin(w * i + phase);
  return out;
}

/** Exponential (log-frequency) sine sweep from f0 to f1. */
export function sineSweep(
  f0: number,
  f1: number,
  seconds: number,
  sampleRate: number,
  amplitude = 1,
): Float32Array {
  const n = Math.round(seconds * sampleRate);
  const out = new Float32Array(n);
  const k = Math.log(f1 / f0);
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    // Instantaneous phase of an exponential chirp.
    const ph = ((TWO_PI * f0 * seconds) / k) * (Math.exp((t / seconds) * k) - 1);
    out[i] = amplitude * Math.sin(ph);
  }
  return out;
}

/** Instantaneous frequency of `sineSweep` at time t. */
export function sweepFrequencyAt(f0: number, f1: number, seconds: number, t: number): number {
  return f0 * Math.exp((t / seconds) * Math.log(f1 / f0));
}

export function whiteNoise(
  seconds: number,
  sampleRate: number,
  amplitude = 1,
  seed = 1,
): Float32Array {
  const rnd = mulberry32(seed);
  const n = Math.round(seconds * sampleRate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amplitude * (rnd() * 2 - 1);
  return out;
}

/** Times (seconds) of beats for a steady tempo. */
export function beatTimes(bpm: number, seconds: number, offsetSec = 0): number[] {
  const period = 60 / bpm;
  const times: number[] = [];
  for (let t = offsetSec; t < seconds; t += period) times.push(t);
  return times;
}

/** Single-sample impulses at a steady tempo. */
export function impulseTrain(
  bpm: number,
  seconds: number,
  sampleRate: number,
  amplitude = 1,
  offsetSec = 0,
): Float32Array {
  const out = new Float32Array(Math.round(seconds * sampleRate));
  for (const t of beatTimes(bpm, seconds, offsetSec)) {
    const i = Math.round(t * sampleRate);
    if (i < out.length) out[i] = amplitude;
  }
  return out;
}

/** Metronome-style click track: short decaying tone + noise bursts at a steady tempo. */
export function clickTrack(
  bpm: number,
  seconds: number,
  sampleRate: number,
  amplitude = 0.8,
  offsetSec = 0,
  seed = 7,
): Float32Array {
  const out = new Float32Array(Math.round(seconds * sampleRate));
  const rnd = mulberry32(seed);
  const len = Math.round(0.03 * sampleRate);
  const w = (TWO_PI * 1500) / sampleRate;
  for (const t of beatTimes(bpm, seconds, offsetSec)) {
    const start = Math.round(t * sampleRate);
    for (let j = 0; j < len && start + j < out.length; j++) {
      const env = Math.exp(-j / (0.005 * sampleRate));
      out[start + j] += amplitude * env * (0.6 * Math.sin(w * j) + 0.4 * (rnd() * 2 - 1));
    }
  }
  return out;
}

export interface DrumLoopOptions {
  bpm: number;
  beats: number;
  sampleRate: number;
  seed?: number;
  /** Output peak level. */
  peak?: number;
}

/**
 * A small deterministic electronic groove: kick on every beat, snare on 2 & 4, closed hats
 * on eighths, a sustained bass line and a soft pad. Covers every analysis band and has a
 * known tempo, so it doubles as an end-to-end test signal and a demo source.
 */
export function drumLoop(opts: DrumLoopOptions): Float32Array {
  const { bpm, beats, sampleRate } = opts;
  const rnd = mulberry32(opts.seed ?? 42);
  const period = 60 / bpm;
  const n = Math.round(beats * period * sampleRate);
  const out = new Float32Array(n);

  const addAt = (startSec: number, lengthSec: number, fn: (t: number) => number) => {
    const s = Math.round(startSec * sampleRate);
    const len = Math.round(lengthSec * sampleRate);
    for (let j = 0; j < len; j++) {
      const idx = s + j;
      if (idx >= n) break;
      out[idx] += fn(j / sampleRate);
    }
  };

  for (let b = 0; b < beats; b++) {
    const t0 = b * period;
    // Kick: pitch-swept sine 150 -> 45 Hz with a click transient.
    addAt(t0, 0.35, (t) => {
      // Phase = integral of f(t) = 45 + 105 * exp(-t / 0.03).
      const ph = TWO_PI * (45 * t + 105 * 0.03 * (1 - Math.exp(-t / 0.03)));
      return 0.9 * Math.exp(-t / 0.12) * Math.sin(ph) + (t < 0.002 ? 0.3 * (1 - t / 0.002) : 0);
    });
    // Snare on beats 2 and 4.
    if (b % 2 === 1) {
      addAt(t0, 0.2, (t) => {
        const noise = rnd() * 2 - 1;
        return 0.35 * Math.exp(-t / 0.06) * noise + 0.25 * Math.exp(-t / 0.04) * Math.sin(TWO_PI * 190 * t);
      });
    }
    // Closed hats on eighths (first-difference of noise = crude high-pass).
    for (const off of [0, period / 2]) {
      let prev = 0;
      addAt(t0 + off, 0.05, (t) => {
        const x = rnd() * 2 - 1;
        const hp = x - prev;
        prev = x;
        return 0.08 * Math.exp(-t / 0.015) * hp;
      });
    }
  }

  // Bass line (sustain in the bass band): root moves every 4 beats.
  const roots = [55, 55, 49, 65.41];
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const bar = Math.floor(t / (4 * period)) % roots.length;
    const f = roots[bar];
    const local = (t % (period / 2)) / (period / 2);
    const gate = local < 0.85 ? 1 : 0.2;
    out[i] += 0.12 * gate * (Math.sin(TWO_PI * f * t) + 0.3 * Math.sin(TWO_PI * 2 * f * t));
    // Pad: quiet A-minor triad (sustain in the low-mid band).
    out[i] +=
      0.025 * (Math.sin(TWO_PI * 220 * t) + Math.sin(TWO_PI * 261.63 * t) + Math.sin(TWO_PI * 329.63 * t));
  }

  let max = 0;
  for (let i = 0; i < n; i++) max = Math.max(max, Math.abs(out[i]));
  const scale = max > 0 ? (opts.peak ?? 0.8) / max : 1;
  for (let i = 0; i < n; i++) out[i] *= scale;
  return out;
}

/** Concatenate signals end-to-end. */
export function concat(...parts: Float32Array[]): Float32Array {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Float32Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Sum signals sample-wise (length = longest). */
export function mix(...parts: Float32Array[]): Float32Array {
  const n = Math.max(...parts.map((p) => p.length));
  const out = new Float32Array(n);
  for (const p of parts) for (let i = 0; i < p.length; i++) out[i] += p[i];
  return out;
}
