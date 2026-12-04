/**
 * Browser audio capture: owns the AudioContext, the capture AudioWorklet and the SPSC ring.
 *
 *   [source node] --> [AudioWorkletNode "beatviz-capture"] --(SharedArrayBuffer ring)--> consumer
 *          \--> [monitor GainNode] --> destination      (file / synthetic playback only)
 *
 * Sources: microphone (getUserMedia), system/tab audio (getDisplayMedia), decoded audio
 * file, and the deterministic synthetic loop. Processing (echo cancellation, AGC, noise
 * suppression) is disabled on live inputs because it distorts transients and adds latency.
 */
import type { RingConfig, SourceKind } from '../config/types';
import { SpscRingBuffer } from './ringBuffer';
import { drumLoop } from './synthetic';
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
  stop(): void;
}

const RAW_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  channelCount: { ideal: 2 },
};

export const SYNTHETIC_BPM = 124;

export class AudioCaptureEngine {
  ctx: AudioContext | null = null;
  ring: SpscRingBuffer | null = null;
  onSourceEnded: ((kind: SourceKind) => void) | null = null;

  private worklet: AudioWorkletNode | null = null;
  private monitor: GainNode | null = null;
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
    monitor.connect(ctx.destination);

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
    if (kind === 'file' || kind === 'synthetic') next.node.connect(this.monitor!);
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
    await this.ctx?.close();
    this.ctx = null;
  }

  private applyMonitor(): void {
    if (!this.monitor || !this.ctx) return;
    this.monitor.gain.setTargetAtTime(this.monitorEnabled ? 1 : 0, this.ctx.currentTime, 0.01);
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
        // Chrome/Edge expose system loopback when sharing a screen (Windows/ChromeOS) or tab audio.
        const stream = await navigator.mediaDevices.getDisplayMedia({
          video: true,
          audio: { ...RAW_CONSTRAINTS, suppressLocalAudioPlayback: false } as MediaTrackConstraints,
          systemAudio: 'include',
        } as DisplayMediaStreamOptions);
        if (stream.getAudioTracks().length === 0) {
          stream.getTracks().forEach((t) => t.stop());
          throw new Error('No audio track shared. Tick "Share system audio" / "Share tab audio" in the picker.');
        }
        return this.fromStream(kind, ctx, stream, 'System / tab audio');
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

  private fromStream(kind: SourceKind, ctx: AudioContext, stream: MediaStream, label: string): ActiveSource {
    const node = ctx.createMediaStreamSource(stream);
    for (const track of stream.getTracks()) {
      track.addEventListener('ended', () => {
        if (this.source?.node === node) this.onSourceEnded?.(kind);
      });
    }
    return { kind, label, node, stop: () => stream.getTracks().forEach((t) => t.stop()) };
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
