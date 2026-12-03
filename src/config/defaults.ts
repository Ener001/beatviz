import type { AppConfig, BandDef, FftSize, WindowType } from './types';

export const FFT_SIZES: readonly FftSize[] = [512, 1024, 2048, 4096, 8192];
export const WINDOW_TYPES: readonly WindowType[] = ['hann', 'blackman', 'rect'];

/** Perceptual bands. Edges follow common mixing-engineer conventions. */
export const DEFAULT_BANDS: readonly BandDef[] = [
  { name: 'subBass', label: 'Sub', lowHz: 20, highHz: 60 },
  { name: 'bass', label: 'Bass', lowHz: 60, highHz: 250 },
  { name: 'lowMid', label: 'Low-Mid', lowHz: 250, highHz: 2000 },
  { name: 'highMid', label: 'High-Mid', lowHz: 2000, highHz: 6000 },
  { name: 'treble', label: 'Treble', lowHz: 6000, highHz: 20000 },
];

export function createDefaultConfig(): AppConfig {
  return {
    sampleRate: null,
    analyzer: {
      fftSize: 2048,
      hopSize: 256,
      window: 'hann',
      onsetFrameSize: 1024,
      logBinCount: 96,
      melBinCount: 64,
      minFreq: 25,
      maxFreq: 18000,
      minDb: -90,
      maxDb: -10,
      bandMinDb: -72,
      bandMaxDb: 0,
      gain: 1,
    },
    smoothing: {
      attackMs: 4,
      releaseMs: 140,
      transientReleaseMs: 60,
      sustainAttackMs: 150,
      sustainReleaseMs: 450,
      pulseDecayMs: 180,
      peakFallPerSec: 0.45,
      autoGain: true,
    },
    beat: {
      thresholdWindowSec: 1.0,
      thresholdMultiplier: 1.5,
      minRelativeRise: 0.4,
      thresholdOffset: 0.01,
      minOnsetIntervalSec: 0.1,
      minBpm: 70,
      maxBpm: 180,
      preferredBpm: 120,
      tempoPriorOctaves: 1.0,
      tempoWindowSec: 6,
      tempoUpdateIntervalSec: 0.25,
      lockConfidence: 0.25,
      phaseCorrection: 0.35,
      gridTolerance: 0.2,
    },
    ring: {
      capacitySeconds: 1.0,
      maxBacklogSeconds: 0.1,
    },
  };
}

/** Throws on configurations the DSP cannot run with; returns the config for chaining. */
export function validateConfig(cfg: AppConfig): AppConfig {
  const a = cfg.analyzer;
  if (!FFT_SIZES.includes(a.fftSize)) throw new Error(`fftSize must be one of ${FFT_SIZES.join(', ')}`);
  if (!FFT_SIZES.includes(a.onsetFrameSize)) throw new Error('onsetFrameSize must be a supported FFT size');
  if (!Number.isInteger(a.hopSize) || a.hopSize < 32) throw new Error('hopSize must be an integer >= 32');
  if (a.hopSize > Math.min(a.fftSize, a.onsetFrameSize)) {
    throw new Error('hopSize must not exceed fftSize or onsetFrameSize');
  }
  if (a.minFreq <= 0 || a.maxFreq <= a.minFreq) throw new Error('invalid frequency range');
  if (a.maxDb <= a.minDb || a.bandMaxDb <= a.bandMinDb) throw new Error('invalid dB range');
  const b = cfg.beat;
  if (b.minBpm <= 0 || b.maxBpm <= b.minBpm) throw new Error('invalid BPM range');
  return cfg;
}

/** Overrides from URL query (?fft=4096&hop=512&window=blackman&sr=44100). */
export function applyQueryOverrides(cfg: AppConfig, search: string): AppConfig {
  const q = new URLSearchParams(search);
  const fft = Number(q.get('fft'));
  if (FFT_SIZES.includes(fft as FftSize)) cfg.analyzer.fftSize = fft as FftSize;
  const hop = Number(q.get('hop'));
  if (Number.isInteger(hop) && hop >= 32) cfg.analyzer.hopSize = hop;
  const win = q.get('window');
  if (win && WINDOW_TYPES.includes(win as WindowType)) cfg.analyzer.window = win as WindowType;
  const sr = Number(q.get('sr'));
  if (sr >= 8000 && sr <= 192000) cfg.sampleRate = sr;
  return cfg;
}
