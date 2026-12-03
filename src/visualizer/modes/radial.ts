/**
 * Mode 2: radial harmonic energy ring. Mel bins mirrored around a circle; the core breathes
 * with bass sustain and kicks with bass transients; the ring rotates in time with the beat.
 */
import { frequencyHue, type FrameContext, type VisualMode } from '../renderer';

export class RadialMode implements VisualMode {
  readonly id = 'radial' as const;
  readonly label = 'Radial Energy Ring';
  private rotation = 0;
  private colors: string[] = [];

  draw(f: FrameContext): void {
    const { ctx, width, height, snap, dt } = f;
    const mel = snap.mel;
    const n = mel.length;
    if (this.colors.length !== n) {
      this.colors = Array.from({ length: n }, (_, i) => `hsl(${frequencyHue(i / (n - 1)).toFixed(0)}, 90%, 62%)`);
    }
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
    glow.addColorStop(0, `rgba(150, 110, 255, ${0.15 + 0.6 * pulse})`);
    glow.addColorStop(1, 'rgba(150, 110, 255, 0)');
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(cx, cy, base * 1.6, 0, Math.PI * 2);
    ctx.fill();

    // Spokes: each mel bin drawn twice (mirror) so the ring is symmetric.
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(2, (Math.PI * 2 * base) / (n * 2) - 1.5);
    for (let i = 0; i < n; i++) {
      const v = mel[i];
      const len = 2 + v * v * reach;
      ctx.strokeStyle = this.colors[i];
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
      const hue = frequencyHue(b / (bands.length - 1));
      const t = snap.bandTransients[b];
      ctx.strokeStyle = `hsla(${hue.toFixed(0)}, 90%, ${55 + 30 * t}%, ${0.35 + 0.65 * bands[b]})`;
      ctx.lineWidth = 2 + bands[b] * size * 0.03;
      ctx.beginPath();
      ctx.arc(cx, cy, outer, -this.rotation * 0.5 + b * seg + 0.06, -this.rotation * 0.5 + (b + 1) * seg - 0.06);
      ctx.stroke();
    }
  }
}
