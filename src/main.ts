/**
 * App wiring: capture engine -> ring -> pipeline (drained once per animation frame) ->
 * visualizer + HUD. Threads:
 *   audio thread  : AudioWorklet writes 128-frame quanta into the SPSC ring (never blocks)
 *   main thread   : requestAnimationFrame -> pipeline.consume(ring) -> render
 */
import { AudioCaptureEngine } from './audio_capture/captureEngine';
import { applyQueryOverrides, createDefaultConfig, validateConfig } from './config/defaults';
import type { FftSize, LatencyInfo, SourceKind, VisualModeId, WindowType } from './config/types';
import { AnalysisPipeline } from './pipeline/analysisPipeline';
import { Controls, type ControlActions, type ControlState } from './visualizer/controls';
import { FrameTimer, Hud } from './visualizer/hud';
import { PulseMode } from './visualizer/modes/pulse';
import { RadialMode } from './visualizer/modes/radial';
import { SpectrumMode } from './visualizer/modes/spectrum';
import { Visualizer } from './visualizer/renderer';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const config = validateConfig(applyQueryOverrides(createDefaultConfig(), location.search));
const engine = new AudioCaptureEngine(config.ring, config.sampleRate);
const visualizer = new Visualizer($('stage'), [new SpectrumMode(), new RadialMode(), new PulseMode()]);
let pipeline = new AnalysisPipeline(config, engine.sampleRate);
const timer = new FrameTimer();

const ui = {
  gainDb: 0,
  paused: false,
  visible: true,
  sourceKind: null as SourceKind | null,
};

function rebuildPipeline(): void {
  pipeline = new AnalysisPipeline(config, engine.sampleRate);
  pipeline.setGain(10 ** (ui.gainDb / 20));
  // Drop audio queued for the old pipeline so the new one starts in real time.
  engine.ring?.skip(engine.ring.available());
}

// ------------------------------------------------------------------ toast / errors
const toast = document.createElement('div');
toast.className = 'toast';
document.body.appendChild(toast);
let toastTimer = 0;
function notify(msg: string, isError = false): void {
  toast.textContent = msg;
  toast.classList.toggle('error', isError);
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.remove('show'), isError ? 6000 : 2200);
}

// ------------------------------------------------------------------ sources
const fileInput = $<HTMLInputElement>('file-input');
const startOverlay = $('start');

async function startSource(kind: SourceKind, file?: File): Promise<void> {
  if (kind === 'file' && !file) {
    fileInput.click();
    return;
  }
  try {
    await engine.start(kind, file);
    ui.sourceKind = kind;
    ui.paused = false;
    rebuildPipeline();
    startOverlay.classList.add('hidden');
    notify(engine.status.label);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    notify(`Could not start ${kind}: ${msg}`, true);
  }
  controls.sync();
}

fileInput.addEventListener('change', () => {
  const f = fileInput.files?.[0];
  if (f) void startSource('file', f);
  fileInput.value = '';
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  const f = e.dataTransfer?.files?.[0];
  if (f) void startSource('file', f);
});
startOverlay.querySelectorAll<HTMLButtonElement>('[data-source]').forEach((b) =>
  b.addEventListener('click', () => void startSource(b.dataset.source as SourceKind)),
);
engine.onSourceEnded = (kind) => notify(`${kind} source ended`, true);

const note = $('isolation-note');
note.textContent = globalThis.crossOriginIsolated
  ? 'Cross-origin isolated: lock-free shared-memory audio transport active.'
  : 'Not cross-origin isolated: falling back to MessagePort transport (slightly higher latency).';

// ------------------------------------------------------------------ controls
const actions: ControlActions = {
  setSource: (k) => void startSource(k),
  setMode: (id: VisualModeId) => visualizer.setMode(id),
  cycleMode: () => visualizer.cycleMode(),
  setGainDb: (db) => {
    ui.gainDb = db;
    pipeline.setGain(10 ** (db / 20));
  },
  setRelease: (ms) => {
    config.smoothing.releaseMs = ms;
    pipeline.setSmoothing({ releaseMs: ms });
  },
  setSensitivity: (k) => {
    config.beat.thresholdMultiplier = k;
    pipeline.setOnsetSensitivity(k);
  },
  setFftSize: (n: FftSize) => {
    const next = structuredClone(config);
    next.analyzer.fftSize = n;
    try {
      validateConfig(next);
    } catch (e) {
      notify((e as Error).message, true);
      return;
    }
    config.analyzer.fftSize = n;
    rebuildPipeline();
    notify(`FFT ${n} (${((n / engine.sampleRate) * 1000).toFixed(0)} ms window, ${(engine.sampleRate / n).toFixed(1)} Hz/bin)`);
  },
  setWindow: (w: WindowType) => {
    config.analyzer.window = w;
    pipeline.analyzer.setWindow(w);
    notify(`Window: ${w}`);
  },
  toggleAutoGain: () => {
    config.smoothing.autoGain = !config.smoothing.autoGain;
    pipeline.setSmoothing({ autoGain: config.smoothing.autoGain });
  },
  toggleMonitor: () => engine.setMonitor(!engine.monitorOn),
  togglePause: () => {
    if (!engine.ctx) return;
    ui.paused = !ui.paused;
    void engine.setPaused(ui.paused);
  },
  toggleUi: () => {
    ui.visible = !ui.visible;
    hud.setVisible(ui.visible);
    controls.setVisible(ui.visible);
    $('help').style.display = ui.visible ? '' : 'none';
  },
  toggleFullscreen: () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void document.documentElement.requestFullscreen();
  },
};

