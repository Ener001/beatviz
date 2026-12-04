/**
 * App wiring: capture engine -> ring -> pipeline (drained once per animation frame) ->
 * visualizer + HUD. Threads:
 *   audio thread  : AudioWorklet writes 128-frame quanta into the SPSC ring (never blocks)
 *   main thread   : requestAnimationFrame -> pipeline.consume(ring) -> render
 */
import { AudioCaptureEngine } from './audio_capture/captureEngine';
import { parseYouTubeUrl } from './audio_capture/youtube';
import { MlVocalDetector } from './dsp_analyzer/mlVocalDetector';
import { applyQueryOverrides, createDefaultConfig, validateConfig } from './config/defaults';
import type { FftSize, LatencyInfo, RingStyle, SourceKind, VisualModeId, WindowType } from './config/types';
import { AnalysisPipeline } from './pipeline/analysisPipeline';
import { Controls, RING_STYLES, type ControlActions, type ControlState } from './visualizer/controls';
import { FrameTimer, Hud } from './visualizer/hud';
import { ParticlesMode } from './visualizer/modes/particles';
import { PulseMode } from './visualizer/modes/pulse';
import { RadialMode } from './visualizer/modes/radial';
import { RingBreakerMode } from './visualizer/modes/ringBreaker';
import { SpectrogramMode } from './visualizer/modes/spectrogram';
import { SpectrumMode } from './visualizer/modes/spectrum';
import { Visualizer } from './visualizer/renderer';
import { YouTubePanel } from './visualizer/youtubePanel';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const config = validateConfig(applyQueryOverrides(createDefaultConfig(), location.search));
const engine = new AudioCaptureEngine(config.ring, config.sampleRate);
const ringBreaker = new RingBreakerMode();
const visualizer = new Visualizer($('stage'), [
  new SpectrumMode(),
  new RadialMode(),
  new PulseMode(),
  new SpectrogramMode(),
  new ParticlesMode(),
  ringBreaker,
]);
const youtube = new YouTubePanel($('yt'));
const savedTheme = localStorage.getItem('beatviz.theme');
if (savedTheme) visualizer.setTheme(savedTheme);
const savedRingStyle = localStorage.getItem('beatviz.ringStyle');
if (RING_STYLES.some((r) => r.id === savedRingStyle)) ringBreaker.style = savedRingStyle as RingStyle;
const mlVocal = new MlVocalDetector(engine.sampleRate);
let pipeline = new AnalysisPipeline(config, engine.sampleRate);
pipeline.vocalSource = mlVocal;
const timer = new FrameTimer();

const ui = {
  gainDb: 0,
  paused: false,
  visible: true,
  sourceKind: null as SourceKind | null,
  autoCycle: false,
  /** Beat count / time of the last automatic mode switch. */
  autoBeat: 0,
  autoTime: 0,
};

const AUTO_SWITCH_BEATS = 32;
const AUTO_SWITCH_SECONDS = 20;

