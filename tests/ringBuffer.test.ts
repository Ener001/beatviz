import { describe, expect, it } from 'vitest';
import { SpscRingBuffer, nextPowerOfTwo } from '../src/audio_capture/ringBuffer';
import { mulberry32 } from '../src/audio_capture/synthetic';

const ramp = (start: number, n: number) => Float32Array.from({ length: n }, (_, i) => start + i);

describe('SpscRingBuffer', () => {
  it('rounds capacity up to a power of two', () => {
    expect(nextPowerOfTwo(1000)).toBe(1024);
    expect(SpscRingBuffer.create(48000).capacity).toBe(65536);
  });

  it('is FIFO and only returns full reads', () => {
    const ring = SpscRingBuffer.create(16, false);
    ring.write(ramp(0, 5));
    const out = new Float32Array(8);
    expect(ring.read(out, 8)).toBe(0); // not enough yet; nothing consumed
    expect(ring.available()).toBe(5);
    ring.write(ramp(5, 5));
    expect(ring.read(out, 8)).toBe(8);
    expect(Array.from(out)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(ring.available()).toBe(2);
  });

  it('wraps around the end of storage', () => {
    const ring = SpscRingBuffer.create(8, false);
    const out = new Float32Array(6);
    ring.write(ramp(0, 6));
    ring.read(out);
    ring.write(ramp(6, 6)); // spans the physical end
    expect(ring.read(out)).toBe(6);
    expect(Array.from(out)).toEqual([6, 7, 8, 9, 10, 11]);
  });

  it('survives 32-bit counter wrap-around', () => {
    const ring = SpscRingBuffer.create(8, false);
    ring.seedCounters(2 ** 31 - 3);
    const out = new Float32Array(4);
    for (let k = 0; k < 5; k++) {
      ring.write(ramp(k * 4, 4));
      expect(ring.available()).toBe(4);
      expect(ring.read(out)).toBe(4);
      expect(Array.from(out)).toEqual(Array.from(ramp(k * 4, 4)));
    }
  });

  it('detects overrun and resynchronises to the oldest surviving sample', () => {
    const ring = SpscRingBuffer.create(8, false);
    ring.write(ramp(0, 20)); // producer laps the consumer
    expect(ring.available()).toBe(8);
    const out = new Float32Array(4);
    expect(ring.read(out)).toBe(4);
    expect(Array.from(out)).toEqual([12, 13, 14, 15]);
    expect(ring.overruns).toBe(1);
    expect(ring.read(out)).toBe(4);
    expect(Array.from(out)).toEqual([16, 17, 18, 19]);
  });

  it('keeps only the newest samples when a single write exceeds capacity', () => {
    const ring = SpscRingBuffer.create(4, false);
    ring.write(ramp(0, 10));
    const out = new Float32Array(4);
    expect(ring.read(out)).toBe(4);
    expect(Array.from(out)).toEqual([6, 7, 8, 9]);
  });

  it('peekLatest copies the newest samples without consuming', () => {
    const ring = SpscRingBuffer.create(8, false);
    ring.write(ramp(0, 11));
    const out = new Float32Array(3);
    expect(ring.peekLatest(out)).toBe(true);
    expect(Array.from(out)).toEqual([8, 9, 10]);
    expect(ring.available()).toBe(8);
  });

  it('preserves an unbroken sequence under randomly interleaved producer/consumer steps', () => {
    const ring = SpscRingBuffer.create(256, false);
    const rnd = mulberry32(3);
    let produced = 0;
    let expected = 0;
    const out = new Float32Array(64);
    for (let step = 0; step < 20000; step++) {
      if (rnd() < 0.5) {
        const n = 1 + Math.floor(rnd() * 64);
        if (produced + n - expected <= ring.capacity) {
          ring.write(ramp(produced, n));
          produced += n;
        }
      } else {
        const n = 1 + Math.floor(rnd() * 64);
        if (ring.read(out, n) === n) {
          for (let i = 0; i < n; i++) expect(out[i]).toBe(expected + i);
          expected += n;
        }
      }
    }
    expect(expected).toBeGreaterThan(100000);
    expect(ring.overruns).toBe(0);
  });

  it('shares state across instances attached to the same buffers', () => {
    const producer = SpscRingBuffer.create(16, typeof SharedArrayBuffer !== 'undefined');
    const consumer = SpscRingBuffer.attach(producer.handles);
    producer.write(ramp(100, 4));
    const out = new Float32Array(4);
    expect(consumer.read(out)).toBe(4);
    expect(Array.from(out)).toEqual([100, 101, 102, 103]);
    expect(producer.available()).toBe(0);
  });
});
