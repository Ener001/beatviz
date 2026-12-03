/**
 * Lock-free single-producer / single-consumer (SPSC) ring buffer of float samples.
 *
 * - Producer (AudioWorklet thread) only ever writes `data` and the WRITE counter.
 * - Consumer (render/DSP thread) only ever writes the READ counter (+ overrun stats).
 * - Counters are free-running 32-bit integers; positions are `counter & mask`.
 *   Differences use `(a - b) | 0`, which is correct across 2^32 wrap-around as long as
 *   capacity < 2^31.
 *
 * Overrun policy: the producer NEVER waits and never checks the reader (it must stay
 * real-time safe). If the consumer falls behind by more than `capacity`, the oldest
 * samples are overwritten. The consumer detects this (seqlock-style: it re-reads WRITE
 * after copying) and resynchronises, so it never returns torn data.
 *
 * Backed by SharedArrayBuffer when available (cross-thread), or ArrayBuffer for
 * single-thread use (MessagePort fallback, tests, CLI). Atomics work on both.
 */

const WRITE = 0;
const READ = 1;
const OVERRUNS = 2;
const STATE_SLOTS = 4;

export interface RingBufferHandles {
  state: SharedArrayBuffer | ArrayBuffer;
  data: SharedArrayBuffer | ArrayBuffer;
}

export function nextPowerOfTwo(n: number): number {
  if (n <= 1) return 1;
  return 2 ** Math.ceil(Math.log2(n));
}

export class SpscRingBuffer {
  readonly capacity: number;
  readonly shared: boolean;
  private readonly mask: number;
  private readonly state: Int32Array;
  private readonly data: Float32Array;

  private constructor(handles: RingBufferHandles) {
    this.state = new Int32Array(handles.state);
    this.data = new Float32Array(handles.data);
    this.capacity = this.data.length;
    if (this.capacity < 2 || (this.capacity & (this.capacity - 1)) !== 0) {
      throw new Error('ring capacity must be a power of two');
    }
    if (this.capacity >= 2 ** 30) throw new Error('ring capacity too large');
    this.mask = this.capacity - 1;
    this.shared =
      typeof SharedArrayBuffer !== 'undefined' && handles.data instanceof SharedArrayBuffer;
  }

  /** Allocate a ring with at least `minCapacity` samples (rounded up to a power of two). */
  static create(minCapacity: number, preferShared = true): SpscRingBuffer {
    const capacity = nextPowerOfTwo(Math.max(2, Math.ceil(minCapacity)));
    const canShare = preferShared && typeof SharedArrayBuffer !== 'undefined';
    const state = canShare
      ? new SharedArrayBuffer(STATE_SLOTS * 4)
      : new ArrayBuffer(STATE_SLOTS * 4);
    const data = canShare ? new SharedArrayBuffer(capacity * 4) : new ArrayBuffer(capacity * 4);
    return new SpscRingBuffer({ state, data });
  }

  /** Attach to buffers created elsewhere (e.g. inside the AudioWorklet). */
  static attach(handles: RingBufferHandles): SpscRingBuffer {
    return new SpscRingBuffer(handles);
  }

  get handles(): RingBufferHandles {
    return { state: this.state.buffer, data: this.data.buffer };
  }

  // ---------------------------------------------------------------- producer side

  /**
   * Append samples. Never blocks, never fails. If `src` is longer than the capacity only
   * its newest `capacity` samples are kept. Returns the number of samples written.
   */
  write(src: Float32Array, length = src.length): number {
    let offset = 0;
    let n = length;
    if (n > this.capacity) {
      offset = n - this.capacity;
      n = this.capacity;
    }
    if (n <= 0) return 0;
    const w = Atomics.load(this.state, WRITE);
    // Dropped leading samples still advance the counter, so the kept tail starts at w+offset.
    const pos = (w + offset) & this.mask;
    const first = Math.min(n, this.capacity - pos);
    this.data.set(src.subarray(offset, offset + first), pos);
    if (first < n) this.data.set(src.subarray(offset + first, offset + n), 0);
    // Release: the data stores above become visible before the new WRITE counter.
    Atomics.store(this.state, WRITE, (w + length) | 0);
    return n;
  }

  // ---------------------------------------------------------------- consumer side

  /** Samples available to read (clamped to capacity; overruns are resolved on read). */
  available(): number {
    const avail = (Atomics.load(this.state, WRITE) - Atomics.load(this.state, READ)) | 0;
    return Math.min(Math.max(avail, 0), this.capacity);
  }

  /** Total overrun events detected by the consumer. */
  get overruns(): number {
    return Atomics.load(this.state, OVERRUNS);
  }

  /**
   * Read exactly `count` samples into `out` if that many are available, otherwise read
   * nothing. Returns the number of samples consumed (0 or count).
   */
  read(out: Float32Array, count = out.length): number {
    if (count > this.capacity) throw new Error('read larger than ring capacity');
    let r = Atomics.load(this.state, READ);
    const w = Atomics.load(this.state, WRITE);
    let avail = (w - r) | 0;
    if (avail > this.capacity) {
      // Producer lapped us: jump to the oldest sample that still exists.
      r = (w - this.capacity) | 0;
      avail = this.capacity;
      Atomics.add(this.state, OVERRUNS, 1);
    }
    if (avail < count) {
      Atomics.store(this.state, READ, r);
      return 0;
    }
    this.copyOut(r, out, count);
    // Validate: if the producer advanced more than `capacity` past r while we copied,
    // part of what we copied may have been overwritten (torn). Resync and report nothing.
    const w2 = Atomics.load(this.state, WRITE);
    if (((w2 - r) | 0) > this.capacity) {
      Atomics.store(this.state, READ, (w2 - this.capacity) | 0);
      Atomics.add(this.state, OVERRUNS, 1);
      return 0;
    }
    Atomics.store(this.state, READ, (r + count) | 0);
    return count;
  }

  /** Discard `count` samples (or everything available if larger). Returns samples skipped. */
  skip(count: number): number {
    const n = Math.min(count, this.available());
    const r = Atomics.load(this.state, READ);
    Atomics.store(this.state, READ, (r + n) | 0);
    return n;
  }

  /**
   * Copy the newest `count` samples (ending at the write head) without consuming them.
   * Used for low-latency waveform display. Returns false if not enough data was written
   * yet or the copy was torn by a concurrent wrap.
   */
  peekLatest(out: Float32Array, count = out.length): boolean {
    if (count > this.capacity) throw new Error('peek larger than ring capacity');
    const w = Atomics.load(this.state, WRITE);
    const start = (w - count) | 0;
    this.copyOut(start, out, count);
    const w2 = Atomics.load(this.state, WRITE);
    return ((w2 - start) | 0) <= this.capacity;
  }

  /** Reset both counters. Only safe while the producer is stopped. */
  reset(): void {
    Atomics.store(this.state, WRITE, 0);
    Atomics.store(this.state, READ, 0);
    Atomics.store(this.state, OVERRUNS, 0);
  }

  /** Test hook: start counters at an arbitrary value (exercises 32-bit wrap-around). */
  seedCounters(value: number): void {
    Atomics.store(this.state, WRITE, value | 0);
    Atomics.store(this.state, READ, value | 0);
  }

  private copyOut(start: number, out: Float32Array, count: number): void {
    const pos = start & this.mask;
    const first = Math.min(count, this.capacity - pos);
    out.set(this.data.subarray(pos, pos + first), 0);
    if (first < count) out.set(this.data.subarray(0, count - first), first);
  }
}
