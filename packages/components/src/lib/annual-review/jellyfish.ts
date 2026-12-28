import type { JellyfishId } from './types';

/** One habit: on how many days it showed, and how large a share it is of all there was. */
export type Habit = { readonly days: number; readonly share: number };

export type JellyfishTraits = {
  readonly nights: Habit;
  readonly dawns: Habit;
  /** Days that began something on a branch of its own. */
  readonly branches: Habit;
  /** Days on which one session called in several helpers. */
  readonly crews: Habit;
  /** Days with one very large change. */
  readonly depths: Habit;
  /** `share` is of sessions: one daily schedule would fill every day. */
  readonly schedules: Habit;
  /** Agents and models someone kept going back to, not the ones tried once. */
  readonly steadyAgents: number;
  readonly steadyModels: number;
  readonly topAgentShare: number;
};

/** Once or twice is not a habit. */
const HABIT_DAYS = 3;
/** Schedules add up while nobody is there, so they never count for more than a strong habit. */
const STRONG = 2;

/** 0 below `from`, 1 at `from` and 2 at `strong`, so habits of different kinds can be compared. */
const rank = (share: number, from: number, strong: number): number =>
  share >= from ? 1 + (share - from) / (strong - from) : 0;

const habit = ({ days, share }: Habit, from: number, strong: number): number =>
  days >= HABIT_DAYS ? rank(share, from, strong) : 0;

/**
 * Picks the jellyfish that kept someone company: the habit that stands out the most.
 * The lighthouse keeper is for whoever has none, and is never won by staying long.
 *
 * Nights, dawns, branches and ribbons were set by replaying real starts. Nothing was
 * recorded to set the other three by, so those are estimates.
 */
export function chooseJellyfish(t: JellyfishTraits): JellyfishId {
  const weaves = t.steadyAgents >= 3 || (t.steadyAgents >= 2 && t.steadyModels >= 4);
  const ranks: ReadonlyArray<readonly [JellyfishId, number]> = [
    ['night-architect', habit(t.nights, 0.25, 0.65)],
    ['dawn-walker', habit(t.dawns, 0.2, 0.35)],
    ['branch-gardener', habit(t.branches, 0.2, 0.5)],
    ['ribbon-weaver', weaves ? rank(1 - t.topAgentShare, 0.25, 0.55) : 0],
    ['conductor', habit(t.crews, 0.1, 0.3)],
    ['deep-craftsman', habit(t.depths, 0.2, 0.5)],
    ['fleet-pilot', Math.min(STRONG, habit(t.schedules, 0.15, 0.45))],
  ];
  let best: readonly [JellyfishId, number] = ['lighthouse-keeper', 0];
  for (const candidate of ranks) if (candidate[1] > best[1]) best = candidate;
  return best[0];
}
