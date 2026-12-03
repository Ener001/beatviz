import { describe, expect, it } from 'vitest';
import { FFT, MagnitudeSpectrum } from '../src/dsp_analyzer/fft';
import { coherentGain, equivalentNoiseBandwidth, makeWindow } from '../src/dsp_analyzer/window';
import { mulberry32, sine } from '../src/audio_capture/synthetic';

function naiveDft(x: Float64Array): { re: Float64Array; im: Float64Array } {
  const n = x.length;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    for (let t = 0; t < n; t++) {
      const a = (-2 * Math.PI * k * t) / n;
      re[k] += x[t] * Math.cos(a);
      im[k] += x[t] * Math.sin(a);
    }
  }
  return { re, im };
}

describe('FFT', () => {
  it('matches a naive DFT on random input', () => {
    const rnd = mulberry32(11);
    for (const n of [2, 8, 64, 256]) {
      const x = Float64Array.from({ length: n }, () => rnd() * 2 - 1);
      const ref = naiveDft(x);
      const re = x.slice();
      const im = new Float64Array(n);
      new FFT(n).forward(re, im);
      for (let k = 0; k < n; k++) {
        expect(re[k]).toBeCloseTo(ref.re[k], 9);
        expect(im[k]).toBeCloseTo(ref.im[k], 9);
      }
    }
  });

  it('satisfies Parseval', () => {
    const n = 1024;
    const rnd = mulberry32(5);
    const re = Float64Array.from({ length: n }, () => rnd() - 0.5);
    const timeEnergy = re.reduce((s, v) => s + v * v, 0);
    const im = new Float64Array(n);
    new FFT(n).forward(re, im);
    let freqEnergy = 0;
    for (let k = 0; k < n; k++) freqEnergy += re[k] * re[k] + im[k] * im[k];
    expect(freqEnergy / n).toBeCloseTo(timeEnergy, 8);
  });

  it('rejects non power-of-two sizes', () => {
    expect(() => new FFT(1000)).toThrow();
  });
});

describe('windows', () => {
  it('have the textbook coherent gain and ENBW', () => {
    const hann = makeWindow('hann', 4096);
    const blackman = makeWindow('blackman', 4096);
    expect(coherentGain(hann)).toBeCloseTo(0.5, 6);
    expect(coherentGain(blackman)).toBeCloseTo(0.42, 6);
    expect(equivalentNoiseBandwidth(hann)).toBeCloseTo(1.5, 3);
    expect(equivalentNoiseBandwidth(blackman)).toBeCloseTo(1.727, 2);
    expect(coherentGain(makeWindow('rect', 64))).toBe(1);
  });

  it('are periodic: zero at n=0 and symmetric about N/2', () => {
    const w = makeWindow('hann', 16);
    expect(w[0]).toBeCloseTo(0, 7);
    expect(w[8]).toBeCloseTo(1, 7);
    for (let i = 1; i < 8; i++) expect(w[i]).toBeCloseTo(w[16 - i], 6);
  });
});

describe('MagnitudeSpectrum', () => {
  it.each(['hann', 'blackman', 'rect'] as const)('reads a bin-centred sine at its true amplitude (%s)', (type) => {
    const n = 2048;
    const sr = 48000;
    const bin = 100;
    const freq = (bin * sr) / n;
    const x = sine(freq, n / sr, sr, 0.5);
    const spec = new MagnitudeSpectrum(n, makeWindow(type, n));
    const out = new Float32Array(spec.binCount);
    spec.compute(x, out);
    let argmax = 0;
    for (let k = 1; k < out.length; k++) if (out[k] > out[argmax]) argmax = k;
    expect(argmax).toBe(bin);
    expect(out[bin]).toBeCloseTo(0.5, 3);
  });

  it('applies gain linearly', () => {
    const n = 1024;
    const x = sine(1000, n / 48000, 48000, 0.25);
    const spec = new MagnitudeSpectrum(n, makeWindow('hann', n));
    const a = new Float32Array(spec.binCount);
    const b = new Float32Array(spec.binCount);
    spec.compute(x, a, 1);
    spec.compute(x, b, 4);
    for (let k = 0; k < a.length; k++) expect(b[k]).toBeCloseTo(4 * a[k], 5);
  });
});
