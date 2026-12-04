/**
 * Mode 4: scrolling spectrogram ("waterfall"). One column per rendered frame is written as
 * ImageData into an offscreen ring image, then blitted in two slices, so the cost per frame
 * is O(bins), independent of history length. Beat markers and a log-frequency axis are
 * overlaid.
 */
import { colormap, rgbCss } from '../theme';
import type { FrameContext, VisualMode } from '../renderer';

const COLUMNS = 720;
/** Fixed time axis: columns per second, independent of the display frame rate. */
const COLUMNS_PER_SECOND = 60;
const AXIS_TICKS = [50, 100, 200, 500, 1000, 2000, 5000, 10000];

export class SpectrogramMode implements VisualMode {
  readonly id = 'spectrogram' as const;
  readonly label = 'Spectrogram Waterfall';
  readonly beatZoom = false;
  private image: HTMLCanvasElement | null = null;
  private imageCtx: CanvasRenderingContext2D | null = null;
  private column: ImageData | null = null;
  private rows = 0;
  private head = 0;
  private pending = 0;
  private lastTime = -1;
  private lastBeats = 0;
  private lastOnsets = 0;
  private readonly beats = new Uint8Array(COLUMNS);

  draw(f: FrameContext): void {
    const { ctx, width, height, snap, theme } = f;
    const bins = snap.spectrum;
    if (!this.image || this.rows !== bins.length) this.allocate(bins.length);
    const ictx = this.imageCtx!;
    const col = this.column!;

    // Write the newest column (low frequencies at the bottom).
    const lut = colormap(theme);
    const px = col.data;
    const rows = this.rows;
    for (let i = 0; i < rows; i++) {
      const v = Math.min(255, Math.max(0, Math.round(bins[i] * 255)));
      const o = (rows - 1 - i) * 4;
      px[o] = lut[v * 4];
      px[o + 1] = lut[v * 4 + 1];
      px[o + 2] = lut[v * 4 + 2];
      px[o + 3] = 255;
    }
    // Advance by elapsed time (several identical columns if frames were slow).
    // Use the unclamped clock (f.dt is capped for physics-style modes).
    const elapsed = this.lastTime < 0 ? f.dt : Math.min(2, Math.max(0, f.time - this.lastTime));
    this.lastTime = f.time;
    this.pending += elapsed * COLUMNS_PER_SECOND;
    const steps = Math.floor(this.pending);
    this.pending -= steps;
    const newBeat = snap.beat.beatCount !== this.lastBeats;
    const newOnset = snap.onsetCount !== this.lastOnsets;
    if (steps > 0) {
      this.lastBeats = snap.beat.beatCount;
      this.lastOnsets = snap.onsetCount;
    }
    for (let k = 0; k < steps; k++) {
      ictx.putImageData(col, this.head, 0);
      this.beats[this.head] = k === steps - 1 ? (newBeat ? 2 : newOnset ? 1 : 0) : 0;
      this.head = (this.head + 1) % COLUMNS;
    }

    // Blit oldest -> newest across the plot area.
    const left = 56;
    const top = height * 0.08;
    const plotW = width - left - 16;
    const plotH = height * 0.84;
    const olderW = COLUMNS - this.head;
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(this.image!, this.head, 0, olderW, rows, left, top, (olderW / COLUMNS) * plotW, plotH);
    if (this.head > 0) {
      ctx.drawImage(this.image!, 0, 0, this.head, rows, left + (olderW / COLUMNS) * plotW, top, (this.head / COLUMNS) * plotW, plotH);
    }

    // Beat / onset markers along the top edge.
    const dx = plotW / COLUMNS;
    for (let k = 0; k < COLUMNS; k++) {
      const flag = this.beats[(this.head + k) % COLUMNS];
      if (!flag) continue;
      ctx.fillStyle = flag === 2 ? rgbCss(theme.glow, 0.9) : 'rgba(255,255,255,0.35)';
      ctx.fillRect(left + k * dx, top - (flag === 2 ? 10 : 5), Math.max(1.5, dx), flag === 2 ? 8 : 4);
    }

    // Log-frequency axis.
    const [minHz, maxHz] = snap.frequencyRange;
    const span = Math.log(maxHz / minHz);
    ctx.font = '500 11px system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (const hz of AXIS_TICKS) {
      if (hz < minHz || hz > maxHz) continue;
      const y = top + plotH - (Math.log(hz / minHz) / span) * plotH;
      ctx.fillStyle = 'rgba(255,255,255,0.12)';
      ctx.fillRect(left, y, plotW, 1);
      ctx.fillStyle = 'rgba(255,255,255,0.6)';
      ctx.fillText(hz >= 1000 ? `${hz / 1000}k` : `${hz}`, left - 8, y);
    }
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(255,255,255,0.5)';
    ctx.fillText(`≈ ${(COLUMNS / COLUMNS_PER_SECOND).toFixed(0)} s history · ▮ beat  ▪ onset`, left, top + plotH + 16);
  }

  private allocate(rows: number): void {
    this.rows = rows;
    this.image = document.createElement('canvas');
    this.image.width = COLUMNS;
    this.image.height = rows;
    this.imageCtx = this.image.getContext('2d', { willReadFrequently: false })!;
    this.imageCtx.fillStyle = '#000';
    this.imageCtx.fillRect(0, 0, COLUMNS, rows);
    this.column = this.imageCtx.createImageData(1, rows);
    this.head = 0;
    this.beats.fill(0);
  }
}
