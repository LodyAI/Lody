/** Stage heights scrolled per unit of film. */
export const SCROLL_PER_UNIT = 0.8;
export const FILM_END = 12.3;
/** The window scene: when its frames start, and how long they share. */
export const WINDOW_START = 4.42;
export const WINDOW_LENGTH = 2.2;
/** Units of scrolling one frame of the window takes, however many there are. */
const FRAME_SCROLL = 0.34;

export const clamp = (x: number, low = 0, high = 1): number => Math.max(low, Math.min(high, x));
export const mix = (a: number, b: number, t: number): number => a + (b - a) * t;
/** Eased progress of `u` between `from` and `to`. */
export const ease = (u: number, from: number, to: number): number => {
  const x = clamp((u - from) / (to - from));
  return x * x * (3 - 2 * x);
};
export const mixLog = (a: number, b: number, t: number): number =>
  Math.exp(mix(Math.log(a), Math.log(b), t));

/** Maps scrolling to film: the window scene is only as long as what there is to say there. */
export function createReel(frames: number): {
  readonly length: number;
  readonly at: (scrolled: number) => number;
} {
  const windowScroll = clamp(frames * FRAME_SCROLL, 0.6, WINDOW_LENGTH);
  const saved = WINDOW_LENGTH - windowScroll;
  return {
    length: FILM_END - saved,
    at: (scrolled) => {
      const within = scrolled - WINDOW_START;
      if (within <= 0) return scrolled;
      if (within >= windowScroll) return Math.min(FILM_END, scrolled + saved);
      return WINDOW_START + (within / windowScroll) * WINDOW_LENGTH;
    },
  };
}

type Key<N extends number[]> = readonly [at: number, ...values: N];

/** Eases through keyframes, holding the first and the last. */
export function keyframes<N extends number[]>(u: number, keys: readonly Key<N>[]): N {
  const values = (key: Key<N>) => key.slice(1) as N;
  if (u <= keys[0]![0]) return values(keys[0]!);
  for (let i = 1; i < keys.length; i += 1) {
    const [from, to] = [keys[i - 1]!, keys[i]!];
    if (u > to[0]) continue;
    const t = ease(u, from[0], to[0]);
    const before = values(from);
    return values(to).map((value, j) => mix(before[j]!, value, t)) as N;
  }
  return values(keys.at(-1)!);
}

/** With reduced motion the film is a set of stills: each scroll position maps to a settled one. */
const STILLS: readonly (readonly [from: number, still: number])[] = [
  [0, 0],
  [0.6, 1.5],
  [2.2, 2.3],
  [4.08, 6.6],
  [6.9, 7.85],
  [8.3, 9.2],
  [9.7, 10.7],
  [11.4, FILM_END],
];

export function stillAt(u: number): number {
  if (u >= 2.3 && u < 4.08) return u;
  return STILLS.findLast(([from]) => u >= from)?.[1] ?? 0;
}

/** A passage that plays by itself once reached, and keeps up with a fast scroll. */
export class Passage {
  private progress = 0;
  constructor(
    private readonly from: number,
    private readonly to: number,
    private readonly durationMs: number
  ) {}

  at(u: number, elapsedMs: number, still: boolean): number {
    if (u < this.from - 0.03) return (this.progress = 0);
    if (still) return (this.progress = 1);
    const scrolled = (u - this.from) / (this.to - this.from);
    this.progress = clamp(Math.max(this.progress + elapsedMs / this.durationMs, scrolled));
    return this.progress;
  }
}
