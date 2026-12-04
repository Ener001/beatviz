/**
 * Neural vocal detector: YAMNet (AudioSet, Apache-2.0) turns ~1 s of 16 kHz audio into a
 * 1024-d embedding, and a small MLP head trained by the Essentia project
 * (voice_instrumental-audioset-yamnet-1, CC BY-NC-SA 4.0) classifies it as voice or
 * instrumental. Unlike the spectral heuristic in VocalDetector this also works on rap and
 * dense pop mixes.
 *
 * Runs on the main thread with TensorFlow.js (WebGL): one inference on the latest 0.975 s
 * every 0.48 s. TensorFlow.js and the models (~16 MB) are loaded lazily, only when a mode
 * needs vocal detection. Until then (or if loading fails) the pipeline keeps using the
 * heuristic detector.
 */
import type { VocalSource } from '../pipeline/analysisPipeline';

export const YAMNET_RATE = 16000;
/** YAMNet's analysis window (0.975 s) and hop (0.48 s), in 16 kHz samples. */
export const YAMNET_WINDOW = 15600;
export const YAMNET_HOP = 7680;

const EMB = 1024;
const HIDDEN = 100;
/** Floats in head.bin: dense kernel [1024x100], bias [100], dense_1 kernel [100x2], bias [2]. */
export const HEAD_FLOATS = EMB * HIDDEN + HIDDEN + HIDDEN * 2 + 2;

/** The voice/instrumental MLP head: relu(e·W1 + b1)·W2 + b2 -> softmax -> P(voice). */
export class VoiceHead {
  private readonly w1: Float32Array;
  private readonly b1: Float32Array;
  private readonly w2: Float32Array;
  private readonly b2: Float32Array;
  private readonly h = new Float32Array(HIDDEN);

  constructor(weights: Float32Array) {
    if (weights.length !== HEAD_FLOATS) throw new Error(`voice head: expected ${HEAD_FLOATS} floats, got ${weights.length}`);
    let o = 0;
    const take = (n: number) => weights.subarray(o, (o += n));
    this.w1 = take(EMB * HIDDEN);
    this.b1 = take(HIDDEN);
    this.w2 = take(HIDDEN * 2);
    this.b2 = take(2);
  }

  /** Probability that the embedding contains voice. */
  voice(emb: ArrayLike<number>): number {
    const h = this.h;
    h.set(this.b1);
    for (let i = 0; i < EMB; i++) {
      const e = emb[i];
      if (e === 0) continue;
      const row = i * HIDDEN;
      for (let j = 0; j < HIDDEN; j++) h[j] += e * this.w1[row + j];
    }
    let inst = this.b2[0];
    let voice = this.b2[1];
    for (let j = 0; j < HIDDEN; j++) {
      const r = h[j] > 0 ? h[j] : 0;
      inst += r * this.w2[j * 2];
      voice += r * this.w2[j * 2 + 1];
    }
    return 1 / (1 + Math.exp(inst - voice));
  }
}

/**
 * Smooths per-frame voice probabilities (one every 0.48 s) and switches with hysteresis.
 * Tuned on real songs: instrumental beats stay below ~0.65, sung and rapped parts sit
 * at 0.8-1.
 */
export class VoiceSmoother {
  score = 0;
  active = false;
  private primed = false;

  constructor(
    readonly alpha = 0.35,
    readonly on = 0.72,
    readonly off = 0.5,
  ) {}

  push(p: number): void {
    if (!this.primed) {
      this.score = p;
      this.primed = true;
    } else this.score += (p - this.score) * this.alpha;
    if (!this.active && this.score > this.on) this.active = true;
    else if (this.active && this.score < this.off) this.active = false;
  }

  reset(): void {
    this.score = 0;
    this.active = false;
    this.primed = false;
  }
}

/** Streaming downsampler: averages the input over each output period (a cheap anti-alias). */
export class Downsampler {
  private readonly step: number;
  private next: number;
  private acc = 0;
  private count = 0;

  constructor(
    inRate: number,
    readonly outRate = YAMNET_RATE,
  ) {
    if (inRate < outRate) throw new Error('Downsampler: input rate below output rate');
    this.step = inRate / outRate;
    this.next = this.step;
  }

  /** Feeds samples; calls `emit` for each output sample. */
  push(x: ArrayLike<number>, emit: (v: number) => void): void {
    for (let i = 0; i < x.length; i++) {
      this.acc += x[i];
      this.count++;
      this.next -= 1;
      if (this.next <= 0) {
        emit(this.acc / this.count);
        this.acc = 0;
        this.count = 0;
        this.next += this.step;
      }
    }
  }

