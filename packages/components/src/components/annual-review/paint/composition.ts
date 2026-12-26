import type { PigmentIndex } from '@/lib/annual-review';

/** Centre and zoom of what the canvas shows, in painting units. */
export type PaintCamera = readonly [x: number, y: number, zoom: number];

/** One puddle of paint. Positions and sizes are fractions of the short side. */
export type Wash = {
  readonly n: number;
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly load: number;
  readonly c1: string;
  readonly c2: string;
  readonly rot: number;
  readonly asp: number;
  readonly wet: number;
  readonly back: number;
  readonly mix: number;
  readonly seed: number;
  /** The most devoted day: the only coral on the paper. */
  readonly peak: boolean;
  /** First and last day this wash stands for. */
  readonly from: number;
  readonly to: number;
  readonly cam?: PaintCamera;
};

export type PaintedDay = { readonly sessions: number; readonly pigment: PigmentIndex } | null;

export type PaintingInput = {
  readonly days: readonly PaintedDay[];
  readonly peakIndex: number;
  readonly seed: number;
};

export type PaintingLook = { readonly portrait: boolean; readonly dark: boolean };

type Pair = readonly [string, string];
const LIGHT: readonly Pair[] = [
  ['#7d95de', '#8fb6e4'],
  ['#5cc0bb', '#7fcdbd'],
  ['#ada2e2', '#c3b1e4'],
  ['#eccb8c', '#f0d9ae'],
];
const DARK: readonly Pair[] = [
  ['#6084d6', '#86abd9'],
  ['#5dc0b2', '#93cfc0'],
  ['#9a90d4', '#b5a6d8'],
  ['#dcb878', '#e2cda0'],
];
/** The color a project has on the paper. */
export const pigmentColor = (pigment: PigmentIndex, dark: boolean): string =>
  (dark ? DARK : LIGHT)[pigment]![0];

const CORAL_LIGHT: Pair = ['#f3987d', '#f5b09a'];
const CORAL_DARK: Pair = ['#f0826e', '#f1a38f'];

/** A painting is always 16:9 or 9:19.5; other sizes crop it, so a page and a wallpaper match. */
export const LANDSCAPE = 16 / 9;
export const PORTRAIT = 19.5 / 9;

/** Pixels per painting unit on a canvas of this size. */
export const paintUnit = (width: number, height: number): number =>
  width >= height ? Math.max(height, width / LANDSCAPE) : Math.max(width, height / PORTRAIT);

/** Strokes for the first 60 days are daily; after that a stroke is a week. */
export const DAILY_STROKES = 60;

export const dice = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

type Stroke = { size: number; pigment: PigmentIndex | -1; peak: boolean; from: number; to: number };

function toStrokes({ days, peakIndex }: PaintingInput): Stroke[] {
  const strokes: Stroke[] = days.slice(0, DAILY_STROKES).map((day, index) => ({
    size: day?.sessions ?? 0,
    pigment: day?.pigment ?? -1,
    peak: index === peakIndex,
    from: index,
    to: index,
  }));
  for (let from = DAILY_STROKES; from < days.length; from += 7) {
    const to = Math.min(from + 6, days.length - 1);
    const totals = [0, 0, 0, 0];
    for (const day of days.slice(from, to + 1)) if (day) totals[day.pigment]! += day.sessions;
    const sum = totals.reduce((a, b) => a + b);
    strokes.push({
      size: sum / 3.2,
      pigment: sum ? (totals.indexOf(Math.max(...totals)) as PigmentIndex) : -1,
      peak: peakIndex >= from && peakIndex <= to,
      from,
      to,
    });
  }
  return strokes;
}

/**
 * Where every day lands. A wash depends only on its own index and its own day,
 * so tomorrow adds one and leaves the rest where they are. Early washes are
 * large and later ones fill the gaps.
 */
export function composePainting(input: PaintingInput, look: PaintingLook): Wash[] {
  const pigments = look.dark ? DARK : LIGHT;
  const coral = look.dark ? CORAL_DARK : CORAL_LIGHT;
  const aspect = look.portrait ? PORTRAIT : LANDSCAPE;
  const base = dice(input.seed * 7919 + 13);
  const phase = base() * 6.28;
  const flip = base() < 0.5 ? -1 : 1;
  const offset = base();
  const washes: Wash[] = [];

  toStrokes(input).forEach((stroke, n) => {
    if (stroke.pigment < 0) return;
    const roll = dice(input.seed * 7919 + n * 10477 + 101);
    const t = (offset + n * 0.61803399) % 1;
    let x = ((t - 0.5) * aspect * 1.04 + (roll() - 0.5) * 0.13) * flip;
    let y = Math.sin(t * 3.6 + phase) * 0.23 + (roll() - 0.5) * (0.3 + 0.24 * Math.min(1, n / 50));
    if (stroke.peak || n === 0) {
      x = Math.max(-aspect / 2 + 0.34, Math.min(aspect / 2 - 0.34, x));
      y = Math.max(-0.2, Math.min(0.2, y));
    }
    if (look.portrait) [x, y] = [y * 0.9, x];
    const shrink = 0.62 + 0.46 * Math.exp(-n / 26);
    const radius = Math.min(
      0.36,
      (0.135 + 0.085 * Math.sqrt(stroke.size)) * shrink * (stroke.peak ? 1.15 : 1)
    );
    const own = stroke.peak ? coral : pigments[stroke.pigment]!;
    /* Every roll is taken in a fixed order: moving one would repaint everyone's past. */
    const r = radius * (0.9 + roll() * 0.35);
    const load = 0.62 + 0.42 * roll() + (stroke.peak ? 0.18 : 0);
    const c1 = own[roll() < 0.6 ? 0 : 1];
    const c2 = roll() < 0.16 && !stroke.peak ? pigments[(stroke.pigment + 1) % 2]![1] : own[1];
    const rot = roll() * 6.28;
    const asp = 1 + roll() * 0.55;
    const wetRoll = stroke.peak ? 0.25 : roll();
    const back = stroke.peak ? 0.9 : roll();
    washes.push({
      n,
      x,
      y,
      r,
      load,
      c1,
      c2,
      rot,
      asp,
      wet: n === 0 && !stroke.peak ? 0.22 : wetRoll,
      back,
      mix: roll(),
      seed: roll(),
      peak: stroke.peak,
      from: stroke.from,
      to: stroke.to,
    });
  });

  /* Coral goes on last. The first day is laid twice: it opens the page, so it may not be buried. */
  const rest = washes.filter((wash) => !wash.peak);
  const peak = washes.filter((wash) => wash.peak);
  return rest[0]?.n === 0 ? [...rest, rest[0], ...peak] : washes;
}

/** Aims the camera so that `wash` lands on a canvas point with the given pixel radius. */
export function aimAt(
  wash: Wash,
  canvas: { readonly width: number; readonly height: number },
  point: { readonly x: number; readonly y: number; readonly radius: number }
): Wash {
  const unit = paintUnit(canvas.width, canvas.height);
  const zoom = wash.r / (point.radius / unit);
  return {
    ...wash,
    cam: [
      wash.x - ((point.x - canvas.width / 2) / unit) * zoom,
      wash.y - ((point.y - canvas.height / 2) / unit) * zoom,
      zoom,
    ],
  };
}
