import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Downsampler, HEAD_FLOATS, VoiceHead, VoiceSmoother } from '../src/dsp_analyzer/mlVocalDetector';
import { AnalysisPipeline, type VocalSource } from '../src/pipeline/analysisPipeline';
import { createDefaultConfig } from '../src/config/defaults';

describe('VoiceSmoother', () => {
  it('stays off on instrumental-like probabilities (0.3-0.65)', () => {
    const s = new VoiceSmoother();
    for (let i = 0; i < 200; i++) s.push(0.3 + 0.35 * ((i * 0.618) % 1));
    expect(s.active).toBe(false);
  });

  it('turns on within a few frames of voice and off again with hysteresis', () => {
    const s = new VoiceSmoother();
    for (let i = 0; i < 10; i++) s.push(0.4);
    let on = -1;
    for (let i = 0; i < 10 && on < 0; i++) {
      s.push(0.95);
      if (s.active) on = i;
    }
    expect(on).toBeGreaterThanOrEqual(0);
    expect(on).toBeLessThanOrEqual(3); // <= ~2 s at one frame per 0.48 s
    // A single dip does not switch it off.
    s.push(0.55);
    expect(s.active).toBe(true);
    for (let i = 0; i < 10; i++) s.push(0.3);
    expect(s.active).toBe(false);
  });
});

describe('Downsampler', () => {
  it('produces 16 kHz from 48 kHz and 44.1 kHz with the right count and level', () => {
    for (const rate of [48000, 44100]) {
      const d = new Downsampler(rate);
      const out: number[] = [];
      const x = new Float32Array(256).fill(0.5);
      const blocks = 200;
      for (let i = 0; i < blocks; i++) d.push(x, (v) => out.push(v));
      expect(Math.abs(out.length - (16000 * blocks * 256) / rate)).toBeLessThanOrEqual(1);
      expect(Math.min(...out)).toBeCloseTo(0.5);
      expect(Math.max(...out)).toBeCloseTo(0.5);
    }
  });

  it('attenuates content near the input Nyquist', () => {
    const d = new Downsampler(48000);
    const out: number[] = [];
    const x = Float32Array.from({ length: 4800 }, (_, i) => (i % 2 ? 1 : -1));
    d.push(x, (v) => out.push(v));
    expect(Math.max(...out.map(Math.abs))).toBeLessThan(0.34);
  });
});

describe('VoiceHead', () => {
  it('loads the shipped weights and returns a probability', () => {
    const buf = readFileSync(new URL('../public/models/voice-instrumental/head.bin', import.meta.url));
    const w = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
    expect(w.length).toBe(HEAD_FLOATS);
    const head = new VoiceHead(w);
    for (const fill of [0, 0.1, 0.5]) {
      const p = head.voice(new Float32Array(1024).fill(fill));
      expect(p).toBeGreaterThanOrEqual(0);
      expect(p).toBeLessThanOrEqual(1);
    }
  });

  it('rejects weights of the wrong size', () => {
    expect(() => new VoiceHead(new Float32Array(10))).toThrow();
  });
});

describe('AnalysisPipeline vocal source', () => {
  it('uses the external detector once it is ready, the heuristic before', () => {
    const cfg = createDefaultConfig();
    const p = new AnalysisPipeline(cfg, 48000);
    let pushed = 0;
    const src: VocalSource & { ready: boolean } = {
      ready: false,
      score: 0.9,
      active: true,
      push: () => void pushed++,
    };
    p.vocalSource = src;
    const hop = new Float32Array(cfg.analyzer.hopSize);
    p.processHop(hop);
    expect(pushed).toBe(1);
    expect(p.snapshot.vocalActive).toBe(false);
    src.ready = true;
    p.processHop(hop);
    expect(p.snapshot.vocalActive).toBe(true);
    expect(p.snapshot.vocal).toBe(0.9);
  });
});
