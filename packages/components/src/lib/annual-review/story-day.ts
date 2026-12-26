/** The day turns over at 5am: whoever is still up at 1am has not started tomorrow. */
export const DAY_START_HOUR = 5;

const pad = (value: number): string => String(value).padStart(2, '0');

/** Local midnight of the day a moment belongs to. */
export function storyDayStart(ms: number): Date {
  const at = new Date(ms);
  const day = new Date(at.getFullYear(), at.getMonth(), at.getDate());
  if (at.getHours() < DAY_START_HOUR) day.setDate(day.getDate() - 1);
  return day;
}

export function dateKey(day: Date): string {
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
}

export const storyDateKey = (ms: number): string => dateKey(storyDayStart(ms));

export function parseDateKey(key: string): Date {
  const [year, month, day] = key.split('-').map(Number);
  return new Date(year!, month! - 1, day!);
}

/** Minutes since midnight of the day it belongs to, so 1:24am is 1524. */
export function storyMinute(ms: number): number {
  const at = new Date(ms);
  const minute = at.getHours() * 60 + at.getMinutes();
  return minute < DAY_START_HOUR * 60 ? minute + 1440 : minute;
}

/** Every date from `from` to `to`, both included. Walks calendar days, so DST cannot skip one. */
export function dateKeysBetween(from: Date, to: Date): string[] {
  const keys: string[] = [];
  const cursor = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  while (cursor <= to) {
    keys.push(dateKey(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  return keys;
}
