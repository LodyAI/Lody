import type { TriageCard } from '@lody/shared/plugins/feedback-triage';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface TriageCardDate {
  /** Whether this is when the item was opened, or only when its card was added. */
  kind: 'opened' | 'added';
  iso: string;
  /** "3 hours ago", "yesterday", "2 weeks ago". */
  relative: string;
  /** The full date, for the tooltip. */
  absolute: string;
}

function parseSourceDate(raw: string | undefined): { time: number; dayOnly: boolean } | null {
  const value = raw?.trim();
  if (!value) return null;
  // A bare date is that calendar day here, not midnight in UTC.
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (day) {
    return {
      time: new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])).getTime(),
      dayOnly: true,
    };
  }
  const time = /^\d+$/.test(value)
    ? Number(value) * (value.length <= 10 ? 1000 : 1)
    : Date.parse(value);
  return Number.isFinite(new Date(time).getTime()) ? { time, dayOnly: false } : null;
}

function calendarDaysBetween(from: Date, to: Date): number {
  const start = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  return Math.round((start(to) - start(from)) / DAY);
}

function relativeTo(time: number, dayOnly: boolean, now: Date, locale: string): string {
  const words = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  const count = new Intl.RelativeTimeFormat(locale, { numeric: 'always' });
  const elapsed = Math.max(0, now.getTime() - time);
  if (!dayOnly && elapsed < DAY) {
    if (elapsed < 60_000) return words.format(0, 'second');
    if (elapsed < HOUR) return count.format(-Math.floor(elapsed / 60_000), 'minute');
    return count.format(-Math.floor(elapsed / HOUR), 'hour');
  }
  const days = Math.max(0, calendarDaysBetween(new Date(time), now));
  if (days < 7) return words.format(-days, 'day');
  if (days < 30) return count.format(-Math.floor(days / 7), 'week');
  if (days < 365) return count.format(-Math.floor(days / 30), 'month');
  return count.format(-Math.floor(days / 365), 'year');
}

/** When the item was opened; a card whose Agent left that out says when it was added. */
export function triageCardDate(card: TriageCard, now: Date, locale: string): TriageCardDate {
  const source = parseSourceDate(card.sourceCreatedAt);
  const { time, dayOnly } = source ?? { time: card.createdAt, dayOnly: false };
  const date = new Date(time);
  return {
    kind: source ? 'opened' : 'added',
    iso: date.toISOString(),
    relative: relativeTo(time, dayOnly, now, locale),
    absolute: new Intl.DateTimeFormat(locale, {
      dateStyle: 'long',
      ...(dayOnly ? {} : { timeStyle: 'short' }),
    }).format(date),
  };
}
