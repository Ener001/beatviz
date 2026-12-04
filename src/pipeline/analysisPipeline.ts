/**
 * AnalysisPipeline: the headless core shared by the browser app, the CLI and the tests.
 *
 *   ring --(hop)--> SpectralAnalyzer --(flux)--> BeatTracker
 *                         |                          |
 *                         +--> smoothing / AGC ------+--> AnalysisSnapshot (render-ready)
 *
 * The consumer drains every complete hop available in the ring on each call to
 * `consume()` (once per rendered frame in the app). If more than `maxBacklogSeconds` of
 * audio is queued (e.g. after the tab was hidden) it skips ahead so latency stays bounded.
 * All per-hop work is allocation-free.
 */
import type { SpscRingBuffer } from '../audio_capture/ringBuffer';
import { DEFAULT_BANDS } from '../config/defaults';
import type { AppConfig, BandDef, BeatState, KeyEstimate, SmoothingConfig } from '../config/types';
import { BeatTracker } from '../beat_tracker/beatTracker';
import {
  AutoGain,
  EnvelopeBank,
  PeakHoldBank,
  PulseEnvelope,
  TransientSustainSplitter,
} from '../dsp_analyzer/envelope';
import { ChromaAnalyzer } from '../dsp_analyzer/chroma';
import { SpectralAnalyzer } from '../dsp_analyzer/spectralAnalyzer';
import { VocalDetector } from '../dsp_analyzer/vocalDetector';

export const ODF_HISTORY_SECONDS = 4;
export const WAVEFORM_SAMPLES = 2048;
export const FLAG_ONSET = 1;
export const FLAG_BEAT = 2;
const KEY_UPDATE_SECONDS = 0.5;

export interface PipelineStats {
  hopsProcessed: number;
  /** Hops processed during the last consume() call. */
  lastHops: number;
  /** Wall time spent in the last consume() call, ms. */
  lastConsumeMs: number;
  /** Mean per-hop DSP cost, ms (EMA). */
  hopCostMs: number;
  /** Samples queued in the ring when the last consume() started. */
  lastBacklogSamples: number;
  /** EMA of the backlog, ms. */
  backlogMs: number;
  skippedSamples: number;
}

export interface AnalysisSnapshot {
  timeSec: number;
  sampleRate: number;
  bands: readonly BandDef[];
  /** Smoothed, auto-gained log-spaced spectrum 0..1. */
  spectrum: Float32Array;
  /** Peak-hold caps for `spectrum`. */
  spectrumPeaks: Float32Array;
  /** Smoothed mel bins 0..1. */
  mel: Float32Array;
  /** Smoothed band levels 0..1 (fast attack, user-controlled release). */
  bandLevels: Float32Array;
  /** Transient component per band 0..1 (fast-minus-slow envelope). */
  bandTransients: Float32Array;
  /** Sustain component per band 0..1 (slow envelope). */
  bandSustain: Float32Array;
  rms: number;
  /** Flash envelopes for visuals, 0..1. */
  beatPulse: number;
  onsetPulse: number;
  /** Total onsets detected (monotonic; lets renderers spot new onsets per frame). */
  onsetCount: number;
  /** [minHz, maxHz] covered by `spectrum` (log-spaced). */
  frequencyRange: readonly [number, number];
  beat: BeatState;
  /** Instantaneous chroma (12 pitch classes, C..B), strongest = 1. */
  chroma: Float32Array;
  /** Musical key from the long-term chroma profile (null until enough tonal content). */
  key: KeyEstimate | null;
  /** Vocal likelihood 0..1 (heuristic, see VocalDetector). */
  vocal: number;
  /** Debounced: a voice is present. */
  vocalActive: boolean;
  /** Display offset currently applied by auto-gain (normalised units). */
  autoGainOffset: number;
  /** Circular ODF history for the onset graph. `odfHead` is the next write index. */
  odfHistory: Float32Array;
  thresholdHistory: Float32Array;
  flagHistory: Uint8Array;
  odfHead: number;
  /** Latest raw waveform (newest samples, gain applied). */
  waveform: Float32Array;
  stats: PipelineStats;
}

/** An external vocal detector (e.g. the neural one) that overrides the heuristic once ready. */
export interface VocalSource {
  /** Receives every hop of raw input samples. */
  push(hop: Float32Array): void;
  readonly ready: boolean;
  readonly score: number;
  readonly active: boolean;
}

export class AnalysisPipeline {
  readonly config: AppConfig;
  readonly sampleRate: number;
  readonly analyzer: SpectralAnalyzer;
  readonly beats: BeatTracker;
  readonly chroma: ChromaAnalyzer;
  readonly vocal: VocalDetector;
  readonly snapshot: AnalysisSnapshot;
  readonly hopSeconds: number;
  /** When set and ready, decides `vocal` / `vocalActive` instead of the heuristic. */
  vocalSource: VocalSource | null = null;

