import { parseDateKey } from '@/lib/annual-review';
import { formatCompactNumber } from '@/lib/format-compact-number';

/** Dates and hours as someone would say them, in the product language. */
export type StoryFormat = ReturnType<typeof createStoryFormat>;

/** Chinese set beside figures or Latin names reads with a space between them. */
const spaceChinese = (text: string) =>
  text
    .replace(/([\p{Script=Han}])(?=[A-Za-z0-9])/gu, '$1 ')
    .replace(/([A-Za-z0-9])(?=[\p{Script=Han}])/gu, '$1 ');

export function createStoryFormat(locale: string) {
  const chinese = locale.startsWith('zh');
  const set = (text: string) => (chinese ? spaceChinese(text) : text);
  const make = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, options);
  const day = make({ month: 'long', day: 'numeric' });
  const dayAndYear = make({ year: 'numeric', month: 'long', day: 'numeric' });
  const dayAndWeekday = make({ month: 'long', day: 'numeric', weekday: 'long' });
  const weekday = make({ weekday: 'long' });
  const month = make({ month: 'short' });
  const clock = make({ hour: 'numeric', minute: '2-digit' });
  const spokenHour = make({ hour: 'numeric', hour12: true, dayPeriod: 'short' });
  const spokenClock = make({
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    dayPeriod: 'short',
  });
  const dayAndClock = make({ month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const plainHour = make({ hour: 'numeric' });
  /* The long form spells the number out in Chinese. */
  const monthName = chinese ? 'short' : 'long';
  const wholeMonth = make({ month: monthName });
  const shortDayAndYear = make({ year: 'numeric', month: 'short', day: 'numeric' });
  const monthAndYear = make({ year: 'numeric', month: monthName });
  const sameYear = (at: number | Date, now: number) =>
    new Date(at).getFullYear() === new Date(now).getFullYear();
  const number = new Intl.NumberFormat(locale);
  const list = new Intl.ListFormat(locale, { type: 'conjunction' });
  const atMinute = (minute: number) => new Date(2024, 0, 1, 0, minute);

  return {
    number: (value: number) => number.format(value),
    compact: (value: number) => formatCompactNumber(value, locale),
    /** “7 万行”, not “7万 行”. */
    tidy: (text: string) => (chinese ? text.replace(/(\d)(\p{Script=Han}) /u, '$1 $2') : text),
    /** A name goes in front of Chinese words with a space only when it ends in Latin or a figure. */
    beside: (name: string) => (chinese && /[A-Za-z0-9]$/.test(name) ? `${name} ` : name),
    list: (names: readonly string[]) => set(list.format(names)),
    month: (date: Date) => set(month.format(date)),
    day: (at: number | Date) => set(day.format(at)),
    /** Names the year only when it is not the one they are in. */
    dayOfStay: (at: number, now: number) => set((sameYear(at, now) ? day : dayAndYear).format(at)),
    monthOfStay: (key: string, now: number) => {
      const date = parseDateKey(`${key}-01`);
      return set((sameYear(date, now) ? wholeMonth : monthAndYear).format(date));
    },
    sentences: (parts: readonly string[]) =>
      parts.filter(Boolean).join(/^(zh|ja)/.test(locale) ? '' : ' '),
    dayKey: (key: string) => set(day.format(parseDateKey(key))),
    dayKeyWithYear: (key: string) => set(dayAndYear.format(parseDateKey(key))),
    dayWithYear: (at: number | Date) => set(dayAndYear.format(at)),
    dayWithWeekday: (key: string) =>
      set(dayAndWeekday.format(parseDateKey(key)).replace(/日(?=星期)/, '日，|')),
    weekday: (key: string) => weekday.format(parseDateKey(key)),
    range: (from: string, to: string) =>
      from === to
        ? set(day.format(parseDateKey(from)))
        : set(day.formatRange(parseDateKey(from), parseDateKey(to))),
    /** For what is looked at in another year. */
    rangeWithYear: (from: string, to: string) => {
      const [first, last] = [parseDateKey(from), parseDateKey(to)];
      if (from === to) return set(shortDayAndYear.format(first));
      /* Left to itself, a range in Chinese or Japanese is all slashes. */
      return /^(zh|ja)/.test(locale)
        ? set(
            `${dayAndYear.format(first)} – ${(sameYear(first, last.getTime()) ? day : dayAndYear).format(last)}`
          )
        : shortDayAndYear.formatRange(first, last);
    },
    clock: (at: number) => clock.format(at),
    clockOfMinute: (minute: number) => clock.format(atMinute(minute)),
    /** Chinese says which part of the night it is; elsewhere the clock already does. */
    spokenClock: (at: number) => set((chinese ? spokenClock : clock).format(at)),
    dayAndClock: (at: number) =>
      chinese
        ? `${spaceChinese(day.format(at))} ${spaceChinese(spokenClock.format(at))}`
        : dayAndClock.format(at),
    spokenHour: (hour: number) =>
      chinese
        ? set(
            spokenHour
              .format(atMinute(hour * 60))
              .replace(/时$/, '点')
              .replace(/時$/, '點')
          )
        : plainHour.format(atMinute(hour * 60)),
  };
}
