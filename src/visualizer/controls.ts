/**
 * Runtime controls: a compact panel plus keyboard shortcuts. The panel only calls the
 * `ControlActions` it is given; it holds no audio or DSP state of its own.
 */
import { FFT_SIZES, WINDOW_TYPES } from '../config/defaults';
import type { FftSize, RingStyle, SourceKind, VisualModeId, WindowType } from '../config/types';
import { THEMES } from './theme';

export interface ControlState {
  mode: VisualModeId;
  theme: string;
  ringStyle: RingStyle;
  gainDb: number;
  releaseMs: number;
  sensitivity: number;
  fftSize: FftSize;
  window: WindowType;
  autoGain: boolean;
  autoCycle: boolean;
  monitor: boolean;
  paused: boolean;
}

export interface ControlActions {
  setSource(kind: SourceKind): void;
  playYouTube(link: string): void;
  setMode(id: VisualModeId): void;
  cycleMode(): void;
  setTheme(id: string): void;
  cycleTheme(): void;
  setRingStyle(style: RingStyle): void;
  setGainDb(db: number): void;
  setRelease(ms: number): void;
  setSensitivity(k: number): void;
  setFftSize(n: FftSize): void;
  setWindow(w: WindowType): void;
  toggleAutoGain(): void;
  toggleAutoCycle(): void;
  toggleMonitor(): void;
  togglePause(): void;
  toggleUi(): void;
  toggleFullscreen(): void;
}

export const LIMITS = {
  gainDb: [-24, 24],
  releaseMs: [20, 800],
  sensitivity: [0.5, 4],
} as const;

export const clamp = (v: number, [lo, hi]: readonly [number, number]) => Math.min(hi, Math.max(lo, v));

export const MODES: readonly { id: VisualModeId; short: string }[] = [
  { id: 'spectrum', short: 'Spectrum' },
  { id: 'radial', short: 'Radial' },
  { id: 'pulse', short: 'Pulse/BPM' },
  { id: 'spectrogram', short: 'Spectrogram' },
  { id: 'particles', short: 'Particles' },
  { id: 'rings', short: 'Ring Breaker' },
];

export const RING_STYLES: readonly { id: RingStyle; name: string }[] = [
  { id: 'beat', name: 'Beat (ring per beat)' },
  { id: 'vocal', name: 'Drop (muffled until vocals)' },
];

export const SHORTCUTS: [string, string][] = [
  ['1–6', 'Spectrum · Radial · Pulse · Spectrogram · Particles · Ring Breaker'],
  ['V', 'Next mode'],
  ['X', 'Auto mode (switch every 32 beats)'],
  ['C', 'Next colour theme'],
  ['B', 'Ring Breaker style: beat / drop (muffled until vocals)'],
  ['Y', 'Paste a YouTube link'],
  ['Space', 'Pause / resume'],
  ['T · I · L · O', 'Synthetic · mic · system loopback · open file'],
  ['↑ / ↓', 'Gain ±1.5 dB'],
  ['← / →', 'Smoothing −/+'],
  ['[ / ]', 'Onset sensitivity'],
  ['Z / W', 'FFT size / window'],
  ['A / M', 'Auto-gain / monitor'],
  ['H / F', 'Hide UI / fullscreen'],
];

export class Controls {
  private readonly root: HTMLElement;
  private readonly actions: ControlActions;
  private readonly getState: () => ControlState;
  private readonly el: Record<string, HTMLInputElement | HTMLSelectElement | HTMLButtonElement> = {};

