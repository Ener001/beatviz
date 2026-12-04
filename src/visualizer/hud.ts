/**
 * Telemetry overlay (DOM). Text is refreshed at ~8 Hz so layout work never competes with
 * the 60+ FPS canvas; the per-band meters are CSS widths updated at the same rate.
 */
import type { LatencyInfo } from '../config/types';
import type { AnalysisSnapshot } from '../pipeline/analysisPipeline';

/** Frame timing: EMA of frame time and the worst frame over a rolling 1 s window. */
export class FrameTimer {
  avgMs = 16.7;
  worstMs = 0;
  private windowWorst = 0;
  private windowStart = 0;

  tick(dtMs: number, nowMs: number): void {
    this.avgMs += 0.05 * (dtMs - this.avgMs);
    this.windowWorst = Math.max(this.windowWorst, dtMs);
    if (nowMs - this.windowStart >= 1000) {
      this.worstMs = this.windowWorst;
      this.windowWorst = 0;
      this.windowStart = nowMs;
    }
  }

  get fps(): number {
    return 1000 / Math.max(1e-3, this.avgMs);
  }
}

const VOCAL_MODEL_NOTE: Record<HudInfo['vocalModel'], string> = {
  off: '',
  loading: ' · loading ML model…',
  ready: ' · ML',
  failed: ' · ML failed, heuristic',
};

export interface HudInfo {
  snap: AnalysisSnapshot;
  source: string;
  transport: string;
  fftSize: number;
  hopSize: number;
  window: string;
  gainDb: number;
  releaseMs: number;
  sensitivity: number;
  autoGain: boolean;
  monitor: boolean;
  paused: boolean;
  frame: FrameTimer;
  dspMsPerFrame: number;
  latency: LatencyInfo;
  overruns: number;
  modeLabel: string;
  themeName: string;
  autoCycle: boolean;
  /** How muffled the playback is, 0..1. */
  muffle: number;
  /** State of the neural vocal detector ('ready' = it decides, otherwise the heuristic does). */
  vocalModel: 'off' | 'loading' | 'ready' | 'failed';
}

export class Hud {
  private readonly root: HTMLElement;
  private readonly fields = new Map<string, HTMLElement>();
  private readonly meters: HTMLElement[] = [];
  private lastUpdate = 0;

  constructor(root: HTMLElement, bandLabels: string[]) {
    this.root = root;
    const row = (key: string, label: string) =>
      `<div class="row"><span class="k">${label}</span><span class="v" data-f="${key}"></span></div>`;
    root.innerHTML = `
      <div class="title"><span data-f="mode"></span><span class="badge" data-f="state"></span></div>
      <div class="bpm"><span data-f="bpm">--.-</span><small>BPM</small></div>
      ${row('lock', 'Tempo')}
      ${row('key', 'Key')}
      ${row('vocal', 'Vocal')}
      ${row('source', 'Source')}
      ${row('analysis', 'Analysis')}
      <div class="sep"></div>
      ${row('fps', 'Frame')}
      ${row('dsp', 'DSP')}
      ${row('ring', 'Ring backlog')}
      ${row('ctx', 'Audio ctx')}
      ${row('latency', 'Est. latency')}
      ${row('xruns', 'Overruns')}
      <div class="sep"></div>
      ${row('controls', 'Controls')}
      <div class="meters">${bandLabels
        .map((l, i) => `<div class="meter"><span>${l}</span><div class="track"><div class="fill" data-m="${i}"></div></div></div>`)
        .join('')}</div>`;
    root.querySelectorAll<HTMLElement>('[data-f]').forEach((el) => this.fields.set(el.dataset.f!, el));
    root.querySelectorAll<HTMLElement>('[data-m]').forEach((el) => this.meters.push(el));
  }

  setVisible(v: boolean): void {
    this.root.style.display = v ? '' : 'none';
  }

  update(info: HudInfo, nowMs: number): void {
    if (nowMs - this.lastUpdate < 125) return;
    this.lastUpdate = nowMs;
    const { snap } = info;
    const b = snap.beat;
    const set = (k: string, v: string) => {
      const el = this.fields.get(k);
      if (el && el.textContent !== v) el.textContent = v;
    };
    set('mode', `${info.modeLabel}${info.autoCycle ? ' · auto' : ''} · ${info.themeName}`);
    set('state', info.paused ? 'PAUSED' : b.locked ? 'LOCKED' : 'LIVE');
    set('bpm', b.bpm > 0 ? b.bpm.toFixed(1) : '--.-');
    set('lock', `conf ${(b.confidence * 100).toFixed(0)}% · stab ${(b.stability * 100).toFixed(0)}% · beats ${b.beatCount}`);
    const k = snap.key;
    set('key', k ? `${k.name} · ${k.camelot} · ${(k.confidence * 100).toFixed(0)}%` : 'listening…');
    set(
      'vocal',
      `${snap.vocalActive ? '● singing' : '○ none'} · ${(snap.vocal * 100).toFixed(0)}% · muffle ${(info.muffle * 100).toFixed(0)}%${VOCAL_MODEL_NOTE[info.vocalModel]}`,
    );
    set('source', `${info.source} · ${info.transport}`);
    set(
      'analysis',
      `${(snap.sampleRate / 1000).toFixed(1)} kHz · FFT ${info.fftSize} · hop ${info.hopSize} (${((info.hopSize / snap.sampleRate) * 1000).toFixed(1)} ms) · ${info.window}`,
    );
    set('fps', `${info.frame.fps.toFixed(0)} fps · ${info.frame.avgMs.toFixed(1)} ms avg · ${info.frame.worstMs.toFixed(1)} ms worst`);
    set('dsp', `${info.dspMsPerFrame.toFixed(2)} ms/frame · ${snap.stats.hopCostMs.toFixed(3)} ms/hop · ${snap.stats.lastHops} hops`);
    set('ring', `${info.latency.ringBacklogMs.toFixed(1)} ms avg`);
    set('ctx', `base ${info.latency.contextMs.toFixed(1)} ms · out ${info.latency.outputMs.toFixed(1)} ms`);
    set('latency', `~${info.latency.estimatedTotalMs.toFixed(0)} ms input→analysis (+1 frame display)`);
    set('xruns', `${info.overruns} · skipped ${(snap.stats.skippedSamples / snap.sampleRate).toFixed(2)} s`);
    set(
      'controls',
      `gain ${info.gainDb >= 0 ? '+' : ''}${info.gainDb.toFixed(1)} dB · release ${info.releaseMs} ms · k ${info.sensitivity.toFixed(2)} · AGC ${info.autoGain ? 'on' : 'off'} · monitor ${info.monitor ? 'on' : 'off'}`,
    );
    for (let i = 0; i < this.meters.length; i++) {
      this.meters[i].style.width = `${(snap.bandLevels[i] * 100).toFixed(0)}%`;
      this.meters[i].style.opacity = `${0.55 + 0.45 * snap.bandTransients[i]}`;
    }
  }
}
