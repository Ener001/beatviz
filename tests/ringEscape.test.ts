import { describe, expect, it } from 'vitest';
import { RingEscapeSim, wrapAngle, type RingAim, type RingEscapeOptions } from '../src/visualizer/modes/ringEscapeSim';

const R = 130;
const base: RingEscapeOptions = {
  innerRadius: R,
  spacing: 7,
  ringCount: 1000,
  ballRadius: 9,
  gapAngle: 1.2,
  minSpeed: R * 2,
  maxSpeed: R * 12,
};

const banded: RingEscapeOptions = {
  innerRadius: R,
  spacing: R * 0.028,
  ringCount: 2000,
  ballRadius: R * 0.05,
  gapAngle: 1,
  minSpeed: R * 2,
  maxSpeed: R * 12,
  bandSize: 24,
  phaseStep: 0.03,
  bandStep: 2.3,
  variety: 1,
};

interface Run {
  sim: RingEscapeSim;
  /** Times of the first break of each pass. */
  passes: number[];
  /** Rings broken per pass. */
  streaks: number[];
  /** Bounce times. */
  bounces: number[];
  /** Largest change of direction between two consecutive steps without a bounce (rad). */
  maxTurn: number;
}

function runSynced(opts: RingEscapeOptions, aim: RingAim, bpm: number, seconds = 30): Run {
  const P = 60 / bpm;
  const sim = new RingEscapeSim(opts);
  sim.reset(0, 0, R * 1.5, -R);
  sim.omega = (2 * Math.PI) / (8 * P);
  sim.syncBeat(P, 0);
  sim.aim = aim;
  const out: Run = { sim, passes: [], streaks: [], bounces: [], maxTurn: 0 };
  for (let t = 0; t < seconds; t += 1 / 60) {
    const dir = Math.atan2(sim.vy, sim.vx);
    sim.step(1 / 60);
    let bounced = false;
    for (const e of sim.events) {
      if (e.type === 'bounce') {
        bounced = true;
        out.bounces.push(e.time);
      } else if (e.streak === 1) {
        out.passes.push(e.time);
        out.streaks.push(1);
      } else out.streaks[out.streaks.length - 1] = e.streak;
    }
    if (!bounced) out.maxTurn = Math.max(out.maxTurn, Math.abs(wrapAngle(Math.atan2(sim.vy, sim.vx) - dir)));
  }
  return out;
}

const offBeat = (t: number, P: number) => Math.min(t % P, P - (t % P));

