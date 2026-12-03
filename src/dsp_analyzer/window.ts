import type { WindowType } from '../config/types';

/**
 * Periodic ("DFT-even") analysis windows: w[n] for n in [0, N), defined over a period of N.
 * Periodic windows are the correct choice for spectral analysis with overlap.
 */
export function makeWindow(type: WindowType, size: number): Float32Array {
  const w = new Float32Array(size);
  const a = (2 * Math.PI) / size;
  for (let i = 0; i < size; i++) {
    switch (type) {
      case 'hann':
        w[i] = 0.5 - 0.5 * Math.cos(a * i);
        break;
      case 'blackman':
        w[i] = 0.42 - 0.5 * Math.cos(a * i) + 0.08 * Math.cos(2 * a * i);
        break;
      case 'rect':
        w[i] = 1;
        break;
    }
  }
  return w;
}

/** Mean of the window: the factor by which a centred sinusoid's peak is attenuated. */
export function coherentGain(w: Float32Array): number {
  let s = 0;
  for (let i = 0; i < w.length; i++) s += w[i];
  return s / w.length;
}

/** Equivalent noise bandwidth in bins: N * sum(w^2) / sum(w)^2. */
export function equivalentNoiseBandwidth(w: Float32Array): number {
  let s = 0;
  let s2 = 0;
  for (let i = 0; i < w.length; i++) {
    s += w[i];
    s2 += w[i] * w[i];
  }
  return (w.length * s2) / (s * s);
}
