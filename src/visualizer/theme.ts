/**
 * Colour themes. A theme is a frequency gradient (low -> high), a background colour and a
 * beat glow colour. Palettes are built once per (theme, size) and cached as CSS strings,
 * so modes never format colours in the per-frame hot path.
 */

export type Rgb = readonly [number, number, number];
export type Hsl = readonly [number, number, number];

export interface Theme {
  id: string;
  name: string;
  /** Gradient stops along frequency (low -> high) as [hue, sat%, light%]. */
  stops: readonly Hsl[];
  background: Rgb;
  glow: Rgb;
}

export const THEMES: readonly Theme[] = [
  { id: 'neon', name: 'Neon', stops: [[195, 90, 55], [265, 85, 62], [325, 90, 60]], background: [7, 8, 13], glow: [150, 110, 255] },
  { id: 'sunset', name: 'Sunset', stops: [[28, 95, 56], [345, 85, 60], [275, 70, 58]], background: [14, 7, 13], glow: [255, 120, 100] },
  { id: 'aurora', name: 'Aurora', stops: [[145, 80, 50], [178, 85, 48], [215, 90, 62]], background: [4, 12, 15], glow: [80, 255, 190] },
  { id: 'fire', name: 'Fire', stops: [[0, 90, 48], [24, 96, 54], [50, 100, 62]], background: [13, 6, 4], glow: [255, 140, 40] },
  { id: 'ice', name: 'Ice', stops: [[205, 25, 78], [205, 70, 66], [225, 90, 62]], background: [6, 9, 15], glow: [170, 210, 255] },
];

/** Interpolate the theme gradient at pos (0..1), hue taking the shortest way round. */
export function themeHsl(theme: Theme, pos: number): Hsl {
  const stops = theme.stops;
  const x = Math.min(1, Math.max(0, pos)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x));
  const t = x - i;
  const [h0, s0, l0] = stops[i];
  const [h1, s1, l1] = stops[i + 1];
  let dh = h1 - h0;
  if (dh > 180) dh -= 360;
  if (dh < -180) dh += 360;
  return [(h0 + dh * t + 360) % 360, s0 + (s1 - s0) * t, l0 + (l1 - l0) * t];
}

export function hslCss([h, s, l]: Hsl, alpha = 1, lightBoost = 0, satScale = 1): string {
  const L = Math.min(97, l + lightBoost);
  return `hsla(${h.toFixed(0)}, ${(s * satScale).toFixed(0)}%, ${L.toFixed(0)}%, ${alpha})`;
}

export function rgbCss([r, g, b]: Rgb, alpha = 1): string {
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  s /= 100;
  l /= 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [Math.round(255 * f(0)), Math.round(255 * f(8)), Math.round(255 * f(4))];
}

const paletteCache = new Map<string, string[]>();

/** `n` CSS colours across the theme gradient (cached). */
export function palette(theme: Theme, n: number, alpha = 1, lightBoost = 0): string[] {
  const key = `${theme.id}|${n}|${alpha}|${lightBoost}`;
  let p = paletteCache.get(key);
  if (!p) {
    p = Array.from({ length: n }, (_, i) => hslCss(themeHsl(theme, n === 1 ? 0 : i / (n - 1)), alpha, lightBoost));
    paletteCache.set(key, p);
  }
  return p;
}

const colormapCache = new Map<string, Uint8ClampedArray>();

/**
 * 256-entry RGBA colormap for intensity images (spectrogram): background -> dim low colour
 * -> theme gradient -> near white, perceptually ordered by lightness.
 */
export function colormap(theme: Theme): Uint8ClampedArray {
  let lut = colormapCache.get(theme.id);
  if (lut) return lut;
  lut = new Uint8ClampedArray(256 * 4);
  const bg = theme.background;
  for (let i = 0; i < 256; i++) {
    const v = i / 255;
    let rgb: Rgb;
    if (v < 0.15) {
      const t = v / 0.15;
      const [h, s, l] = themeHsl(theme, 0);
      const c = hslToRgb(h, s, l * 0.35);
      rgb = [bg[0] + (c[0] - bg[0]) * t, bg[1] + (c[1] - bg[1]) * t, bg[2] + (c[2] - bg[2]) * t];
    } else if (v < 0.85) {
      const t = (v - 0.15) / 0.7;
      const [h, s, l] = themeHsl(theme, t);
      rgb = hslToRgb(h, s, l * (0.35 + 0.65 * Math.min(1, t * 1.6)));
    } else {
      const t = (v - 0.85) / 0.15;
      const [h, s, l] = themeHsl(theme, 1);
      const c = hslToRgb(h, s, l);
      rgb = [c[0] + (255 - c[0]) * t * 0.8, c[1] + (255 - c[1]) * t * 0.8, c[2] + (255 - c[2]) * t * 0.8];
    }
    lut[i * 4] = rgb[0];
    lut[i * 4 + 1] = rgb[1];
    lut[i * 4 + 2] = rgb[2];
    lut[i * 4 + 3] = 255;
  }
  colormapCache.set(theme.id, lut);
  return lut;
}
