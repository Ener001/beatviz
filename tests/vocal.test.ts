import { describe, expect, it } from 'vitest';
import { concat, drumLoop, mix } from '../src/audio_capture/synthetic';
import { VocalDetector } from '../src/dsp_analyzer/vocalDetector';
import { SpectralAnalyzer } from '../src/dsp_analyzer/spectralAnalyzer';
import { SR, config } from './helpers';

/** Voice-like tone: formant-shaped harmonics, vibrato and a slow pitch glide. */
function voice(seconds: number, f0 = 220, vibratoCents = 40, amp = 0.3): Float32Array {
  const n = Math.round(seconds * SR);
  const out = new Float32Array(n);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const cents = vibratoCents * Math.sin(2 * Math.PI * 5.5 * t) + 150 * Math.sin(2 * Math.PI * 0.4 * t);
    const f = f0 * 2 ** (cents / 1200);
    ph += (2 * Math.PI * f) / SR;
    let s = 0;
    for (let k = 1; k <= 14; k++) {
      const fk = k * f;
      const formant =
        Math.exp(-(((fk - 700) / 400) ** 2)) + 0.6 * Math.exp(-(((fk - 1200) / 500) ** 2)) + 0.3 * Math.exp(-(((fk - 2600) / 600) ** 2));
      s += ((0.3 + formant) / k) * Math.sin(k * ph);
    }
    out[i] = amp * s * 0.5;
  }
  return out;
}

/** Steady A-major triad with saw-like harmonics (an instrument holding notes). */
function chord(seconds: number, amp = 0.3): Float32Array {
  const n = Math.round(seconds * SR);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    let s = 0;
    for (const f of [220, 277.18, 329.63]) for (let k = 1; k <= 12; k++) s += Math.sin(2 * Math.PI * k * f * t) / k;
    out[i] = amp * s * 0.25;
  }
  return out;
}

const drums = (seconds: number) => drumLoop({ bpm: 124, beats: Math.round((seconds * 124) / 60), sampleRate: SR });

/** Fraction of hops after `warmup` seconds where the detector reports a voice. */
function activeFraction(signal: Float32Array, from = 1, to = Infinity): number {
  const cfg = config();
  const an = new SpectralAnalyzer(cfg.analyzer, SR);
  const hop = cfg.analyzer.hopSize;
  const vd = new VocalDetector(an.binHz, an.binCount, hop / SR);
  let on = 0;
  let n = 0;
  for (let i = 0; i + hop <= signal.length; i += hop) {
    an.pushHop(signal.subarray(i, i + hop));
    vd.process(an.magnitudes);
    const t = i / SR;
    if (t < from || t > to) continue;
    n++;
    if (vd.active) on++;
  }
  return on / n;
}

describe('VocalDetector', () => {
  it('detects a voice-like tone', () => {
    expect(activeFraction(voice(5))).toBeGreaterThan(0.9);
  });

  it('detects a voice over drums, even when quiet', () => {
    expect(activeFraction(mix(voice(5), drums(5)))).toBeGreaterThan(0.8);
    expect(activeFraction(mix(voice(5, 300, 40, 0.12), drums(5)))).toBeGreaterThan(0.8);
  });

  it('ignores drums and steady instrument notes', () => {
    expect(activeFraction(drums(5))).toBe(0);
    expect(activeFraction(chord(5))).toBe(0);
    expect(activeFraction(mix(chord(5), drums(5)))).toBe(0);
  });

  it('switches off within 1.5 s after the voice stops', () => {
    const sig = concat(mix(voice(4), drums(4)), drums(4));
    expect(activeFraction(sig, 1, 4)).toBeGreaterThan(0.8);
    expect(activeFraction(sig, 5.5, 8)).toBe(0);
  });
});
