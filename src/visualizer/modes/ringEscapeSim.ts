/**
 * Ring Escape physics: a ball flies in straight lines (no gravity) inside the innermost of
 * many concentric rings. Every ring has one gap that rotates. When the ball reaches the
 * innermost ring inside its gap, the ring breaks and the ball simply keeps flying: if the
 * next ring's gap is lined up too it breaks as well (a streak), and so on until the ball
 * meets solid ring, where it bounces. The ball never changes direction in mid-air.
 *
 * Physics frame: the innermost intact ring always has radius `innerRadius` (ring j sits at
 * innerRadius + (j - inner) * spacing). On a break every ring moves in by one spacing at
 * once, so the ball is moved in radially by the same amount (its direction and speed stay
 * the same). On screen the rings ease inward instead; `toView` applies the same radial
 * offset to the ball, so ball and rings stay exactly in step and nothing jumps.
 *
 * Beat sync: when a beat period is set, every bounce plans the next shot so that its
 * landing happens exactly on a beat. A shot is one straight chord, or a few equal chords
 * with plain reflections in between (inside a circle, reflection keeps the chord angle,
 * so the landing time stays exact). Aims:
 *  - 'gap': land inside the gap as it will be at that beat, so a ring breaks on the beat;
 *    the in-between bounces only touch solid ring;
 *  - 'avoid': land on solid ring on the beat (no ring breaks), close to where a plain
 *    reflection would have gone;
 *  - 'natural': land on the beat close to the plain reflection, wherever that is.
 * Without a beat period the bounce is a plain elastic reflection.
 *
 * Gap layout: rings come in bands of `bandSize` neighbours whose gaps are nearly aligned
 * (each ring `phaseStep` further round), so the gaps of a band form a wedge or spiral arm;
 * bands are offset by `bandStep` and rotate in alternating directions. Each band has its
 * own gap width; `edgeJitter` shifts every ring's gap edges a little (jagged, stepped
 * wedge edges) and `narrowChance` makes the odd ring a narrow exit that ends a streak
 * unless the ball is lined up with it.
 *
 * While the ball drills through a band it keeps its velocity, and since every break moves
 * it back in by one spacing, its tangential motion makes it slide round the edge of the
 * hole, following the tunnel until it meets solid ring.
 *
 * Deterministic: no random numbers. Collisions are resolved in small sub-steps so the ball
 * cannot tunnel through a ring. Inputs: gap rotation speed (`omega`), beat clock
 * (`syncBeat`), aim and the time step.
 *
 * Coordinates are relative to the ring centre, +y pointing down (canvas convention).
 * Pure TypeScript with no DOM access, so it can be unit-tested.
 */

export interface RingEscapeOptions {
  /** Radius of the innermost intact ring. */
  innerRadius: number;
  /** Radial distance between neighbouring rings. */
  spacing: number;
  /** Number of rings in a level. */
  ringCount: number;
  ballRadius: number;
  /** Angular width of each ring's gap (rad). */
  gapAngle: number;
  /** Gap angle offset between neighbouring rings within a band (rad). */
  phaseStep?: number;
  /** Rings per band of (nearly) aligned gaps. 1 = every ring is its own band. */
  bandSize?: number;
  /** Gap angle offset between neighbouring bands (rad). Defaults to phaseStep. */
  bandStep?: number;
  /** 0..1: how much band sizes, in-band steps and gap widths vary from band to band. */
  variety?: number;
  /** Random offset (rad, +-) of each ring's gap centre and width: jagged wedge edges. */
  edgeJitter?: number;
  /** Probability that a ring gets a narrow exit of `narrowGap` rad instead. */
  narrowChance?: number;
  narrowGap?: number;
  /** Gap angle of ring 0 at rotation 0 (rad; +pi/2 is straight down). */
  gapOffset?: number;
  /** Planned shots never fly slower than this (px/s); unsynced bounces are clamped to it. */
  minSpeed: number;
  maxSpeed: number;
  /** Time constant of the on-screen inward ease after a ring breaks (s). */
  shrinkTau?: number;
  /** Longest distance the ball may travel in one collision sub-step (px). */
  maxStep?: number;
  /** A planned shot never lasts less than this (s); otherwise it aims at the next beat. */
  minFlight?: number;
  /** Smallest central angle a planned chord may span (rad): flatter chords graze the ring. */
  minChord?: number;
}

