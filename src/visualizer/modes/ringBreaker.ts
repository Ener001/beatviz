/**
 * Mode 6: Ring Breaker — the "ball escapes the rings" format.
 *
 * A ball bounces under gravity inside the innermost of many thin concentric rings. Every
 * ring has one rotating gap; when the ball slips out through it, the ring shatters, the
 * counter in the middle ticks down and all rings ease inward. When every ring is broken
 * the next level starts.
 *
 * The physics lives in RingEscapeSim and is deterministic (no randomness, no velocity
 * kicks). The music never pushes the ball; it drives the look and the rhythm instead:
 *  - the gaps rotate in tempo (one turn per 4 beats once the beat is locked);
 *  - beats pulse ring brightness/thickness and add a light flash;
 *  - ring colours follow the spectrum (inner rings = bass, outer = treble).
 */
import { hslCss, rgbCss, themeHsl } from '../theme';
import type { FrameContext, VisualMode } from '../renderer';
import { RingEscapeSim } from './ringEscapeSim';

const RINGS_PER_LEVEL = 100;
const TRAIL = 18;
const MAX_SHARDS = 1600;
const SHARDS_PER_BREAK = 120;
const UNLOCKED_OMEGA = 2.4;

export class RingBreakerMode implements VisualMode {
  readonly id = 'rings' as const;
  readonly label = 'Ring Breaker';
  readonly beatZoom = false;

  private w = 0;
  private h = 0;
  private cx = 0;
  private cy = 0;
  private rIn = 0;
  private rMax = 0;
  private sim: RingEscapeSim | null = null;
  private level = 1;
  private broken = 0;

  private trailX = new Float32Array(TRAIL);
  private trailY = new Float32Array(TRAIL);
  private trailHead = 0;
  private trailLen = 0;

  private shake = 0;
  private flash = 0;
  private pop = 0;
  private bounceGlow = 0;
  private levelBanner = 0;
  private lastBeat = -1;
  private seed = 0x2545f491;

  // Shards: fragments of broken rings (and small bounce sparks), screen coordinates.
  private readonly sx = new Float32Array(MAX_SHARDS);
  private readonly sy = new Float32Array(MAX_SHARDS);
  private readonly svx = new Float32Array(MAX_SHARDS);
  private readonly svy = new Float32Array(MAX_SHARDS);
  private readonly slife = new Float32Array(MAX_SHARDS);
  private readonly spos = new Float32Array(MAX_SHARDS);
  private readonly ssize = new Float32Array(MAX_SHARDS);
  private shardNext = 0;
  /** Expanding ghost of the last broken ring: radius, life. */
  private ghostR = 0;
  private ghostLife = 0;
  private ghostPos = 0;

  resize(width: number, height: number): void {
    this.w = width;
    this.h = height;
    this.cx = width / 2;
    this.cy = height / 2;
    this.rIn = Math.max(40, Math.min(width, height) * 0.13);
    this.rMax = Math.hypot(width, height) / 2 + 4;
    const r = this.rIn;
    this.sim = new RingEscapeSim({
      innerRadius: r,
      spacing: Math.max(4, r * 0.055),
      ringCount: RINGS_PER_LEVEL,
      ballRadius: Math.max(4, r * 0.07),
      gravity: r * 14,
      gapAngle: 1.2,
      minSpeed: r * 7,
      maxSpeed: r * 14,
    });
    this.startLevel();
  }

  draw(f: FrameContext): void {
    if (!this.sim || this.w !== f.width || this.h !== f.height) this.resize(f.width, f.height);
    const sim = this.sim!;
    const { ctx, snap, theme } = f;
    const dt = Math.min(0.05, f.dt);

    // ---- music: tempo-synced gap rotation, beat visuals (never touches the ball) ----
    const bpm = snap.beat.bpm;
    const target = snap.beat.locked && bpm > 0 ? (Math.PI * 2 * bpm) / 240 : UNLOCKED_OMEGA;
    sim.omega += (target - sim.omega) * Math.min(1, dt * 2);
    if (snap.beat.beatCount !== this.lastBeat) {
      if (this.lastBeat >= 0) {
        this.flash = Math.min(1, this.flash + 0.5);
        this.shake = Math.min(6, this.shake + 2);
      }
      this.lastBeat = snap.beat.beatCount;
    }

    // ---- physics ---------------------------------------------------------------------
    sim.step(dt);
    for (const e of sim.events) {
      if (e.type === 'break') this.onBreak(e.ring);
      else this.onBounce(e.x, e.y, e.speed);
    }
    this.pushTrail(this.cx + sim.x, this.cy + sim.y);
    if (sim.done) {
      this.level++;
      this.levelBanner = 1.8;
      this.flash = 1;
      this.startLevel();
    }

    this.shake *= Math.exp(-dt / 0.08);
    this.flash *= Math.exp(-dt / 0.12);
    this.pop *= Math.exp(-dt / 0.12);
    this.bounceGlow *= Math.exp(-dt / 0.1);
    this.levelBanner = Math.max(0, this.levelBanner - dt);

    // ---- render ----------------------------------------------------------------------
    ctx.save();
    if (this.shake > 0.2) ctx.translate((this.rand() - 0.5) * this.shake * 2, (this.rand() - 0.5) * this.shake * 2);
    this.drawCounter(ctx, f);
    this.drawRings(ctx, f);
    this.drawShards(ctx, dt, f);
    this.drawBall(ctx, f);
    ctx.restore();

    if (this.flash > 0.02) {
      ctx.fillStyle = rgbCss(theme.glow, this.flash * 0.1);
      ctx.fillRect(0, 0, this.w, this.h);
    }
  }

