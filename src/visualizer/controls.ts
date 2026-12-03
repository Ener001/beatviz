/**
 * Runtime controls: a compact panel plus keyboard shortcuts. The panel only calls the
 * `ControlActions` it is given; it holds no audio or DSP state of its own.
 */
import { FFT_SIZES, WINDOW_TYPES } from '../config/defaults';
import type { FftSize, SourceKind, VisualModeId, WindowType } from '../config/types';

export interface ControlState {
  mode: VisualModeId;
  gainDb: number;
  releaseMs: number;
  sensitivity: number;
  fftSize: FftSize;
  window: WindowType;
  autoGain: boolean;
  monitor: boolean;
  paused: boolean;
}

export interface ControlActions {
  setSource(kind: SourceKind): void;
  setMode(id: VisualModeId): void;
  cycleMode(): void;
  setGainDb(db: number): void;
  setRelease(ms: number): void;
  setSensitivity(k: number): void;
  setFftSize(n: FftSize): void;
  setWindow(w: WindowType): void;
  toggleAutoGain(): void;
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

export const SHORTCUTS: [string, string][] = [
  ['1 / 2 / 3', 'Spectrum · Radial · Pulse mode'],
  ['V', 'Cycle visual mode'],
  ['Space', 'Pause / resume'],
  ['T · I · L · O', 'Source: synthetic · mic · system loopback · open file'],
  ['↑ / ↓', 'Input gain ±1.5 dB'],
  ['← / →', 'Smoothing (release) −/+'],
  ['[ / ]', 'Onset sensitivity more / less'],
  ['Z', 'Cycle FFT size'],
  ['W', 'Cycle window (Hann/Blackman/Rect)'],
  ['A', 'Auto-gain on/off'],
  ['M', 'Monitor (hear file/synth) on/off'],
  ['H', 'Hide / show UI'],
  ['F', 'Fullscreen'],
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
      <div class="ctl-row sources">
        <button data-src="synthetic" title="T">Synth</button>
        <button data-src="mic" title="I">Mic</button>
        <button data-src="system" title="L">System</button>
        <button data-src="file" title="O">File</button>
      </div>
      <div class="ctl-row">
        <label>Mode<select data-k="mode">
          <option value="spectrum">Spectrum</option><option value="radial">Radial</option><option value="pulse">Pulse/BPM</option>
        </select></label>
        <button data-k="pause" title="Space">Pause</button>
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
    on('gain', 'input', (v) => actions.setGainDb(Number(v)));
    on('release', 'input', (v) => actions.setRelease(Number(v)));
    on('sens', 'input', (v) => actions.setSensitivity(Number(v)));
    on('fft', 'change', (v) => actions.setFftSize(Number(v) as FftSize));
    on('window', 'change', (v) => actions.setWindow(v as WindowType));
    this.el.pause.addEventListener('click', () => actions.togglePause());
    this.el.agc.addEventListener('click', () => actions.toggleAutoGain());
    this.el.monitor.addEventListener('click', () => actions.toggleMonitor());
    this.el.fs.addEventListener('click', () => actions.toggleFullscreen());

    help.innerHTML = SHORTCUTS.map(([k, d]) => `<span><kbd>${k}</kbd> ${d}</span>`).join('');
    window.addEventListener('keydown', (e) => this.onKey(e));
    this.sync();
  }

  setVisible(v: boolean): void {
    this.root.style.display = v ? '' : 'none';
  }

  /** Reflect current state into the widgets (call after any change). */
  sync(): void {
    const s = this.getState();
    const setVal = (k: string, v: string) => {
      const e = this.el[k] as HTMLInputElement;
      if (document.activeElement !== e) e.value = v;
    };
    setVal('mode', s.mode);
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
    this.el.monitor.classList.toggle('on', s.monitor);
  }

  private onKey(e: KeyboardEvent): void {
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'SELECT') && e.key !== 'Escape') {
      if (target.getAttribute('type') !== 'range') return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const s = this.getState();
    const a = this.actions;
    const nextOf = <T>(list: readonly T[], cur: T) => list[(list.indexOf(cur) + 1) % list.length];
    let handled = true;
    switch (e.key) {
      case '1': a.setMode('spectrum'); break;
      case '2': a.setMode('radial'); break;
      case '3': a.setMode('pulse'); break;
      case 'v': case 'V': a.cycleMode(); break;
      case ' ': a.togglePause(); break;
      case 't': case 'T': a.setSource('synthetic'); break;
      case 'i': case 'I': a.setSource('mic'); break;
      case 'l': case 'L': a.setSource('system'); break;
      case 'o': case 'O': a.setSource('file'); break;
      case 'ArrowUp': a.setGainDb(clamp(s.gainDb + 1.5, LIMITS.gainDb)); break;
      case 'ArrowDown': a.setGainDb(clamp(s.gainDb - 1.5, LIMITS.gainDb)); break;
      case 'ArrowRight': a.setRelease(clamp(Math.round(s.releaseMs * 1.25), LIMITS.releaseMs)); break;
      case 'ArrowLeft': a.setRelease(clamp(Math.round(s.releaseMs / 1.25), LIMITS.releaseMs)); break;
      case '[': a.setSensitivity(clamp(s.sensitivity - 0.25, LIMITS.sensitivity)); break;
      case ']': a.setSensitivity(clamp(s.sensitivity + 0.25, LIMITS.sensitivity)); break;
      case 'z': case 'Z': a.setFftSize(nextOf(FFT_SIZES, s.fftSize)); break;
      case 'w': case 'W': a.setWindow(nextOf(WINDOW_TYPES, s.window)); break;
      case 'a': case 'A': a.toggleAutoGain(); break;
      case 'm': case 'M': a.toggleMonitor(); break;
      case 'h': case 'H': a.toggleUi(); break;
      case 'f': case 'F': a.toggleFullscreen(); break;
      default: handled = false;
    }
    if (handled) {
      e.preventDefault();
      this.sync();
    }
  }
}
