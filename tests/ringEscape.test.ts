import { describe, expect, it } from 'vitest';
import { RingEscapeSim, wrapAngle, type RingEscapeOptions } from '../src/visualizer/modes/ringEscapeSim';

const R = 130;
const base: RingEscapeOptions = {
  innerRadius: R,
  spacing: 7,
  ringCount: 100,
  ballRadius: 9,
  gravity: R * 14,
  gapAngle: 1.2,
  minSpeed: R * 7,
  maxSpeed: R * 14,
};

function run(sim: RingEscapeSim, seconds: number, onStep?: () => void) {
  const out = { breaks: 0, bounces: 0 };
  for (let t = 0; t < seconds; t += 1 / 60) {
    sim.step(1 / 60);
    for (const e of sim.events) e.type === 'break' ? out.breaks++ : out.bounces++;
    onStep?.();
  }
  return out;
}

describe('RingEscapeSim', () => {
  it('wraps angles into [-pi, pi)', () => {
    expect(Math.abs(wrapAngle(3 * Math.PI))).toBeCloseTo(Math.PI);
    expect(wrapAngle(-Math.PI / 2)).toBeCloseTo(-Math.PI / 2);
    expect(wrapAngle(2 * Math.PI + 0.1)).toBeCloseTo(0.1);
  });

  it('never escapes when the gap is away from the ball path', () => {
    // Ball dropped straight down from the centre bounces vertically; gap on the right.
    const sim = new RingEscapeSim({ ...base, gapOffset: 0, phaseStep: 0 });
    sim.reset(0, 0, 0, 0);
    let maxD = 0;
    const r = run(sim, 10, () => (maxD = Math.max(maxD, Math.hypot(sim.x, sim.y))));
    expect(r.breaks).toBe(0);
    expect(r.bounces).toBeGreaterThan(5);
    expect(sim.inner).toBe(0);
    expect(maxD).toBeLessThanOrEqual(R - base.ballRadius + 1e-6);
  });

  it('falls out through a gap at the bottom and breaks the ring', () => {
    const sim = new RingEscapeSim({ ...base, gapOffset: Math.PI / 2, phaseStep: Math.PI });
    sim.reset(0, 0, 0, 0);
    let t = 0;
    while (sim.inner === 0 && t < 1) {
      sim.step(1 / 60);
      t += 1 / 60;
    }
    expect(sim.inner).toBe(1);
    expect(t).toBeLessThan(0.5);
  });

  it('is deterministic', () => {
    const a = new RingEscapeSim(base);
    const b = new RingEscapeSim(base);
    for (const s of [a, b]) {
      s.reset(0, -R * 0.2, R * 2, -R * 1.5);
      s.omega = 2.5;
    }
    run(a, 20);
    run(b, 20);
    expect(a.x).toBe(b.x);
    expect(a.y).toBe(b.y);
    expect(a.inner).toBe(b.inner);
  });

  it('keeps breaking rings at a steady pace with bounded speed', () => {
    const sim = new RingEscapeSim(base);
    sim.reset(0, -R * 0.2, R * 2, -R * 1.5);
    sim.omega = Math.PI; // one turn per 4 beats at 120 BPM
    let maxSpeed = 0;
    let outside = false;
    run(sim, 30, () => {
      maxSpeed = Math.max(maxSpeed, sim.speed);
      if (!sim.done && Math.hypot(sim.x, sim.y) > sim.ringRadius(sim.inner) + base.ballRadius) outside = true;
    });
    expect(sim.inner).toBeGreaterThan(15);
    expect(maxSpeed).toBeLessThan(R * 16);
    expect(outside).toBe(false);
  });
});