  // ======================================================================= events

  private startLevel(): void {
    const r = this.rIn;
    // Same deterministic launch every level.
    this.sim!.reset(0, -r * 0.2, r * 2, -r * 1.5);
    this.broken = 0;
    this.trailLen = 0;
  }

  private rand(): number {
    let s = this.seed;
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    this.seed = s;
    return (s >>> 0) / 4294967296;
  }

  private onBreak(ring: number): void {
    const sim = this.sim!;
    this.broken++;
    this.pop = 1;
    this.shake = Math.min(10, this.shake + 4);
    const R = sim.ringRadius(ring);
    const gc = sim.gapCenter(ring);
    const half = sim.o.gapAngle / 2;
    const pos = this.ringPos(ring);
    // Shatter: fragments spread along the solid part of the ring, flying outward.
    for (let i = 0; i < SHARDS_PER_BREAK; i++) {
      const a = gc + half + ((i + this.rand()) / SHARDS_PER_BREAK) * (Math.PI * 2 - 2 * half);
      const v = 60 + this.rand() * 220;
      this.spawnShard(
        this.cx + Math.cos(a) * R,
        this.cy + Math.sin(a) * R,
        Math.cos(a) * v + (this.rand() - 0.5) * 60,
        Math.sin(a) * v + (this.rand() - 0.5) * 60,
        0.5 + this.rand() * 0.5,
        pos,
        1.5 + this.rand() * 2,
      );
    }
    this.ghostR = R;
    this.ghostLife = 1;
    this.ghostPos = pos;
  }

  private onBounce(x: number, y: number, speed: number): void {
    this.bounceGlow = 1;
    const d = Math.max(1, Math.hypot(x, y));
    const nx = -x / d; // sparks fly back inward
    const ny = -y / d;
    const n = 4 + Math.min(6, Math.floor(speed / (this.rIn * 2)));
    for (let i = 0; i < n; i++) {
      const spread = (this.rand() - 0.5) * 1.6;
      const c = Math.cos(spread);
      const s = Math.sin(spread);
      const v = 80 + this.rand() * 160;
      this.spawnShard(this.cx + x, this.cy + y, (nx * c - ny * s) * v, (nx * s + ny * c) * v, 0.25 + this.rand() * 0.2, 0, 1.5);
    }
  }

  private spawnShard(x: number, y: number, vx: number, vy: number, life: number, pos: number, size: number): void {
    const j = this.shardNext;
    this.shardNext = (this.shardNext + 1) % MAX_SHARDS;
    this.sx[j] = x;
    this.sy[j] = y;
    this.svx[j] = vx;
    this.svy[j] = vy;
    this.slife[j] = life;
    this.spos[j] = pos;
    this.ssize[j] = size;
  }

  private pushTrail(x: number, y: number): void {
    this.trailX[this.trailHead] = x;
    this.trailY[this.trailHead] = y;
    this.trailHead = (this.trailHead + 1) % TRAIL;
    this.trailLen = Math.min(TRAIL, this.trailLen + 1);
  }

  /** Colour position of ring j: by its index within the level, so colours travel inward. */
  private ringPos(j: number): number {
    return (j % 40) / 40;
  }

  // ======================================================================== drawing