describe('RingEscapeSim', () => {
  it('wraps angles into [-pi, pi)', () => {
    expect(Math.abs(wrapAngle(3 * Math.PI))).toBeCloseTo(Math.PI);
    expect(wrapAngle(-Math.PI / 2)).toBeCloseTo(-Math.PI / 2);
    expect(wrapAngle(2 * Math.PI + 0.1)).toBeCloseTo(0.1);
  });

  it('bounces off solid ring forever when the gap is away from the ball path', () => {
    // Vertical bounces through the centre; the gap is on the right.
    const sim = new RingEscapeSim({ ...base, gapOffset: 0, phaseStep: 0 });
    sim.reset(0, 0, 0, R * 3);
    let bounces = 0;
    let maxD = 0;
    for (let t = 0; t < 10; t += 1 / 60) {
      sim.step(1 / 60);
      bounces += sim.events.filter((e) => e.type === 'bounce').length;
      maxD = Math.max(maxD, Math.hypot(sim.x, sim.y));
    }
    expect(sim.inner).toBe(0);
    expect(bounces).toBeGreaterThan(14); // a diameter every ~0.62 s
    expect(maxD).toBeLessThanOrEqual(R - base.ballRadius + 1e-6);
  });

  it('flies straight out through aligned gaps, breaking each, then bounces on solid ring', () => {
    // Rings 0..4 have their gap at the bottom, ring 5 does not.
    const sim = new RingEscapeSim({ ...base, bandSize: 5, phaseStep: 0, bandStep: Math.PI });
    sim.reset(0, 0, 0, R * 3);
    const events: { type: string; streak: number }[] = [];
    let turned = false;
    for (let t = 0; t < 0.5; t += 1 / 240) {
      const vx = sim.vx;
      sim.step(1 / 240);
      events.push(...sim.events.map((e) => ({ type: e.type, streak: e.streak })));
      if (sim.events.length === 0 && sim.vx !== vx) turned = true;
    }
    expect(events.slice(0, 6).map((e) => e.type)).toEqual(['break', 'break', 'break', 'break', 'break', 'bounce']);
    expect(events.slice(0, 5).map((e) => e.streak)).toEqual([1, 2, 3, 4, 5]);
    expect(sim.inner).toBe(5);
    expect(turned).toBe(false);
  });

  it('is deterministic', () => {
    const a = runSynced(banded, 'gap', 128, 20).sim;
    const b = runSynced(banded, 'gap', 128, 20).sim;
    expect(a.x).toBe(b.x);
    expect(a.y).toBe(b.y);
    expect(a.inner).toBe(b.inner);
  });

  it.each([80, 120, 128, 174])('gap aim: a pass through a gap starts on (almost) every beat at %i BPM', (bpm) => {
    const P = 60 / bpm;
    const r = runSynced(base, 'gap', bpm);
    const beats = 30 / P;
    // At very fast tempos a beat is skipped now and then: when the ball has just bounced
    // right next to where the gap will be, no shot at a sane speed gets there in time.
    expect(r.passes.length).toBeGreaterThanOrEqual(bpm > 150 ? beats * 0.75 : beats - 4);
    expect(r.passes.length).toBeLessThanOrEqual(beats + 1);
    expect(Math.max(...r.passes.map((t) => offBeat(t, P)))).toBeLessThan(0.01);
    expect(r.maxTurn).toBeLessThan(1e-9); // never turns in mid-air
  });

  it('gap bands break in streaks of varying length, about one pass per beat', () => {
    const P = 60 / 125;
    const r = runSynced(banded, 'gap', 125);
    const beats = 30 / P;
    expect(r.passes.length).toBeGreaterThanOrEqual(beats * 0.85);
    expect(r.passes.length).toBeLessThanOrEqual(beats + 1);
    expect(Math.max(...r.passes.map((t) => offBeat(t, P)))).toBeLessThan(0.01);
    expect(Math.max(...r.streaks)).toBeGreaterThan(10);
    expect(Math.min(...r.streaks)).toBeLessThan(6);
    expect(new Set(r.streaks).size).toBeGreaterThan(5);
    expect(r.maxTurn).toBeLessThan(1e-9);
  });

  it("'avoid' aim bounces on solid ring on every beat and never breaks", () => {
    const P = 60 / 125;
    const r = runSynced(banded, 'avoid', 125);
    expect(r.sim.inner).toBe(0);
    expect(r.bounces.length).toBeGreaterThanOrEqual(30 / P - 2);
    expect(Math.max(...r.bounces.slice(1).map((t) => offBeat(t, P)))).toBeLessThan(0.01);
  });

  it('switching from avoid to gap breaks a ring on the beat right after the next bounce', () => {
    const P = 60 / 125;
    const r = runSynced(banded, 'avoid', 125, 10);
    const sim = r.sim;
    sim.aim = 'gap';
    let firstBounce = -1;
    let firstBreak = -1;
    for (let t = 0; t < 3 && firstBreak < 0; t += 1 / 60) {
      sim.step(1 / 60);
      for (const e of sim.events) {
        if (e.type === 'bounce' && firstBounce < 0) firstBounce = e.time;
        if (e.type === 'break' && firstBreak < 0) firstBreak = e.time;
      }
    }
    expect(firstBounce).toBeGreaterThan(0);
    expect(firstBreak).toBeGreaterThan(firstBounce);
    expect(firstBreak - firstBounce).toBeLessThan(P * 1.6);
    expect(offBeat(firstBreak, P)).toBeLessThan(0.01);
  });

  const wide: RingEscapeOptions = {
    ...banded,
    spacing: R * 0.026,
    ringCount: 3000,
    gapAngle: 1.5,
    bandSize: 150,
    phaseStep: 0.004,
    bandStep: 2.0,
    edgeJitter: 0.05,
    narrowChance: 0.004,
  };

  it('wide bands: jagged gap edges, some narrow exits, the rest wide', () => {
    const sim = new RingEscapeSim(wide);
    const widths = Array.from({ length: 3000 }, (_, j) => sim.gapWidth(j));
    const narrow = widths.filter((w) => w <= 0.35 + 1e-6).length;
    expect(narrow).toBeGreaterThan(3);
    expect(narrow).toBeLessThan(30);
    expect(Math.min(...widths.filter((w) => w > 0.35 + 1e-6))).toBeGreaterThan(0.8);
    // Neighbouring rings in a band are nearly, but not exactly, aligned.
    // (Large steps only where one band ends and the next begins.)
    const steps = Array.from({ length: 1000 }, (_, j) => Math.abs(wrapAngle(sim.gapCenter(j + 1) - sim.gapCenter(j))));
    expect(steps.filter((s) => s < 0.12).length).toBeGreaterThan(980);
    expect(new Set(steps.map((s) => s.toFixed(3))).size).toBeGreaterThan(20);
  });

  it('wide bands: drills of tens to hundreds of rings, sliding round the hole', () => {
    const P = 60 / 125;
    const sim = new RingEscapeSim(wide);
    sim.reset(0, 0, R * 1.5, -R);
    sim.omega = (2 * Math.PI) / (8 * P);
    sim.syncBeat(P, 0);
    sim.aim = 'gap';
    const streaks: number[] = [];
    const slides: number[] = [];
    let startAngle = 0;
    for (let t = 0; t < 30; t += 1 / 60) {
      sim.step(1 / 60);
      for (const e of sim.events) {
        if (e.type !== 'break') continue;
        const a = Math.atan2(e.y, e.x);
        if (e.streak === 1) {
          streaks.push(1);
          slides.push(0);
          startAngle = a;
        } else {
          streaks[streaks.length - 1] = e.streak;
          slides[slides.length - 1] = Math.abs(wrapAngle(a - startAngle));
        }
      }
    }
    expect(streaks.length).toBeGreaterThan(20);
    expect(Math.max(...streaks)).toBeGreaterThan(150);
    expect(streaks.filter((s) => s >= 20).length).toBeGreaterThan(streaks.length / 2);
    expect(Math.max(...slides)).toBeGreaterThan(0.5); // the ball follows the hole round
  });

  it('screen mapping keeps the ball continuous across breaks', () => {
    const sim = new RingEscapeSim({ ...banded, shrinkTau: 0.12 });
    sim.reset(0, 0, R * 1.5, -R);
    sim.omega = 2;
    sim.syncBeat(0.48, 0);
    sim.aim = 'gap';
    let prev = sim.toView(sim.x, sim.y);
    let maxJump = 0;
    const dt = 1 / 240;
    for (let t = 0; t < 10; t += dt) {
      sim.step(dt);
      const p = sim.toView(sim.x, sim.y);
      maxJump = Math.max(maxJump, Math.hypot(p[0] - prev[0], p[1] - prev[1]));
      prev = p;
    }
    expect(sim.inner).toBeGreaterThan(30);
    // No more than one step of travel at top speed (plus the ease).
    expect(maxJump).toBeLessThan(banded.maxSpeed * dt + 3);
  });
});