  private readonly hopBuf: Float32Array;
  private readonly spectrumEnv: EnvelopeBank;
  private readonly melEnv: EnvelopeBank;
  private readonly bandEnv: EnvelopeBank;
  private readonly peaks: PeakHoldBank;
  private readonly splitters: TransientSustainSplitter[];
  private readonly beatPulse: PulseEnvelope;
  private readonly onsetPulse: PulseEnvelope;
  private readonly autoGain = new AutoGain();
  private readonly displayScratch: Float32Array;
  private readonly melScratch: Float32Array;
  private readonly bandScratch: Float32Array;
  private readonly now: () => number;
  private sinceKeyUpdate = 0;

  constructor(config: AppConfig, sampleRate: number, bands: readonly BandDef[] = DEFAULT_BANDS) {
    this.config = structuredClone(config);
    this.sampleRate = sampleRate;
    const a = this.config.analyzer;
    const sm = this.config.smoothing;
    this.analyzer = new SpectralAnalyzer(a, sampleRate, bands);
    this.hopSeconds = a.hopSize / sampleRate;
    const frameRate = sampleRate / a.hopSize;
    this.beats = new BeatTracker(this.config.beat, frameRate);
    this.hopBuf = new Float32Array(a.hopSize);
    this.chroma = new ChromaAnalyzer(sampleRate);
    this.vocal = new VocalDetector(this.analyzer.binHz, this.analyzer.binCount, this.hopSeconds);

    this.spectrumEnv = new EnvelopeBank(a.logBinCount, sm.attackMs, sm.releaseMs);
    this.melEnv = new EnvelopeBank(a.melBinCount, sm.attackMs, sm.releaseMs);
    this.bandEnv = new EnvelopeBank(bands.length, sm.attackMs, sm.releaseMs);
    this.peaks = new PeakHoldBank(a.logBinCount, sm.peakFallPerSec);
    this.splitters = bands.map(() => new TransientSustainSplitter(sm));
    this.beatPulse = new PulseEnvelope(sm.pulseDecayMs);
    this.onsetPulse = new PulseEnvelope(sm.pulseDecayMs * 0.6);
    this.displayScratch = new Float32Array(a.logBinCount);
    this.melScratch = new Float32Array(a.melBinCount);
    this.bandScratch = new Float32Array(bands.length);
    this.now = typeof performance !== 'undefined' ? () => performance.now() : () => Date.now();

    const historyLen = Math.round(ODF_HISTORY_SECONDS * frameRate);
    this.snapshot = {
      timeSec: 0,
      sampleRate,
      bands,
      spectrum: this.spectrumEnv.values,
      spectrumPeaks: this.peaks.values,
      mel: this.melEnv.values,
      bandLevels: this.bandEnv.values,
      bandTransients: new Float32Array(bands.length),
      bandSustain: new Float32Array(bands.length),
      rms: 0,
      beatPulse: 0,
      onsetPulse: 0,
      onsetCount: 0,
      frequencyRange: [a.minFreq, Math.min(a.maxFreq, sampleRate / 2)],
      beat: this.beats.state,
      chroma: this.chroma.chroma,
      key: null,
      vocal: 0,
      vocalActive: false,
      autoGainOffset: 0,
      odfHistory: new Float32Array(historyLen),
      thresholdHistory: new Float32Array(historyLen),
      flagHistory: new Uint8Array(historyLen),
      odfHead: 0,
      waveform: new Float32Array(WAVEFORM_SAMPLES),
      stats: {
        hopsProcessed: 0,
        lastHops: 0,
        lastConsumeMs: 0,
        hopCostMs: 0,
        lastBacklogSamples: 0,
        backlogMs: 0,
        skippedSamples: 0,
      },
    };
  }

  /** Live-tunable parameters (no reallocation). */
  setGain(gain: number): void {
    this.config.analyzer.gain = gain;
    this.analyzer.setGain(gain);
  }

  setSmoothing(patch: Partial<SmoothingConfig>): void {
    const sm = Object.assign(this.config.smoothing, patch);
    for (const env of [this.spectrumEnv, this.melEnv, this.bandEnv]) {
      env.attackMs = sm.attackMs;
      env.releaseMs = sm.releaseMs;
    }
    this.peaks.fallPerSec = sm.peakFallPerSec;
    for (const s of this.splitters) s.configure(sm);
    this.beatPulse.decayMs = sm.pulseDecayMs;
    this.onsetPulse.decayMs = sm.pulseDecayMs * 0.6;
  }

  setOnsetSensitivity(thresholdMultiplier: number): void {
    this.config.beat.thresholdMultiplier = thresholdMultiplier;
    this.beats.configure(this.config.beat);
  }

