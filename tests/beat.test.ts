import { describe, expect, it } from 'vitest';
import {
  beatTimes,
  clickTrack,
  concat,
  drumLoop,
  impulseTrain,
  silence,
  sine,
  whiteNoise,
} from '../src/audio_capture/synthetic';
import { BeatTracker } from '../src/beat_tracker/beatTracker';
import { OnsetDetector } from '../src/beat_tracker/onsetDetector';
import { TempoEstimator } from '../src/beat_tracker/tempoEstimator';
import type { AppConfig } from '../src/config/types';
import { SR, config, eachHop } from './helpers';

interface Run {
  onsets: number[];
  beats: number[];
  tracker: BeatTracker;
}

function track(signal: Float32Array, cfg: AppConfig = config()): Run {
  const tracker = new BeatTracker(cfg.beat, SR / cfg.analyzer.hopSize);
  const onsets: number[] = [];
  const beats: number[] = [];
  eachHop(signal, cfg, (an) => {
    const s = tracker.process(an.flux, an.timeSec);
    if (s.onset) onsets.push(an.timeSec);
    if (s.beat) beats.push(an.timeSec);
  });
  return { onsets, beats, tracker };
}

const nearest = (t: number, list: number[]) => list.reduce((b, x) => (Math.abs(x - t) < Math.abs(b - t) ? x : b), Infinity);

describe('onset detection', () => {
  const hopSec = 256 / SR;

  it('detects every click of an impulse train within two hops (<= ~11 ms)', () => {
    const offset = 0.25;
    const signal = impulseTrain(120, 8, SR, 0.9, offset);
    const { onsets } = track(signal);
    const clicks = beatTimes(120, 8, offset);
    expect(onsets.length).toBe(clicks.length);
    for (const c of clicks) {
      const d = nearest(c, onsets) - c;
      expect(d).toBeGreaterThanOrEqual(0); // causal: never before the event
      expect(d).toBeLessThanOrEqual(2 * hopSec + 1e-9);
    }
  });

  it('detects realistic clicks with the same latency bound', () => {
    const signal = clickTrack(100, 8, SR, 0.7, 0.3);
    const { onsets } = track(signal);
    const clicks = beatTimes(100, 8, 0.3);
    expect(onsets.length).toBe(clicks.length);
    for (const c of clicks) expect(nearest(c, onsets) - c).toBeLessThanOrEqual(2 * hopSec + 1e-9);
  });

  it('stays quiet on silence and on a steady tone', () => {
    expect(track(silence(3, SR)).onsets).toHaveLength(0);
    const tone = track(sine(440, 4, SR, 0.5)).onsets.filter((t) => t > 0.1);
    expect(tone).toHaveLength(0);
  });

  it('produces few false positives on stationary white noise', () => {
    const { onsets } = track(whiteNoise(6, SR, 0.3, 9));
    expect(onsets.filter((t) => t > 1).length).toBeLessThanOrEqual(3);
  });

  it('respects the refractory period', () => {
    const cfg = config();
    const det = new OnsetDetector(cfg.beat, 100);
    let count = 0;
    for (let i = 0; i < 100; i++) {
      // Rising spikes every 3 frames (30 ms) - faster than the 100 ms refractory period.
      const r = det.process(i % 3 === 0 ? 1 + i * 0.01 : 0, i / 100);
      if (r.isOnset) count++;
    }
    expect(count).toBeLessThanOrEqual(11);
    expect(count).toBeGreaterThanOrEqual(8);
  });

  it('sensitivity (k) controls how much an event must stand out', () => {
    const quietHits = concat(whiteNoise(2, SR, 0.2, 4));
    const loose = track(quietHits, config((c) => (c.beat.thresholdMultiplier = 0.5))).onsets.length;
    const strict = track(quietHits, config((c) => (c.beat.thresholdMultiplier = 4))).onsets.length;
    expect(loose).toBeGreaterThanOrEqual(strict);
  });
});

describe('tempo estimation', () => {
  it.each([90, 120, 128, 150])('estimates a %d BPM click track within 1 BPM', (bpm) => {
    const { tracker } = track(clickTrack(bpm, 10, SR, 0.7, 0.1));
    const est = tracker.tempo.current!;
    expect(est).not.toBeNull();
    expect(Math.abs(est.bpm - bpm)).toBeLessThan(1);
    expect(est.confidence).toBeGreaterThan(0.7);
    expect(est.stability).toBeGreaterThan(0.8);
  });

  it('estimates the tempo of a full drum groove (kick, snare, hats, bass, pad)', () => {
    const { tracker } = track(drumLoop({ bpm: 124, beats: 24, sampleRate: SR }));
    const est = tracker.tempo.current!;
    expect(Math.abs(est.bpm - 124)).toBeLessThan(1);
    expect(tracker.state.locked).toBe(true);
  });

  it('reports low confidence (no lock) for noise', () => {
    const { tracker } = track(whiteNoise(8, SR, 0.3, 2));
    expect(tracker.state.locked).toBe(false);
  });

  it('needs enough history before estimating', () => {
    const cfg = config();
    const est = new TempoEstimator(cfg.beat, 187.5);
    for (let i = 0; i < 50; i++) est.push(i % 10 === 0 ? 1 : 0);
    expect(est.update()).toBeNull();
  });

  it('follows a tempo change after it persists', () => {
    const a = clickTrack(100, 8, SR, 0.7, 0.1);
    const b = clickTrack(140, 10, SR, 0.7, 0);
    const { tracker } = track(concat(a, b));
    expect(Math.abs(tracker.tempo.current!.bpm - 140)).toBeLessThan(1.5);
  });
});

describe('beat tracking', () => {
  it('locks beats onto the click grid', () => {
    const bpm = 120;
    const offset = 0.2;
    const { beats, tracker } = track(clickTrack(bpm, 12, SR, 0.7, offset));
    expect(tracker.state.locked).toBe(true);
    const clicks = beatTimes(bpm, 12, offset);
    const late = beats.filter((t) => t > 4);
    expect(late.length).toBeGreaterThanOrEqual(14);
    for (const t of late) expect(Math.abs(nearest(t, clicks) - t)).toBeLessThan(0.025);
    // No double triggers: consecutive beats are about one period apart.
    for (let i = 1; i < late.length; i++) expect(late[i] - late[i - 1]).toBeGreaterThan(0.4);
  });

  it('keeps the beat going through a gap (flywheel)', () => {
    const bpm = 120;
    const signal = concat(clickTrack(bpm, 8, SR, 0.7, 0), silence(2, SR), clickTrack(bpm, 4, SR, 0.7, 0));
    const { beats } = track(signal);
    const inGap = beats.filter((t) => t > 8.2 && t < 9.9);
    expect(inGap.length).toBeGreaterThanOrEqual(3);
    const grid = beatTimes(bpm, 14, 0);
    for (const t of inGap) expect(Math.abs(nearest(t, grid) - t)).toBeLessThan(0.03);
  });

  it('beat phase advances 0 -> 1 across each beat when locked', () => {
    const { tracker } = track(clickTrack(120, 8, SR, 0.7, 0));
    const s = tracker.state;
    expect(s.locked).toBe(true);
    expect(s.beatPhase).toBeGreaterThanOrEqual(0);
    expect(s.beatPhase).toBeLessThan(1);
    expect(s.beatCount).toBeGreaterThan(10);
  });
});
