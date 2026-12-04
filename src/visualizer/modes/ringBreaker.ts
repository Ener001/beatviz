/**
 * Mode 6: Ring Breaker — a music-driven "satisfying" physics toy.
 *
 * Hundreds of thin concentric rings fill the screen. Balls bounce around inside them under
 * light gravity; every impact reflects the ball off the ring and carves a chunk out of it,
 * so the balls slowly dig their way out. When every ball has escaped, the next level
 * starts.
 *
 * Music drives everything:
 *  - beats kick every ball faster, shake the screen and flash it, and briefly widen the
 *    carving radius;
 *  - every 8 locked beats an extra ball joins (up to MAX_BALLS);
 *  - ring brightness follows the spectrum (inner rings = bass, outer = treble);
 *  - overall loudness sets the balls' cruising speed.
 *
 * Rings live in two places that are kept in step: a polar occupancy grid
 * (rings x SEGMENTS) for collision tests, and an offscreen alpha mask for drawing. The
 * mask is tinted each frame with a spectrum-driven radial gradient ('destination-in'), so
 * drawing hundreds of rings costs two full-screen blits rather than hundreds of arcs.
 */
import { hslCss, rgbCss, themeHsl } from '../theme';
import type { FrameContext, VisualMode } from '../renderer';

const SEGMENTS = 720;
const SPACING = 3;
const BALL_RADIUS = 5;
const CARVE_RADIUS = 11;
const MAX_BALLS = 6;
const TRAIL = 14;
const MAX_SPARKS = 800;
const GRAVITY = 520;
const GRADIENT_STOPS = 48;

interface Ball {
  x: number;
  y: number;
  vx: number;
  vy: number;
  trail: Float32Array;
  trailHead: number;
}

export class RingBreakerMode implements VisualMode {
  readonly id = 'rings' as const;
  readonly label = 'Ring Breaker';
  readonly beatZoom = false;

  private w = 0;
  private h = 0;
  private scale = 1;
  private cx = 0;
  private cy = 0;
  private r0 = 0;
  private rMax = 0;
  private rings = 0;
  private cells = new Uint8Array(0);
  private mask: HTMLCanvasElement | null = null;
  private maskCtx: CanvasRenderingContext2D | null = null;
  private tint: HTMLCanvasElement | null = null;
  private tintCtx: CanvasRenderingContext2D | null = null;

  private balls: Ball[] = [];
  private hits = 0;
  private level = 1;
  private combo = 0;
  private comboTimer = 0;
  private bestCombo = 0;
  private shake = 0;
  private flash = 0;
  private pop = 0;
  private levelBanner = 0;
  private carveBoost = 0;
  private lastBeat = -1;
  private beatsSinceSpawn = 0;
  private seed = 0x9e3779b9;

  private readonly sx = new Float32Array(MAX_SPARKS);
  private readonly sy = new Float32Array(MAX_SPARKS);
  private readonly svx = new Float32Array(MAX_SPARKS);
  private readonly svy = new Float32Array(MAX_SPARKS);
  private readonly slife = new Float32Array(MAX_SPARKS);
  private readonly spos = new Float32Array(MAX_SPARKS);
  private sparkNext = 0;

  resize(width: number, height: number): void {
    this.w = width;
    this.h = height;
    this.build();
  }

  draw(f: FrameContext): void {
    const { ctx, snap, theme } = f;
    if (!this.mask || this.w !== f.width || this.h !== f.height) this.resize(f.width, f.height);
    const dt = Math.min(0.05, f.dt);

    // ---- music reactions -----------------------------------------------------------
    if (snap.beat.beatCount !== this.lastBeat) {
      if (this.lastBeat >= 0) this.onBeat(snap.beat.locked);
      this.lastBeat = snap.beat.beatCount;
    }
    let loud = 0;
    for (let b = 0; b < snap.bandLevels.length; b++) loud = Math.max(loud, snap.bandLevels[b]);
    const cruise = 300 + 520 * loud + 260 * (snap.bandTransients[1] ?? 0);

    // ---- physics -------------------------------------------------------------------
    for (const ball of this.balls) this.stepBall(ball, dt, cruise, f);
    this.balls = this.balls.filter((b) => Math.hypot(b.x - this.cx, b.y - this.cy) < this.rMax + 30);
    if (this.balls.length === 0) this.nextLevel();

    this.shake *= Math.exp(-dt / 0.09);
    this.flash *= Math.exp(-dt / 0.12);
    this.pop *= Math.exp(-dt / 0.1);
    this.carveBoost *= Math.exp(-dt / 0.15);
    this.levelBanner = Math.max(0, this.levelBanner - dt);
    this.comboTimer -= dt;
    if (this.comboTimer <= 0) this.combo = 0;

    // ---- render --------------------------------------------------------------------
    ctx.save();
    if (this.shake > 0.3) ctx.translate((this.rand() - 0.5) * this.shake * 2, (this.rand() - 0.5) * this.shake * 2);

    this.drawRings(ctx, f);
    this.drawCounter(ctx, f);
    this.drawSparks(ctx, dt, f);
    this.drawBalls(ctx, f);

    ctx.restore();
    if (this.flash > 0.02) {
      ctx.fillStyle = rgbCss(theme.glow, this.flash * 0.14);
      ctx.fillRect(0, 0, this.w, this.h);
    }
  }

