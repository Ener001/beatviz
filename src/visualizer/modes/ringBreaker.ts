/**
 * Mode 6: Ring Breaker — the "ball escapes 3,000 rings" format.
 *
 * A ball flies in straight lines inside the innermost of 3,000 thin concentric rings around
 * a dark core with a countdown. Each ring has a rotating gap; the gaps of hundreds of
 * neighbouring rings are lined up into wide wedges with jagged, stepped edges, and now and
 * then a ring has only a narrow exit (drawn red). When the ball gets into a gap it drills:
 * it flies on through the wedge, every ring it passes breaks (STREAK xN, sparks fly), the
 * rings stream in towards it so it seems to hover just outside the core, and it slides
 * along the hole until it meets solid ring. There it bounces back with lightning. Every
 * bounce changes the ball's colour and sends out a shockwave. When the last ring breaks:
 * ESCAPED!, a burst, and the next level.
 *
 * The physics lives in RingEscapeSim and is deterministic. The music sets the rhythm:
 * every bounce plans its next shot to land on a beat (a free-running 120 BPM clock until
 * the beat tracker locks), and the gaps rotate in tempo (one turn per 8 beats).
 *
 * Styles:
 *  - 'beat':  the ball goes for a gap on every beat;
 *  - 'vocal' (Drop): while nobody sings the music is muffled (`muffleAmount`: low-pass and
 *    a little room) and the ball only bounces off solid ring, on the beat — nothing breaks.
 *    When the voice comes in the music opens up, the very next bounce sends the ball into
 *    a gap, and it keeps drilling on every beat for as long as the voice lasts.
 */
import { hslCss, palette, rgbCss, themeHsl } from '../theme';
import type { RingStyle } from '../../config/types';
import type { FrameContext, VisualMode } from '../renderer';
import { RingEscapeSim } from './ringEscapeSim';

const RINGS_PER_LEVEL = 3000;
const TRAIL = 30;
const MAX_SHARDS = 3000;
const UNLOCKED_OMEGA = 1.6;
const UNLOCKED_PERIOD = 0.5;
const ECHO_FRAMES = 64;
const ECHO_OFFSETS = [7, 14, 21, 28];
const MAX_BOLTS = 4;
const BOLT_LINES = 7;
const BOLT_SEGMENTS = 7;
const MAX_WAVES = 10;
/** Streak length from which the bounce at the end of a drill gets lightning. */
const LIGHTNING_STREAK = 10;
/** Ball colours, cycled on every bounce (hue, saturation %, lightness %). */
const BALL_COLORS: readonly (readonly [number, number, number])[] = [
  [145, 85, 62],
  [335, 90, 70],
  [48, 100, 60],
  [192, 95, 62],
  [275, 85, 72],
  [18, 100, 62],
];

interface Bolt {
  life: number;
  /** BOLT_LINES polylines of BOLT_SEGMENTS + 1 points, as x,y pairs. */
  pts: Float32Array;
}

interface Wave {
  x: number;
  y: number;
  life: number;
  color: number;
}

export class RingBreakerMode implements VisualMode {
  readonly id = 'rings' as const;
  readonly label = 'Ring Breaker';
  readonly beatZoom = false;

  style: RingStyle = 'beat';

  private w = 0;
  private h = 0;
  private cx = 0;
  private cy = 0;
  private rIn = 0;
  private rMax = 0;
  private sim: RingEscapeSim | null = null;
  private level = 1;

  private trailX = new Float32Array(TRAIL);
  private trailY = new Float32Array(TRAIL);
  private trailHead = 0;
  private trailLen = 0;

  private shake = 0;
  private flash = 0;
  private pop = 0;
  private bounceGlow = 0;
  private banner = 0;
  private lastBeat = -1;
  private seed = 0x2545f491;

  /** Smoothed rings broken per second (drives the core bloom). */
  private breakRate = 0;
  private streakShown = 0;
  private streakTimer = 0;
  /** Length of the drill in progress (0 = not drilling). */
  private drilling = 0;
  private ballColor = 0;
  /** 0 = open, 1 = muffled no-voice section (Drop style). */
  private dream = 0;

  private readonly echoX = new Float32Array(ECHO_FRAMES);
  private readonly echoY = new Float32Array(ECHO_FRAMES);
  private echoHead = 0;
  private echoCount = 0;

