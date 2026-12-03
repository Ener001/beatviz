import { describe, expect, it } from 'vitest';
import { SpscRingBuffer } from '../src/audio_capture/ringBuffer';
import { drumLoop, sine } from '../src/audio_capture/synthetic';
import { decodeWav, encodeWav16, toMono } from '../src/audio_capture/wav';
import { applyQueryOverrides, createDefaultConfig, validateConfig } from '../src/config/defaults';
import { AnalysisPipeline, FLAG_BEAT, FLAG_ONSET } from '../src/pipeline/analysisPipeline';
import { SR, config } from './helpers';

describe('AnalysisPipeline (end to end through the ring buffer)', () => {
  it('analyses a drum groove with real-time producer/consumer cadence', () => {
    const cfg = config();
    const pipeline = new AnalysisPipeline(cfg, SR);
    const ring = SpscRingBuffer.create(SR, false);
    const signal = drumLoop({ bpm: 124, beats: 24, sampleRate: SR });
    let beats = 0;
    let maxBassTransient = 0;
    for (let i = 0; i < signal.length; i += 128) {
      ring.write(signal.subarray(i, i + 128));
      if ((i / 128) % 6 === 5) {
        pipeline.consume(ring, (s) => {
          if (s.beat.beat) beats++;
          maxBassTransient = Math.max(maxBassTransient, s.bandTransients[1]);
        });
      }
    }
    pipeline.consume(ring);
    const snap = pipeline.snapshot;
    expect(Math.abs(snap.beat.bpm - 124)).toBeLessThan(1);
    expect(beats).toBeGreaterThan(15);
    expect(maxBassTransient).toBeGreaterThan(0.3);
    expect(ring.overruns).toBe(0);
    expect(snap.stats.skippedSamples).toBe(0);
    expect(snap.stats.hopsProcessed).toBe(Math.floor(signal.length / 256));
    expect(snap.flagHistory.some((f) => f & FLAG_ONSET)).toBe(true);
    expect(snap.flagHistory.some((f) => f & FLAG_BEAT)).toBe(true);
    expect(snap.waveform.some((v) => v !== 0)).toBe(true);
  });

  it('is deterministic: identical input gives identical output', () => {
    const run = () => {
      const p = new AnalysisPipeline(config(), SR);
      p.processBuffer(drumLoop({ bpm: 110, beats: 12, sampleRate: SR }));
      return [p.snapshot.beat.bpm, p.snapshot.beat.beatCount, ...p.snapshot.spectrum];
    };
    expect(run()).toEqual(run());
  });

  it('skips ahead when the consumer falls behind, bounding latency', () => {
    const cfg = config();
    const pipeline = new AnalysisPipeline(cfg, SR);
    const ring = SpscRingBuffer.create(SR, false);
    ring.write(sine(220, 0.5, SR, 0.3)); // 500 ms queued (e.g. tab was hidden)
    const hops = pipeline.consume(ring);
    expect(pipeline.snapshot.stats.skippedSamples).toBeGreaterThan(0);
    expect(hops).toBeLessThanOrEqual(cfg.analyzer.fftSize / cfg.analyzer.hopSize);
    expect(ring.available()).toBeLessThan(cfg.analyzer.hopSize);
  });

  it('applies gain and smoothing changes live', () => {
    const p = new AnalysisPipeline(config((c) => (c.smoothing.autoGain = false)), SR);
    p.processBuffer(sine(1000, 0.3, SR, 0.05));
    const before = p.analyzer.bandLevels[2];
    p.setGain(4);
    p.processBuffer(sine(1000, 0.3, SR, 0.05));
    expect(p.analyzer.bandLevels[2]).toBeGreaterThan(before);
    p.setSmoothing({ releaseMs: 500 });
    expect(p.config.smoothing.releaseMs).toBe(500);
  });

  it('keeps per-hop DSP cost far below the hop period', () => {
    const p = new AnalysisPipeline(config((c) => (c.analyzer.fftSize = 4096)), SR);
    p.processBuffer(drumLoop({ bpm: 128, beats: 16, sampleRate: SR }));
    const hopMs = (256 / SR) * 1000;
    expect(p.snapshot.stats.hopCostMs).toBeLessThan(hopMs / 2);
  });
});

describe('config', () => {
  it('validates sizes and ranges', () => {
    expect(() => validateConfig(createDefaultConfig())).not.toThrow();
    const bad = createDefaultConfig();
    bad.analyzer.hopSize = 4096;
    expect(() => validateConfig(bad)).toThrow();
  });

  it('accepts URL overrides', () => {
    const c = applyQueryOverrides(createDefaultConfig(), '?fft=4096&hop=512&window=blackman&sr=44100');
    expect(c.analyzer.fftSize).toBe(4096);
    expect(c.analyzer.hopSize).toBe(512);
    expect(c.analyzer.window).toBe('blackman');
    expect(c.sampleRate).toBe(44100);
  });
});

describe('WAV codec', () => {
  it('round-trips 16-bit PCM within quantisation error', () => {
    const x = sine(440, 0.1, SR, 0.7);
    const decoded = decodeWav(encodeWav16({ sampleRate: SR, channels: [x, x] }));
    expect(decoded.sampleRate).toBe(SR);
    expect(decoded.channels).toHaveLength(2);
    const mono = toMono(decoded);
    for (let i = 0; i < x.length; i++) expect(Math.abs(mono[i] - x[i])).toBeLessThan(1 / 16384);
  });

  it('rejects non-WAV data', () => {
    expect(() => decodeWav(new Uint8Array(64))).toThrow();
  });
});
