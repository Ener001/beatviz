/**
 * Shared configuration and data contracts between modules.
 *
 * Dependency direction (no cycles):
 *   config  <-  audio_capture
 *   config  <-  dsp_analyzer  <-  beat_tracker  <-  pipeline  <-  visualizer  <-  main
 */

export type WindowType = 'hann' | 'blackman' | 'rect';
export type FftSize = 512 | 1024 | 2048 | 4096 | 8192;
export type SourceKind = 'mic' | 'system' | 'file' | 'synthetic' | 'youtube';
export type VisualModeId = 'spectrum' | 'radial' | 'pulse' | 'spectrogram' | 'particles' | 'rings';

/** Ring Breaker behaviour: into a gap on every beat, or Drop: muffled music and no breaks until someone sings. */
export type RingStyle = 'beat' | 'vocal';

export const BAND_NAMES = ['subBass', 'bass', 'lowMid', 'highMid', 'treble'] as const;
export type BandName = (typeof BAND_NAMES)[number];

export interface BandDef {
  name: BandName;
  label: string;
  lowHz: number;
  highHz: number;
}

export interface AnalyzerConfig {
  /** FFT frame length for the display spectrum and band energies. */
  fftSize: FftSize;
  /** Samples advanced between analysis frames (also the onset-detection frame period). */
  hopSize: number;
  window: WindowType;
  /**
   * Frame length for the onset-detection function. Kept short (independent of fftSize)
   * so detection latency stays bounded even with large display FFTs.
   */
  onsetFrameSize: FftSize;
  /** Number of logarithmically spaced display bins. */
  logBinCount: number;
  /** Number of mel filters. */
  melBinCount: number;
  minFreq: number;
  maxFreq: number;
  /** dB range mapped to 0..1 for per-bin spectrum display. */
  minDb: number;
  maxDb: number;
  /** dB range mapped to 0..1 for band energies. */
  bandMinDb: number;
  bandMaxDb: number;
  /** Linear input gain applied before analysis ("sensitivity"). */
  gain: number;
}

export interface SmoothingConfig {
  /** Attack for display levels (bars, bands). Small = punchy. */
  attackMs: number;
  /** Release for display levels. This is the user-facing "smoothing" control. */
  releaseMs: number;
  /** Fast envelope (transient detector) release. */
  transientReleaseMs: number;
  /** Slow envelope (sustain) attack and release. */
  sustainAttackMs: number;
  sustainReleaseMs: number;
  /** Decay of beat/onset flash envelopes. */
  pulseDecayMs: number;
  /** Peak-cap fall rate in normalized units per second. */
  peakFallPerSec: number;
  /** Automatic level normalization of display values. */
  autoGain: boolean;
}

export interface BeatConfig {
  /** Length of history used for the adaptive onset threshold. */
  thresholdWindowSec: number;
  /** k in: threshold = mean + k * std. Lower = more sensitive. */
  thresholdMultiplier: number;
  /** Onset must also exceed mean * (1 + minRelativeRise). Suppresses noise-floor chatter. */
  minRelativeRise: number;
  /** Absolute floor added to the threshold. */
  thresholdOffset: number;
  /** Refractory period between onsets. */
  minOnsetIntervalSec: number;
  minBpm: number;
  maxBpm: number;
  /** Centre of the log-Gaussian tempo prior (resolves octave ambiguity). */
  preferredBpm: number;
  /** Width of the tempo prior in octaves. */
  tempoPriorOctaves: number;
  /** Onset-function history used for autocorrelation. */
  tempoWindowSec: number;
  tempoUpdateIntervalSec: number;
  /** Below this tempo confidence, beats simply follow onsets. */
  lockConfidence: number;
  /** Fraction of phase error corrected per on-grid onset (0..1). */
  phaseCorrection: number;
  /** On-grid tolerance as a fraction of the beat period. */
  gridTolerance: number;
}

export interface RingConfig {
  /** Ring capacity in seconds (rounded up to a power of two in samples). */
  capacitySeconds: number;
  /** If more than this much audio is queued, the consumer skips ahead to stay real-time. */
  maxBacklogSeconds: number;
}

export interface AppConfig {
  /** Requested AudioContext sample rate; null = device default. */
  sampleRate: number | null;
  analyzer: AnalyzerConfig;
  smoothing: SmoothingConfig;
  beat: BeatConfig;
  ring: RingConfig;
}

export interface OnsetResult {
  isOnset: boolean;
  /** Onset detection function value for this frame. */
  strength: number;
  threshold: number;
}

export interface TempoEstimate {
  bpm: number;
  /** 0..1 autocorrelation-based periodicity confidence. */
  confidence: number;
  /** 0..1 consistency of recent estimates. */
  stability: number;
}

export interface BeatState {
  timeSec: number;
  onset: boolean;
  beat: boolean;
  /** True if the beat grid is locked to a tempo (beats predicted, not just onset-driven). */
  locked: boolean;
  bpm: number;
  confidence: number;
  stability: number;
  /** 0..1 position within the current beat. */
  beatPhase: number;
  beatCount: number;
  lastBeatTime: number;
  onsetStrength: number;
  threshold: number;
}

export interface LatencyInfo {
  /** AudioContext.baseLatency (processing quantum + device buffering), ms. */
  contextMs: number;
  /** AudioContext.outputLatency, ms (relevant to monitored file/synth playback). */
  outputMs: number;
  /** Average audio queued in the ring when the render thread drained it, ms. */
  ringBacklogMs: number;
  /** Estimated input -> pixels latency for transients, ms. */
  estimatedTotalMs: number;
}

export interface KeyEstimate {
  /** Pitch class of the tonic, C = 0 .. B = 11. */
  tonic: number;
  minor: boolean;
  /** e.g. "A minor". */
  name: string;
  /** Camelot wheel code used by DJs, e.g. "8A". */
  camelot: string;
  /** Pearson correlation with the winning key profile. */
  correlation: number;
  /** 0..1 heuristic: how clearly the winner beats the runner-up. */
  confidence: number;
}
