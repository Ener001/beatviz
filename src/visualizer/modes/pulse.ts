/**
 * Mode 3: beat / transient pulse with BPM HUD.
 *  - Left: beat orb (scales on beats), big BPM readout, confidence arc, beat-phase dot.
 *  - Right: per-band columns showing sustain (body) and transient (punch) separately.
 *  - Bottom: scrolling onset-detection function with adaptive threshold, onset ticks and
 *    beat markers - the analyzer's internals, live.
 */
import { FLAG_BEAT, FLAG_ONSET } from '../../pipeline/analysisPipeline';
import { PITCH_NAMES } from '../../dsp_analyzer/chroma';
import { palette, rgbCss } from '../theme';
import type { FrameContext, VisualMode } from '../renderer';

export class PulseMode implements VisualMode {
  readonly id = 'pulse' as const;
  readonly label = 'Beat Pulse + BPM HUD';
  private graphMax = 0.05;

  draw(f: FrameContext): void {
    const { ctx, width, height, snap, theme } = f;
    const bandDim = palette(theme, snap.bands.length, 0.85, -10);
    const bandBright = palette(theme, snap.bands.length, 0.95, 12);
    const bandFlash = palette(theme, snap.bands.length, 1, 25);
    const beat = snap.beat;
    // Leave room for the shortcut bar at the bottom and the HUD panel (≈350 px) at left.
    const bottomInset = width > 760 ? 44 : 8;
    const graphH = height * 0.24;
    const areaH = height - graphH - bottomInset - 14;

    // --- Beat orb + BPM ---------------------------------------------------------------
    const r = Math.min(width * 0.16, areaH * 0.32);
    const hudRight = width > 760 ? 360 : 0;
    const cx = Math.min(width * 0.42, Math.max(width * 0.3, hudRight + r + 16));
    const cy = areaH * 0.55;
    const orbR = r * (0.62 + 0.22 * snap.beatPulse + 0.08 * snap.onsetPulse);
    const g = ctx.createRadialGradient(cx, cy, orbR * 0.2, cx, cy, orbR);
    g.addColorStop(0, rgbCss(theme.glow, 0.35 + 0.65 * snap.beatPulse));
    g.addColorStop(1, rgbCss(theme.glow, 0.08 + 0.3 * snap.beatPulse));
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, orbR, 0, Math.PI * 2);
    ctx.fill();

    // Confidence arc.
    ctx.lineWidth = 6;
    ctx.lineCap = 'round';
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = beat.locked ? bandBright[2] : '#f2c27c';
    ctx.beginPath();
    ctx.arc(cx, cy, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.min(1, beat.confidence));
    ctx.stroke();

    // Beat phase dot.
    const a = beat.beatPhase * Math.PI * 2 - Math.PI / 2;
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.arc(cx + Math.cos(a) * r, cy + Math.sin(a) * r, 7, 0, Math.PI * 2);
    ctx.fill();

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#fff';
    ctx.font = `700 ${Math.round(r * 0.48)}px ui-monospace, "Cascadia Mono", Menlo, monospace`;
    ctx.fillText(beat.bpm > 0 ? beat.bpm.toFixed(1) : '--.-', cx, cy - r * 0.06);
    ctx.font = `500 ${Math.round(r * 0.13)}px system-ui, sans-serif`;
    ctx.fillStyle = 'rgba(255,255,255,0.7)';
    ctx.fillText(
      beat.locked ? `BPM · locked · beat ${beat.beatCount % 4 + 1}/4` : 'BPM · searching',
      cx,
      cy + r * 0.32,
    );
    if (snap.key) {
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.fillText(`${snap.key.name} · ${snap.key.camelot}`, cx, cy + r * 0.52);
    }

