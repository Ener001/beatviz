/**
 * Browser audio capture: owns the AudioContext, the capture AudioWorklet and the SPSC ring.
 *
 *   [source node] --> [AudioWorkletNode "beatviz-capture"] --(SharedArrayBuffer ring)--> consumer
 *          \--> [monitor] --> [low-pass] --+--> [dry] ---------------> destination
 *                                          +--> [convolver] --> [wet] --> destination
 *                                               (monitored sources only)
 *
 * Monitored sources are played through our graph, so the muffle effect (`setMuffle`:
 * low-pass plus a little room, "music heard through a wall") is audible on them: files, the synthetic loop, and another browser tab shared via
 * "System audio" (that tab's own playback is suppressed and we play the capture instead).
 * Screen/system loopback, the microphone and the embedded YouTube player (which plays in
 * this very tab) are heard directly from their source, so they cannot be processed.
 *
 * Sources: microphone (getUserMedia), system/tab audio (getDisplayMedia), decoded audio
 * file, and the deterministic synthetic loop. Processing (echo cancellation, AGC, noise
 * suppression) is disabled on live inputs because it distorts transients and adds latency.
 */
import type { RingConfig, SourceKind } from '../config/types';
import { SpscRingBuffer } from './ringBuffer';
import { drumLoop, mulberry32 } from './synthetic';
import type { CaptureProcessorOptions } from './captureProcessor.worklet';
import workletUrl from './captureProcessor.worklet.ts?worker&url';

export interface CaptureStatus {
  kind: SourceKind | null;
  label: string;
  running: boolean;
  transport: 'shared-memory' | 'message-port';
}

interface ActiveSource {
  kind: SourceKind;
  label: string;
  node: AudioNode;
  /** Played through our graph (monitor -> dry/wet), so effects are audible. */
  monitored: boolean;
  stop(): void;
}

const RAW_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  channelCount: { ideal: 2 },
};

export const SYNTHETIC_BPM = 124;
/** Low-pass cutoff with the muffle fully open / closed (Hz). */
const MUFFLE_OPEN_HZ = 20000;
const MUFFLE_CLOSED_HZ = 380;

export class AudioCaptureEngine {
  ctx: AudioContext | null = null;
  ring: SpscRingBuffer | null = null;
  onSourceEnded: ((kind: SourceKind) => void) | null = null;

  private worklet: AudioWorkletNode | null = null;
  private monitor: GainNode | null = null;
  private dry: GainNode | null = null;
  private wet: GainNode | null = null;
  private lowpass: BiquadFilterNode | null = null;
  private muffleAmount = 0;
  private sink: GainNode | null = null;
  private source: ActiveSource | null = null;
  private monitorEnabled = true;
  private readonly requestedSampleRate: number | null;
  private readonly ringConfig: RingConfig;

  constructor(ringConfig: RingConfig, sampleRate: number | null) {
    this.ringConfig = ringConfig;
    this.requestedSampleRate = sampleRate;
  }

  get sampleRate(): number {
    return this.ctx?.sampleRate ?? this.requestedSampleRate ?? 48000;
  }

  get status(): CaptureStatus {
    return {
      kind: this.source?.kind ?? null,
      label: this.source?.label ?? 'none',
      running: this.ctx?.state === 'running',
      transport: this.ring?.shared ? 'shared-memory' : 'message-port',
    };
  }

  /** Creates the context and worklet. Must be called from a user gesture. */
  async init(): Promise<void> {
    if (this.ctx) return;
    const ctx = new AudioContext({
      latencyHint: 'interactive',
      ...(this.requestedSampleRate ? { sampleRate: this.requestedSampleRate } : {}),
    });
    await ctx.audioWorklet.addModule(workletUrl);

    const useShared = typeof SharedArrayBuffer !== 'undefined' && globalThis.crossOriginIsolated === true;
    const ring = SpscRingBuffer.create(ctx.sampleRate * this.ringConfig.capacitySeconds, useShared);
    const options: CaptureProcessorOptions = {
      ring: useShared ? ring.handles : null,
      postBatch: 256,
    };
    const worklet = new AudioWorkletNode(ctx, 'beatviz-capture', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCountMode: 'explicit',
      channelCount: 2,
      channelInterpretation: 'speakers',
      processorOptions: options,
    });
    if (!useShared) {
      // Fallback transport: the main thread is the producer for a local (non-shared) ring.
      worklet.port.onmessage = (e: MessageEvent<Float32Array>) => ring.write(e.data);
    }
    // Keep the worklet in the rendered graph via a silent sink so it is always pulled.
    const sink = ctx.createGain();
    sink.gain.value = 0;
    worklet.connect(sink).connect(ctx.destination);

