const digits = [...'零一二三四五六七八九'];

/** 6146 → 六千一百四十六 */
export function hanNumber(value: number): string {
  if (value === 0) return '零';
  let text = '';
  let skipped = false;
  for (const [size, unit] of [
    [1e8, '亿'],
    [1e4, '万'],
    [1, ''],
  ] as const) {
    const group = Math.floor(value / size) % 1e4;
    if (group === 0) {
      skipped = text !== '';
      continue;
    }
    for (const [place, name] of [
      [1000, '千'],
      [100, '百'],
      [10, '十'],
      [1, ''],
    ] as const) {
      const digit = Math.floor(group / place) % 10;
      if (digit === 0) {
        skipped = text !== '';
        continue;
      }
      text += (skipped ? '零' : '') + digits[digit]! + name;
      skipped = false;
    }
    text += unit;
    skipped = false;
  }
  return text.replace(/^一十/, '十');
}

/** The sexagenary name most of the year goes by: 2026 → 丙午 */
export const yearName = (year: number) =>
  [...'甲乙丙丁戊己庚辛壬癸'][(year - 4) % 10]! + [...'子丑寅卯辰巳午未申酉戌亥'][(year - 4) % 12]!;

/** The twelve double-hours of a day, from the one around midnight. */
export const branches = [...'子丑寅卯辰巳午未申酉戌亥'];
export const watchAt = (minute: number) => branches[Math.floor((minute / 60 + 1) / 2) % 12]!;
/** 24 hourly counts → 12 watches. 子 runs from 23:00 to 01:00. */
export const watches = (hours: number[]) =>
  branches.map((_, index) => hours[(index * 2 + 23) % 24]! + hours[index * 2]!);