export interface RingEvent {
  type: 'bounce' | 'break';
  ring: number;
  /** Contact point on the ring (physics frame, relative to the centre). */
  x: number;
  y: number;
  /** Ball speed at the moment of the event. */
  speed: number;
  /** For breaks: position in the current streak (1 = first ring of this pass). */
  streak: number;
  /** Simulation time of the event (s). */
  time: number;
}

export type RingAim = 'natural' | 'gap' | 'avoid';

const TAU = Math.PI * 2;
const AIM_CANDIDATES = 96;
const MAX_CHORDS = 4;
/** Extra clearance (rad) between a planned solid landing and the gap edge. */
const SOLID_MARGIN = 0.12;

/** Deterministic hash of an integer to [0, 1). */
function hash01(i: number): number {
  let x = (i * 0x9e3779b1) | 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

/** Wrap an angle into [-pi, pi). */
export function wrapAngle(a: number): number {
  a = (a + Math.PI) % TAU;
  if (a < 0) a += TAU;
  return a - Math.PI;
}

interface Shot {
  vx: number;
  vy: number;
  chords: number;
}

export class RingEscapeSim {
  readonly o: Required<RingEscapeOptions>;
  x = 0;
  y = 0;
  vx = 0;
  vy = 0;
  /** Index of the innermost intact ring (== number of rings broken so far). */
  inner = 0;
  /** Eased copy of `inner` that drives the on-screen ring radii. */
  innerAnim = 0;
  /** Accumulated gap rotation (rad). */
  rotation = 0;
  /** Gap rotation speed (rad/s). Set by the caller (tempo-synced). */
  omega = 0;
  /** Simulation clock (s). */
  time = 0;
  /** Beat period (s); 0 disables beat-synced bounces. */
  beatPeriod = 0;
  /** Simulation time of the next beat. */
  nextBeat = 0;
  /** Where beat-synced shots land (see header). Read at each bounce. */
  aim: RingAim = 'natural';
  /** Beats per planned shot (2 = half time). Read at each bounce. */
  beatsPerShot = 1;
  /** Events produced by the last `step` call. */
  readonly events: RingEvent[] = [];

  private gapBase = new Float32Array(0);
  private gapW = new Float32Array(0);
  private gapDir = new Int8Array(0);
  /** Rings broken since the last bounce. */
  private streak = 0;
  /** Plain reflections still to come in the current multi-chord shot. */
  private chordsLeft = 0;

  constructor(options: RingEscapeOptions) {
    this.o = {
      phaseStep: 0.42,
      gapOffset: Math.PI / 2,
      shrinkTau: 0.07,
      maxStep: 1.5,
      minFlight: 0.12,
      minChord: 0.6,
      bandSize: 1,
      bandStep: options.phaseStep ?? 0.42,
      variety: 0,
      edgeJitter: 0,
      narrowChance: 0,
      narrowGap: 0.35,
      ...options,
    };
    this.layout();
  }

  get done(): boolean {
    return this.inner >= this.o.ringCount;
  }

  get remaining(): number {
    return Math.max(0, this.o.ringCount - this.inner);
  }

  get speed(): number {
    return Math.hypot(this.vx, this.vy);
  }

  /** Place the ball and reset the level. */
  reset(x = 0, y = 0, vx = 0, vy = 0): void {
    this.x = x;
    this.y = y;
    this.vx = vx;
    this.vy = vy;
    this.inner = 0;
    this.innerAnim = 0;
    this.rotation = 0;
    this.streak = 0;
    this.chordsLeft = 0;
    this.events.length = 0;
  }

  /**
   * Align the beat clock: `period` in seconds (0 = off), `phase` in [0, 1) = how far we
   * are into the current beat right now.
   */
  syncBeat(period: number, phase: number): void {
    this.beatPeriod = period > 0 ? period : 0;
    if (this.beatPeriod > 0) this.nextBeat = this.time + (1 - Math.min(1, Math.max(0, phase))) * period;
  }

  /** On-screen (eased) radius of ring j. */
  ringRadius(j: number): number {
    return this.o.innerRadius + (j - this.innerAnim) * this.o.spacing;
  }

  /** Physics radius of ring j (the innermost intact ring is always at innerRadius). */
  physRadius(j: number): number {
    return this.o.innerRadius + (j - this.inner) * this.o.spacing;
  }

  /** Radial offset from physics to screen (the part of the inward ease still to come). */
  get viewOffset(): number {
    return (this.inner - this.innerAnim) * this.o.spacing;
  }

  /**
   * Map a physics-frame point to the screen frame (relative to the centre). Near the rings
   * (where breaks happen) the radial offset applies in full, so breaks are seamless; it
   * fades out towards the centre so the mapping stays smooth there.
   */
  toView(x: number, y: number): [number, number] {
    const d = Math.hypot(x, y);
    if (d < 1e-9) return [x, y];
    const outer = this.o.innerRadius - this.o.ballRadius - this.o.spacing;
    const inner = outer * 0.3;
    const u = Math.min(1, Math.max(0, (d - inner) / (outer - inner)));
    const k = (d + this.viewOffset * u * u * (3 - 2 * u)) / d;
    return [x * k, y * k];
  }

  /** Centre angle of ring j's gap now. */
  gapCenter(j: number): number {
    return this.gapCenterAt(j, this.rotation);
  }

  private gapCenterAt(j: number, rotation: number): number {
    const k = Math.min(this.gapBase.length - 1, Math.max(0, j));
    return this.o.gapOffset + this.gapBase[k] + this.gapDir[k] * rotation;
  }

  /** Angular width of ring j's gap (rad). */
  gapWidth(j: number): number {
    return this.gapW[Math.min(this.gapW.length - 1, Math.max(0, j))];
  }

  /** Gap centre of ring j `dt` seconds from now. */
  private gapAtTime(j: number, dt: number): number {
    return this.gapCenterAt(j, this.rotation + this.omega * dt);
  }

  /** Precompute every ring's gap angle (at rotation 0) and spin direction. */
  private layout(): void {
    const n = Math.max(1, this.o.ringCount);
    this.gapBase = new Float32Array(n);
    this.gapW = new Float32Array(n);
    this.gapDir = new Int8Array(n);
    const jit = this.o.edgeJitter;
    const v = Math.min(1, Math.max(0, this.o.variety));
    const mean = Math.max(1, this.o.bandSize);
    let j = 0;
    let band = 0;
    let phase = 0;
    while (j < n) {
      const h1 = hash01(band * 2 + 1);
      const h2 = hash01(band * 2 + 2);
      const size = Math.max(1, Math.round(mean * (1 + v * (h1 * 1.2 - 0.6))));
      const step = this.o.phaseStep * (1 + v * (h2 * 1.4 - 0.7));
      const width = this.o.gapAngle * (1 + v * (hash01(band * 2 + 7919) * 0.8 - 0.4));
      const dir = band % 2 === 0 ? 1 : -1;
      for (let i = 0; i < size && j < n; i++, j++) {
        this.gapBase[j] = phase + i * step + (jit > 0 ? jit * (hash01(j * 3 + 101) * 2 - 1) : 0);
        let w = width + (jit > 0 ? jit * (hash01(j * 3 + 102) * 2 - 1) : 0);
        if (this.o.narrowChance > 0 && hash01(j * 3 + 103) < this.o.narrowChance) w = Math.min(w, this.o.narrowGap);
        this.gapW[j] = Math.max(0.05, w);
        this.gapDir[j] = dir;
      }
      phase += this.o.bandStep;
      band++;
    }
  }

  step(dt: number): void {
    this.events.length = 0;
    if (dt <= 0) return;
    this.ease(dt);
    const n = Math.max(1, Math.ceil((this.speed * dt) / this.o.maxStep));
    const h = dt / n;
    for (let i = 0; i < n; i++) {
      this.time += h;
      this.rotation = (this.rotation + this.omega * h) % (TAU * 1000);
      if (this.beatPeriod > 0) while (this.nextBeat <= this.time) this.nextBeat += this.beatPeriod;
      this.x += this.vx * h;
      this.y += this.vy * h;
      this.collide();
    }
  }

  private ease(dt: number): void {
    if (this.innerAnim >= this.inner) return;
    this.innerAnim += (this.inner - this.innerAnim) * (1 - Math.exp(-dt / this.o.shrinkTau));
    if (this.inner - this.innerAnim < 1e-3) this.innerAnim = this.inner;
  }

  /** Usable half-width of ring j's gap for the ball's centre (the whole ball must fit). */
  private gapHalf(j: number): number {
    return this.gapWidth(j) / 2 - Math.asin(Math.min(1, this.o.ballRadius / this.o.innerRadius));
  }

  private collide(): void {
    if (this.done) return;
    const R = this.o.innerRadius;
    const rc = R - this.o.ballRadius;
    const d = Math.hypot(this.x, this.y);
    if (d < rc) return; // not touching the innermost ring

    const nx = this.x / Math.max(1e-9, d);
    const ny = this.y / Math.max(1e-9, d);
    const vn = this.vx * nx + this.vy * ny;
    if (vn <= 0) return; // already heading back in
    const angle = Math.atan2(ny, nx);

    if (Math.abs(wrapAngle(angle - this.gapCenter(this.inner))) <= this.gapHalf(this.inner)) {
      // Through the gap: the ring breaks and the ball flies on unchanged. Every ring moves
      // in by one spacing, so move the ball in radially by the same amount.
      this.streak++;
      this.events.push({ type: 'break', ring: this.inner, x: nx * R, y: ny * R, speed: this.speed, time: this.time, streak: this.streak });
      this.inner++;
      this.chordsLeft = 0;
      const k = (d - this.o.spacing) / d;
      this.x *= k;
      this.y *= k;
      return;
    }

    // Solid ring: put the ball on the contact circle and reflect.
    this.x = nx * rc;
    this.y = ny * rc;
    this.vx -= 2 * vn * nx;
    this.vy -= 2 * vn * ny;
    this.streak = 0;
    if (this.chordsLeft > 0) {
      this.chordsLeft--; // middle of a planned multi-chord shot: the reflection is the plan
    } else if (!(this.beatPeriod > 0 && this.plan(rc))) {
      this.clampSpeed();
    }
    this.events.push({ type: 'bounce', ring: this.inner, x: nx * R, y: ny * R, speed: this.speed, time: this.time, streak: 0 });
  }

  private clampSpeed(): void {
    const s = this.speed;
    const target = Math.min(this.o.maxSpeed, Math.max(this.o.minSpeed, s));
    if (s < 1e-9) {
      this.vx = -this.x;
      this.vy = -this.y;
      const l = Math.hypot(this.vx, this.vy) || 1;
      this.vx = (this.vx / l) * target;
      this.vy = (this.vy / l) * target;
    } else if (target !== s) {
      this.vx *= target / s;
      this.vy *= target / s;
    }
  }

  /** Plan the shot from the contact circle `rc` so it lands on a beat. */
  private plan(rc: number): boolean {
    const P = this.beatPeriod;
    let T = this.nextBeat - this.time;
    while (T < this.o.minFlight) T += P;
    T += (Math.max(1, Math.round(this.beatsPerShot)) - 1) * P;
    for (let tries = 0; tries < 3; tries++, T += P) {
      const shot = this.aim === 'gap' ? this.planGap(rc, T) : this.planLanding(rc, T, this.aim === 'avoid');
      if (shot) return this.take(shot);
    }
    // Gap unreachable for now: at least keep the beat.
    return this.take(this.planLanding(rc, T - 3 * P, false));
  }

  private take(s: Shot | null): boolean {
    if (!s) return false;
    this.vx = s.vx;
    this.vy = s.vy;
    this.chordsLeft = s.chords - 1;
    return true;
  }

  /** Velocity of the first of `n` equal chords of central angle `delta` lasting T in all. */
  private chordShot(rc: number, a: number, delta: number, n: number, T: number): Shot | null {
    const speed = (n * 2 * rc * Math.abs(Math.sin(delta / 2))) / T;
    if (speed < this.o.minSpeed || speed > this.o.maxSpeed) return null;
    const t1 = T / n;
    return {
      vx: (Math.cos(a + delta) * rc - this.x) / t1,
      vy: (Math.sin(a + delta) * rc - this.y) / t1,
      chords: n,
    };
  }

  /** True if angle `b` is on solid ring (clear of the gap) `dt` seconds from now. */
  private solidAt(b: number, dt: number): boolean {
    const keepOut = this.gapWidth(this.inner) / 2 + Math.asin(Math.min(1, this.o.ballRadius / this.o.innerRadius)) + SOLID_MARGIN;
    return Math.abs(wrapAngle(b - this.gapAtTime(this.inner, dt))) > keepOut;
  }

  /**
   * Shot that enters the gap exactly T seconds from now: 1..MAX_CHORDS equal chords whose
   * in-between bounces hit solid ring. Prefers few chords and wide (fast, steep) chords.
   */
  private planGap(rc: number, T: number): Shot | null {
    const a = Math.atan2(this.y, this.x);
    const g = this.gapAtTime(this.inner, T);
    const aimHalf = 0.5 * Math.max(0, this.gapHalf(this.inner));
    let best: Shot | null = null;
    let bestScore = Infinity;
    for (const off of [0, 0.5 * aimHalf, -0.5 * aimHalf, aimHalf, -aimHalf]) {
      const D = wrapAngle(g + off - a);
      for (let n = 1; n <= MAX_CHORDS; n++) {
        for (let m = 0; m < n; m++) {
          const delta = wrapAngle((D + TAU * m) / n);
          // Short chords are allowed here (half the usual minimum) so the gap is not
          // missed when it is close by and the beat is near.
          if (Math.abs(delta) < 0.5 * this.o.minChord) continue;
          const score = n + 0.4 * (Math.PI - Math.abs(delta)) + Math.abs(off);
          if (score >= bestScore) continue;
          let clear = true;
          for (let i = 1; i < n && clear; i++) clear = this.solidAt(a + i * delta, (i * T) / n);
          if (!clear) continue;
          const shot = this.chordShot(rc, a, delta, n, T);
          if (!shot) continue;
          best = shot;
          bestScore = score;
        }
      }
    }
    return best;
  }

  /**
   * One chord landing T seconds from now, as close as possible to where the plain
   * reflection (already applied to the velocity) would land; with `avoid`, only on solid
   * ring.
   */
  private planLanding(rc: number, T: number, avoid: boolean): Shot | null {
    const a = Math.atan2(this.y, this.x);
    let natural = Math.PI;
    const v2 = this.vx * this.vx + this.vy * this.vy;
    if (v2 > 1e-9) {
      const t = (-2 * (this.x * this.vx + this.y * this.vy)) / v2;
      if (t > 0) natural = wrapAngle(Math.atan2(this.y + this.vy * t, this.x + this.vx * t) - a);
    }
    for (let i = 0; i < AIM_CANDIDATES; i++) {
      const delta = wrapAngle(natural + ((i % 2 === 0 ? 1 : -1) * Math.ceil(i / 2) * TAU) / AIM_CANDIDATES);
      if (Math.abs(delta) < this.o.minChord) continue;
      if (avoid && !this.solidAt(a + delta, T)) continue;
      const shot = this.chordShot(rc, a, delta, 1, T);
      if (shot) return shot;
    }
    return null;
  }
}