  reset(): void {
    this.acc = 0;
    this.count = 0;
    this.next = this.step;
  }
}

export type MlVocalState = 'off' | 'loading' | 'ready' | 'failed';

interface Runner {
  embed(window: Float32Array): Promise<Float32Array>;
}

export class MlVocalDetector implements VocalSource {
  state: MlVocalState = 'off';
  error = '';
  /** Last raw voice probability. */
  raw = 0;
  readonly smoother = new VoiceSmoother();

  private runner: Runner | null = null;
  private head: VoiceHead | null = null;
  private down: Downsampler;
  private readonly ring = new Float32Array(YAMNET_WINDOW);
  private write = 0;
  private filled = 0;
  private sinceRun = 0;
  private busy = false;
  private generation = 0;

  constructor(
    private sampleRate: number,
    /** Where `yamnet/` and `voice-instrumental/` live, relative to the page. */
    private readonly baseUrl = 'models/',
  ) {
    this.down = new Downsampler(sampleRate);
  }

  get ready(): boolean {
    return this.state === 'ready';
  }
  get score(): number {
    return this.smoother.score;
  }
  get active(): boolean {
    return this.smoother.active;
  }

  /** Loads TensorFlow.js and the models; safe to call repeatedly. */
  async load(): Promise<void> {
    if (this.state !== 'off') return;
    this.state = 'loading';
    try {
      const tf = await import('@tensorflow/tfjs');
      await tf.ready();
      const [model, headBuf] = await Promise.all([
        tf.loadGraphModel(`${this.baseUrl}yamnet/model.json`),
        fetch(`${this.baseUrl}voice-instrumental/head.bin`).then((r) => {
          if (!r.ok) throw new Error(`head.bin: HTTP ${r.status}`);
          return r.arrayBuffer();
        }),
      ]);
      this.head = new VoiceHead(new Float32Array(headBuf));
      this.runner = {
        async embed(win) {
          const input = tf.tensor1d(win);
          const out = model.predict(input) as import('@tensorflow/tfjs').Tensor[];
          // Outputs: [scores (frames x 521), embeddings (frames x 1024), log-mel spectrogram].
          const data = (await out[1].data()) as Float32Array;
          input.dispose();
          for (const t of out) t.dispose();
          return data.subarray(0, EMB);
        },
      };
      // Warm-up: compiles the WebGL shaders now instead of on the first real frame.
      await this.runner.embed(new Float32Array(YAMNET_WINDOW));
      this.state = 'ready';
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
      this.state = 'failed';
      console.warn('ML vocal detector unavailable, using the heuristic one:', e);
    }
  }

  /** Forget the audio heard so far (new source / new song). */
  reset(sampleRate = this.sampleRate): void {
    if (sampleRate !== this.sampleRate) {
      this.sampleRate = sampleRate;
      this.down = new Downsampler(sampleRate);
    } else this.down.reset();
    this.ring.fill(0);
    this.write = 0;
    this.filled = 0;
    this.sinceRun = 0;
    this.raw = 0;
    this.smoother.reset();
    this.generation++;
  }

  push(hop: Float32Array): void {
    if (this.state !== 'ready') return;
    this.down.push(hop, (v) => {
      this.ring[this.write] = v;
      this.write = (this.write + 1) % YAMNET_WINDOW;
      if (this.filled < YAMNET_WINDOW) this.filled++;
      this.sinceRun++;
    });
    if (this.filled < YAMNET_WINDOW || this.sinceRun < YAMNET_HOP || this.busy) return;
    // After a stall (hidden tab, slow GPU) analyse only the newest window.
    this.sinceRun = 0;
    void this.run();
  }

  private async run(): Promise<void> {
    const runner = this.runner;
    const head = this.head;
    if (!runner || !head) return;
    this.busy = true;
    const gen = this.generation;
    const win = new Float32Array(YAMNET_WINDOW);
    win.set(this.ring.subarray(this.write));
    win.set(this.ring.subarray(0, this.write), YAMNET_WINDOW - this.write);
    try {
      const emb = await runner.embed(win);
      if (gen === this.generation) {
        this.raw = head.voice(emb);
        this.smoother.push(this.raw);
      }
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
      this.state = 'failed';
    } finally {
      this.busy = false;
    }
  }
}
