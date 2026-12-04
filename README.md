# BeatViz — real-time audio visualizer & beat analyzer

Low-latency spectrum, onset, tempo and musical-key analysis of live audio — a **YouTube
link**, microphone, system/tab loopback, audio files or a built-in synthetic groove —
rendered at display refresh rate in five switchable visual modes and five colour themes,
with live telemetry.

```
npm install
npm run dev          # http://localhost:5173  → pick a source
npm test             # 88 unit/integration tests (Vitest, headless, deterministic)
npm run analyze      # headless CLI: synthetic groove → BPM/onset/band report
```

Requires Node ≥ 18 and a Chromium-based browser (Chrome/Edge) for YouTube and system-audio
capture; Firefox/Safari work for microphone, file and synthetic sources.

> **Windows PowerShell:** if `npm` fails with *"running scripts is disabled on this
> system"*, use `npm.cmd` instead (`npm.cmd install`, `npm.cmd run dev`), or allow local
> scripts for your user once with `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.

## YouTube links

Paste a link (watch, youtu.be, shorts, live, music.youtube.com, with or without `t=`) on the
start screen or in the panel's YouTube field (`Y`), then press ▶:

1. The video plays in YouTube's **official embedded player** (privacy-enhanced
   `youtube-nocookie.com`), in a small floating window you can minimise.
2. Chrome/Edge asks to share a tab: pick **This tab** and keep **Also share tab audio**
   on. That audio goes through exactly the same capture worklet → ring → DSP path as a
   microphone.
3. Pasting another link while capturing just swaps the video — no new prompt.

Nothing is downloaded, and no YouTube API key or third-party service is needed. Because the
page is cross-origin isolated (for SharedArrayBuffer), the player iframe is created
[`credentialless`](https://developer.chrome.com/blog/iframe-credentialless/), which is
supported in Chromium browsers; the embed therefore runs signed-out.

---

## Stack choice — and why

**TypeScript + Vite + Web Audio `AudioWorklet` + Canvas 2D**, tests in **Vitest**.

| Concern | How this stack handles it |
|---|---|
| Setup friction | `npm install && npm run dev`. No native audio libraries, drivers, compilers or Python wheels. |
| Capture latency | `AudioWorklet` runs on the browser's real-time audio thread in 128-frame quanta (2.7 ms @ 48 kHz) with `latencyHint: 'interactive'`. |
| Lock-free hand-off | Worklet → render thread via an SPSC ring on a `SharedArrayBuffer` with `Atomics` (requires cross-origin isolation, configured in `vite.config.ts`). |
| Cross-platform capture | `getUserMedia` (mic), `getDisplayMedia` (system loopback on Windows/ChromeOS, tab audio everywhere in Chromium), `decodeAudioData` (files). The OS audio stacks (WASAPI/CoreAudio/PulseAudio/PipeWire) are handled by the browser. |
| Rendering | Canvas 2D (`desynchronized: true` low-latency hint) is plenty for ~200 primitives/frame at 60–144 Hz, and avoids a WebGL dependency. Rendering is isolated behind a `VisualMode` interface, so a WebGL mode could be added later without touching DSP. |
| Testability | All DSP and beat logic is plain TypeScript with no DOM dependency, so it runs identically in the browser, the CLI and the tests. |

A native app (e.g. Rust + cpal + wgpu, or Python + sounddevice) gives raw WASAPI loopback
without a picker dialog, but it costs toolchain setup per OS, and Python's GIL makes a
hard real-time callback harder to guarantee. The browser path keeps a ~10 ms
capture → analysis budget with zero install friction.

## Architecture

```
src/
  config/          types.ts (all module contracts), defaults.ts (defaults, validation, URL overrides)
  audio_capture/   ringBuffer.ts             lock-free SPSC float ring (SharedArrayBuffer + Atomics)
                   captureProcessor.worklet.ts  AudioWorklet: downmix → ring (no alloc, never blocks)
                   captureEngine.ts          AudioContext, sources (mic/system/file/synthetic), monitor
                   synthetic.ts              deterministic sine/sweep/impulse/click/drum-loop generators
                   wav.ts                    WAV decode/encode (CLI + tests)
                   youtube.ts                YouTube URL parsing + privacy-enhanced embed URL
  dsp_analyzer/    fft.ts                    radix-2 FFT + amplitude-normalised magnitude spectrum
                   window.ts                 Hann / Blackman / rect, coherent gain, ENBW
                   bands.ts                  named bands, log-spaced bins, mel filterbank
                   envelope.ts               attack/release followers, transient/sustain split, AGC
                   onsetFeature.ts           log spectral flux (onset detection function)
                   spectralAnalyzer.ts       sliding-window frame analysis (all outputs preallocated)
                   chroma.ts                 chromagram (8192-pt frame) + Krumhansl key / Camelot
                   vocalDetector.ts          heuristic vocal presence (harmonicity × pitch motion)
                   mlVocalDetector.ts        neural vocal presence (YAMNet + voice/instrumental head)
  beat_tracker/    onsetDetector.ts          adaptive threshold + rising-edge peak picking
                   tempoEstimator.ts         ODF autocorrelation, comb + tempo prior, hysteresis
                   beatTracker.ts            phase-locked beat grid (PLL + flywheel)
  pipeline/        analysisPipeline.ts       ring → analyzer → tracker → smoothing → snapshot
  visualizer/      renderer.ts (stage: background, trails, beat zoom, vignette), theme.ts,
                   modes/{spectrum,radial,pulse,spectrogram,particles}.ts,
                   hud.ts, controls.ts, youtubePanel.ts
  main.ts          wiring + frame loop
