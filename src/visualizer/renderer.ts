/**
 * Canvas 2D renderer host. Owns the canvas (DPR-aware sizing) and dispatches each frame to
 * the active visual mode. Modes only read the AnalysisSnapshot; they never touch audio or
 * DSP state, so rendering can never stall capture.
 */
import type { VisualModeId } from '../config/types';
import type { AnalysisSnapshot } from '../pipeline/analysisPipeline';

export interface FrameContext {
  ctx: CanvasRenderingContext2D;
  /** CSS pixel size (drawing is pre-scaled by DPR). */
  width: number;
  height: number;
  dt: number;
  time: number;
  snap: AnalysisSnapshot;
}

export interface VisualMode {
  readonly id: VisualModeId;
  readonly label: string;
  draw(f: FrameContext): void;
}

export const BACKGROUND = '#07080d';

/** Hue for a normalised frequency position 0 (low) .. 1 (high). */
export function frequencyHue(pos: number): number {
  return 195 + pos * 135; // cyan -> violet -> magenta
}

export class Visualizer {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly modes = new Map<VisualModeId, VisualMode>();
  private active: VisualMode;
  private width = 0;
  private height = 0;
  private dpr = 1;

  constructor(canvas: HTMLCanvasElement, modes: VisualMode[]) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    if (!ctx) throw new Error('Canvas 2D not available');
    this.ctx = ctx;
    for (const m of modes) this.modes.set(m.id, m);
    this.active = modes[0];
    this.resize();
  }

  get mode(): VisualMode {
    return this.active;
  }

  get modeList(): VisualMode[] {
    return [...this.modes.values()];
  }

  setMode(id: VisualModeId): void {
    const m = this.modes.get(id);
    if (m) this.active = m;
  }

  cycleMode(): void {
    const list = this.modeList;
    this.active = list[(list.indexOf(this.active) + 1) % list.length];
  }

  resize(): void {
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.width = this.canvas.clientWidth || window.innerWidth;
    this.height = this.canvas.clientHeight || window.innerHeight;
    this.canvas.width = Math.round(this.width * this.dpr);
    this.canvas.height = Math.round(this.height * this.dpr);
  }

  render(snap: AnalysisSnapshot, dt: number, time: number): void {
    const { ctx } = this;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = BACKGROUND;
    ctx.fillRect(0, 0, this.width, this.height);
    this.active.draw({ ctx, width: this.width, height: this.height, dt, time, snap });
  }
}
