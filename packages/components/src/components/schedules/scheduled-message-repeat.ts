import type { ScheduleTrigger } from '@lody/shared';

const UNIT_MS = {
  minutes: 60_000,
  hours: 3_600_000,
  days: 86_400_000,
  weeks: 604_800_000,
} as const;

export const REPEAT_UNITS = ['minutes', 'hours', 'days', 'weeks'] as const;
export type RepeatUnit = (typeof REPEAT_UNITS)[number];

/** "Every N units", counted from the first send. */
export type ScheduledRepeat = { every: number; unit: RepeatUnit };

/** What a person chose; no `repeat` means a single send. */
export type ScheduledSendTime = { at: string; repeat?: ScheduledRepeat };

export const REPEAT_EVERY_MAX = 999;
export const DEFAULT_REPEAT: ScheduledRepeat = { every: 1, unit: 'days' };

export const repeatIntervalMs = (repeat: ScheduledRepeat): number =>
  repeat.every * UNIT_MS[repeat.unit];

/** Persisted drafts cross app versions, so an unknown shape is not a rule. */
export function parseScheduledRepeat(value: unknown): ScheduledRepeat | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { every, unit } = value as Partial<ScheduledRepeat>;
  return Number.isInteger(every) &&
    every! >= 1 &&
    every! <= REPEAT_EVERY_MAX &&
    REPEAT_UNITS.includes(unit as RepeatUnit)
    ? { every: every!, unit: unit as RepeatUnit }
    : undefined;
}

/** The first send anchors the interval, so the engine plans it exactly then. */
export function scheduledSendTrigger(at: string, repeat?: ScheduledRepeat): ScheduleTrigger {
  return repeat
    ? { kind: 'interval', everyMs: repeatIntervalMs(repeat), anchorAt: at }
    : { kind: 'once', at };
}
