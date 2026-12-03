import { createDefaultConfig } from '../src/config/defaults';
import type { AppConfig } from '../src/config/types';
import { SpectralAnalyzer } from '../src/dsp_analyzer/spectralAnalyzer';

export const SR = 48000;

export function config(mutate?: (c: AppConfig) => void): AppConfig {
  const c = createDefaultConfig();
  mutate?.(c);
  return c;
}

/** Run a signal through the analyzer hop by hop, calling `fn` after each hop. */
export function eachHop(
  signal: Float32Array,
  cfg: AppConfig,
  fn: (an: SpectralAnalyzer, hopIndex: number) => void,
  sampleRate = SR,
): SpectralAnalyzer {
  const an = new SpectralAnalyzer(cfg.analyzer, sampleRate);
  const hop = cfg.analyzer.hopSize;
  for (let i = 0, h = 0; i + hop <= signal.length; i += hop, h++) {
    an.pushHop(signal.subarray(i, i + hop));
    fn(an, h);
  }
  return an;
}

export function argmax(a: ArrayLike<number>): number {
  let best = 0;
  for (let i = 1; i < a.length; i++) if (a[i] > a[best]) best = i;
  return best;
}
