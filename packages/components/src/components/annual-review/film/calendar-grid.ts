import { parseDateKey } from '@/lib/annual-review';

export type CalendarGrid = {
  /** `few` numbers every day in rows of eight; `months` gives each month a row. */
  readonly layout: 'few' | 'months';
  /** Index of the first story day on the calendar. */
  readonly start: number;
  readonly months: ReadonlyArray<{
    readonly key: string;
    readonly date: Date;
    /** Story-day index per day of the month; `null` lies outside the story. */
    readonly cells: ReadonlyArray<number | null>;
  }>;
};

const FEW_DAYS = 40;
const MOST_MONTHS = 12;

/** The calendar holds at most the last twelve months; the painting holds every day. */
export function buildCalendarGrid(dayDates: readonly string[]): CalendarGrid {
  if (dayDates.length <= FEW_DAYS) return { layout: 'few', start: 0, months: [] };
  const keys = [...new Set(dayDates.map((date) => date.slice(0, 7)))].slice(-MOST_MONTHS);
  const indexOf = new Map(dayDates.map((date, index) => [date, index]));
  const months = keys.map((key) => {
    const first = parseDateKey(`${key}-01`);
    const length = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
    return {
      key,
      date: first,
      cells: Array.from(
        { length },
        (_, day) => indexOf.get(`${key}-${String(day + 1).padStart(2, '0')}`) ?? null
      ),
    };
  });
  const start = dayDates.findIndex((date) => date.startsWith(keys[0]!));
  return { layout: 'months', start, months };
}