  /** Process exactly one hop of new samples. */
  processHop(hop: Float32Array): void {
    const t0 = this.now();
    const an = this.analyzer;
    an.pushHop(hop);
    const dt = hop.length / this.sampleRate;
    const snap = this.snapshot;
    const beat = this.beats.process(an.flux, an.timeSec);
    this.chroma.push(hop, this.config.analyzer.gain);
    this.vocal.process(an.magnitudes);
    const ext = this.vocalSource;
    ext?.push(hop);
    if (ext?.ready) {
      snap.vocal = ext.score;
      snap.vocalActive = ext.active;
    } else {
      snap.vocal = this.vocal.score;
      snap.vocalActive = this.vocal.active;
    }
    this.sinceKeyUpdate += dt;
    if (this.sinceKeyUpdate >= KEY_UPDATE_SECONDS) {
      this.sinceKeyUpdate = 0;
      this.snapshot.key = this.chroma.key();
    }

    // Display values: auto-gain offset applied in the normalised dB domain.
    const sm = this.config.smoothing;
    let loud = 0;
    for (let b = 0; b < an.bandLevels.length; b++) loud = Math.max(loud, an.bandLevels[b]);
    const off = sm.autoGain ? this.autoGain.process(loud, dt) : 0;
    snap.autoGainOffset = off;
    const spectrumOffset = off * ((this.config.analyzer.bandMaxDb - this.config.analyzer.bandMinDb) /
      (this.config.analyzer.maxDb - this.config.analyzer.minDb));
    boost(an.logBins, spectrumOffset, this.displayScratch);
    boost(an.melBins, spectrumOffset, this.melScratch);
    boost(an.bandLevels, off, this.bandScratch);

    this.spectrumEnv.process(this.displayScratch, dt);
    this.peaks.process(this.spectrumEnv.values, dt);
    this.melEnv.process(this.melScratch, dt);
    this.bandEnv.process(this.bandScratch, dt);
    for (let b = 0; b < this.splitters.length; b++) {
      const sp = this.splitters[b];
      sp.process(this.bandScratch[b], dt);
      snap.bandTransients[b] = sp.transient;
      snap.bandSustain[b] = sp.sustain;
    }

    if (beat.beat) this.beatPulse.trigger(1);
    if (beat.onset) snap.onsetCount++;
    if (beat.onset) this.onsetPulse.trigger(Math.min(1, 0.4 + beat.onsetStrength / Math.max(1e-6, beat.threshold * 3)));
    snap.beatPulse = this.beatPulse.process(dt);
    snap.onsetPulse = this.onsetPulse.process(dt);

    const h = snap.odfHead;
    snap.odfHistory[h] = an.flux;
    snap.thresholdHistory[h] = beat.threshold;
    snap.flagHistory[h] = (beat.onset ? FLAG_ONSET : 0) | (beat.beat ? FLAG_BEAT : 0);
    snap.odfHead = (h + 1) % snap.odfHistory.length;

    snap.timeSec = an.timeSec;
    snap.rms = an.rms;
    const st = snap.stats;
    st.hopsProcessed++;
    const cost = this.now() - t0;
    st.hopCostMs = st.hopsProcessed === 1 ? cost : st.hopCostMs + 0.02 * (cost - st.hopCostMs);
  }

  /** Process a whole buffer offline (tests / CLI). Trailing partial hop is ignored. */
  processBuffer(samples: Float32Array, onHop?: (snap: AnalysisSnapshot) => void): void {
    const hop = this.config.analyzer.hopSize;
    for (let i = 0; i + hop <= samples.length; i += hop) {
      this.processHop(samples.subarray(i, i + hop));
      onHop?.(this.snapshot);
    }
  }

  /**
   * Drain all complete hops from the ring (render-thread entry point). Also refreshes the
   * waveform view from the newest samples. Returns the number of hops processed.
   *
   * `maxBacklogSeconds` bounds latency: older queued audio is skipped. The background
   * drain (used while rendering is throttled) passes Infinity so the beat tracker keeps a
   * continuous onset history instead.
   */
  consume(
    ring: SpscRingBuffer,
    onHop?: (snap: AnalysisSnapshot) => void,
    maxBacklogSeconds = this.config.ring.maxBacklogSeconds,
  ): number {
    const t0 = this.now();
    const hop = this.config.analyzer.hopSize;
    const st = this.snapshot.stats;
    const backlog = ring.available();
    st.lastBacklogSamples = backlog;
    st.backlogMs += 0.1 * ((backlog / this.sampleRate) * 1000 - st.backlogMs);

    const maxBacklog = Math.max(hop * 2, Math.round(maxBacklogSeconds * this.sampleRate));
    if (backlog > maxBacklog) {
      // Too far behind real time: keep only the newest analysis window's worth of hops.
      const keep = Math.ceil(this.config.analyzer.fftSize / hop) * hop;
      st.skippedSamples += ring.skip(backlog - keep);
    }

    let hops = 0;
    while (ring.read(this.hopBuf, hop) === hop) {
      this.processHop(this.hopBuf);
      onHop?.(this.snapshot);
      hops++;
    }

    const wf = this.snapshot.waveform;
    if (ring.peekLatest(wf, wf.length)) {
      const g = this.config.analyzer.gain;
      if (g !== 1) for (let i = 0; i < wf.length; i++) wf[i] *= g;
    }
    st.lastHops = hops;
    st.lastConsumeMs = this.now() - t0;
    return hops;
  }
}

function boost(src: Float32Array, offset: number, out: Float32Array): void {
  for (let i = 0; i < src.length; i++) {
    const v = src[i] > 0 ? src[i] + offset : 0; // keep silence silent
    out[i] = v > 1 ? 1 : v;
  }
}