  private readonly bolts: Bolt[] = Array.from({ length: MAX_BOLTS }, () => ({
    life: 0,
    pts: new Float32Array(BOLT_LINES * (BOLT_SEGMENTS + 1) * 2),
  }));
  private boltNext = 0;
  private readonly waves: Wave[] = Array.from({ length: MAX_WAVES }, () => ({ x: 0, y: 0, life: 0, color: 0 }));
  private waveNext = 0;

  // Shards and sparks, screen coordinates. spos < 0 = white spark.
  private readonly sx = new Float32Array(MAX_SHARDS);
  private readonly sy = new Float32Array(MAX_SHARDS);
  private readonly svx = new Float32Array(MAX_SHARDS);
  private readonly svy = new Float32Array(MAX_SHARDS);
  private readonly slife = new Float32Array(MAX_SHARDS);
  private readonly spos = new Float32Array(MAX_SHARDS);
  private readonly ssize = new Float32Array(MAX_SHARDS);
  private shardNext = 0;

  resize(width: number, height: number): void {
    this.w = width;
    this.h = height;
    this.cx = width / 2;
    this.cy = height / 2;
    this.rIn = Math.max(40, Math.min(width, height) * 0.15);
    this.rMax = Math.hypot(width, height) / 2 + 4;
    const r = this.rIn;
    this.sim = new RingEscapeSim({
      innerRadius: r,
      spacing: Math.max(2.2, r * 0.026),
      ringCount: RINGS_PER_LEVEL,
      ballRadius: Math.max(3, r * 0.05),
      gapAngle: 1.5,
      minSpeed: r * 2,
      maxSpeed: r * 12,
      bandSize: 150,
      phaseStep: 0.004,
      bandStep: 2.0,
      variety: 1,
      edgeJitter: 0.05,
      narrowChance: 0.004,
      shrinkTau: 0.12,
    });
    this.startLevel();
  }

  /** How muffled the playback should be (0 = open .. 1 = fully muffled). */
  get muffleAmount(): number {
    return this.style === 'vocal' ? this.dream : 0;
  }

  draw(f: FrameContext): void {
    if (!this.sim || this.w !== f.width || this.h !== f.height) this.resize(f.width, f.height);
    const sim = this.sim!;
    const { ctx, snap, theme } = f;
    const dt = Math.min(0.05, f.dt);

    // ---- music: beat clock, gap rotation, beat visuals -------------------------------
    const bpm = snap.beat.bpm;
    const locked = snap.beat.locked && bpm > 0;
    if (locked) sim.syncBeat(60 / bpm, snap.beat.beatPhase);
    else if (!sim.beatPeriod) sim.syncBeat(UNLOCKED_PERIOD, 0); // free-running clock
    const target = locked ? (Math.PI * 2 * bpm) / 480 : UNLOCKED_OMEGA;
    sim.omega += (target - sim.omega) * Math.min(1, dt * 2);
    if (snap.beat.beatCount !== this.lastBeat) {
      if (this.lastBeat >= 0) this.flash = Math.min(1, this.flash + 0.25 * (1 - this.dream));
      this.lastBeat = snap.beat.beatCount;
    }

    // ---- style: drilling vs. muffled no-voice section -----------------------------------
    // Muffling eases in, but the music opens up at once when the voice comes in.
    const calm = this.style === 'vocal' && !snap.vocalActive;
    this.dream += ((calm ? 1 : 0) - this.dream) * Math.min(1, dt / (calm ? 0.6 : 0.08));
    sim.aim = calm ? 'avoid' : 'gap'; // read at the next bounce
    sim.beatsPerShot = 1;

    // ---- physics -----------------------------------------------------------------------
    sim.step(dt);
    let broken = 0;
    for (const e of sim.events) {
      const [x, y] = sim.toView(e.x, e.y);
      if (e.type === 'break') {
        broken++;
        this.drilling = e.streak;
        this.onBreak(e.ring, e.streak, x, y);
      } else {
        this.onBounce(x, y, this.drilling);
        this.drilling = 0;
      }
    }
    if (broken > 0) {
      this.pop = 1;
      this.shake = Math.min(8, this.shake + 0.4 + Math.min(3, broken * 0.3));
      if (this.drilling >= 2) {
        this.streakShown = this.drilling;
        this.streakTimer = 1.2;
      }
    }
    this.breakRate += (broken / Math.max(1e-3, dt) - this.breakRate) * Math.min(1, dt / 0.5);
    const [bx, by] = sim.toView(sim.x, sim.y);
    this.pushTrail(this.cx + bx, this.cy + by);
    if (sim.done) this.escape();

    this.shake *= Math.exp(-dt / 0.08);
    this.flash *= Math.exp(-dt / 0.15);
    this.pop *= Math.exp(-dt / 0.12);
    this.bounceGlow *= Math.exp(-dt / 0.1);
    this.banner = Math.max(0, this.banner - dt);
    this.streakTimer = Math.max(0, this.streakTimer - dt);

    // ---- render ------------------------------------------------------------------------
    ctx.save();
    if (this.shake > 0.2) ctx.translate((this.rand() - 0.5) * this.shake * 2, (this.rand() - 0.5) * this.shake * 2);
    this.drawRings(ctx, f);
    this.drawBloom(ctx, f);
    this.drawCore(ctx, f);
    this.drawCounter(ctx);
    this.drawShards(ctx, dt, f);
    this.drawWaves(ctx, dt);
    this.drawBolts(ctx, dt);
    this.drawEchoes(ctx);
    this.drawBall(ctx);
    ctx.restore();
    this.drawBanner(ctx);

    if (this.flash > 0.02) {
      ctx.fillStyle = rgbCss(theme.glow, this.flash * 0.1);
      ctx.fillRect(0, 0, this.w, this.h);
    }
  }