    // Chroma wheel around the orb: 12 pitch-class segments.
    const chroma = snap.chroma;
    const segR = r + 16;
    ctx.lineWidth = 7;
    ctx.lineCap = 'butt';
    ctx.font = '600 10px system-ui, sans-serif';
    for (let c = 0; c < 12; c++) {
      const a0 = (c / 12) * Math.PI * 2 - Math.PI / 2 - Math.PI / 12 + 0.04;
      const a1 = a0 + Math.PI / 6 - 0.08;
      const v = chroma[c];
      ctx.strokeStyle = rgbCss(theme.glow, 0.1 + 0.85 * v * v);
      ctx.beginPath();
      ctx.arc(cx, cy, segR, a0, a1);
      ctx.stroke();
      const am = (a0 + a1) / 2;
      ctx.fillStyle = snap.key?.tonic === c ? '#fff' : 'rgba(255,255,255,0.45)';
      ctx.fillText(PITCH_NAMES[c], cx + Math.cos(am) * (segR + 14), cy + Math.sin(am) * (segR + 14));
    }

    // --- Band columns ------------------------------------------------------------------
    const bands = snap.bands;
    const colX0 = Math.max(width * 0.56, cx + r + 24);
    const colW = (width - 16 - colX0) / bands.length;
    const colTop = areaH * 0.12;
    const colBottom = areaH * 0.92;
    const colH = colBottom - colTop;
    ctx.font = '600 12px system-ui, sans-serif';
    for (let b = 0; b < bands.length; b++) {
      const x = colX0 + b * colW + colW * 0.15;
      const w = colW * 0.7;
      ctx.fillStyle = 'rgba(255,255,255,0.05)';
      ctx.fillRect(x, colTop, w, colH);
      const sus = snap.bandSustain[b] * colH;
      ctx.fillStyle = bandDim[b];
      ctx.fillRect(x, colBottom - sus, w, sus);
      const lvl = snap.bandLevels[b] * colH;
      ctx.fillStyle = bandBright[b];
      ctx.fillRect(x, colBottom - lvl, w, 3);
      const tr = snap.bandTransients[b];
      if (tr > 0.02) {
        ctx.globalAlpha = tr;
        ctx.fillStyle = bandFlash[b];
        ctx.fillRect(x - 3, colBottom - lvl - tr * colH * 0.25, w + 6, tr * colH * 0.25);
        ctx.globalAlpha = 1;
      }
      ctx.fillStyle = 'rgba(255,255,255,0.75)';
      ctx.fillText(bands[b].label, x + w / 2, colBottom + 14);
    }

    // --- Onset detection function graph ------------------------------------------------
    const odf = snap.odfHistory;
    const thr = snap.thresholdHistory;
    const flags = snap.flagHistory;
    const len = odf.length;
    const gy = height - graphH - bottomInset;
    let max = 0;
    for (let i = 0; i < len; i++) max = Math.max(max, odf[i], thr[i]);
    this.graphMax = Math.max(0.02, max > this.graphMax ? max : this.graphMax * 0.995);
    const scale = (graphH - 10) / this.graphMax;
    const dx = width / len;

    ctx.fillStyle = 'rgba(255,255,255,0.03)';
    ctx.fillRect(0, gy, width, graphH);
    for (let k = 0; k < len; k++) {
      const i = (snap.odfHead + k) % len;
      const fl = flags[i];
      if (fl & FLAG_BEAT) {
        ctx.fillStyle = rgbCss(theme.glow, 0.55);
        ctx.fillRect(k * dx, gy, 2, graphH);
      } else if (fl & FLAG_ONSET) {
        ctx.fillStyle = 'rgba(255, 140, 210, 0.5)';
        ctx.fillRect(k * dx, gy + graphH * 0.6, 2, graphH * 0.4);
      }
    }
    const plot = (arr: Float32Array, color: string, width2: number) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = width2;
      ctx.beginPath();
      for (let k = 0; k < len; k++) {
        const i = (snap.odfHead + k) % len;
        const y = gy + graphH - Math.min(graphH, arr[i] * scale);
        if (k === 0) ctx.moveTo(0, y);
        else ctx.lineTo(k * dx, y);
      }
      ctx.stroke();
    };
    plot(odf, 'rgba(160, 220, 255, 0.95)', 1.5);
    plot(thr, 'rgba(255, 200, 120, 0.7)', 1);
    ctx.textAlign = 'left';
    ctx.font = '500 11px system-ui, sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.55)';
    ctx.fillText('onset function (spectral flux)  ·  threshold  ·  │ beat  ╷ onset', 8, gy + 12);
  }
}