const getState = (): ControlState => ({
  mode: visualizer.mode.id,
  gainDb: ui.gainDb,
  releaseMs: config.smoothing.releaseMs,
  sensitivity: config.beat.thresholdMultiplier,
  fftSize: config.analyzer.fftSize,
  window: config.analyzer.window,
  autoGain: config.smoothing.autoGain,
  monitor: engine.monitorOn,
  paused: ui.paused,
});

const controls = new Controls($('controls'), $('help'), actions, getState);
const hud = new Hud(
  $('hud'),
  pipeline.snapshot.bands.map((b) => b.label),
);
window.addEventListener('resize', () => visualizer.resize());

// ------------------------------------------------------------------ frame loop
const latency: LatencyInfo = { contextMs: 0, outputMs: 0, ringBacklogMs: 0, estimatedTotalMs: 0 };
let last = performance.now();
let dspMs = 0;

// Background drain: when the page is hidden or occluded, requestAnimationFrame stops but
// audio keeps arriving. Browsers still run timers (clamped to ~1 Hz in hidden tabs), and
// the ring holds > 1 s, so draining here keeps tempo tracking continuous with no overruns.
setInterval(() => {
  const ring = engine.ring;
  if (!ring || ui.paused || performance.now() - last < 200) return;
  pipeline.consume(ring, undefined, Infinity);
}, 250);

function frame(now: number): void {
  const dtMs = Math.min(100, now - last);
  last = now;
  timer.tick(dtMs, now);

  const ring = engine.ring;
  if (ring && !ui.paused) {
    const t0 = performance.now();
    pipeline.consume(ring);
    dspMs += 0.1 * (performance.now() - t0 - dspMs);
  }

  visualizer.render(pipeline.snapshot, dtMs / 1000, now / 1000);

  if (ui.visible) {
    const ctxLat = engine.contextLatencyMs();
    const hopMs = (config.analyzer.hopSize / engine.sampleRate) * 1000;
    latency.contextMs = ctxLat.base;
    latency.outputMs = ctxLat.output;
    latency.ringBacklogMs = pipeline.snapshot.stats.backlogMs;
    // Input buffering + time queued in the ring + onset detection quantisation (~1 hop).
    latency.estimatedTotalMs = ctxLat.base + latency.ringBacklogMs + hopMs;
    const status = engine.status;
    hud.update(
      {
        snap: pipeline.snapshot,
        source: status.label,
        transport: engine.ctx ? status.transport : 'idle',
        fftSize: config.analyzer.fftSize,
        hopSize: config.analyzer.hopSize,
        window: config.analyzer.window,
        gainDb: ui.gainDb,
        releaseMs: config.smoothing.releaseMs,
        sensitivity: config.beat.thresholdMultiplier,
        autoGain: config.smoothing.autoGain,
        monitor: engine.monitorOn,
        paused: ui.paused,
        frame: timer,
        dspMsPerFrame: dspMs,
        latency,
        overruns: ring?.overruns ?? 0,
        modeLabel: visualizer.mode.label,
      },
      now,
    );
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// Headless/automation hook: start a source from the URL (?source=synthetic) after a click.
const autoSource = new URLSearchParams(location.search).get('source') as SourceKind | null;
if (autoSource) {
  const hint = document.createElement('p');
  hint.className = 'start-note';
  hint.textContent = `Click anywhere to start "${autoSource}".`;
  startOverlay.querySelector('.start-card')?.appendChild(hint);
  window.addEventListener('pointerdown', () => !engine.ctx && void startSource(autoSource), { once: true });
}

// Expose for debugging in devtools.
Object.assign(globalThis, { beatviz: { engine, get pipeline() { return pipeline; }, config } });
