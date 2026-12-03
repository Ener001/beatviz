/** Mode 1: log-frequency spectrum bars with peak caps, plus a live oscilloscope waveform. */
import { frequencyHue, type FrameContext, type VisualMode } from '../renderer';

export class SpectrumMode implements VisualMode {
  readonly id = 'spectrum' as const;
  readonly label = 'Spectrum + Waveform';
  private colors: string[] = [];
  private capColors: string[] = [];

  draw(f: FrameContext): void {
    const { ctx, width, height, snap } = f;
    const bars = snap.spectrum;
    const n = bars.length;
    if (this.colors.length !== n) this.buildColors(n);

    const top = height * 0.08;
    const floor = height * 0.72;
    const span = floor - top;
    const gap = n > 64 ? 1 : 2;
    const bw = width / n;
    const pulse = snap.beatPulse;

    // Beat glow behind the bars.
    if (pulse > 0.01) {
      const g = ctx.createLinearGradient(0, floor, 0, top);
      g.addColorStop(0, `rgba(120, 90, 255, ${0.22 * pulse})`);
      g.addColorStop(1, 'rgba(120, 90, 255, 0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, top, width, span);
    }

    for (let i = 0; i < n; i++) {
      const v = bars[i];
      const h = Math.max(1, v * span);
      ctx.fillStyle = this.colors[i];
      ctx.fillRect(i * bw + gap * 0.5, floor - h, bw - gap, h);
      // Mirrored reflection.
      ctx.globalAlpha = 0.18;
      ctx.fillRect(i * bw + gap * 0.5, floor + 2, bw - gap, h * 0.25);
      ctx.globalAlpha = 1;
      const cap = snap.spectrumPeaks[i];
      ctx.fillStyle = this.capColors[i];
      ctx.fillRect(i * bw + gap * 0.5, floor - cap * span - 2, bw - gap, 2);
    }

    // Oscilloscope.
    const wf = snap.waveform;
    const midY = height * 0.88;
    const amp = height * 0.09;
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = `rgba(160, 230, 255, ${0.55 + 0.45 * pulse})`;
    ctx.beginPath();
    const step = wf.length / width;
    for (let x = 0; x < width; x++) {
      const s = wf[Math.floor(x * step)];
      const y = midY - Math.max(-1, Math.min(1, s)) * amp;
      if (x === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  private buildColors(n: number): void {
    this.colors = [];
    this.capColors = [];
    for (let i = 0; i < n; i++) {
      const hue = frequencyHue(i / (n - 1));
      this.colors.push(`hsl(${hue.toFixed(0)}, 85%, 58%)`);
      this.capColors.push(`hsl(${hue.toFixed(0)}, 100%, 85%)`);
    }
  }
}