    const monitor = ctx.createGain();
    const dry = ctx.createGain();
    const wet = ctx.createGain();
    wet.gain.value = 0;
    const convolver = ctx.createConvolver();
    convolver.buffer = makeImpulseResponse(ctx, 3.4);
    const lowpass = ctx.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.frequency.value = MUFFLE_OPEN_HZ;
    lowpass.Q.value = 0.8;
    monitor.connect(lowpass);
    lowpass.connect(dry).connect(ctx.destination);
    lowpass.connect(convolver).connect(wet).connect(ctx.destination);
    this.lowpass = lowpass;
    this.dry = dry;
    this.wet = wet;

    this.ctx = ctx;
    this.ring = ring;
    this.worklet = worklet;
    this.sink = sink;
    this.monitor = monitor;
  }

  async start(kind: SourceKind, file?: File, label?: string): Promise<void> {
    await this.init();
    const ctx = this.ctx!;
    const next = await this.createSource(kind, ctx, file, label);
    this.stopSource();
    next.node.connect(this.worklet!);
    if (next.monitored) next.node.connect(this.monitor!);
    this.source = next;
    this.applyMonitor();
    if (ctx.state !== 'running') await ctx.resume();
  }

  async setPaused(paused: boolean): Promise<void> {
    if (!this.ctx) return;
    if (paused) await this.ctx.suspend();
    else await this.ctx.resume();
  }

  setMonitor(enabled: boolean): void {
    this.monitorEnabled = enabled;
    this.applyMonitor();
  }

  get monitorOn(): boolean {
    return this.monitorEnabled;
  }

  /**
   * Muffle the monitored playback, 0 (open) .. 1 (as if through a wall): the low-pass
   * closes (exponentially, so it sounds even) and a little room is mixed in. Closes over
   * ~1 s but opens almost at once (the drop).
   */
  setMuffle(amount: number): void {
    const a = Math.min(1, Math.max(0, amount));
    if (!this.ctx || !this.wet || !this.dry || !this.lowpass || Math.abs(a - this.muffleAmount) < 1e-3) return;
    const tau = a > this.muffleAmount ? 0.3 : 0.04;
    this.muffleAmount = a;
    const t = this.ctx.currentTime;
    this.lowpass.frequency.setTargetAtTime(MUFFLE_OPEN_HZ * Math.pow(MUFFLE_CLOSED_HZ / MUFFLE_OPEN_HZ, a), t, tau);
    this.wet.gain.setTargetAtTime(0.8 * a, t, tau);
    this.dry.gain.setTargetAtTime(1 + 0.15 * a, t, tau); // make up for the lost highs
  }

  get muffle(): number {
    return this.muffleAmount;
  }

  /** True if the current source is played through our graph (so effects are audible). */
  get monitoredSource(): boolean {
    return this.source?.monitored ?? false;
  }

  /** Context-reported latencies in ms (outputLatency is not available in every browser). */
  contextLatencyMs(): { base: number; output: number } {
    const ctx = this.ctx;
    if (!ctx) return { base: 0, output: 0 };
    return { base: (ctx.baseLatency ?? 0) * 1000, output: (ctx.outputLatency ?? 0) * 1000 };
  }

  async dispose(): Promise<void> {
    this.stopSource();
    this.worklet?.disconnect();
    this.sink?.disconnect();
    this.monitor?.disconnect();
    this.dry?.disconnect();
    this.wet?.disconnect();
    this.lowpass?.disconnect();
    await this.ctx?.close();
    this.ctx = null;
  }

  private applyMonitor(): void {
    if (!this.monitor || !this.ctx) return;
    // A shared tab is muted at its source, so it must always be played here.
    const on = this.monitorEnabled || (this.source?.kind === 'system' && this.source.monitored);
    this.monitor.gain.setTargetAtTime(on ? 1 : 0, this.ctx.currentTime, 0.01);
  }

  private stopSource(): void {
    if (!this.source) return;
    this.source.node.disconnect();
    this.source.stop();
    this.source = null;
  }

  private async createSource(
    kind: SourceKind,
    ctx: AudioContext,
    file?: File,
    label?: string,
  ): Promise<ActiveSource> {
    switch (kind) {
      case 'mic': {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: RAW_CONSTRAINTS, video: false });
        return this.fromStream(kind, ctx, stream, stream.getAudioTracks()[0]?.label || 'Microphone');
      }
      case 'system': {
        // Chrome/Edge expose system loopback when sharing a screen (Windows/ChromeOS) or tab
        // audio. A shared tab is muted locally and played through our graph instead, so
        // effects (the Drop muffle) are heard; screen loopback is left alone (playing it back would
        // feed our own output into the capture).
        const stream = await navigator.mediaDevices.getDisplayMedia({
          video: true,
          audio: { ...RAW_CONSTRAINTS, suppressLocalAudioPlayback: true } as MediaTrackConstraints,
          systemAudio: 'include',
          selfBrowserSurface: 'exclude',
        } as DisplayMediaStreamOptions);
        if (stream.getAudioTracks().length === 0) {
          stream.getTracks().forEach((t) => t.stop());
          throw new Error('No audio track shared. Tick "Share system audio" / "Share tab audio" in the picker.');
        }
        const surface = (stream.getVideoTracks()[0]?.getSettings() as { displaySurface?: string } | undefined)?.displaySurface;
        const suppressed =
          surface === 'browser' &&
          (navigator.mediaDevices.getSupportedConstraints() as { suppressLocalAudioPlayback?: boolean }).suppressLocalAudioPlayback === true;
        return this.fromStream(kind, ctx, stream, suppressed ? 'Shared tab (played here)' : 'System / tab audio', suppressed);
      }
      case 'youtube': {
        // Capture this tab's own audio (the embedded YouTube player plays inside it).
        const stream = await navigator.mediaDevices.getDisplayMedia({
          video: true,
          audio: { ...RAW_CONSTRAINTS, suppressLocalAudioPlayback: false } as MediaTrackConstraints,
          preferCurrentTab: true,
          selfBrowserSurface: 'include',
          surfaceSwitching: 'exclude',
          systemAudio: 'exclude',
        } as DisplayMediaStreamOptions);
        if (stream.getAudioTracks().length === 0) {
          stream.getTracks().forEach((t) => t.stop());
          throw new Error('No audio shared. Choose "This tab" and keep "Also share tab audio" ticked.');
        }
        // The video track is kept alive (stopping it can end the whole capture session in
        // some Chrome versions); it is simply never consumed.
        return this.fromStream(kind, ctx, stream, label ?? 'YouTube');
      }
      case 'file': {
        if (!file) throw new Error('No file selected');
        const buffer = await ctx.decodeAudioData(await file.arrayBuffer());
        return this.fromBuffer(kind, ctx, buffer, file.name);
      }
      case 'synthetic': {
        const data = drumLoop({ bpm: SYNTHETIC_BPM, beats: 32, sampleRate: ctx.sampleRate });
        const buffer = ctx.createBuffer(1, data.length, ctx.sampleRate);
        buffer.copyToChannel(data as Float32Array<ArrayBuffer>, 0);
        return this.fromBuffer(kind, ctx, buffer, `Synthetic loop @ ${SYNTHETIC_BPM} BPM`);
      }
    }
  }

  private fromStream(kind: SourceKind, ctx: AudioContext, stream: MediaStream, label: string, monitored = false): ActiveSource {
    const node = ctx.createMediaStreamSource(stream);
    for (const track of stream.getTracks()) {
      track.addEventListener('ended', () => {
        if (this.source?.node === node) this.onSourceEnded?.(kind);
      });
    }
    return { kind, label, node, monitored, stop: () => stream.getTracks().forEach((t) => t.stop()) };
  }

  private fromBuffer(kind: SourceKind, ctx: AudioContext, buffer: AudioBuffer, label: string): ActiveSource {
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.loop = true;
    node.start();
    return {
      kind,
      label,
      node,
      monitored: true,
      stop: () => {
        try {
          node.stop();
        } catch {
          /* already stopped */
        }
      },
    };
  }
}

/**
 * Synthetic hall impulse response: a short pre-delay, then stereo noise with an
 * exponential decay (RT60 = `seconds`) that also darkens over time (a one-pole low-pass
 * whose cutoff falls), like air and walls absorbing the highs. Deterministic.
 */
function makeImpulseResponse(ctx: BaseAudioContext, seconds: number): AudioBuffer {
  const sr = ctx.sampleRate;
  const preDelay = Math.round(0.035 * sr);
  const n = Math.round(seconds * sr) + preDelay;
  const buf = ctx.createBuffer(2, n, sr);
  for (let ch = 0; ch < 2; ch++) {
    const data = buf.getChannelData(ch);
    const rnd = mulberry32(ch === 0 ? 7 : 11);
    let lp = 0;
    for (let i = preDelay; i < n; i++) {
      const t = (i - preDelay) / sr;
      const env = Math.exp((-6.9 * t) / seconds); // -60 dB at `seconds`
      const a = 0.25 + 0.7 * Math.exp(-t / 0.6); // brighter early, darker tail
      lp += a * (rnd() * 2 - 1 - lp);
      data[i] = lp * env * 0.35;
    }
  }
  return buf;
}
