/**
 * Causal onset picker over the onset detection function (ODF).
 *
 * Adaptive threshold from the preceding `thresholdWindowSec` of ODF values:
 *   thr = max(mean + k * std, mean * (1 + minRelativeRise)) + offset
 * An onset fires on the first frame that is above the threshold AND rising (greater than
 * the previous frame), subject to a refractory period. Firing on the rising edge rather
 * than waiting for the local maximum saves one hop of latency.
 */
import type { BeatConfig, OnsetResult } from '../config/types';

export class OnsetDetector {
  private readonly history: Float64Array;
  private filled = 0;
  private head = 0;
  private prev = 0;
  private lastOnsetTime = -Infinity;
  private cfg: BeatConfig;
  readonly result: OnsetResult = { isOnset: false, strength: 0, threshold: 0 };

  constructor(cfg: BeatConfig, frameRate: number) {
    this.cfg = cfg;
    this.history = new Float64Array(Math.max(4, Math.round(cfg.thresholdWindowSec * frameRate)));
  }

  configure(cfg: BeatConfig): void {
    this.cfg = cfg;
  }

  /** Current adaptive threshold given the history (excluding the current value). */
  threshold(): number {
    const c = this.cfg;
    if (this.filled === 0) return c.thresholdOffset;
    let sum = 0;
    for (let i = 0; i < this.filled; i++) sum += this.history[i];
    const mean = sum / this.filled;
    let v = 0;
    for (let i = 0; i < this.filled; i++) {
      const d = this.history[i] - mean;
      v += d * d;
    }
    const std = Math.sqrt(v / this.filled);
    return Math.max(mean + c.thresholdMultiplier * std, mean * (1 + c.minRelativeRise)) + c.thresholdOffset;
  }

  process(odf: number, timeSec: number): OnsetResult {
    const thr = this.threshold();
    const isOnset =
      odf > thr && odf > this.prev && timeSec - this.lastOnsetTime >= this.cfg.minOnsetIntervalSec;
    if (isOnset) this.lastOnsetTime = timeSec;

    this.history[this.head] = odf;
    this.head = (this.head + 1) % this.history.length;
    if (this.filled < this.history.length) this.filled++;
    this.prev = odf;

    const r = this.result;
    r.isOnset = isOnset;
    r.strength = odf;
    r.threshold = thr;
    return r;
  }

  reset(): void {
    this.filled = 0;
    this.head = 0;
    this.prev = 0;
    this.lastOnsetTime = -Infinity;
  }
}