scripts/analyze.ts headless CLI (same pipeline, simulated real-time cadence)
tests/             ring buffer, FFT/windows, bands/log/mel, envelopes, onsets/tempo/beats, pipeline, WAV
```

Dependency direction is strictly one-way:
`config ← audio_capture, dsp_analyzer ← beat_tracker ← pipeline ← visualizer ← main`.
The visualizer only *reads* `AnalysisSnapshot`; it can never stall capture or DSP.

### Threading & latency design

```
 audio thread (real-time)            main thread (requestAnimationFrame, 60–144 Hz)
 ┌──────────────────────────┐        ┌────────────────────────────────────────────────┐
 │ AudioWorklet.process()   │        │ pipeline.consume(ring):                        │
 │  128 frames → mono       │  SPSC  │   while ring has ≥ hop: analyze hop            │
 │  ring.write()  ─────────────────▶ │     FFT(2048) + bands + log/mel                │
 │  (no locks, no alloc,    │  ring  │     flux(1024) → onset → tempo → beat grid     │
 │   never waits)           │        │     smoothing / transient-sustain / AGC        │
 └──────────────────────────┘        │ render(snapshot) → Canvas                      │
                                     │ HUD text @ 8 Hz                                │
                                     └────────────────────────────────────────────────┘
```

- **Ring buffer.** The producer owns `WRITE`; the consumer owns `READ`. Counters are
  free-running int32s, which wrap correctly. The producer never checks the reader. If the
  consumer is lapped, it detects this seqlock-style (it re-reads `WRITE` after copying),
  resynchronises, and counts an overrun, so it never returns torn data. Without cross-origin
  isolation, the worklet posts 256-sample batches over its `MessagePort` into a local ring
  instead (same consumer code, slightly higher latency).
- **Bounded latency.** If more than 100 ms is queued (e.g. a long GC pause or a dropped
  frame), the consumer skips ahead to the newest analysis window instead of rendering the past.
- **Background drain.** When the page is hidden, `requestAnimationFrame` stops. A timer
  (clamped to about 1 Hz by browsers) drains the ring instead. The ring holds more than 1 s,
  so tempo tracking stays continuous with zero overruns (verified in a background tab:
  9.85 s of 9.98 s analysed, 0 overruns, tempo locked).
- **Short onset frame.** The display spectrum uses a configurable FFT size (512–8192). The
  onset detection function always uses the newest **1024** samples, so transient detection
  latency doesn't grow with display resolution. The tests assert that every click is
  detected **within 2 hops (≤ 10.7 ms)** of the event, and never before it.
- **Hop 256** (5.3 ms at 48 kHz) by default, which gives 187 analysis frames/s, i.e. ~3 per
  rendered frame. Each hop costs about **0.06–0.1 ms** (FFT 2048 + FFT 1024 + mappings),
  so it is roughly 1–2 % of the hop budget.

**Latency budget (transient → pixels), typical 60 Hz desktop:**

| Stage | Typical |
|---|---|
| Input device buffer + `AudioContext.baseLatency` | 3–10 ms (shown in HUD) |
| Waiting in ring for next frame | 0–16.7 ms, ~8 ms average (shown as "Ring backlog") |
| Onset detection quantisation | ≤ 1–2 hops = 5–11 ms |
| Display (compositor/scan-out) | ~1 frame, outside the app's control |

The HUD's "Est. latency" is `baseLatency + avg ring backlog + 1 hop` (input→analysis). At
60 Hz this lands around 15–25 ms; at 120/144 Hz the ring wait halves. Spectrum *bars* have
an additional half-window group delay (2048 / 2 / 48 kHz ≈ 21 ms). Lower it with
`?fft=1024` if you value bar latency over bass resolution. Beat and transient visuals don't
depend on this window.

### DSP pipeline

1. **Windowing + FFT.** Periodic Hann/Blackman/rect windows feed an in-place radix-2 FFT.
   The magnitudes are amplitude-normalised (`2/Σw`), so a sine of amplitude A reads as A
   regardless of window.
2. **Bands** (sub 20–60, bass 60–250, low-mid 250–2k, high-mid 2–6k, treble 6–20k Hz).
   Band energy is `sqrt(Σ|X|² / ENBW)`, which is energy-preserving: a sine fully inside a
   band reads its true amplitude (±1 dB, tested). If a band is narrower than one bin (sub
   at FFT 512), it falls back to the nearest bin.
3. **Log bins** (96, 25 Hz–18 kHz) are max-pooled, and interpolated where they're narrower
   than an FFT bin, so the bass end is never empty. **Mel bins** (64) use an HTK triangular
   filterbank on power.
4. **Onset detection function:** log-compressed, half-wave-rectified spectral flux
   `mean_k max(0, log(1+100|X_k|) − previous)` over 30 Hz–16 kHz.
5. **Onset picking:** the adaptive threshold is
   `max(mean + k·std, mean·1.4) + offset` over the last 1 s. An onset fires on the first
   rising frame above threshold, with a 100 ms refractory period. `k` is the "Onset k"
   sensitivity control.
6. **Tempo:** unbiased autocorrelation of the last 6 s of ODF, re-estimated every 250 ms.
   The score is `(r(L) + ½·r(2L)) × log-Gaussian prior(120 BPM, 1 octave)`, which resolves
   half/double tempo, followed by parabolic sub-frame refinement.
   - **Confidence** is `r(L)/r(0)`.
   - **Stability** is `1 − 25·CV` of the last 8 estimates.
   - **Hysteresis:** drift under 4 % is smoothed; jumps must persist for 3 updates.
7. **Beat grid (PLL):** once confidence ≥ 0.25, beats lie on `anchor + k·period`.
   - An on-grid onset (within ±20 % of a period) pulls the phase by 35 % and fires the beat
     immediately.
   - Otherwise the flywheel fires at the predicted grid time, so beats continue through
     breaks.
   - Four consecutive off-grid onsets re-anchor the grid.
8. **Key detection:** a separate 8192-point frame (5.9 Hz bins), recomputed every 50 ms,
   gives a chromagram: bins 140 Hz–5 kHz are mapped to their nearest semitone with a cos²
   weight. An 8 s EMA of it is correlated with the 24 rotations of the Krumhansl–Kessler
   major/minor profiles. Shown as e.g. *A minor · 8A* (Camelot code, handy for DJ mixing).
9. **Vocal presence** (heuristic, no ML): per hop, the best fundamental in 110–900 Hz is
   found by mean harmonic peak height (preferring the candidate that continues the current
   pitch track, so a voice is followed through a mix). A voice never holds its pitch still
   (vibrato, scoops, intonation), while instruments sit on fixed notes and drums are not
   harmonic, so the score is harmonicity × smoothed pitch motion (cents/s), with
   hysteresis (on after 0.15 s, off ~1.3 s after the voice stops). A lead synth with heavy
   vibrato or pitch bends also reads as a voice. This heuristic misses rap and dense pop
   mixes, so Ring Breaker's Drop style uses the neural detector below once it has loaded.
10. **Vocal presence, neural** (`mlVocalDetector.ts`): the input is downsampled to 16 kHz;
   every 0.48 s the latest 0.975 s goes through [YAMNet](https://tfhub.dev/google/yamnet/1)
   (TensorFlow.js, WebGL) and its 1024-d embedding through Essentia's
   `voice_instrumental-audioset-yamnet-1` head (a 1024→100→2 MLP, evaluated in plain JS).
   The voice probability is smoothed (EMA α 0.35 per frame) with hysteresis (on above 0.72,
   off below 0.5). On real songs instrumental beats stay below ~0.65 while sung and
   rapped parts sit at 0.8–1; vocals are detected about 1–2 s after they start.
   TensorFlow.js and the models (~16 MB, `public/models/`) are fetched only when Drop
   style is used; until then, or if loading fails, the heuristic decides.
11. **Smoothing for visuals:**
   - Bars and bands use a fast attack (4 ms) and a user-set release (default 140 ms).
   - Each band also gets a **transient** value (fast envelope − slow envelope) and a
     **sustain** value (150/450 ms slow envelope). Visuals take their punch from transients
     and their body from sustain.
   - Peak caps fall linearly.
   - Beat/onset flashes decay exponentially.
   - Optional auto-gain lifts quiet material by up to ~32 dB in the display domain only;
     onset detection never sees it.

## Visual modes & controls

| Key | Action |
|---|---|
| `1`–`6` / `V` | Spectrum · Radial ring · Pulse/BPM · Spectrogram · Particles · Ring Breaker / next mode |
| `X` | Auto mode: switch visual every 32 beats (every 20 s when no tempo lock) |
| `C` | Next colour theme (Neon, Sunset, Aurora, Fire, Ice — remembered between visits) |
| `B` | Ring Breaker style: **Beat** (into a gap on every beat) / **Drop** (muffled until vocals) (remembered) |
| `Y` | Focus the YouTube link field |
| `Space` | Pause / resume (suspends the AudioContext) |
| `T` `I` `L` `O` | Source: synthetic loop · microphone · system/tab loopback · open file (drag & drop also works) |
| `↑` `↓` | Input gain ±1.5 dB (−24…+24) |
| `←` `→` | Smoothing (release) |
| `[` `]` | Onset sensitivity (threshold k) |
| `Z` / `W` | Cycle FFT size (512…8192) / window (Hann, Blackman, rect) |
| `A` / `M` | Auto-gain / monitor (hear file & synthetic playback) |
| `H` / `F` | Hide UI / fullscreen |

The same controls are available in the top-right panel. URL overrides:
`?fft=4096&hop=512&window=blackman&sr=44100&source=synthetic`.

- **Spectrum mode:** log-frequency bars with peak caps, a beat glow and a live oscilloscope
  (the newest 2048 samples, peeked from the ring without consuming them).
- **Radial mode:** mirrored mel spokes. The core breathes with sub/bass sustain and kicks
  on bass transients; the ring rotates once per 16 beats. A beat-phase marker runs around
  the core, and an outer arc shows the 5 bands.
- **Spectrogram mode:** scrolling 12-second waterfall on a log-frequency axis, coloured with
  the theme's colormap, with beat and onset ticks along the top. Time-based, so the axis
  stays correct at any frame rate.
- **Particle galaxy:** every beat fires a radial burst scaled by the kick; each band emits
  particles in proportion to its transients (highs fly faster, die sooner); mids set the
  swirl speed; long additive trails.
- **Ring Breaker:** the "can the ball escape 3,000 rings?" format. A ball flies in straight
  lines (no gravity) inside 3,000 thin concentric rings around a dark core with a countdown.
  The gaps of hundreds of neighbouring rings line up into wide, rotating wedges with jagged,
  stepped edges (alternate wedges turn in opposite directions, one turn per 8 beats); the
  odd ring has only a narrow exit, drawn red. When the ball gets into a gap it **drills**:
  it flies on through the wedge, every ring it passes breaks (**STREAK ×N**, often tens to
  hundreds, sparks spray back), the rings stream in towards it so it seems to hover just
  outside the core, and it slides along the hole until it meets solid ring — it never turns
  in mid-air. A long drill ends with a lightning bounce. Every bounce changes the ball's
  colour and sends out a shockwave; the first ring of a pass shatters all the way round;
  fast breaking lights a bloom round the core. When the last ring breaks: **ESCAPED!**, a
  burst of colour, and the next level. Two styles (`B`, or the *Rings* selector):
  - **Beat:** every bounce plans the next shot (one straight chord, or a few equal chords
    with bounces on solid ring between) so the ball enters a gap exactly on the next beat.
    At very fast tempos a beat is occasionally skipped when the gap is right next to the
    ball. A free-running 120 BPM clock is used until the beat tracker locks.
  - **Drop (muffled until vocals):** while nobody sings, the music is muffled (a low-pass
    closing to ~380 Hz plus a little room, like hearing it through a wall), echo copies
    trail the ball and it bounces on every beat off solid ring only — nothing breaks, the
    counter waits. When the voice comes in the music opens up at once, the very next
    bounce sends the ball into a gap, and it keeps drilling on every beat while the voice
    lasts. The muffling is audible when the app plays the audio itself: **File**, **Synth**,
    or **System audio** sharing *another browser tab* (e.g. a YouTube tab) — that tab is
    muted and played through the app instead. The embedded YouTube player, screen/system
    loopback and the mic are heard directly, so there only the visuals switch.

  The physics (`ringEscapeSim.ts`) is deterministic (no randomness) and unit-tested; beats
  also pulse the rings and flash the screen, and ring colours follow the theme. The HUD's
  *Vocal* row shows detection, the muffle level and whether the neural detector is in
  use (`ML`).
- **Shared stage effects:** background lifted by bass body and beat flashes, a subtle
  whole-scene zoom on beats, afterglow trails (radial, particles) and a vignette.
- **Radial mode** additionally shows a 12-note chroma ring with the detected key's Camelot
  code in the centre.
- **Pulse mode:**
  - A beat orb shows the BPM, with a confidence arc and a beat-phase dot.
  - Per-band columns split sustain from transient.
  - A scrolling **onset-function graph** shows the adaptive threshold, onset ticks and beat
    markers. It's the analyzer's internals, live, and useful for tuning `k`.
  - A chroma wheel around the orb, with the detected key under the BPM.

**HUD telemetry:** BPM, confidence, stability, beat count, musical key, source and transport, sample
rate, FFT, hop, window, FPS (average and worst frame per second), DSP ms per frame and per
hop, ring backlog, context base/output latency, estimated latency, overruns and skipped
audio, and per-band meters.

## OS audio setup notes

- **Windows (system audio):** press `L`, choose **Entire screen**, and tick **"Also share
  system audio"**. Chrome/Edge capture the WASAPI loopback mix. Choosing a *tab* shares only
  that tab's audio (works on every OS).
- **macOS:** Chrome can share **tab** audio. For whole-system loopback, install a virtual
  device (BlackHole or Loopback), route output to it (a Multi-Output Device keeps it audible),
  then use **Microphone** (`I`) and select that device in the browser's site settings.
- **Linux (PulseAudio/PipeWire):** tab audio works via `L`. For system loopback, select the
  `Monitor of <output>` source as the microphone (`pavucontrol` → Recording tab while BeatViz
  is capturing).
- **Microphone:** echo cancellation, noise suppression and AGC are explicitly disabled,
  because they smear transients and add latency.
- **Cross-origin isolation:** `npm run dev` and `npm run preview` send COOP/COEP headers.
  If you host `dist/` elsewhere, send `Cross-Origin-Opener-Policy: same-origin` and
  `Cross-Origin-Embedder-Policy: require-corp`. Otherwise the app still works, using the
  MessagePort fallback (shown on the start screen and in the HUD).

## Commands

```
npm run dev          # dev server with COOP/COEP (http://localhost:5173)
npm run build        # type-check + production build to dist/
npm run preview      # serve dist/ with COOP/COEP (http://localhost:4173)
npm test             # run all tests once
npm run test:watch   # watch mode
npm run typecheck    # tsc --noEmit
npm run analyze -- --synthetic --bpm 128 --seconds 20      # synthetic groove
npm run analyze -- --synthetic --signal click --bpm 90      # click track
npm run analyze -- path/to/song.wav                         # any PCM/float WAV
npm run analyze -- --synthetic --write groove.wav           # also export the test signal
```

The CLI drives the exact app path: 128-sample quanta are written into the SPSC ring and
drained every ~16.7 ms through `AnalysisPipeline.consume`.

## Tests

All tests use deterministic synthetic signals: sines, exponential sweeps, impulse trains,
click tracks, seeded noise, and a seeded drum groove.

- **Ring buffer:** FIFO order, all-or-nothing reads, wrap-around, int32 counter
  wrap-around, overrun detection and resync, oversize writes, non-consuming peek, and 20k
  randomly interleaved producer/consumer steps with sequence-integrity checks.
- **FFT / windows:**
  - FFT matches a naive DFT and satisfies Parseval.
  - Hann and Blackman windows have textbook coherent gain and ENBW, and are periodic.
  - All windows read a bin-centred sine's amplitude exactly.
- **Bands:**
  - Each test sine lands in the correct band with its true amplitude (±1 dB).
  - A sweep moves monotonically through bands and log bins, and the peak bin brackets the
    instantaneous sweep frequency.
  - Mel peaks fall on filter centres, and log bins interpolate where sparse.
- **Envelopes:** time constants are dt-independent; attack/release asymmetry,
  transient-vs-sustain split, peak fall, pulse decay and AGC bounds all behave as specified.
- **Onsets:**
  - Every impulse and click is detected within 2 hops, causally.
  - There are no onsets on silence or a steady tone, and few on white noise.
  - The refractory period and sensitivity controls work.
- **Tempo:**
  - Click tracks at 90/120/128/150 BPM are estimated within ±1 BPM with high confidence
    and stability, and the full groove is estimated within ±1 BPM.
  - Noise doesn't lock.
  - A 100→140 BPM change is followed.
- **Beats:**
  - The grid locks within ±25 ms of the clicks, with no double triggers.
  - The flywheel keeps beats going through a 2 s gap.
  - Beat phase stays in [0,1).
- **Pipeline:**
  - End to end through the ring with real-time cadence.
  - Deterministic output.
  - Backlog skip bounds latency.
  - Live parameter changes take effect.
  - DSP cost is under half the hop period.
- **Key detection:** pure tones map to the right pitch class; a chromatic run identifies every
  note; Camelot codes; a I–IV–V–I progression is C major, an i–iv–V–i progression is
  A minor.
- **YouTube links:** 12 URL forms parsed, invalid/foreign links rejected, `t=` offsets,
  embed URL shape.
- **Ring Breaker physics:** gaps block/let through, determinism,
  the ball flies straight through aligned gaps and bounces on the first solid ring
  (never turning in mid-air), a pass starts on the beat (within 10 ms) at 80/120/128/174
  BPM, banded gaps break in streaks of varying length, the *avoid* aim bounces on every
  beat without breaking, switching to *gap* breaks on the beat after the next bounce, the
  on-screen ball never jumps across breaks, and the wide-wedge layout (jagged edges, a few
  narrow exits) gives drills of tens to hundreds of rings that slide round the hole.
- **Vocal detection:** a voice-like tone (alone, over drums, quiet) is detected; drums and
  steady chords are not; it switches off after the voice stops. Neural detector: the
  smoother stays off on instrumental-level probabilities and switches on within ~2 frames
  of voice, the 16 kHz downsampler keeps count and level, the shipped head weights load,
  and the pipeline hands over to the neural detector once it is ready.
- **Config validation, URL overrides, WAV round-trip.**

## Known limitations

- Neural vocal detection downloads ~16 MB the first time Drop style is used and reacts
  1–2 s after a voice comes in. Its voice/instrumental head is licensed **CC BY-NC-SA 4.0**
  (Essentia / MTG-UPF, non-commercial); YAMNet is Apache-2.0. See
  `public/models/README.md`.

- YouTube capture needs Chrome or Edge (tab-audio sharing); you confirm the share prompt
  each time capture starts. The embedded player plays signed-out, so age-restricted or
  embedding-disabled videos will not play.
- Key detection assumes Western tonal music; drums-only or atonal material gives a
  low-confidence guess.

- The tempo range is 70–180 BPM with a 120 BPM prior. Music outside that range is reported
  at the octave inside it (e.g. 174 drum & bass → 87). Adjust `beat.minBpm/maxBpm/preferredBpm`
  in `src/config/defaults.ts` if needed.
- The beat grid assumes a steady tempo. Rubato or heavily syncopated material falls back
  to onset-driven beats (unlocked) until periodicity is re-established.
- For monitored file/synthetic playback, visuals lead the audible sound by the device
  `outputLatency` (shown in the HUD). Live inputs are unaffected.
- Changing the FFT size or the source rebuilds the analyzer, which resets the tempo history
  (about 2 s to re-lock).
