import type { JellyfishId } from './types';

export type JellyfishTraits = {
  readonly sessions: number;
  readonly delegatedSessions: number;
  readonly scheduledSessions: number;
  readonly mostHelpers: number;
  readonly nightShare: number;
  readonly dawnShare: number;
  readonly worktreeRate: number;
  readonly companions: number;
  readonly models: number;
  readonly topCompanionShare: number;
  readonly linesPerSession: number;
  readonly activeDays: number;
  readonly longestStreak: number;
  readonly mergedPrs: number;
};

const ramp = (value: number, from: number, slope: number, cap: number): number =>
  Math.max(0, Math.min(cap, (value - from) * slope));

/**
 * Picks the jellyfish that kept someone company. Everyone qualifies as a
 * lighthouse keeper by turning up; the others need one habit that clearly
 * stands out.
 */
export function chooseJellyfish(t: JellyfishTraits): JellyfishId {
  const share = (count: number) => (t.sessions > 0 ? count / t.sessions : 0);
  const automated = share(t.scheduledSessions);
  const scores: ReadonlyArray<readonly [JellyfishId, number]> = [
    [
      'lighthouse-keeper',
      0.38 +
        Math.min(0.42, t.activeDays / 280) +
        Math.min(0.42, t.longestStreak / 40) +
        (t.mergedPrs >= 5 ? 0.2 : 0),
    ],
    [
      'conductor',
      t.mostHelpers >= 3
        ? 0.55 +
          ramp(t.mostHelpers, 2, 0.25, 0.65) +
          Math.min(0.65, share(t.delegatedSessions) * 1.9)
        : 0,
    ],
    ['night-architect', t.nightShare >= 0.3 ? 0.55 + ramp(t.nightShare, 0.28, 2.2, 0.85) : 0],
    ['dawn-walker', t.dawnShare >= 0.28 ? 0.55 + ramp(t.dawnShare, 0.26, 2.2, 0.85) : 0],
    ['branch-gardener', t.worktreeRate >= 0.38 ? 0.48 + ramp(t.worktreeRate, 0.35, 1.65, 0.82) : 0],
    ['fleet-pilot', automated >= 0.14 ? 0.55 + ramp(automated, 0.12, 3, 0.92) : 0],
    [
      'ribbon-weaver',
      t.companions >= 3 || (t.companions >= 2 && t.models >= 4)
        ? 0.46 +
          ramp(t.companions, 1, 0.13, 0.38) +
          ramp(t.models, 1, 0.11, 0.38) +
          Math.min(0.26, (1 - t.topCompanionShare) * 0.6)
        : 0,
    ],
    [
      'deep-craftsman',
      t.linesPerSession >= 200 ? 0.5 + ramp(t.linesPerSession, 180, 1 / 360, 0.84) : 0,
    ],
  ];
  let best = scores[0]!;
  for (const candidate of scores) if (candidate[1] > best[1]) best = candidate;
  return best[0];
}