  private drawRings(ctx: CanvasRenderingContext2D, f: FrameContext): void {
    const sim = this.sim!;
    const spec = f.snap.spectrum;
    const pulse = f.snap.beatPulse;
    const half = sim.o.gapAngle / 2;
    const last = sim.o.ringCount - 1;
    ctx.lineCap = 'round';
    for (let j = sim.inner; j <= last; j++) {
      const R = sim.ringRadius(j);
      if (R > this.rMax) break;
      if (R <= 0) continue;
      const depth = (R - this.rIn) / Math.max(1, this.rMax - this.rIn); // 0 inner .. 1 edge
      const v = spec[Math.min(spec.length - 1, Math.floor(depth * (spec.length - 1)))] ?? 0;
      const isInner = j === sim.inner;
      const light = -10 + 30 * v + 14 * pulse + (isInner ? 18 + 20 * this.bounceGlow : 0);
      const alpha = isInner ? 1 : 0.55 + 0.45 * (1 - depth);
      ctx.strokeStyle = hslCss(themeHsl(f.theme, this.ringPos(j)), alpha, light);
      ctx.lineWidth = (isInner ? 3 : 1.6) + 1.2 * pulse;
      const gc = sim.gapCenter(j);
      ctx.beginPath();
      ctx.arc(this.cx, this.cy, R, gc + half, gc - half + Math.PI * 2);
      ctx.stroke();
    }

    if (this.ghostLife > 0) {
      const R = this.ghostR + (1 - this.ghostLife) * this.rIn * 0.9;
      ctx.globalCompositeOperation = 'lighter';
      ctx.strokeStyle = hslCss(themeHsl(f.theme, this.ghostPos), this.ghostLife * 0.6, 25);
      ctx.lineWidth = 2 + 6 * this.ghostLife;
      ctx.beginPath();
      ctx.arc(this.cx, this.cy, R, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalCompositeOperation = 'source-over';
      this.ghostLife = Math.max(0, this.ghostLife - f.dt * 2.2);
    }
  }

  private drawCounter(ctx: CanvasRenderingContext2D, f: FrameContext): void {
    const sim = this.sim!;
    const size = this.rIn * 0.62 * (1 + 0.22 * this.pop);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `900 ${Math.round(size)}px system-ui, "Segoe UI", sans-serif`;
    ctx.fillStyle = `rgba(255,255,255,${0.22 + 0.5 * this.pop})`;
    ctx.fillText(sim.remaining.toLocaleString('en-US'), this.cx, this.cy);
    ctx.font = `700 ${Math.round(this.rIn * 0.11)}px system-ui, sans-serif`;
    ctx.fillStyle = 'rgba(255,255,255,0.35)';
    ctx.fillText(`LEVEL ${this.level}`, this.cx, this.cy + size * 0.62);
    if (this.levelBanner > 0) {
      const a = Math.min(1, this.levelBanner);
      ctx.font = `900 ${Math.round(this.rIn * 0.4)}px system-ui, sans-serif`;
      ctx.fillStyle = hslCss(themeHsl(f.theme, 0.5), a, 20);
      ctx.fillText(`LEVEL ${this.level}!`, this.cx, this.cy - this.rIn * 1.5);
    }
  }

  private drawShards(ctx: CanvasRenderingContext2D, dt: number, f: FrameContext): void {
    const g = this.sim!.o.gravity * 0.5;
    const drag = Math.exp(-dt / 0.6);
    ctx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < MAX_SHARDS; i++) {
      if (this.slife[i] <= 0) continue;
      this.slife[i] -= dt;
      this.svx[i] *= drag;
      this.svy[i] = this.svy[i] * drag + g * dt;
      this.sx[i] += this.svx[i] * dt;
      this.sy[i] += this.svy[i] * dt;
      ctx.globalAlpha = Math.max(0, Math.min(1, this.slife[i] * 2));
      ctx.fillStyle = hslCss(themeHsl(f.theme, this.spos[i]), 1, 18);
      const s = this.ssize[i];
      ctx.fillRect(this.sx[i] - s / 2, this.sy[i] - s / 2, s, s);
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }

  private drawBall(ctx: CanvasRenderingContext2D, f: FrameContext): void {
    const br = this.sim!.o.ballRadius;
    const n = this.trailLen;
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';
    for (let i = 1; i < n; i++) {
      const a = (this.trailHead - n + i - 1 + TRAIL * 2) % TRAIL;
      const b = (a + 1) % TRAIL;
      const t = i / n;
      ctx.strokeStyle = rgbCss(f.theme.glow, t * 0.55);
      ctx.lineWidth = br * 2 * t;
      ctx.beginPath();
      ctx.moveTo(this.trailX[a], this.trailY[a]);
      ctx.lineTo(this.trailX[b], this.trailY[b]);
      ctx.stroke();
    }
    const head = (this.trailHead - 1 + TRAIL) % TRAIL;
    const x = this.trailX[head];
    const y = this.trailY[head];
    const glowR = br * (3.5 + 1.5 * this.bounceGlow);
    const glow = ctx.createRadialGradient(x, y, 0, x, y, glowR);
    glow.addColorStop(0, rgbCss(f.theme.glow, 0.6));
    glow.addColorStop(1, rgbCss(f.theme.glow, 0));
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(x, y, glowR, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.arc(x, y, br, 0, Math.PI * 2);
    ctx.fill();
  }
}