  // ======================================================================= events

  private startLevel(): void {
    const r = this.rIn;
    // Same deterministic launch every level.
    this.sim!.reset(0, 0, r * 1.5, -r);
    this.trailLen = 0;
    this.echoCount = 0;
    this.breakRate = 0;
    this.drilling = 0;
  }

  /** Last ring broken: burst of colour from the core, ESCAPED!, next level. */
  private escape(): void {
    for (let i = 0; i < 600; i++) {
      const a = this.rand() * Math.PI * 2;
      const v = 150 + this.rand() * 900;
      this.spawnShard(this.cx, this.cy, Math.cos(a) * v, Math.sin(a) * v, 0.8 + this.rand() * 1.4, this.rand(), 2 + this.rand() * 3);
    }
    this.flash = 1;
    this.shake = 12;
    this.banner = 2.2;
    this.level++;
    this.startLevel();
  }

  private rand(): number {
    let s = this.seed;
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    this.seed = s;
    return (s >>> 0) / 4294967296;
  }

  private onBreak(ring: number, streak: number, x: number, y: number): void {
    const sim = this.sim!;
    const pos = this.ringPos(ring);
    if (streak === 1) {
      // First ring of a pass: it shatters all the way round.
      const R = sim.ringRadius(ring);
      const gc = sim.gapCenter(ring);
      const half = sim.gapWidth(ring) / 2;
      for (let i = 0; i < 48; i++) {
        const a = gc + half + ((i + this.rand()) / 48) * (Math.PI * 2 - 2 * half);
        const v = 60 + this.rand() * 220;
        this.spawnShard(this.cx + Math.cos(a) * R, this.cy + Math.sin(a) * R, Math.cos(a) * v, Math.sin(a) * v, 0.4 + this.rand() * 0.5, pos, 1 + this.rand() * 1.6);
      }
      return;
    }
    // Drilling: sparks spray back from where the ball cuts through.
    const d = Math.max(1, Math.hypot(x, y));
    for (let i = 0; i < 3; i++) {
      const a = Math.atan2(y / d, x / d) + Math.PI + (this.rand() - 0.5) * 2.4;
      const v = 120 + this.rand() * 380;
      this.spawnShard(this.cx + x, this.cy + y, Math.cos(a) * v, Math.sin(a) * v, 0.25 + this.rand() * 0.35, i === 0 ? pos : -1, 1 + this.rand() * 1.4);
    }
  }

