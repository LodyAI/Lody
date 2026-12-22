import { instantToZonedLocalInput, zonedLocalInputToInstant } from '@lody/shared';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Positions run 0–1000 along the track. */
export const DELAY_SCALE_MAX = 1000;

export type DelayStop = {
  unit: 'minutes' | 'hours' | 'days';
  count: number;
  position: number;
};

const spread = (
  unit: DelayStop['unit'],
  from: number,
  to: number,
  start: number,
  end: number,
  step = 1
): DelayStop[] =>
  Array.from({ length: (to - from) / step + 1 }, (_, index) => ({
    unit,
    count: from + index * step,
    position: Math.round(start + ((end - start) * index * step) / (to - from)),
  }));

/**
 * Where "how long from now" sits on the slider: every ten minutes up to an
 * hour, every hour up to a day, then every day up to a week. The scale is compressed like a logarithm, but bent so
 * that no stop is closer than a few pixels to the next in a 400px dialog; a true
 * one leaves 3px between 23 hours and a day.
 */
export const DELAY_STOPS: readonly DelayStop[] = [
  ...spread('minutes', 10, 50, 0, 160, 10),
  ...spread('hours', 1, 5, 200, 382),
  ...spread('hours', 6, 23, 394, 590),
  ...spread('days', 1, 3, 600, 750),
  ...spread('days', 4, 7, 812, 1000),
];

export const DELAY_MARKS: readonly DelayStop[] = DELAY_STOPS.filter(
  ({ unit, count }) =>
    (unit === 'minutes' && count === 10) ||
    (unit === 'hours' && (count === 1 || count === 5)) ||
    (unit === 'days' && (count === 1 || count === 3 || count === 7))
);

/**
 * The instant a stop means. Minutes and hours elapse; days keep the wall time on the target
 * machine's clock, so "3 days later" stays 09:00 across a DST change.
 */
export function delayStopInstant(stop: DelayStop, now: number, timeZone: string): number {
  if (stop.unit === 'minutes') return now + stop.count * MINUTE;
  if (stop.unit === 'hours') return now + stop.count * HOUR;
  const [date, time] = instantToZonedLocalInput(now, timeZone).split('T') as [string, string];
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const target = new Date(Date.UTC(year, month - 1, day + stop.count)).toISOString().slice(0, 10);
  const instant = zonedLocalInputToInstant(`${target}T${time}`, timeZone);
  return instant === null
    ? now + stop.count * DAY
    : // The wall-clock form drops seconds; keep them so a day reads as a whole day.
      instant + (now % MINUTE);
}

/** The stop a time was picked from, or undefined for one typed between stops. */
export function delayStopAt(at: number, now: number, timeZone: string): DelayStop | undefined {
  return DELAY_STOPS.find(
    (stop) => Math.abs(delayStopInstant(stop, now, timeZone) - at) < MINUTE / 2
  );
}

/** Thumb position for any time; one past either end rests at that end. */
export function delayPosition(at: number, now: number, timeZone: string): number {
  const exact = delayStopAt(at, now, timeZone);
  if (exact) return exact.position;
  const instants = DELAY_STOPS.map((stop) => delayStopInstant(stop, now, timeZone));
  const upper = instants.findIndex((instant) => instant > at);
  if (upper === 0 || !Number.isFinite(at)) return 0;
  if (upper === -1) return DELAY_SCALE_MAX;
  const from = DELAY_STOPS[upper - 1]!.position;
  const to = DELAY_STOPS[upper]!.position;
  const ratio = (at - instants[upper - 1]!) / (instants[upper]! - instants[upper - 1]!);
  return Math.round(from + (to - from) * ratio);
}

export type DelayPart = { unit: 'days' | 'hours' | 'minutes'; count: number };

/** A delay as its two largest whole units, for a time no stop names. */
export function delayParts(ms: number): DelayPart[] {
  const minutes = Math.max(0, Math.round(ms / MINUTE));
  const parts: DelayPart[] = [
    { unit: 'days', count: Math.floor(minutes / 1440) },
    { unit: 'hours', count: Math.floor((minutes % 1440) / 60) },
    { unit: 'minutes', count: minutes % 60 },
  ];
  const first = parts.findIndex((part) => part.count > 0);
  if (first === -1) return [{ unit: 'minutes', count: 0 }];
  return parts.slice(first, first + 2).filter((part) => part.count > 0);
}
