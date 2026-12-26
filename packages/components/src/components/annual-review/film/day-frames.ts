import { storyMinute, type SinceYouCameStory } from '@/lib/annual-review';

export type DayFrameKind =
  | 'nextDay'
  | 'sitDown'
  | 'helpers'
  | 'quiet'
  | 'busiest'
  | 'afterMidnight'
  | 'asleep'
  | 'closing';

/** Where the jellyfish waits in the window painting, in fractions of it. */
export type JellyfishSpot = {
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly turn: number;
  /** Small ones come along when helpers did. */
  readonly young?: true;
};

export type DayFrame = {
  readonly kind: DayFrameKind;
  /** Hour of the sky, running past 24 into the small hours. */
  readonly hour: number;
  readonly spot: JellyfishSpot;
};

const SPOTS: Record<DayFrameKind, JellyfishSpot> = {
  nextDay: { x: 0.505, y: 0.36, size: 0.062, turn: -0.25 },
  sitDown: { x: 0.545, y: 0.31, size: 0.08, turn: 0.25 },
  helpers: { x: 0.48, y: 0.27, size: 0.088, turn: -0.08, young: true },
  quiet: { x: 0.6, y: 0.485, size: 0.022, turn: 0.3 },
  busiest: { x: 0.5, y: 0.255, size: 0.105, turn: 0.1 },
  afterMidnight: { x: 0.535, y: 0.27, size: 0.095, turn: -0.15 },
  asleep: { x: 0.56, y: 0.4, size: 0.05, turn: 0.2 },
  closing: { x: 0.48, y: 0.36, size: 0.07, turn: 0.08 },
};

const frame = (kind: DayFrameKind, hour: number): DayFrame => ({ kind, hour, spot: SPOTS[kind] });

/** After midnight an hour of day continues the evening instead of starting over. */
const afterFive = (hour: number): number => (hour < 5 ? hour + 24 : hour);

/** One day at the window, made of the hours that say something about this person. */
export function buildDayFrames({ peak, routine }: SinceYouCameStory): DayFrame[] {
  const frames: DayFrame[] = [frame('sitDown', routine.sitDown / 60)];
  const busiest = afterFive(routine.busiestHour);
  if (Math.abs(busiest + 0.5 - routine.sitDown / 60) > 1)
    frames.push(frame('busiest', busiest + 0.2));
  if (routine.helpers) frames.push(frame('helpers', afterFive(routine.helpers.hour) + 0.1));
  if (routine.quietHour !== null) frames.push(frame('quiet', routine.quietHour + 0.9));
  frames.push(
    routine.afterMidnight
      ? frame('afterMidnight', storyMinute(routine.afterMidnight.latestAt) / 60)
      : frame('asleep', 26.5)
  );
  frames.sort((a, b) => a.hour - b.hour);
  frames.push(frame('closing', frames.at(-1)!.hour));
  if (peak.isToday) return frames;
  const next = peak.nextDayStart;
  return [frame('nextDay', next ? storyMinute(next) / 60 : 13.2), ...frames];
}
