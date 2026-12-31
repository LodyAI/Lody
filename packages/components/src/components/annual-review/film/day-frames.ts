import type { SinceYouCameStory } from '@/lib/annual-review';

export type DayFrameKind =
  | 'projects'
  | 'main'
  | 'shift'
  | 'pause'
  | 'streak'
  | 'pair'
  | 'partner'
  | 'night'
  | 'helpers'
  | 'rhythm';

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

type Hour = { readonly hour: number; readonly spot: JellyfishSpot };

const DAWN: Hour = { hour: 6.4, spot: { x: 0.505, y: 0.37, size: 0.06, turn: -0.25 } };
const MORNING: Hour = { hour: 9, spot: { x: 0.545, y: 0.31, size: 0.08, turn: 0.25 } };
const NOON: Hour = { hour: 13, spot: { x: 0.49, y: 0.27, size: 0.094, turn: -0.12 } };
const AFTERNOON: Hour = { hour: 17.4, spot: { x: 0.575, y: 0.36, size: 0.07, turn: 0.3 } };
const DUSK: Hour = { hour: 19.7, spot: { x: 0.5, y: 0.3, size: 0.088, turn: -0.2 } };
const NIGHT: Hour = { hour: 21.6, spot: { x: 0.53, y: 0.27, size: 0.1, turn: 0.12 } };
const SMALL_HOURS: Hour = { hour: 26.4, spot: { x: 0.49, y: 0.36, size: 0.072, turn: 0.08 } };

/**
 * The window from dawn to the small hours. Every light it goes through has one
 * thing to say about all the days together, and is passed over when it has none.
 */
export function buildDayFrames({ projects, routine }: SinceYouCameStory): DayFrame[] {
  const looks: [Hour, DayFrameKind | false | null | undefined][] = [
    [DAWN, projects && projects.all.length > 2 && 'projects'],
    [MORNING, projects && 'main'],
    [
      NOON,
      projects?.shift
        ? 'shift'
        : projects?.pause
          ? 'pause'
          : projects?.streak && projects.pair && 'pair',
    ],
    [AFTERNOON, projects?.streak ? 'streak' : projects?.pair && 'pair'],
    [DUSK, projects?.partner && 'partner'],
    [NIGHT, projects?.night ? 'night' : routine.helpers && 'helpers'],
    [SMALL_HOURS, 'rhythm'],
  ];
  return looks.flatMap(([{ hour, spot }, kind]) => {
    if (!kind) return [];
    return [{ kind, hour, spot: kind === 'helpers' ? { ...spot, young: true as const } : spot }];
  });
}
