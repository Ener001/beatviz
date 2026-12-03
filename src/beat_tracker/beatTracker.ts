/**
 * Beat tracker: combines onset picking, tempo estimation and a phase-locked beat grid.
 *
 * Unlocked (no confident tempo): every onset is reported as a beat.
 * Locked: beats lie on a grid  anchor + k * period.
 *   - An onset within `gridTolerance * period` of a grid point pulls the anchor toward it
 *     by `phaseCorrection` (a first-order PLL) and, if that beat has not been emitted yet,
 *     fires it immediately (reactive path, lowest latency).
 *   - Otherwise beats are emitted when the clock crosses the predicted grid time
 *     (flywheel path), so the pulse keeps going through breaks and soft passages.
 *   - Several consecutive off-grid onsets with no on-grid onset re-anchor the grid.
 */
import type { BeatConfig, BeatState } from '../config/types';
import { OnsetDetector } from './onsetDetector';
import { TempoEstimator } from './tempoEstimator';

const REANCHOR_AFTER_OFFGRID = 4;

export class BeatTracker {
  readonly onsets: OnsetDetector;
  readonly tempo: TempoEstimator;
  readonly frameRate: number;
  readonly state: BeatState = {
    timeSec: 0,
    onset: false,
    beat: false,
    locked: false,
    bpm: 0,
    confidence: 0,
    stability: 0,
    beatPhase: 0,
    beatCount: 0,
    lastBeatTime: -Infinity,
    onsetStrength: 0,
    threshold: 0,
  };

  private cfg: BeatConfig;
  private readonly updateEvery: number;
  private framesSinceUpdate = 0;
  private anchor = NaN;
  /** Grid time of the most recently emitted beat. */
  private lastEmittedGrid = -Infinity;
  private offGrid = 0;

  constructor(cfg: BeatConfig, frameRate: number) {
    this.cfg = cfg;
    this.frameRate = frameRate;
    this.onsets = new OnsetDetector(cfg, frameRate);
    this.tempo = new TempoEstimator(cfg, frameRate);
    this.updateEvery = Math.max(1, Math.round(cfg.tempoUpdateIntervalSec * frameRate));
  }

  configure(cfg: BeatConfig): void {
    this.cfg = cfg;
    this.onsets.configure(cfg);
    this.tempo.configure(cfg);
  }

  /** Process one ODF frame stamped with the stream time of its newest sample. */
  process(odf: number, timeSec: number): BeatState {
    const s = this.state;
    const o = this.onsets.process(odf, timeSec);
    this.tempo.push(odf);
    if (++this.framesSinceUpdate >= this.updateEvery) {
      this.framesSinceUpdate = 0;
      this.tempo.update();
    }
    const est = this.tempo.current;

    s.timeSec = timeSec;
    s.onset = o.isOnset;
    s.onsetStrength = o.strength;
    s.threshold = o.threshold;
    s.beat = false;
    s.locked = !!est && est.confidence >= this.cfg.lockConfidence;
    s.bpm = est?.bpm ?? 0;
    s.confidence = est?.confidence ?? 0;
    s.stability = est?.stability ?? 0;

    if (s.locked && est) {
      const period = 60 / est.bpm;
      if (Number.isNaN(this.anchor)) {
        this.anchor = Number.isFinite(s.lastBeatTime) ? s.lastBeatTime : timeSec;
      }
      if (o.isOnset) {
        const k = Math.round((timeSec - this.anchor) / period);
        const predicted = this.anchor + k * period;
        const err = timeSec - predicted;
        if (Math.abs(err) <= this.cfg.gridTolerance * period) {
          this.anchor = predicted + this.cfg.phaseCorrection * err;
          this.offGrid = 0;
          if (this.anchor > this.lastEmittedGrid + 0.5 * period) this.emit(this.anchor, timeSec);
        } else if (++this.offGrid >= REANCHOR_AFTER_OFFGRID) {
          this.anchor = timeSec;
          this.offGrid = 0;
          this.emit(this.anchor, timeSec);
        }
      }
      // Flywheel: emit when the clock crosses the next grid point.
      const k = Math.floor((timeSec - this.anchor) / period + 1e-9);
      const gridTime = this.anchor + k * period;
      if (gridTime > this.lastEmittedGrid + 0.5 * period) this.emit(gridTime, timeSec);
      const phase = (timeSec - this.anchor) / period;
      s.beatPhase = phase - Math.floor(phase);
    } else {
      this.anchor = NaN;
      if (o.isOnset) this.emit(timeSec, timeSec);
      s.beatPhase = Number.isFinite(s.lastBeatTime) ? Math.min(1, (timeSec - s.lastBeatTime) / 0.5) : 0;
    }
    return s;
  }

  reset(): void {
    this.onsets.reset();
    this.tempo.reset();
    this.anchor = NaN;
    this.lastEmittedGrid = -Infinity;
    this.offGrid = 0;
    this.framesSinceUpdate = 0;
    Object.assign(this.state, { beatCount: 0, lastBeatTime: -Infinity, bpm: 0, confidence: 0, locked: false });
  }

  private emit(gridTime: number, timeSec: number): void {
    const s = this.state;
    if (s.beat) return; // at most one beat per frame
    s.beat = true;
    s.beatCount++;
    s.lastBeatTime = timeSec;
    this.lastEmittedGrid = gridTime;
  }
}
