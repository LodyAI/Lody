import type { StoryTokenDay, StoryTokens } from './types';

const DAY_MS = 24 * 60 * 60 * 1000;
/** A year and the days that fill up its first and last week. */
const MOST_WEEKS = 53;
/** A few very heavy days would make all the others look empty. */
const FULL_HEAT_PERCENTILE = 0.9;
const LEAST_HEAT = 0.14;

/** What the page needs from the workspace's usage, day by day. */
export type TokenTimeline = {
  readonly bucketSizeMs: number;
  readonly totals: { readonly unpricedModels?: readonly string[] };
  readonly buckets: ReadonlyArray<{
    readonly bucketStartMs: number;
    readonly byUser: ReadonlyArray<{
      readonly userId: string;
      readonly tokens: number;
      readonly costUSD: number;
    }>;
  }>;
};

/** Usage is counted in UTC days, so a day here can differ by some hours from a day of the story. */
const dayOf = (at: number) => Math.floor(at / DAY_MS);
const dateOf = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);
/** 1 January 1970 was a Thursday; weeks begin on Sunday. */
const weekOf = (day: number) => Math.floor((day + 4) / 7);

/** One person's tokens out of the workspace's. `null` when they have used none. */
export function buildStoryTokens(
  timeline: TokenTimeline,
  userId: string,
  now: number
): StoryTokens | null {
  if (timeline.bucketSizeMs !== DAY_MS) return null;
  const used = new Map<number, { tokens: number; costUSD: number }>();
  for (const bucket of timeline.buckets) {
    const mine = bucket.byUser.find((entry) => entry.userId === userId);
    if (mine && mine.tokens > 0) used.set(dayOf(bucket.bucketStartMs), mine);
  }
  if (used.size === 0) return null;

  const ranked = [...used].sort(([, a], [, b]) => a.tokens - b.tokens);
  const [busiestDay, busiest] = ranked.at(-1)!;
  const full = ranked[Math.ceil((ranked.length - 1) * FULL_HEAT_PERCENTILE)]![1].tokens;
  const today = dayOf(now);
  const firstDay = Math.min(...used.keys());
  const lastWeek = Math.max(weekOf(today), weekOf(Math.max(...used.keys())));
  const firstWeek = Math.max(weekOf(firstDay), lastWeek - MOST_WEEKS + 1);

  const dayAt = (day: number): StoryTokenDay | null => {
    const mine = used.get(day);
    if (!mine && (day < firstDay || day > today)) return null;
    const tokens = mine?.tokens ?? 0;
    return {
      date: dateOf(day),
      tokens,
      costUSD: mine?.costUSD ?? 0,
      heat: tokens === 0 ? 0 : LEAST_HEAT + (1 - LEAST_HEAT) * Math.min(1, tokens / full) ** 0.6,
    };
  };
  const sum = (key: 'tokens' | 'costUSD') =>
    ranked.reduce((total, [, usage]) => total + usage[key], 0);
  return {
    weeks: Array.from({ length: lastWeek - firstWeek + 1 }, (_, week) =>
      Array.from({ length: 7 }, (_day, weekday) => dayAt((firstWeek + week) * 7 - 4 + weekday))
    ),
    tokens: sum('tokens'),
    costUSD: sum('costUSD'),
    costIsPartial: Boolean(timeline.totals.unpricedModels?.length),
    activeDays: used.size,
    busiest: { date: dateOf(busiestDay), tokens: busiest.tokens },
  };
}
