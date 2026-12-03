/**
 * Frame-level spectral analysis. Feed it hops of new samples; it maintains a sliding
 * window of `fftSize` samples and, per hop, produces:
 *   - linear amplitude spectrum + normalised (dB-mapped 0..1) spectrum
 *   - log-spaced and mel-spaced display bins (normalised)
 *   - named band amplitudes (linear) and levels (normalised)
 *   - RMS / peak of the newest hop
 *   - onset detection function (spectral flux) from a short frame
 * All outputs are preallocated and overwritten in place (zero steady-state allocation).
 */
import { DEFAULT_BANDS } from '../config/defaults';
import type { AnalyzerConfig, BandDef, WindowType } from '../config/types';
import {
  LogBinMapper,
  MelFilterbank,
  amplitudeToDb,
  bandBinRanges,
  computeBandAmplitudes,
  normalizeDb,
  type BinRange,
} from './bands';
import { MagnitudeSpectrum } from './fft';
import { OnsetFeature } from './onsetFeature';
import { equivalentNoiseBandwidth, makeWindow } from './window';

export class SpectralAnalyzer {
  readonly config: AnalyzerConfig;
  readonly sampleRate: number;
  readonly bands: readonly BandDef[];
  readonly binCount: number;
  readonly binHz: number;
  readonly logMapper: LogBinMapper;
  readonly melBank: MelFilterbank;

  /** Linear amplitude per FFT bin. */
  readonly magnitudes: Float32Array;
  /** dB-mapped 0..1 per FFT bin. */
  readonly spectrum: Float32Array;
  /** dB-mapped 0..1 log-spaced bins. */
  readonly logBins: Float32Array;
  /** dB-mapped 0..1 mel bins. */
  readonly melBins: Float32Array;
  /** Linear band amplitudes (sinusoid-equivalent). */
  readonly bandAmplitudes: Float32Array;
  /** dB-mapped 0..1 band levels. */
  readonly bandLevels: Float32Array;
  rms = 0;
  peak = 0;
  /** Onset detection function value (spectral flux) for the latest frame. */
  flux = 0;
  lowFlux = 0;
  /** Number of samples consumed so far (stream clock). */
  samplesProcessed = 0;

  private readonly frame: Float32Array;
  private readonly spectrumCalc: MagnitudeSpectrum;
  private readonly onset: OnsetFeature;
  private readonly bandRanges: BinRange[];
  private readonly logScratch: Float32Array;
  private readonly melScratch: Float32Array;
  private enbw: number;

  constructor(config: AnalyzerConfig, sampleRate: number, bands: readonly BandDef[] = DEFAULT_BANDS) {
    this.config = { ...config };
    this.sampleRate = sampleRate;
    this.bands = bands;
    const n = config.fftSize;
    this.binCount = n / 2 + 1;
    this.binHz = sampleRate / n;
    const win = makeWindow(config.window, n);
    this.enbw = equivalentNoiseBandwidth(win);
    this.spectrumCalc = new MagnitudeSpectrum(n, win);
    this.onset = new OnsetFeature({ size: Math.min(config.onsetFrameSize, n), sampleRate });
    this.frame = new Float32Array(n);
    this.magnitudes = new Float32Array(this.binCount);
    this.spectrum = new Float32Array(this.binCount);
    this.logMapper = new LogBinMapper(config.logBinCount, config.minFreq, config.maxFreq, sampleRate, n);
    this.melBank = new MelFilterbank(config.melBinCount, config.minFreq, config.maxFreq, sampleRate, n);
    this.logBins = new Float32Array(config.logBinCount);
    this.melBins = new Float32Array(config.melBinCount);
    this.logScratch = new Float32Array(config.logBinCount);
    this.melScratch = new Float32Array(config.melBinCount);
    this.bandRanges = bandBinRanges(bands, sampleRate, n);
    this.bandAmplitudes = new Float32Array(bands.length);
    this.bandLevels = new Float32Array(bands.length);
  }

  get hopSize(): number {
    return this.config.hopSize;
  }

  /** Stream time (seconds) of the newest sample analysed. */
  get timeSec(): number {
    return this.samplesProcessed / this.sampleRate;
  }

  setGain(gain: number): void {
    this.config.gain = gain;
  }

  setWindow(type: WindowType): void {
    const win = makeWindow(type, this.config.fftSize);
    this.config.window = type;
    this.enbw = equivalentNoiseBandwidth(win);
    this.spectrumCalc.setWindow(win);
  }

  /** Slide the window by `hop.length` new samples and analyse. */
  pushHop(hop: Float32Array): void {
    const n = this.frame.length;
    const h = hop.length;
    if (h >= n) {
      this.frame.set(hop.subarray(h - n));
    } else {
      this.frame.copyWithin(0, h);
      this.frame.set(hop, n - h);
    }
    this.samplesProcessed += h;

    let sq = 0;
    let pk = 0;
    const g = this.config.gain;
    for (let i = 0; i < h; i++) {
      const v = hop[i] * g;
      sq += v * v;
      const a = v < 0 ? -v : v;
      if (a > pk) pk = a;
    }
    this.rms = Math.sqrt(sq / Math.max(1, h));
    this.peak = pk;

    this.analyzeFrame();
  }

  /** Current analysis window contents (oldest -> newest). Read-only view. */
  get window(): Float32Array {
    return this.frame;
  }

  private analyzeFrame(): void {
    const c = this.config;
    const g = c.gain;
    this.spectrumCalc.compute(this.frame, this.magnitudes, g);
    const mags = this.magnitudes;
    for (let k = 0; k < this.binCount; k++) {
      this.spectrum[k] = normalizeDb(amplitudeToDb(mags[k]), c.minDb, c.maxDb);
    }

    this.logMapper.map(mags, this.logScratch);
    for (let i = 0; i < this.logBins.length; i++) {
      this.logBins[i] = normalizeDb(amplitudeToDb(this.logScratch[i]), c.minDb, c.maxDb);
    }

    this.melBank.apply(mags, this.enbw, this.melScratch);
    for (let i = 0; i < this.melBins.length; i++) {
      this.melBins[i] = normalizeDb(amplitudeToDb(this.melScratch[i]), c.minDb, c.maxDb);
    }

    computeBandAmplitudes(mags, this.bandRanges, this.enbw, this.bandAmplitudes);
    for (let b = 0; b < this.bandLevels.length; b++) {
      this.bandLevels[b] = normalizeDb(amplitudeToDb(this.bandAmplitudes[b]), c.bandMinDb, c.bandMaxDb);
    }

    this.flux = this.onset.process(this.frame, g);
    this.lowFlux = this.onset.lowFlux;
  }
}