  // ===================================================================== simulation

  private rand(): number {
    let s = this.seed;
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    this.seed = s;
    return (s >>> 0) / 4294967296;
  }

  private build(): void {
    const { w, h } = this;
    this.scale = Math.min(2, window.devicePixelRatio || 1);
    this.cx = w / 2;
    this.cy = h / 2;
    this.r0 = Math.min(w, h) * 0.15;
    this.rMax = Math.hypot(w, h) / 2 + 4;
    this.rings = Math.max(1, Math.floor((this.rMax - this.r0) / SPACING));
    this.cells = new Uint8Array(this.rings * SEGMENTS).fill(1);

    const make = () => {
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(w * this.scale));
      c.height = Math.max(1, Math.round(h * this.scale));
      const cx = c.getContext('2d')!;
      cx.scale(this.scale, this.scale);
      return [c, cx] as const;
    };
    [this.mask, this.maskCtx] = make();
    [this.tint, this.tintCtx] = make();
    const m = this.maskCtx!;
    m.strokeStyle = '#fff';
    m.lineWidth = 1.25;
    for (let k = 0; k < this.rings; k++) {
      m.beginPath();
      m.arc(this.cx, this.cy, this.r0 + k * SPACING, 0, Math.PI * 2);
      m.stroke();
    }
    this.balls = [this.newBall()];
    this.beatsSinceSpawn = 0;
  }

  private nextLevel(): void {
    this.level++;
    this.levelBanner = 1.6;
    this.flash = 1;
    this.build();
  }

  private newBall(): Ball {
    const a = this.rand() * Math.PI * 2;
    const sp = 420;
    return {
      x: this.cx + Math.cos(a) * this.r0 * 0.3,
      y: this.cy + Math.sin(a) * this.r0 * 0.3,
      vx: Math.cos(a) * sp,
      vy: Math.sin(a) * sp,
      trail: new Float32Array(TRAIL * 2).fill(NaN),
      trailHead: 0,
    };
  }

  private onBeat(locked: boolean): void {
    // Combo = hits within the current beat, so it pumps in time with the music.
    this.combo = 0;
    for (const b of this.balls) {
      b.vx *= 1.35;
      b.vy *= 1.35;
    }
    this.shake = Math.min(14, this.shake + 7);
    this.flash = Math.min(1, this.flash + 0.7);
    this.carveBoost = 1;
    if (locked && ++this.beatsSinceSpawn >= 8 && this.balls.length < MAX_BALLS) {
      this.beatsSinceSpawn = 0;
      this.balls.push(this.newBall());
    }
  }

  private cellAt(k: number, angle: number): number {
    let seg = Math.floor(((angle / (Math.PI * 2)) % 1) * SEGMENTS);
    if (seg < 0) seg += SEGMENTS;
    return k * SEGMENTS + (seg % SEGMENTS);
  }

  /** Ring index the point (x, y) lies on (within line tolerance) and is intact, or -1. */
  private solidRingAt(x: number, y: number): number {
    const dx = x - this.cx;
    const dy = y - this.cy;
    const d = Math.hypot(dx, dy);
    const k = Math.round((d - this.r0) / SPACING);
    if (k < 0 || k >= this.rings) return -1;
    if (Math.abs(d - (this.r0 + k * SPACING)) > 1.4) return -1;
    return this.cells[this.cellAt(k, Math.atan2(dy, dx))] ? k : -1;
  }

  private carve(x: number, y: number, radius: number): void {
    const dx = x - this.cx;
    const dy = y - this.cy;
    const d = Math.hypot(dx, dy);
    if (d < 1) return;
    const theta = Math.atan2(dy, dx);
    const kLo = Math.max(0, Math.floor((d - radius - this.r0) / SPACING));
    const kHi = Math.min(this.rings - 1, Math.ceil((d + radius - this.r0) / SPACING));
    for (let k = kLo; k <= kHi; k++) {
      const rk = this.r0 + k * SPACING;
      const c = (rk * rk + d * d - radius * radius) / (2 * rk * d);
      if (c > 1) continue;
      const half = Math.acos(Math.max(-1, c));
      const s0 = Math.floor(((theta - half) / (Math.PI * 2)) * SEGMENTS);
      const s1 = Math.ceil(((theta + half) / (Math.PI * 2)) * SEGMENTS);
      for (let s = s0; s <= s1; s++) this.cells[k * SEGMENTS + (((s % SEGMENTS) + SEGMENTS) % SEGMENTS)] = 0;
    }
    const m = this.maskCtx!;
    m.globalCompositeOperation = 'destination-out';
    m.beginPath();
    // Slightly irregular chunk so holes look broken rather than drilled.
    const n = 9;
    for (let i = 0; i <= n; i++) {
      const a = (i / n) * Math.PI * 2;
      const rr = radius * (0.85 + 0.3 * this.rand());
      const px = x + Math.cos(a) * rr;
      const py = y + Math.sin(a) * rr;
      if (i === 0) m.moveTo(px, py);
      else m.lineTo(px, py);
    }
    m.fill();
    m.globalCompositeOperation = 'source-over';
  }

  private stepBall(ball: Ball, dt: number, cruise: number, f: FrameContext): void {
    ball.vy += GRAVITY * dt;
    // Keep speed within a music-driven band so the toy never stalls or explodes.
    let speed = Math.hypot(ball.vx, ball.vy);
    const lo = cruise * 0.75;
    const hi = cruise * 2.2;
    if (speed < lo || speed > hi) {
      const target = speed < lo ? lo : hi;
      const s = target / Math.max(1e-3, speed);
      ball.vx *= s;
      ball.vy *= s;
      speed = target;
    }

    const steps = Math.max(1, Math.ceil((speed * dt) / 1));
    const h = dt / steps;
    for (let i = 0; i < steps; i++) {
      const nx = ball.x + ball.vx * h;
      const ny = ball.y + ball.vy * h;
      const sp = Math.max(1e-3, Math.hypot(ball.vx, ball.vy));
      // Probe the leading edge of the ball.
      const px = nx + (ball.vx / sp) * BALL_RADIUS;
      const py = ny + (ball.vy / sp) * BALL_RADIUS;
      const k = this.solidRingAt(px, py);
      if (k >= 0) {
        // Reflect about the radial normal at the contact point.
        const rx = px - this.cx;
        const ry = py - this.cy;
        const rl = Math.max(1e-3, Math.hypot(rx, ry));
        const nxr = rx / rl;
        const nyr = ry / rl;
        const dot = ball.vx * nxr + ball.vy * nyr;
        ball.vx -= 2 * dot * nxr;
        ball.vy -= 2 * dot * nyr;
        // A touch of tangential randomness keeps paths from looping forever.
        const jitter = (this.rand() - 0.5) * 0.25;
        const c = Math.cos(jitter);
        const s = Math.sin(jitter);
        const vx = ball.vx * c - ball.vy * s;
        ball.vy = ball.vx * s + ball.vy * c;
        ball.vx = vx;
        this.carve(px, py, CARVE_RADIUS * (1 + 0.8 * this.carveBoost));
        this.onHit(px, py, k, f);
        continue; // stay at the old position this sub-step
      }
      ball.x = nx;
      ball.y = ny;
    }
    ball.trail[ball.trailHead * 2] = ball.x;
    ball.trail[ball.trailHead * 2 + 1] = ball.y;
    ball.trailHead = (ball.trailHead + 1) % TRAIL;
  }

  private onHit(x: number, y: number, ring: number, f: FrameContext): void {
    this.hits++;
    this.combo++;
    this.bestCombo = Math.max(this.bestCombo, this.combo);
    this.comboTimer = 1.5;
    this.pop = 1;
    this.shake = Math.min(14, this.shake + 0.8);
    const pos = ring / Math.max(1, this.rings - 1);
    for (let i = 0; i < 7; i++) {
      const j = this.sparkNext;
      this.sparkNext = (this.sparkNext + 1) % MAX_SPARKS;
      const a = this.rand() * Math.PI * 2;
      const v = 80 + this.rand() * 260 * (1 + f.snap.beatPulse);
      this.sx[j] = x;
      this.sy[j] = y;
      this.svx[j] = Math.cos(a) * v;
      this.svy[j] = Math.sin(a) * v;
      this.slife[j] = 0.35 + this.rand() * 0.35;
      this.spos[j] = pos;
    }
  }

  // ======================================================================== drawing

  private drawRings(ctx: CanvasRenderingContext2D, f: FrameContext): void {
    const t = this.tintCtx!;
    const spec = f.snap.spectrum;
    const g = t.createRadialGradient(this.cx, this.cy, this.r0, this.cx, this.cy, this.rMax);
    for (let i = 0; i <= GRADIENT_STOPS; i++) {
      const pos = i / GRADIENT_STOPS;
      const v = spec[Math.min(spec.length - 1, Math.floor(pos * (spec.length - 1)))] ?? 0;
      g.addColorStop(pos, hslCss(themeHsl(f.theme, pos), 1, -14 + 34 * v + 12 * f.snap.beatPulse));
    }
    t.globalCompositeOperation = 'source-over';
    t.fillStyle = g;
    t.fillRect(0, 0, this.w, this.h);
    t.globalCompositeOperation = 'destination-in';
    t.drawImage(this.mask!, 0, 0, this.w, this.h);
    t.globalCompositeOperation = 'source-over';
    ctx.drawImage(this.tint!, 0, 0, this.w, this.h);
  }

  private drawCounter(ctx: CanvasRenderingContext2D, f: FrameContext): void {
    const size = this.r0 * 0.5 * (1 + 0.18 * this.pop);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `900 ${Math.round(size)}px system-ui, "Segoe UI", sans-serif`;
    ctx.fillStyle = `rgba(255,255,255,${0.32 + 0.4 * this.pop})`;
    ctx.fillText(this.hits.toLocaleString('en-US'), this.cx, this.cy);
    ctx.font = `700 ${Math.round(this.r0 * 0.11)}px system-ui, sans-serif`;
    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.fillText(`LEVEL ${this.level} · ${this.balls.length} ball${this.balls.length === 1 ? '' : 's'}`, this.cx, this.cy + size * 0.62);
    if (this.combo >= 5) {
      const s = Math.min(1.6, 1 + this.combo / 60);
      ctx.font = `900 ${Math.round(this.r0 * 0.16 * s)}px system-ui, sans-serif`;
      ctx.fillStyle = hslCss(themeHsl(f.theme, (this.combo % 20) / 20), 1, 15);
      ctx.fillText(`COMBO x${this.combo}`, this.cx, this.cy - size * 0.72);
    }
    if (this.levelBanner > 0) {
      const a = Math.min(1, this.levelBanner);
      ctx.font = `900 ${Math.round(this.r0 * 0.4)}px system-ui, sans-serif`;
      ctx.fillStyle = `rgba(255,255,255,${a})`;
      ctx.fillText(`LEVEL ${this.level}!`, this.cx, this.cy - this.r0 * 1.3);
    }
  }

  private drawSparks(ctx: CanvasRenderingContext2D, dt: number, f: FrameContext): void {
    ctx.globalCompositeOperation = 'lighter';
    const drag = Math.exp(-dt / 0.25);
    for (let i = 0; i < MAX_SPARKS; i++) {
      if (this.slife[i] <= 0) continue;
      this.slife[i] -= dt;
      this.svx[i] *= drag;
      this.svy[i] = this.svy[i] * drag + GRAVITY * 0.6 * dt;
      this.sx[i] += this.svx[i] * dt;
      this.sy[i] += this.svy[i] * dt;
      ctx.globalAlpha = Math.max(0, Math.min(1, this.slife[i] * 2.5));
      ctx.fillStyle = hslCss(themeHsl(f.theme, this.spos[i]), 1, 20);
      ctx.fillRect(this.sx[i] - 1.25, this.sy[i] - 1.25, 2.5, 2.5);
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }

  private drawBalls(ctx: CanvasRenderingContext2D, f: FrameContext): void {
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';
    for (const b of this.balls) {
      // Comet trail, oldest -> newest.
      let prevX = NaN;
      let prevY = NaN;
      for (let i = 0; i < TRAIL; i++) {
        const idx = ((b.trailHead + i) % TRAIL) * 2;
        const x = b.trail[idx];
        const y = b.trail[idx + 1];
        if (!Number.isNaN(prevX) && !Number.isNaN(x)) {
          ctx.strokeStyle = rgbCss(f.theme.glow, (i / TRAIL) * 0.6);
          ctx.lineWidth = BALL_RADIUS * 2 * (i / TRAIL);
          ctx.beginPath();
          ctx.moveTo(prevX, prevY);
          ctx.lineTo(x, y);
          ctx.stroke();
        }
        prevX = x;
        prevY = y;
      }
      const glow = ctx.createRadialGradient(b.x, b.y, 0, b.x, b.y, BALL_RADIUS * 4);
      glow.addColorStop(0, rgbCss(f.theme.glow, 0.55));
      glow.addColorStop(1, rgbCss(f.theme.glow, 0));
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(b.x, b.y, BALL_RADIUS * 4, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = '#fff';
    for (const b of this.balls) {
      ctx.beginPath();
      ctx.arc(b.x, b.y, BALL_RADIUS, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}