  constructor(root: HTMLElement, help: HTMLElement, actions: ControlActions, getState: () => ControlState) {
    this.root = root;
    this.actions = actions;
    this.getState = getState;
    root.innerHTML = `
      <form class="ctl-row yt-row" data-k="ytform">
        <input data-k="yturl" type="url" placeholder="YouTube link…  (Y)" autocomplete="off" spellcheck="false">
        <button type="submit" title="Play & analyze">▶</button>
      </form>
      <div class="ctl-row sources">
        <button data-src="synthetic" title="T">Synth</button>
        <button data-src="mic" title="I">Mic</button>
        <button data-src="system" title="L">System</button>
        <button data-src="file" title="O">File</button>
      </div>
      <div class="ctl-row">
        <label>Mode<select data-k="mode">${MODES.map((m) => `<option value="${m.id}">${m.short}</option>`).join('')}</select></label>
        <button data-k="auto" title="X">Auto</button>
      </div>
      <div class="ctl-row">
        <label>Theme<select data-k="theme">${THEMES.map((t) => `<option value="${t.id}">${t.name}</option>`).join('')}</select></label>
        <button data-k="pause" title="Space">Pause</button>
      </div>
      <div class="ctl-row">
        <label>Rings<select data-k="ringStyle" title="B">${RING_STYLES.map((r) => `<option value="${r.id}">${r.name}</option>`).join('')}</select></label>
      </div>
      <label class="slider">Gain <output data-o="gain"></output><input type="range" data-k="gain" min="${LIMITS.gainDb[0]}" max="${LIMITS.gainDb[1]}" step="0.5"></label>
      <label class="slider">Smoothing <output data-o="release"></output><input type="range" data-k="release" min="${LIMITS.releaseMs[0]}" max="${LIMITS.releaseMs[1]}" step="10"></label>
      <label class="slider">Onset k <output data-o="sens"></output><input type="range" data-k="sens" min="${LIMITS.sensitivity[0]}" max="${LIMITS.sensitivity[1]}" step="0.05"></label>
      <div class="ctl-row">
        <label>FFT<select data-k="fft">${FFT_SIZES.map((n) => `<option value="${n}">${n}</option>`).join('')}</select></label>
        <label>Window<select data-k="window">${WINDOW_TYPES.map((w) => `<option value="${w}">${w}</option>`).join('')}</select></label>
      </div>
      <div class="ctl-row">
        <button data-k="agc" title="A">AGC</button>
        <button data-k="monitor" title="M">Monitor</button>
        <button data-k="fs" title="F">Fullscreen</button>
      </div>`;
    root.querySelectorAll<HTMLElement>('[data-k]').forEach((e) => (this.el[e.dataset.k!] = e as HTMLInputElement));
    root.querySelectorAll<HTMLButtonElement>('[data-src]').forEach((b) =>
      b.addEventListener('click', () => actions.setSource(b.dataset.src as SourceKind)),
    );
    const on = (k: string, ev: string, fn: (v: string) => void) =>
      this.el[k].addEventListener(ev, () => fn((this.el[k] as HTMLInputElement).value));
    on('mode', 'change', (v) => actions.setMode(v as VisualModeId));
    on('theme', 'change', (v) => actions.setTheme(v));
    on('ringStyle', 'change', (v) => actions.setRingStyle(v as RingStyle));
    on('gain', 'input', (v) => actions.setGainDb(Number(v)));
    on('release', 'input', (v) => actions.setRelease(Number(v)));
    on('sens', 'input', (v) => actions.setSensitivity(Number(v)));
    on('fft', 'change', (v) => actions.setFftSize(Number(v) as FftSize));
    on('window', 'change', (v) => actions.setWindow(v as WindowType));
    this.el.ytform.addEventListener('submit', (e) => {
      e.preventDefault();
      const input = this.el.yturl as HTMLInputElement;
      if (input.value.trim()) actions.playYouTube(input.value);
      input.blur();
    });
    this.el.pause.addEventListener('click', () => actions.togglePause());
    this.el.auto.addEventListener('click', () => actions.toggleAutoCycle());
    this.el.agc.addEventListener('click', () => actions.toggleAutoGain());
    this.el.monitor.addEventListener('click', () => actions.toggleMonitor());
    this.el.fs.addEventListener('click', () => actions.toggleFullscreen());
    root.addEventListener('click', () => this.sync());
    root.addEventListener('change', () => this.sync());

    help.innerHTML = SHORTCUTS.map(([k, d]) => `<span><kbd>${k}</kbd> ${d}</span>`).join('');
    window.addEventListener('keydown', (e) => this.onKey(e));
    this.sync();
  }

  setVisible(v: boolean): void {
    this.root.style.display = v ? '' : 'none';
  }

