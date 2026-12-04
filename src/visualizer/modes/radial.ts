/**
 * Mode 2: radial harmonic energy ring. Mel bins mirrored around a circle; the core breathes
 * with bass sustain and kicks with bass transients; the ring rotates in time with the beat.
 */
import { PITCH_NAMES } from '../../dsp_analyzer/chroma';
import { palette, rgbCss } from '../theme';
import type { FrameContext, VisualMode } from '../renderer';

export class RadialMode implements VisualMode {
  readonly id = 'radial' as const;
  readonly label = 'Radial Energy Ring';
  readonly trail = 0.35;
  private rotation = 0;

  draw(f: FrameContext): void {
    const { ctx, width, height, snap, dt, theme } = f;
    const mel = snap.mel;
    const n = mel.length;
    const colors = palette(theme, n, 0.9, 4);
    const bandColors = palette(theme, snap.bandLevels.length);
    const cx = width / 2;
    const cy = height / 2;
    const size = Math.min(width, height);
    const bassT = snap.bandTransients[1] ?? 0;
    const subS = snap.bandSustain[0] ?? 0;
    const pulse = snap.beatPulse;

    // Rotation: one revolution per 16 beats when locked, slow drift otherwise.
    const bpm = snap.beat.locked ? snap.beat.bpm : 30;
    this.rotation += dt * ((bpm / 60) * ((2 * Math.PI) / 16));

    const base = size * (0.16 + 0.04 * subS + 0.05 * bassT);
    const reach = size * 0.28;

    // Core glow.
    const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, base * 1.6);
    glow.addColorStop(0, rgbCss(theme.glow, 0.15 + 0.6 * pulse));
    glow.addColorStop(1, rgbCss(theme.glow, 0));
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(cx, cy, base * 1.6, 0, Math.PI * 2);
    ctx.fill();

    // Spokes: each mel bin drawn twice (mirror) so the ring is symmetric.
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(2, (Math.PI * 2 * base) / (n * 2) - 1.5);
    for (let i = 0; i < n; i++) {
      const v = mel[i];
      const len = 2 + v * v * reach;
      ctx.strokeStyle = colors[i];
      for (const dir of [1, -1]) {
        const a = this.rotation + dir * (((i + 0.5) / n) * Math.PI);
        const cos = Math.cos(a - Math.PI / 2);
        const sin = Math.sin(a - Math.PI / 2);
        ctx.beginPath();
        ctx.moveTo(cx + cos * base, cy + sin * base);
        ctx.lineTo(cx + cos * (base + len), cy + sin * (base + len));
        ctx.stroke();
      }
    }

    ctx.globalCompositeOperation = 'source-over';

    // Chroma ring inside the core: 12 pitch classes, labelled, brightness = energy.
    const chroma = snap.chroma;
    const cr = base * 0.62;
    ctx.font = `600 ${Math.max(9, Math.round(base * 0.085))}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let c = 0; c < 12; c++) {
      const a = (c / 12) * Math.PI * 2 - Math.PI / 2;
      const v = chroma[c];
      const isTonic = snap.key?.tonic === c;
      ctx.fillStyle = rgbCss(theme.glow, 0.12 + 0.75 * v * v);
      ctx.beginPath();
      ctx.arc(cx + Math.cos(a) * cr, cy + Math.sin(a) * cr, base * (0.05 + 0.06 * v), 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = isTonic ? '#fff' : `rgba(255,255,255,${0.35 + 0.5 * v})`;
      ctx.fillText(PITCH_NAMES[c], cx + Math.cos(a) * cr * 0.7, cy + Math.sin(a) * cr * 0.7);
    }
    if (snap.key) {
      ctx.font = `700 ${Math.max(11, Math.round(base * 0.13))}px system-ui, sans-serif`;
      ctx.fillStyle = '#fff';
      ctx.fillText(snap.key.camelot, cx, cy);
    }

    // Inner ring + beat phase marker.
    ctx.lineWidth = 2;
    ctx.strokeStyle = `rgba(220, 230, 255, ${0.25 + 0.6 * pulse})`;
    ctx.beginPath();
    ctx.arc(cx, cy, base * 0.92, 0, Math.PI * 2);
    ctx.stroke();
    if (snap.beat.locked) {
      const a = snap.beat.beatPhase * Math.PI * 2 - Math.PI / 2;
      ctx.fillStyle = '#fff';
      ctx.beginPath();
      ctx.arc(cx + Math.cos(a) * base * 0.92, cy + Math.sin(a) * base * 0.92, 4, 0, Math.PI * 2);
      ctx.fill();
    }

    // Outer band arcs: five segments, thickness = band level, brightness = transient.
    const outer = base + reach + size * 0.04;
    const bands = snap.bandLevels;
    const seg = (Math.PI * 2) / bands.length;
    for (let b = 0; b < bands.length; b++) {
      const t = snap.bandTransients[b];
      ctx.globalAlpha = 0.35 + 0.65 * Math.max(bands[b], t);
      ctx.strokeStyle = bandColors[b];
      ctx.lineWidth = 2 + bands[b] * size * 0.03;
      ctx.beginPath();
      ctx.arc(cx, cy, outer, -this.rotation * 0.5 + b * seg + 0.06, -this.rotation * 0.5 + (b + 1) * seg - 0.06);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }
}
