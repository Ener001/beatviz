import { describe, expect, it } from 'vitest';
import { DEFAULT_BANDS } from '../src/config/defaults';
import { sine, sineSweep, sweepFrequencyAt } from '../src/audio_capture/synthetic';
import {
  LogBinMapper,
  MelFilterbank,
  amplitudeToDb,
  bandBinRanges,
  hzToMel,
  melToHz,
  normalizeDb,
} from '../src/dsp_analyzer/bands';
import { SR, argmax, config, eachHop } from './helpers';

const bandIndex = (name: string) => DEFAULT_BANDS.findIndex((b) => b.name === name);

describe('band mapping', () => {
  it('assigns every band at least one bin, without overlap once resolution allows', () => {
    for (const n of [512, 1024, 2048, 4096, 8192]) {
      const ranges = bandBinRanges(DEFAULT_BANDS, SR, n);
      for (const r of ranges) expect(r.end).toBeGreaterThan(r.start);
      // At 512 points (94 Hz bins) the 20-60 Hz sub band cannot be resolved; it falls back
      // to the nearest bin, which it then shares with the bass band.
      if (n < 1024) continue;
      for (let i = 1; i < ranges.length; i++) expect(ranges[i].start).toBeGreaterThanOrEqual(ranges[i - 1].end);
    }
  });

  it.each([
    [40, 'subBass'],
    [120, 'bass'],
    [800, 'lowMid'],
    [3500, 'highMid'],
    [10000, 'treble'],
  ])('a %d Hz sine lands in %s with its true amplitude (+-1 dB)', (freq, name) => {
    const cfg = config((c) => {
      c.analyzer.fftSize = 8192;
      c.analyzer.hopSize = 1024;
    });
    const an = eachHop(sine(freq, 0.5, SR, 0.5), cfg, () => {});
    const idx = bandIndex(name);
    expect(argmax(an.bandAmplitudes)).toBe(idx);
    expect(amplitudeToDb(an.bandAmplitudes[idx])).toBeCloseTo(amplitudeToDb(0.5), 0);
    expect(Math.abs(amplitudeToDb(an.bandAmplitudes[idx]) - amplitudeToDb(0.5))).toBeLessThan(1);
  });

  it('picks the right dominant band at the default 2048-point resolution', () => {
    const cfg = config();
    for (const [freq, name] of [[45, 'subBass'], [150, 'bass'], [1000, 'lowMid'], [4000, 'highMid'], [12000, 'treble']] as const) {
      const an = eachHop(sine(freq, 0.3, SR, 0.5), cfg, () => {});
      expect(argmax(an.bandAmplitudes)).toBe(bandIndex(name));
    }
  });

  it('tracks a sine sweep monotonically through bands and log bins', () => {
    const cfg = config();
    const seconds = 6;
    const sweep = sineSweep(30, 16000, seconds, SR, 0.5);
    const mapper = new LogBinMapper(cfg.analyzer.logBinCount, cfg.analyzer.minFreq, cfg.analyzer.maxFreq, SR, cfg.analyzer.fftSize);
    let lastBand = 0;
    let lastLog = 0;
    let checked = 0;
    eachHop(sweep, cfg, (an, h) => {
      if (an.samplesProcessed < cfg.analyzer.fftSize) return; // window not yet full
      const band = argmax(an.bandAmplitudes);
      const log = argmax(an.logBins);
      expect(band).toBeGreaterThanOrEqual(lastBand);
      expect(log).toBeGreaterThanOrEqual(lastLog - 1); // allow one-bin jitter at edges
      lastBand = band;
      lastLog = Math.max(lastLog, log);
      // Peak display bin brackets the instantaneous frequency at the window centre.
      if (h % 20 === 0) {
        const tCentre = (an.samplesProcessed - cfg.analyzer.fftSize / 2) / SR;
        const f = sweepFrequencyAt(30, 16000, seconds, tCentre);
        if (f > 200) {
          const lo = mapper.edgesHz[Math.max(0, log - 2)];
          const hi = mapper.edgesHz[Math.min(mapper.count, log + 3)];
          expect(f).toBeGreaterThan(lo);
          expect(f).toBeLessThan(hi);
          checked++;
        }
      }
    });
    expect(lastBand).toBe(DEFAULT_BANDS.length - 1);
    expect(checked).toBeGreaterThan(10);
  });
});

describe('log and mel mappings', () => {
  it('log edges are geometric between min and max frequency', () => {
    const m = new LogBinMapper(10, 20, 20000, SR, 2048);
    expect(m.edgesHz[0]).toBeCloseTo(20, 6);
    expect(m.edgesHz[10]).toBeCloseTo(20000, 3);
    const ratio = m.edgesHz[1] / m.edgesHz[0];
    for (let i = 1; i < 10; i++) expect(m.edgesHz[i + 1] / m.edgesHz[i]).toBeCloseTo(ratio, 6);
  });

  it('log bins interpolate where they are narrower than FFT bins (no empty low bars)', () => {
    const m = new LogBinMapper(96, 25, 18000, SR, 1024);
    const mags = new Float32Array(513).fill(0.1);
    const out = new Float32Array(96);
    m.map(mags, out);
    for (const v of out) expect(v).toBeCloseTo(0.1, 6);
  });

  it('mel scale round-trips and a sine at a filter centre peaks that filter', () => {
    expect(melToHz(hzToMel(1234))).toBeCloseTo(1234, 6);
    const cfg = config((c) => (c.analyzer.fftSize = 4096));
    const bank = new MelFilterbank(cfg.analyzer.melBinCount, cfg.analyzer.minFreq, cfg.analyzer.maxFreq, SR, 4096);
    for (const m of [10, 30, 50]) {
      const an = eachHop(sine(bank.centersHz[m], 0.3, SR, 0.5), cfg, () => {});
      expect(Math.abs(argmax(an.melBins) - m)).toBeLessThanOrEqual(1);
    }
  });

  it('normalizeDb clamps to 0..1', () => {
    expect(normalizeDb(-100, -90, -10)).toBe(0);
    expect(normalizeDb(-50, -90, -10)).toBeCloseTo(0.5, 9);
    expect(normalizeDb(0, -90, -10)).toBe(1);
  });
});
