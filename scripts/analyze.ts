/**
 * Headless analyzer: runs the exact app pipeline (ring buffer -> DSP -> beat tracker) on a
 * WAV file or a synthetic signal, simulating the real-time producer/consumer cadence
 * (128-sample render quanta pushed by the "audio thread", drained every ~16.7 ms).
 *
 *   npm run analyze -- path/to/file.wav
 *   npm run analyze -- --synthetic [--bpm 124] [--seconds 20] [--signal loop|click]
 *   npm run analyze -- --synthetic --write out.wav     (also save the test signal)
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { SpscRingBuffer } from '../src/audio_capture/ringBuffer';
import { clickTrack, drumLoop } from '../src/audio_capture/synthetic';
import { decodeWav, encodeWav16, toMono } from '../src/audio_capture/wav';
import { createDefaultConfig, validateConfig } from '../src/config/defaults';
import { AnalysisPipeline } from '../src/pipeline/analysisPipeline';

interface Args {
  file?: string;
  synthetic: boolean;
  bpm: number;
  seconds: number;
  signal: 'loop' | 'click';
  write?: string;
  fft?: number;
  hop?: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { synthetic: false, bpm: 124, seconds: 20, signal: 'loop' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`missing value for ${a}`);
      return v;
    };
    if (a === '--synthetic') args.synthetic = true;
    else if (a === '--bpm') args.bpm = Number(next());
    else if (a === '--seconds') args.seconds = Number(next());
    else if (a === '--signal') args.signal = next() as Args['signal'];
    else if (a === '--write') args.write = next();
    else if (a === '--fft') args.fft = Number(next());
    else if (a === '--hop') args.hop = Number(next());
    else if (a === '--help' || a === '-h') {
      console.log('usage: analyze <file.wav> | --synthetic [--bpm N] [--seconds N] [--signal loop|click] [--write out.wav] [--fft N] [--hop N]');
      process.exit(0);
    } else if (!a.startsWith('--')) args.file = a;
    else throw new Error(`unknown option ${a}`);
  }
  if (!args.file && !args.synthetic) args.synthetic = true;
  return args;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  let sampleRate = 48000;
  let samples: Float32Array;
  let label: string;
  if (args.file) {
    const decoded = decodeWav(readFileSync(args.file));
    sampleRate = decoded.sampleRate;
    samples = toMono(decoded);
    label = args.file;
  } else {
    const beats = Math.round((args.seconds * args.bpm) / 60);
    samples =
      args.signal === 'click'
        ? clickTrack(args.bpm, args.seconds, sampleRate)
        : drumLoop({ bpm: args.bpm, beats, sampleRate });
    label = `synthetic ${args.signal} @ ${args.bpm} BPM`;
    if (args.write) {
      writeFileSync(args.write, encodeWav16({ sampleRate, channels: [samples] }));
      console.log(`wrote ${args.write}`);
    }
  }

  const cfg = createDefaultConfig();
  if (args.fft) cfg.analyzer.fftSize = args.fft as typeof cfg.analyzer.fftSize;
  if (args.hop) cfg.analyzer.hopSize = args.hop;
  validateConfig(cfg);
  const pipeline = new AnalysisPipeline(cfg, sampleRate);
  const ring = SpscRingBuffer.create(sampleRate * cfg.ring.capacitySeconds, false);

  console.log(`source      ${label}`);
  console.log(`duration    ${(samples.length / sampleRate).toFixed(2)} s @ ${sampleRate} Hz`);
  console.log(`analysis    fft=${cfg.analyzer.fftSize} hop=${cfg.analyzer.hopSize} window=${cfg.analyzer.window}`);
  console.log('');
  console.log('  time    bpm    conf  stab  locked  onsets  beats   sub  bass  lmid  hmid  treb');

  const quantum = 128;
  const renderEvery = Math.round(sampleRate / 60);
  let sinceRender = 0;
  let onsets = 0;
  let beats = 0;
  let nextReport = 1;
  const t0 = performance.now();
  for (let i = 0; i < samples.length; i += quantum) {
    ring.write(samples.subarray(i, Math.min(i + quantum, samples.length)));
    sinceRender += quantum;
    if (sinceRender < renderEvery) continue;
    sinceRender = 0;
    pipeline.consume(ring, (snap) => {
      if (snap.beat.onset) onsets++;
      if (snap.beat.beat) beats++;
      if (snap.timeSec >= nextReport) {
        nextReport += 1;
        const b = snap.beat;
        const bands = Array.from(snap.bandLevels, (v) => v.toFixed(2).padStart(5)).join(' ');
        console.log(
          `${snap.timeSec.toFixed(1).padStart(6)}  ${b.bpm.toFixed(1).padStart(6)}  ${b.confidence.toFixed(2)}  ${b.stability.toFixed(2)}  ${String(b.locked).padEnd(6)}  ${String(onsets).padStart(6)}  ${String(beats).padStart(5)}  ${bands}`,
        );
      }
    });
  }
  pipeline.consume(ring);
  const wall = performance.now() - t0;
  const snap = pipeline.snapshot;
  const audioSec = samples.length / sampleRate;
  console.log('');
  console.log(`final BPM   ${snap.beat.bpm.toFixed(2)} (confidence ${snap.beat.confidence.toFixed(2)}, stability ${snap.beat.stability.toFixed(2)})`);
  console.log(`onsets      ${onsets}   beats ${beats}`);
  console.log(`DSP cost    ${snap.stats.hopCostMs.toFixed(3)} ms/hop (EMA), ${(wall / 1000).toFixed(2)} s wall for ${audioSec.toFixed(1)} s audio (${(audioSec / (wall / 1000)).toFixed(0)}x real time)`);
  console.log(`overruns    ${ring.overruns}   skipped ${snap.stats.skippedSamples} samples`);
}

main();
