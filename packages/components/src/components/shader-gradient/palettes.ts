export type Oklab = readonly [lightness: number, a: number, b: number];

/** Colours run dark to light, so "darker" is always "nearer the start of the list". */
export type GradientPalette = readonly string[];

export const GRADIENT_PALETTES = {
  /** One hue: Lody blue. */
  mono: ['#050a1f', '#0c2160', '#1f50d6', '#6d9cff', '#dfe9ff'],
  /** Neighbours: blue into teal, the brand's own pair. */
  analogous: ['#04101f', '#0a2c66', '#1566e0', '#17b3c8', '#b4f5e4'],
  /** Opposites, crossing on a pale stop: mixed directly they meet in grey. */
  complementary: ['#071133', '#1c47c4', '#8db2f6', '#f6efe8', '#ff9a6a'],
  /** A blue field with one coral moment. The pale stop keeps blue and coral from meeting in grey. */
  accent: ['#070c18', '#13285a', '#2f62d0', '#adc6ff', '#ff8562', '#ffe2d3'],
} as const satisfies Record<string, GradientPalette>;

export type GradientPaletteName = keyof typeof GRADIENT_PALETTES;

/** The shader's list length. Shorter palettes are resampled to it. */
export const GRADIENT_STOPS = 6;

const toLinear = (value: number) =>
  value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;

export function hexToOklab(hex: string): Oklab {
  const value = Number.parseInt(hex.slice(1), 16);
  const r = toLinear(((value >> 16) & 255) / 255);
  const g = toLinear(((value >> 8) & 255) / 255);
  const b = toLinear((value & 255) / 255);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

const mix = (from: Oklab, to: Oklab, amount: number): Oklab => [
  from[0] + (to[0] - from[0]) * amount,
  from[1] + (to[1] - from[1]) * amount,
  from[2] + (to[2] - from[2]) * amount,
];

export const resolvePalette = (palette: GradientPaletteName | GradientPalette): GradientPalette =>
  typeof palette === 'string' ? GRADIENT_PALETTES[palette] : palette;

/** The palette as evenly spaced OKLab stops, ready for the shader. */
export function paletteStops(palette: GradientPalette): Oklab[] {
  const colors = palette.map(hexToOklab);
  return Array.from({ length: GRADIENT_STOPS }, (_, index) => {
    const at = (index / (GRADIENT_STOPS - 1)) * (colors.length - 1);
    const from = Math.min(Math.floor(at), colors.length - 1);
    const to = Math.min(from + 1, colors.length - 1);
    return mix(colors[from]!, colors[to]!, at - from);
  });
}

export const mixStops = (from: readonly Oklab[], to: readonly Oklab[], amount: number): Oklab[] =>
  from.map((stop, index) => mix(stop, to[index]!, amount));
