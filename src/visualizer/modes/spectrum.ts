/** Mode 1: log-frequency spectrum bars with peak caps and reflection, plus a glowing oscilloscope. */
import { palette, rgbCss } from '../theme';
import type { FrameContext, VisualMode } from '../renderer';

export class SpectrumMode implements VisualMode {
  readonly id = 'spectrum' as const;
  readonly label = 'Spectrum + Waveform';

  draw(f: FrameContext): void {
    const { ctx, width, height, snap, theme } = f;
    const bars = snap.spectrum;
    const n = bars.length;
    const colors = palette(theme, n);
    const caps = palette(theme, n, 1, 28);
    const reflections = palette(theme, n, 0.16);

    const top = height * 0.1;
    const floor = height * 0.7;
    const span = floor - top;
    const bw = width / n;
    const gap = Math.max(1, bw * 0.18);
    const w = bw - gap;
    const radius = Math.min(w / 2, 4);
    const pulse = snap.beatPulse;

    // Beat glow rising from the floor.
    if (pulse > 0.01) {
      const g = ctx.createLinearGradient(0, floor, 0, top);
      g.addColorStop(0, rgbCss(theme.glow, 0.25 * pulse));
      g.addColorStop(1, rgbCss(theme.glow, 0));
      ctx.fillStyle = g;
      ctx.fillRect(0, top, width, span);
    }

    for (let i = 0; i < n; i++) {
      const v = bars[i];
      const h = Math.max(2, v * span);
      const x = i * bw + gap / 2;
      ctx.fillStyle = colors[i];
      ctx.beginPath();
      ctx.roundRect(x, floor - h, w, h, [radius, radius, 0, 0]);
      ctx.fill();
      ctx.fillStyle = reflections[i];
      ctx.fillRect(x, floor + 3, w, h * 0.28);
      const cap = snap.spectrumPeaks[i];
      ctx.fillStyle = caps[i];
      ctx.fillRect(x, floor - cap * span - 3, w, 2);
    }

    // Additive glow pass over the strongest bars.
    ctx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < n; i++) {
      const v = bars[i];
      if (v < 0.55) continue;
      ctx.globalAlpha = (v - 0.55) * 0.9;
      ctx.fillStyle = caps[i];
      ctx.fillRect(i * bw - gap, floor - v * span, bw + gap * 2, v * span * 0.25);
    }
    ctx.globalAlpha = 1;

    // Oscilloscope: wide soft stroke + thin bright stroke.
    const wf = snap.waveform;
    const midY = height * 0.87;
    const amp = height * 0.08;
    const step = wf.length / width;
    const trace = () => {
      ctx.beginPath();
      for (let x = 0; x < width; x += 2) {
        const s = wf[Math.floor(x * step)];
        const y = midY - Math.max(-1, Math.min(1, s)) * amp;
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
    };
    trace();
    ctx.lineJoin = 'round';
    ctx.strokeStyle = rgbCss(theme.glow, 0.18 + 0.25 * pulse);
    ctx.lineWidth = 6;
    ctx.stroke();
    ctx.strokeStyle = caps[Math.floor(n * 0.15)];
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.globalCompositeOperation = 'source-over';
  }
}
