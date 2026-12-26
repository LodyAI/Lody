import { parseDateKey } from '@/lib/annual-review';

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
  const number = new Intl.NumberFormat(locale);
  const list = new Intl.ListFormat(locale, { type: 'conjunction' });
  const atMinute = (minute: number) => new Date(2024, 0, 1, 0, minute);

  return {
    number: (value: number) => number.format(value),
    list: (names: readonly string[]) => set(list.format(names)),
    month: (date: Date) => set(month.format(date)),
    day: (at: number | Date) => set(day.format(at)),
    dayKey: (key: string) => set(day.format(parseDateKey(key))),
    dayKeyWithYear: (key: string) => set(dayAndYear.format(parseDateKey(key))),
    dayWithYear: (at: number | Date) => set(dayAndYear.format(at)),
    dayWithWeekday: (key: string) =>
      set(dayAndWeekday.format(parseDateKey(key)).replace(/日(?=星期)/, '日，')),
    weekday: (key: string) => weekday.format(parseDateKey(key)),
    range: (from: string, to: string) =>
      from === to
        ? set(day.format(parseDateKey(from)))
        : set(day.formatRange(parseDateKey(from), parseDateKey(to))),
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
