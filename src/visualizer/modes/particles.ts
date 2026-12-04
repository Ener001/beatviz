/**
 * Mode 5: beat-driven particle galaxy.
 *  - Every beat fires a radial burst whose speed follows the bass transient.
 *  - Each band continuously emits particles in proportion to its transient energy;
 *    the band picks the colour and the launch speed (highs fly faster and live shorter).
 *  - The swarm swirls around the centre at a rate set by mid-range energy, with drag,
 *    and long afterglow trails.
 * Fixed-size typed-array pool: no allocation per frame.
 */
import { palette, rgbCss } from '../theme';
import type { FrameContext, VisualMode } from '../renderer';

const MAX = 2400;

export class ParticlesMode implements VisualMode {
  readonly id = 'particles' as const;
  readonly label = 'Particle Galaxy';
  readonly trail = 0.78;
  private readonly x = new Float32Array(MAX);
  private readonly y = new Float32Array(MAX);
  private readonly vx = new Float32Array(MAX);
  private readonly vy = new Float32Array(MAX);
  private readonly life = new Float32Array(MAX);
  private readonly maxLife = new Float32Array(MAX);
  private readonly band = new Uint8Array(MAX);
  private next = 0;
  private lastBeatCount = -1;
  private seed = 1;

  private rand(): number {
    // xorshift32: cheap and deterministic.
    let s = this.seed;
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    this.seed = s;
    return (s >>> 0) / 4294967296;
  }

  private spawn(cx: number, cy: number, speed: number, band: number, lifeSec: number, r0 = 0): void {
    const i = this.next;
    this.next = (this.next + 1) % MAX;
    const a = this.rand() * Math.PI * 2;
    const sp = speed * (0.6 + 0.8 * this.rand());
    this.x[i] = cx + Math.cos(a) * r0;
    this.y[i] = cy + Math.sin(a) * r0;
    this.vx[i] = Math.cos(a) * sp;
    this.vy[i] = Math.sin(a) * sp;
    this.life[i] = lifeSec * (0.7 + 0.6 * this.rand());
    this.maxLife[i] = this.life[i];
    this.band[i] = band;
  }

  draw(f: FrameContext): void {
    const { ctx, width, height, snap, theme } = f;
    const dt = Math.min(0.05, f.dt);
    const cx = width / 2;
    const cy = height / 2;
    const size = Math.min(width, height);
    const nb = snap.bandLevels.length;
    const colors = palette(theme, nb, 1, 8);

    // Beat burst.
    if (snap.beat.beatCount !== this.lastBeatCount) {
      if (this.lastBeatCount >= 0) {
        const kick = 0.6 + (snap.bandTransients[1] ?? 0) + (snap.bandTransients[0] ?? 0) * 0.5;
        for (let k = 0; k < 120; k++) this.spawn(cx, cy, size * 0.9 * kick, k % 2, 1.8, size * 0.06);
      }
      this.lastBeatCount = snap.beat.beatCount;
    }
    // Continuous emission driven by each band's transient (punch) and level (body).
    for (let b = 0; b < nb; b++) {
      const rate = (snap.bandTransients[b] * 160 + snap.bandLevels[b] * 14) * dt;
      let count = Math.floor(rate);
      if (this.rand() < rate - count) count++;
      const speed = size * (0.25 + 0.12 * b) * (0.6 + snap.bandLevels[b]);
      for (let k = 0; k < count; k++) this.spawn(cx, cy, speed, b, 2.6 - b * 0.3, size * (0.1 + 0.03 * b));
    }

    // Integrate: swirl (tangential), drag, gentle outward drift.
    const mids = (snap.bandSustain[2] ?? 0) + (snap.bandSustain[3] ?? 0);
    const swirl = 0.25 + mids * 1.1;
    const drag = Math.pow(0.55, dt);
    for (let i = 0; i < MAX; i++) {
      if (this.life[i] <= 0) continue;
      const dx = this.x[i] - cx;
      const dy = this.y[i] - cy;
      // Tangential push (swirl) plus a slight outward drift so the disc keeps opening up.
      this.vx[i] = (this.vx[i] - dy * swirl * dt + dx * 0.15 * dt) * drag;
      this.vy[i] = (this.vy[i] + dx * swirl * dt + dy * 0.15 * dt) * drag;
      this.x[i] += this.vx[i] * dt;
      this.y[i] += this.vy[i] * dt;
      this.life[i] -= dt;
    }

    // Draw additively, grouped by band to minimise style changes.
    ctx.globalCompositeOperation = 'lighter';
    for (let b = 0; b < nb; b++) {
      ctx.fillStyle = colors[b];
      const s = 2.6 - b * 0.3;
      for (let i = 0; i < MAX; i++) {
        if (this.life[i] <= 0 || this.band[i] !== b) continue;
        ctx.globalAlpha = 0.65 * (this.life[i] / this.maxLife[i]);
        ctx.fillRect(this.x[i] - s / 2, this.y[i] - s / 2, s, s);
      }
    }
    ctx.globalAlpha = 1;

    // Core: breathes with bass body, flashes on beats.
    ctx.globalCompositeOperation = 'source-over';
    const coreR = size * (0.02 + 0.015 * (snap.bandSustain[1] ?? 0) + 0.02 * snap.beatPulse);
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, coreR * 2.5);
    g.addColorStop(0, rgbCss([255, 255, 255], 0.35 + 0.5 * snap.beatPulse));
    g.addColorStop(0.35, rgbCss(theme.glow, 0.35));
    g.addColorStop(1, rgbCss(theme.glow, 0));
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, coreR * 2.5, 0, Math.PI * 2);
    ctx.fill();
  }
}
