import { describe, expect, it } from 'vitest';
import {
  AutoGain,
  EnvelopeFollower,
  PeakHoldBank,
  PulseEnvelope,
  TransientSustainSplitter,
  smoothingCoefficient,
} from '../src/dsp_analyzer/envelope';

const DT = 256 / 48000;

function run(steps: number, fn: () => void) {
  for (let i = 0; i < steps; i++) fn();
}

describe('envelopes', () => {
  it('one-pole step response reaches 1 - 1/e after one time constant, independent of dt', () => {
    for (const dt of [DT, DT / 4]) {
      const env = new EnvelopeFollower(100, 100);
      run(Math.round(0.1 / dt), () => env.process(1, dt));
      expect(env.value).toBeCloseTo(1 - Math.exp(-1), 2);
    }
    expect(smoothingCoefficient(0, DT)).toBe(0);
  });

  it('attacks fast and releases slowly', () => {
    const env = new EnvelopeFollower(2, 300);
    run(4, () => env.process(1, DT)); // ~21 ms
    expect(env.value).toBeGreaterThan(0.99);
    run(Math.round(0.1 / DT), () => env.process(0, DT));
    expect(env.value).toBeGreaterThan(0.6); // 100 ms into a 300 ms release
  });

  it('separates transients from sustain', () => {
    const s = new TransientSustainSplitter({ attackMs: 2, transientReleaseMs: 50, sustainAttackMs: 150, sustainReleaseMs: 400 });
    s.process(0.8, DT);
    s.process(0.8, DT);
    s.process(0.8, DT);
    expect(s.transient).toBeGreaterThan(0.9); // new hit pokes far above the body
    run(Math.round(2 / DT), () => s.process(0.8, DT));
    expect(s.transient).toBeLessThan(0.01); // held note: no transient
    expect(s.sustain).toBeCloseTo(0.8, 2);
  });

  it('peak caps fall linearly', () => {
    const p = new PeakHoldBank(1, 0.5);
    p.process(Float32Array.of(1), DT);
    run(Math.round(1 / DT), () => p.process(Float32Array.of(0), DT));
    expect(p.values[0]).toBeCloseTo(0.5, 1);
  });

  it('pulse decays exponentially after a trigger', () => {
    const p = new PulseEnvelope(100);
    p.trigger();
    run(Math.round(0.1 / DT), () => p.process(DT));
    expect(p.value).toBeCloseTo(Math.exp(-1), 1);
  });

  it('auto-gain boosts quiet material toward the target, bounded', () => {
    const ag = new AutoGain(0.85, 1000, 0.45);
    run(100, () => ag.process(0.6, DT));
    expect(ag.offset).toBeCloseTo(0.25, 2);
    run(100, () => ag.process(0.2, DT));
    expect(ag.offset).toBeLessThanOrEqual(0.45);
    const loud = new AutoGain();
    loud.process(0.95, DT);
    expect(loud.offset).toBe(0);
  });
});