  /** Every bounce: new ball colour and a shockwave; the end of a drill adds lightning. */
  private onBounce(x: number, y: number, streak: number): void {
    this.bounceGlow = 1;
    this.ballColor = (this.ballColor + 1) % BALL_COLORS.length;
    const wv = this.waves[this.waveNext];
    this.waveNext = (this.waveNext + 1) % MAX_WAVES;
    wv.x = this.cx + x;
    wv.y = this.cy + y;
    wv.life = 1;
    wv.color = this.ballColor;
    if (streak < LIGHTNING_STREAK) return;

    this.shake = Math.min(12, this.shake + 5);
    this.flash = Math.min(1, this.flash + 0.5);
    const b = this.bolts[this.boltNext];
    this.boltNext = (this.boltNext + 1) % MAX_BOLTS;
    b.life = 1;
    const d = Math.max(1, Math.hypot(x, y));
    const out = Math.atan2(y / d, x / d);
    const len = this.rIn * (0.6 + Math.min(0.8, streak / 150));
    let k = 0;
    for (let l = 0; l < BOLT_LINES; l++) {
      // Bolts fork outward into the rings and back into the core.
      let a = out + (l % 2 === 0 ? 0 : Math.PI) + (this.rand() - 0.5) * 1.6;
      let px = this.cx + x;
      let py = this.cy + y;
      b.pts[k++] = px;
      b.pts[k++] = py;
      for (let s = 0; s < BOLT_SEGMENTS; s++) {
        a += (this.rand() - 0.5) * 1.2;
        const seg = (len / BOLT_SEGMENTS) * (0.4 + this.rand());
        px += Math.cos(a) * seg;
        py += Math.sin(a) * seg;
        b.pts[k++] = px;
        b.pts[k++] = py;
      }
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
    this.echoX[this.echoHead] = x;
    this.echoY[this.echoHead] = y;
    this.echoHead = (this.echoHead + 1) % ECHO_FRAMES;
    this.echoCount = Math.min(ECHO_FRAMES, this.echoCount + 1);
    this.trailX[this.trailHead] = x;
    this.trailY[this.trailHead] = y;
    this.trailHead = (this.trailHead + 1) % TRAIL;
    this.trailLen = Math.min(TRAIL, this.trailLen + 1);
  }

  /** Colour position of ring j: by its index, so colour bands travel inward. */
  private ringPos(j: number): number {
    return (j % 300) / 300;
  }

  private ballCss(alpha: number, light = 0): string {
    const [h, s, l] = BALL_COLORS[this.ballColor];
    return `hsla(${h}, ${s}%, ${Math.min(97, l + light)}%, ${alpha})`;
  }

  // ======================================================================== drawing

  private drawRings(ctx: CanvasRenderingContext2D, f: FrameContext): void {
    const sim = this.sim!;
    const spec = f.snap.spectrum;
    const pulse = f.snap.beatPulse;
    const narrow = sim.o.gapAngle * 0.5;
    const last = sim.o.ringCount - 1;
    const dim = 8 * this.dream;
    ctx.lineCap = 'butt';
    for (let j = sim.inner; j <= last; j++) {
      const R = sim.ringRadius(j);
      if (R > this.rMax) break;
      if (R <= 0) continue;
      const depth = (R - this.rIn) / Math.max(1, this.rMax - this.rIn); // 0 inner .. 1 edge
      const v = spec[Math.min(spec.length - 1, Math.floor(depth * (spec.length - 1)))] ?? 0;
      const isInner = j === sim.inner;
      const gw = sim.gapWidth(j);
      const stripe = j % 2 === 0 ? 10 : -6; // light/dark stripes, like fine engraved rings
      const light = -4 + stripe + 24 * v + 10 * pulse + (isInner ? 22 + 20 * this.bounceGlow : 0) - dim;
      ctx.strokeStyle =
        gw < narrow
          ? `hsla(0, 90%, ${Math.max(30, Math.min(80, 52 + light * 0.5)).toFixed(0)}%, 1)` // narrow exit: red
          : hslCss(themeHsl(f.theme, this.ringPos(j)), isInner ? 1 : 0.92, light);
      ctx.lineWidth = isInner ? 2.4 : 1.4;
      const gc = sim.gapCenter(j);
      ctx.beginPath();
      ctx.arc(this.cx, this.cy, R, gc + gw / 2, gc - gw / 2 + Math.PI * 2);
      ctx.stroke();
    }

    // Muffled section: a faint, slightly larger echo of the inner rings.
    if (this.dream > 0.03) {
      ctx.globalCompositeOperation = 'lighter';
      for (let j = sim.inner; j < Math.min(last + 1, sim.inner + 40); j += 2) {
        const R = sim.ringRadius(j) * (1 + 0.03 * this.dream);
        if (R > this.rMax) break;
        const gw = sim.gapWidth(j);
        ctx.strokeStyle = hslCss(themeHsl(f.theme, this.ringPos(j)), 0.14 * this.dream, 10);
        ctx.lineWidth = 4;
        const gc = sim.gapCenter(j);
        ctx.beginPath();
        ctx.arc(this.cx, this.cy, R, gc + gw / 2, gc - gw / 2 + Math.PI * 2);
        ctx.stroke();
      }
      ctx.globalCompositeOperation = 'source-over';
    }
  }

  /** Dark core inside the innermost ring (drawn over the bloom so it stays dark). */
  private drawCore(ctx: CanvasRenderingContext2D, f: FrameContext): void {
    const sim = this.sim!;
    ctx.fillStyle = rgbCss(f.theme.background, 0.92);
    ctx.beginPath();
    ctx.arc(this.cx, this.cy, Math.max(0, sim.ringRadius(sim.inner) - 1.5), 0, Math.PI * 2);
    ctx.fill();
  }

  /** Bright bloom around the core while rings are breaking fast. */
  private drawBloom(ctx: CanvasRenderingContext2D, f: FrameContext): void {
    const a = Math.min(0.55, this.breakRate / 160) * (1 - this.dream);
    if (a < 0.01) return;
    const R = this.rIn * 3.2;
    const g = ctx.createRadialGradient(this.cx, this.cy, this.rIn * 0.6, this.cx, this.cy, R);
    g.addColorStop(0, `rgba(255,255,255,${a})`);
    g.addColorStop(0.35, rgbCss(f.theme.glow, a * 0.6));
    g.addColorStop(1, rgbCss(f.theme.glow, 0));
    ctx.globalCompositeOperation = 'lighter';
    ctx.fillStyle = g;
    ctx.fillRect(this.cx - R, this.cy - R, R * 2, R * 2);
    ctx.globalCompositeOperation = 'source-over';
  }

  private drawCounter(ctx: CanvasRenderingContext2D): void {
    const sim = this.sim!;
    const size = this.rIn * 0.42 * (1 + 0.1 * this.pop);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `900 ${Math.round(size)}px system-ui, "Segoe UI", sans-serif`;
    ctx.fillStyle = `rgba(255,255,255,${0.45 + 0.4 * this.pop})`;
    ctx.fillText(sim.remaining.toLocaleString('en-US'), this.cx, this.cy);
    if (this.streakTimer > 0) {
      ctx.font = `800 ${Math.round(this.rIn * 0.12)}px system-ui, sans-serif`;
      ctx.fillStyle = `rgba(255,255,255,${Math.min(1, this.streakTimer * 2)})`;
      ctx.fillText(`STREAK x${this.streakShown}`, this.cx, this.cy + size * 0.68);
    } else {
      ctx.font = `700 ${Math.round(this.rIn * 0.09)}px system-ui, sans-serif`;
      ctx.fillStyle = 'rgba(255,255,255,0.32)';
      ctx.fillText(`LEVEL ${this.level}`, this.cx, this.cy + size * 0.68);
    }
    if (this.style === 'vocal') {
      ctx.font = `800 ${Math.round(this.rIn * 0.085)}px system-ui, sans-serif`;
      ctx.fillStyle = this.dream > 0.5 ? `rgba(180,200,255,${0.3 + 0.4 * this.dream})` : 'rgba(255,255,255,0.5)';
      ctx.fillText(this.dream > 0.5 ? 'MUFFLED' : 'DROP', this.cx, this.cy - size * 0.7);
    }
  }

  private drawBanner(ctx: CanvasRenderingContext2D): void {
    if (this.banner <= 0) return;
    const a = Math.min(1, this.banner);
    const grow = 1 + (2.2 - this.banner) * 0.08;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `900 ${Math.round(this.rIn * 0.45 * grow)}px system-ui, sans-serif`;
    ctx.lineWidth = 6;
    ctx.strokeStyle = `rgba(0,0,0,${a * 0.6})`;
    ctx.strokeText('ESCAPED!', this.cx, this.cy - this.rIn * 1.6);
    ctx.fillStyle = `rgba(255,255,255,${a})`;
    ctx.fillText('ESCAPED!', this.cx, this.cy - this.rIn * 1.6);
    ctx.font = `800 ${Math.round(this.rIn * 0.16)}px system-ui, sans-serif`;
    ctx.fillText(`LEVEL ${this.level}`, this.cx, this.cy - this.rIn * 1.1);
  }

  private drawShards(ctx: CanvasRenderingContext2D, dt: number, f: FrameContext): void {
    const drag = Math.exp(-dt / 0.6);
    const colors = palette(f.theme, 32, 1, 22);
    ctx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < MAX_SHARDS; i++) {
      if (this.slife[i] <= 0) continue;
      this.slife[i] -= dt;
      this.svx[i] *= drag;
      this.svy[i] *= drag;
      this.sx[i] += this.svx[i] * dt;
      this.sy[i] += this.svy[i] * dt;
      ctx.globalAlpha = Math.max(0, Math.min(1, this.slife[i] * 2));
      ctx.fillStyle = this.spos[i] < 0 ? '#fff' : colors[Math.min(31, Math.floor(this.spos[i] * 32))];
      const s = this.ssize[i];
      ctx.fillRect(this.sx[i] - s / 2, this.sy[i] - s / 2, s, s);
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
  }

  private drawWaves(ctx: CanvasRenderingContext2D, dt: number): void {
    for (const wv of this.waves) {
      if (wv.life <= 0) continue;
      wv.life -= dt / 0.45;
      const life = Math.max(0, wv.life);
      const [h, s, l] = BALL_COLORS[wv.color];
      ctx.strokeStyle = `hsla(${h}, ${s}%, ${l + 10}%, ${life * 0.8})`;
      ctx.lineWidth = 1 + 2.5 * life;
      ctx.beginPath();
      ctx.arc(wv.x, wv.y, this.rIn * (0.05 + 0.45 * Math.sqrt(1 - life)), 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  private drawBolts(ctx: CanvasRenderingContext2D, dt: number): void {
    ctx.lineJoin = 'miter';
    ctx.globalCompositeOperation = 'lighter';
    const per = (BOLT_SEGMENTS + 1) * 2;
    for (const b of this.bolts) {
      if (b.life <= 0) continue;
      b.life -= dt / 0.35;
      const a = Math.max(0, b.life);
      const passes: readonly (readonly [number, string])[] = [
        [6, this.ballCss(a * 0.35, 10)],
        [1.6, `rgba(255,255,255,${a})`],
      ];
      for (const [width, color] of passes) {
        ctx.lineWidth = width;
        ctx.strokeStyle = color;
        ctx.beginPath();
        for (let l = 0; l < BOLT_LINES; l++) {
          const o = l * per;
          ctx.moveTo(b.pts[o], b.pts[o + 1]);
          for (let s = 1; s <= BOLT_SEGMENTS; s++) ctx.lineTo(b.pts[o + s * 2], b.pts[o + s * 2 + 1]);
        }
        ctx.stroke();
      }
    }
    ctx.globalCompositeOperation = 'source-over';
  }

  /** Echo copies of the ball trailing behind it (muffled section only). */
  private drawEchoes(ctx: CanvasRenderingContext2D): void {
    if (this.dream < 0.03) return;
    const br = this.sim!.o.ballRadius;
    ctx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < ECHO_OFFSETS.length; i++) {
      const off = ECHO_OFFSETS[i];
      if (off >= this.echoCount) break;
      const k = (this.echoHead - 1 - off + ECHO_FRAMES * 2) % ECHO_FRAMES;
      ctx.fillStyle = this.ballCss(this.dream * 0.4 * (1 - i / ECHO_OFFSETS.length));
      ctx.beginPath();
      ctx.arc(this.echoX[k], this.echoY[k], br * (1 + 0.3 * (i + 1)), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalCompositeOperation = 'source-over';
  }

  private drawBall(ctx: CanvasRenderingContext2D): void {
    const br = this.sim!.o.ballRadius;
    const n = this.trailLen;
    ctx.lineCap = 'round';
    // Trail in the ball's colour, oldest -> newest.
    for (let i = 1; i < n; i++) {
      const a = (this.trailHead - n + i - 1 + TRAIL * 2) % TRAIL;
      const b = (a + 1) % TRAIL;
      const t = i / n;
      ctx.strokeStyle = this.ballCss(t * 0.8, 10);
      ctx.lineWidth = br * 1.3 * t;
      ctx.beginPath();
      ctx.moveTo(this.trailX[a], this.trailY[a]);
      ctx.lineTo(this.trailX[b], this.trailY[b]);
      ctx.stroke();
    }
    const head = (this.trailHead - 1 + TRAIL) % TRAIL;
    const x = this.trailX[head];
    const y = this.trailY[head];
    const glowR = br * (3 + 1.5 * this.bounceGlow + (this.drilling > 0 ? 1.5 : 0));
    const glow = ctx.createRadialGradient(x, y, 0, x, y, glowR);
    glow.addColorStop(0, this.ballCss(0.6, 10));
    glow.addColorStop(1, this.ballCss(0));
    ctx.globalCompositeOperation = 'lighter';
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(x, y, glowR, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = this.ballCss(1, 15);
    ctx.beginPath();
    ctx.arc(x, y, br, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.beginPath();
    ctx.arc(x - br * 0.3, y - br * 0.3, br * 0.4, 0, Math.PI * 2);
    ctx.fill();
  }
}
