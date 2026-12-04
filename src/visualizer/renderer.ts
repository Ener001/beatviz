/**
 * Canvas 2D renderer host. Owns the canvas (DPR-aware sizing), the colour theme and the
 * shared "stage" effects (bass-reactive background, afterglow trails, beat zoom,
 * vignette), and dispatches each frame to the active visual mode. Modes only read the
 * AnalysisSnapshot; they never touch audio or DSP state, so rendering can never stall
 * capture.
 */
import type { VisualModeId } from '../config/types';
import type { AnalysisSnapshot } from '../pipeline/analysisPipeline';
import { THEMES, rgbCss, type Theme } from './theme';

export interface FrameContext {
  ctx: CanvasRenderingContext2D;
  /** CSS pixel size (drawing is pre-scaled by DPR). */
  width: number;
  height: number;
  dt: number;
  time: number;
  snap: AnalysisSnapshot;
  theme: Theme;
}

export interface VisualMode {
  readonly id: VisualModeId;
  readonly label: string;
  /**
   * Afterglow: 0 clears every frame; values toward 1 keep more of the previous frame
   * (motion trails). Default 0.
   */
  readonly trail?: number;
  /** Apply the subtle whole-stage zoom pulse on beats (default true). */
  readonly beatZoom?: boolean;
  draw(f: FrameContext): void;
  /** Called when the canvas is resized (drop size-dependent caches). */
  resize?(width: number, height: number): void;
}

export class Visualizer {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly modes = new Map<VisualModeId, VisualMode>();
  private active: VisualMode;
  private themeIndex = 0;
  private width = 0;
  private height = 0;
  private dpr = 1;
  private vignette: CanvasGradient | null = null;
  private bassGlow = 0;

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

  get theme(): Theme {
    return THEMES[this.themeIndex];
  }

  setTheme(id: string): void {
    const i = THEMES.findIndex((t) => t.id === id);
    if (i >= 0) this.themeIndex = i;
  }

  cycleTheme(): Theme {
    this.themeIndex = (this.themeIndex + 1) % THEMES.length;
    return this.theme;
  }

  setMode(id: VisualModeId): void {
    const m = this.modes.get(id);
    if (m) this.active = m;
  }

  cycleMode(): VisualMode {
    const list = this.modeList;
    this.active = list[(list.indexOf(this.active) + 1) % list.length];
    return this.active;
  }

  resize(): void {
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.width = this.canvas.clientWidth || window.innerWidth;
    this.height = this.canvas.clientHeight || window.innerHeight;
    this.canvas.width = Math.round(this.width * this.dpr);
    this.canvas.height = Math.round(this.height * this.dpr);
    const { width: w, height: h } = this;
    const v = this.ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.35, w / 2, h / 2, Math.hypot(w, h) * 0.6);
    v.addColorStop(0, 'rgba(0,0,0,0)');
    v.addColorStop(1, 'rgba(0,0,0,0.55)');
    this.vignette = v;
    for (const m of this.modes.values()) m.resize?.(w, h);
  }

  render(snap: AnalysisSnapshot, dt: number, time: number): void {
    const { ctx, width: w, height: h } = this;
    const theme = this.theme;
    const mode = this.active;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';

    // Background: theme colour lifted by bass body and beat flashes; trails keep part of
    // the previous frame for modes that ask for it.
    const bass = Math.max(snap.bandSustain[0] ?? 0, snap.bandSustain[1] ?? 0);
    this.bassGlow += (bass - this.bassGlow) * Math.min(1, dt * 6);
    const [br, bgc, bb] = theme.background;
    const [gr, gg, gb] = theme.glow;
    const lift = 0.05 * this.bassGlow + 0.07 * snap.beatPulse;
    const bgColor: [number, number, number] = [
      Math.round(br + (gr - br) * lift),
      Math.round(bgc + (gg - bgc) * lift),
      Math.round(bb + (gb - bb) * lift),
    ];
    ctx.fillStyle = rgbCss(bgColor, 1 - (mode.trail ?? 0));
    ctx.fillRect(0, 0, w, h);

    ctx.save();
    if (mode.beatZoom !== false) {
      const z = 1 + 0.012 * snap.beatPulse;
      ctx.translate(w / 2, h / 2);
      ctx.scale(z, z);
      ctx.translate(-w / 2, -h / 2);
    }
    mode.draw({ ctx, width: w, height: h, dt, time, snap, theme });
    ctx.restore();

    if (this.vignette) {
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 1;
      ctx.fillStyle = this.vignette;
      ctx.fillRect(0, 0, w, h);
    }
  }
}
