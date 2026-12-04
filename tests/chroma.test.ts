import { describe, expect, it } from 'vitest';
import { concat, mix, sine } from '../src/audio_capture/synthetic';
import { ChromaAnalyzer, PITCH_NAMES, camelotCode, estimateKey } from '../src/dsp_analyzer/chroma';
import { AnalysisPipeline } from '../src/pipeline/analysisPipeline';
import { SR, argmax, config } from './helpers';


const midiHz = (m: number) => 440 * 2 ** ((m - 69) / 12);

/** A soft "piano" note: fundamental + decaying harmonics. */
function note(midi: number, seconds: number, amp = 0.2): Float32Array {
  const f = midiHz(midi);
  return mix(sine(f, seconds, SR, amp), sine(2 * f, seconds, SR, amp * 0.4), sine(3 * f, seconds, SR, amp * 0.2));
}

function keyOf(signal: Float32Array) {
  const p = new AnalysisPipeline(config(), SR);
  p.processBuffer(signal);
  return { key: p.chroma.key(), chroma: p.snapshot.chroma };
}

describe('chroma', () => {
  it('maps pure tones to their pitch class (resolvable range starts ~140 Hz)', () => {
    // Below ~140 Hz a semitone is narrower than 1.4 bins even at 8192 points; bass notes are
    // still represented through their harmonics (see the chromatic-run test).
    for (const [hz, name] of [[146.83, 'D'], [440, 'A'], [293.66, 'D'], [1567.98, 'G'], [3951.07, 'B']] as const) {
      const c = new ChromaAnalyzer(SR);
      c.push(sine(hz, 0.4, SR, 0.5));
      expect(PITCH_NAMES[argmax(c.chroma)]).toBe(name);
    }
  });

  it('identifies each note of a chromatic run', () => {
    for (let m = 60; m < 72; m++) {
      const { chroma } = keyOf(note(m, 0.4));
      expect(argmax(chroma)).toBe(m % 12);
    }
  });
});

describe('key estimation', () => {
  it('gets the textbook Camelot codes', () => {
    expect(camelotCode(0, false)).toBe('8B'); // C major
    expect(camelotCode(9, true)).toBe('8A'); // A minor
    expect(camelotCode(7, false)).toBe('9B'); // G major
    expect(camelotCode(5, false)).toBe('7B'); // F major
    expect(camelotCode(0, true)).toBe('5A'); // C minor
  });

  it('recognises the key profiles themselves', () => {
    const cMajor = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
    const dMajor = cMajor.map((_, i) => cMajor[(i - 2 + 12) % 12]);
    expect(estimateKey(cMajor)!.name).toBe('C major');
    expect(estimateKey(dMajor)!.name).toBe('D major');
    expect(estimateKey(new Array(12).fill(1))).toBeNull();
  });

  it('detects C major from a I-IV-V-I progression with a C major scale melody', () => {
    const chord = (ms: number[]) => mix(...ms.map((m) => note(m, 1, 0.12)));
    const prog = concat(chord([48, 52, 55, 60]), chord([53, 57, 60, 65]), chord([55, 59, 62, 67]), chord([48, 52, 55, 60]));
    const melody = concat(...[60, 62, 64, 65, 67, 69, 71, 72].map((m) => note(m, 0.5, 0.1)));
    expect(keyOf(mix(prog, melody)).key!.name).toBe('C major');
  });

  it('detects A minor from an i-iv-V-i progression with harmonic minor colour', () => {
    const chord = (ms: number[]) => mix(...ms.map((m) => note(m, 1, 0.12)));
    const prog = concat(chord([45, 57, 60, 64]), chord([50, 57, 62, 65]), chord([52, 56, 59, 64]), chord([45, 57, 60, 64]));
    const { key } = keyOf(prog);
    expect(key!.name).toBe('A minor');
    expect(key!.camelot).toBe('8A');
  });
});
