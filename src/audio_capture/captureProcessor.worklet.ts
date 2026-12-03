/// <reference path="./worklet-globals.d.ts" />
/**
 * AudioWorklet processor: runs on the real-time audio rendering thread.
 *
 * Per 128-frame render quantum it down-mixes the input to mono and pushes it into the
 * shared SPSC ring. It performs no allocation in the steady state and never waits on the
 * consumer. When SharedArrayBuffer is unavailable it batches samples and posts them over
 * the MessagePort instead (higher latency, same consumer code path on the main thread).
 */
import { SpscRingBuffer, type RingBufferHandles } from './ringBuffer';

export interface CaptureProcessorOptions {
  ring: RingBufferHandles | null;
  /** Samples per posted message in MessagePort fallback mode. */
  postBatch: number;
}

class CaptureProcessor extends AudioWorkletProcessor {
  private readonly ring: SpscRingBuffer | null;
  private mono = new Float32Array(128);
  private readonly batch: Float32Array | null;
  private batchFill = 0;

  constructor(options: { processorOptions: CaptureProcessorOptions }) {
    super();
    const opts = options.processorOptions;
    this.ring = opts.ring ? SpscRingBuffer.attach(opts.ring) : null;
    this.batch = this.ring ? null : new Float32Array(Math.max(128, opts.postBatch));
  }

  process(inputs: Float32Array[][]): boolean {
    const input = inputs[0];
    if (!input || input.length === 0 || !input[0]) return true; // no source connected yet
    const frames = input[0].length;
    if (this.mono.length < frames) this.mono = new Float32Array(frames); // quantum size changed
    const mono = this.mono;
    const channels = input.length;
    if (channels === 1) {
      mono.set(input[0]);
    } else {
      const scale = 1 / channels;
      for (let i = 0; i < frames; i++) {
        let s = 0;
        for (let c = 0; c < channels; c++) s += input[c][i];
        mono[i] = s * scale;
      }
    }

    if (this.ring) {
      this.ring.write(mono, frames);
    } else if (this.batch) {
      let offset = 0;
      while (offset < frames) {
        const n = Math.min(frames - offset, this.batch.length - this.batchFill);
        this.batch.set(mono.subarray(offset, offset + n), this.batchFill);
        this.batchFill += n;
        offset += n;
        if (this.batchFill === this.batch.length) {
          this.port.postMessage(this.batch.slice());
          this.batchFill = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('beatviz-capture', CaptureProcessor);
