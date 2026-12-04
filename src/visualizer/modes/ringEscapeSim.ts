/**
 * Ring Escape physics: a ball bounces under gravity inside the innermost of many concentric
 * rings. Every ring has one gap that rotates; when the ball slips out through the gap the
 * ring breaks and the ball is now inside the next ring. After a break all rings ease
 * inward so the innermost ring always returns to the same on-screen radius (the ball's
 * position is scaled with them, so it is never squeezed).
 *
 * The simulation is fully deterministic: no random numbers, no velocity kicks. Collisions
 * are elastic reflections about the radial normal, resolved in small sub-steps so the
 * ball cannot tunnel through a ring. The only external inputs are the gap rotation speed
 * (`omega`, set from the music tempo) and the time step.
 *
 * Coordinates are relative to the ring centre, +y pointing down (canvas convention).
 * Pure TypeScript with no DOM access, so it can be unit-tested.
 */

export interface RingEscapeOptions {
  /** On-screen radius of the innermost intact ring. */
  innerRadius: number;
  /** Radial distance between neighbouring rings. */
  spacing: number;
  /** Number of rings in a level. */
  ringCount: number;
  ballRadius: number;
  /** Downward acceleration (px/s^2). */
  gravity: number;
  /** Angular width of each ring's gap (rad). */
  gapAngle: number;
  /** Gap angle offset between neighbouring rings (rad); gives the spiral pattern. */
  phaseStep?: number;
  /** Gap angle of ring 0 at rotation 0 (rad; +pi/2 is straight down). */
  gapOffset?: number;
  /** After a bounce the ball leaves with at least this speed, so it never comes to rest. */
  minSpeed: number;
  maxSpeed: number;
  /** Time constant of the inward ease after a ring breaks (s). */
  shrinkTau?: number;
  /** Longest distance the ball may travel in one collision sub-step (px). */
  maxStep?: number;
}

export interface RingEvent {
  type: 'bounce' | 'break';
  ring: number;
  /** Contact point (relative to the centre). */
  x: number;
  y: number;
  /** Ball speed at the moment of the event. */
  speed: number;
}

const TAU = Math.PI * 2;

/** Wrap an angle into [-pi, pi). */
export function wrapAngle(a: number): number {
  a = (a + Math.PI) % TAU;
  if (a < 0) a += TAU;
  return a - Math.PI;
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
  /** Events produced by the last `step` call. */
  readonly events: RingEvent[] = [];

  constructor(options: RingEscapeOptions) {
    this.o = {
      phaseStep: 0.42,
      gapOffset: Math.PI / 2,
      shrinkTau: 0.07,
      maxStep: 1.5,
      ...options,
    };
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
    this.events.length = 0;
  }

  /** Current on-screen radius of ring j. */
  ringRadius(j: number): number {
    return this.o.innerRadius + (j - this.innerAnim) * this.o.spacing;
  }

  /** Centre angle of ring j's gap. Neighbouring rings rotate in opposite directions. */
  gapCenter(j: number): number {
    const dir = j % 2 === 0 ? 1 : -1;
    return this.o.gapOffset + j * this.o.phaseStep + dir * this.rotation;
  }

  step(dt: number): void {
    this.events.length = 0;
    if (dt <= 0) return;
    this.rotation = (this.rotation + this.omega * dt) % (TAU * 1000);
    this.ease(dt);

    const travel = Math.max(this.speed, Math.sqrt(2 * this.o.gravity * this.o.innerRadius)) * dt;
    const n = Math.max(1, Math.ceil(travel / this.o.maxStep));
    const h = dt / n;
    for (let i = 0; i < n; i++) {
      this.vy += this.o.gravity * h;
      this.x += this.vx * h;
      this.y += this.vy * h;
      this.collide();
    }
  }

  private ease(dt: number): void {
    if (this.innerAnim >= this.inner) return;
    const j = this.inner;
    const before = this.ringRadius(j);
    this.innerAnim += (this.inner - this.innerAnim) * (1 - Math.exp(-dt / this.o.shrinkTau));
    if (this.inner - this.innerAnim < 1e-3) this.innerAnim = this.inner;
    const k = this.ringRadius(j) / before;
    this.x *= k;
    this.y *= k;
  }

  private collide(): void {
    if (this.done) return;
    const j = this.inner;
    const R = this.ringRadius(j);
    const br = this.o.ballRadius;
    const d = Math.hypot(this.x, this.y);
    if (d + br < R) return; // not touching the ring

    const delta = wrapAngle(Math.atan2(this.y, this.x) - this.gapCenter(j));
    // The whole ball must fit through: shrink the usable gap by the ball's angular radius.
    const half = this.o.gapAngle / 2 - Math.asin(Math.min(1, br / R));
    const inGap = Math.abs(delta) <= half;

    if (d >= R) {
      // Centre is past the ring: through the gap (or the gap swept over it) -> escaped.
      this.inner++;
      this.events.push({ type: 'break', ring: j, x: this.x, y: this.y, speed: this.speed });
      return;
    }
    if (inGap) return; // passing through the opening

    // Solid ring: push back inside and reflect elastically about the radial normal.
    const nx = this.x / Math.max(1e-9, d);
    const ny = this.y / Math.max(1e-9, d);
    this.x = nx * (R - br);
    this.y = ny * (R - br);
    const vn = this.vx * nx + this.vy * ny;
    if (vn <= 0) return;
    this.vx -= 2 * vn * nx;
    this.vy -= 2 * vn * ny;
    let s = this.speed;
    const target = s < this.o.minSpeed ? this.o.minSpeed : s > this.o.maxSpeed ? this.o.maxSpeed : s;
    if (target !== s) {
      const k = target / Math.max(1e-9, s);
      this.vx *= k;
      this.vy *= k;
      s = target;
    }
    this.events.push({ type: 'bounce', ring: j, x: nx * R, y: ny * R, speed: s });
  }
}