function rebuildPipeline(): void {
  pipeline = new AnalysisPipeline(config, engine.sampleRate);
  pipeline.setGain(10 ** (ui.gainDb / 20));
  mlVocal.reset(engine.sampleRate);
  pipeline.vocalSource = mlVocal;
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

async function startSource(kind: SourceKind, file?: File, label?: string): Promise<void> {
  if (kind === 'file' && !file) {
    fileInput.click();
    return;
  }
  try {
    await engine.start(kind, file, label);
    if (kind !== 'youtube') youtube.close();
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

/** Open a YouTube link in the embedded player and analyse it via tab-audio capture. */
function playYouTube(link: string): void {
  const ref = parseYouTubeUrl(link);
  if (!ref) {
    notify('That does not look like a YouTube link (youtube.com/watch?v=…, youtu.be/…, /shorts/…).', true);
    return;
  }
  youtube.open(ref);
  // Already capturing this tab: just switch videos, no new permission prompt.
  if (ui.sourceKind === 'youtube' && engine.status.running) {
    rebuildPipeline();
    notify('Now analyzing the new video');
    return;
  }
  // Called synchronously from the click/submit gesture so the capture prompt is allowed.
  void startSource('youtube', undefined, `YouTube · ${ref.id}`).then(() => {
    if (ui.sourceKind !== 'youtube') {
      notify('Video is playing, but tab audio was not shared, so it cannot be analyzed. Choose "This tab" and keep "Share tab audio" on.', true);
    }
  });
  startOverlay.classList.add('hidden');
}
youtube.onClose = () => {
  if (ui.sourceKind === 'youtube') notify('Player closed. Paste another link or pick a source.');
};
$<HTMLFormElement>('start-yt').addEventListener('submit', (e) => {
  e.preventDefault();
  const v = $<HTMLInputElement>('start-yt-url').value;
  if (v.trim()) playYouTube(v);
});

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
  playYouTube,
  setMode: (id: VisualModeId) => {
    visualizer.setMode(id);
    notify(visualizer.mode.label);
  },
  cycleMode: () => notify(visualizer.cycleMode().label),
  setTheme: (id) => {
    visualizer.setTheme(id);
    localStorage.setItem('beatviz.theme', id);
  },
  cycleTheme: () => {
    const t = visualizer.cycleTheme();
    localStorage.setItem('beatviz.theme', t.id);
    notify(`Theme: ${t.name}`);
  },
  setRingStyle: (style) => {
    ringBreaker.style = style;
    localStorage.setItem('beatviz.ringStyle', style);
    const name = RING_STYLES.find((r) => r.id === style)?.name ?? style;
    const hint =
      style === 'vocal' && engine.ctx && !engine.monitoredSource
        ? ' (the muffled sound is audible on File / Synth, or via System audio sharing another tab, e.g. YouTube in its own tab)'
        : '';
    notify(`Ring Breaker: ${name}${hint}`);
  },
  toggleAutoCycle: () => {
    ui.autoCycle = !ui.autoCycle;
    ui.autoBeat = pipeline.snapshot.beat.beatCount;
    ui.autoTime = performance.now();
    notify(ui.autoCycle ? `Auto mode: new visual every ${AUTO_SWITCH_BEATS} beats` : 'Auto mode off');
  },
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
    youtube.setVisible(ui.visible);
    $('help').style.display = ui.visible ? '' : 'none';
  },
  toggleFullscreen: () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void document.documentElement.requestFullscreen();
  },
};

const getState = (): ControlState => ({
  mode: visualizer.mode.id,
  theme: visualizer.theme.id,
  ringStyle: ringBreaker.style,
  autoCycle: ui.autoCycle,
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

  if (ui.autoCycle && !ui.paused) {
    const beat = pipeline.snapshot.beat;
    if (beat.beatCount < ui.autoBeat) ui.autoBeat = beat.beatCount; // pipeline was rebuilt
    const due = beat.locked
      ? beat.beatCount - ui.autoBeat >= AUTO_SWITCH_BEATS
      : now - ui.autoTime >= AUTO_SWITCH_SECONDS * 1000;
    if (due) {
      visualizer.cycleMode();
      controls.sync();
      ui.autoBeat = beat.beatCount;
      ui.autoTime = now;
    }
  }

  // The neural vocal detector (~16 MB) is only fetched once a mode needs it.
  if (visualizer.mode === ringBreaker && ringBreaker.style === 'vocal' && mlVocal.state === 'off') {
    void mlVocal.load();
  }

  visualizer.render(pipeline.snapshot, dtMs / 1000, now / 1000);
  // Muffled section of Ring Breaker's Drop style (audible on monitored sources only).
  engine.setMuffle(visualizer.mode === ringBreaker && !ui.paused ? ringBreaker.muffleAmount : 0);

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
        themeName: visualizer.theme.name,
        autoCycle: ui.autoCycle,
        muffle: engine.muffle,
        vocalModel: mlVocal.state,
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