  focusYouTube(): void {
    if (this.root.style.display === 'none') this.actions.toggleUi();
    const input = this.el.yturl as HTMLInputElement;
    input.focus();
    input.select();
  }

  /** Reflect current state into the widgets (call after any change). */
  sync(): void {
    const s = this.getState();
    const setVal = (k: string, v: string) => {
      const e = this.el[k] as HTMLInputElement;
      if (document.activeElement !== e) e.value = v;
    };
    setVal('mode', s.mode);
    setVal('theme', s.theme);
    setVal('ringStyle', s.ringStyle);
    setVal('gain', String(s.gainDb));
    setVal('release', String(s.releaseMs));
    setVal('sens', String(s.sensitivity));
    setVal('fft', String(s.fftSize));
    setVal('window', s.window);
    const out = (k: string, v: string) => {
      const o = this.root.querySelector(`[data-o="${k}"]`);
      if (o) o.textContent = v;
    };
    out('gain', `${s.gainDb >= 0 ? '+' : ''}${s.gainDb.toFixed(1)} dB`);
    out('release', `${s.releaseMs} ms`);
    out('sens', s.sensitivity.toFixed(2));
    this.el.pause.textContent = s.paused ? 'Resume' : 'Pause';
    this.el.agc.classList.toggle('on', s.autoGain);
    this.el.auto.classList.toggle('on', s.autoCycle);
    this.el.monitor.classList.toggle('on', s.monitor);
  }

  private onKey(e: KeyboardEvent): void {
    const target = e.target as HTMLElement | null;
    const typing = target && (target.tagName === 'INPUT' || target.tagName === 'SELECT') && target.getAttribute('type') !== 'range';
    if (typing) {
      if (e.key === 'Escape') target.blur();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const s = this.getState();
    const a = this.actions;
    const nextOf = <T>(list: readonly T[], cur: T) => list[(list.indexOf(cur) + 1) % list.length];
    const modeIndex = Number(e.key) - 1;
    let handled = true;
    if (modeIndex >= 0 && modeIndex < MODES.length && /^[1-9]$/.test(e.key)) {
      a.setMode(MODES[modeIndex].id);
    } else {
      switch (e.key.toLowerCase()) {
        case 'v': a.cycleMode(); break;
        case 'x': a.toggleAutoCycle(); break;
        case 'c': a.cycleTheme(); break;
        case 'b': a.setRingStyle(nextOf(RING_STYLES, RING_STYLES.find((r) => r.id === s.ringStyle)!).id); break;
        case 'y': this.focusYouTube(); break;
        case ' ': a.togglePause(); break;
        case 't': a.setSource('synthetic'); break;
        case 'i': a.setSource('mic'); break;
        case 'l': a.setSource('system'); break;
        case 'o': a.setSource('file'); break;
        case 'arrowup': a.setGainDb(clamp(s.gainDb + 1.5, LIMITS.gainDb)); break;
        case 'arrowdown': a.setGainDb(clamp(s.gainDb - 1.5, LIMITS.gainDb)); break;
        case 'arrowright': a.setRelease(clamp(Math.round(s.releaseMs * 1.25), LIMITS.releaseMs)); break;
        case 'arrowleft': a.setRelease(clamp(Math.round(s.releaseMs / 1.25), LIMITS.releaseMs)); break;
        case '[': a.setSensitivity(clamp(s.sensitivity - 0.25, LIMITS.sensitivity)); break;
        case ']': a.setSensitivity(clamp(s.sensitivity + 0.25, LIMITS.sensitivity)); break;
        case 'z': a.setFftSize(nextOf(FFT_SIZES, s.fftSize)); break;
        case 'w': a.setWindow(nextOf(WINDOW_TYPES, s.window)); break;
        case 'a': a.toggleAutoGain(); break;
        case 'm': a.toggleMonitor(); break;
        case 'h': a.toggleUi(); break;
        case 'f': a.toggleFullscreen(); break;
        default: handled = false;
      }
    }
    if (handled) {
      e.preventDefault();
      this.sync();
    }
  }
}
