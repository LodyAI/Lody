import { type Lang, weekdaySingle } from './i18n';
import type { DayTally, Report } from './report';
import { edges, type Style } from './terminal';

const DAY = 86_400_000;
const measures = {
  zh: { prompts: '句数', tools: '工具', tokens: 'Token', cost: '估价' },
  en: { prompts: 'Prompts', tools: 'Tools', tokens: 'Tokens', cost: 'Est. cost' },
} as const;
export interface Selection {
  date: string;
  metric: keyof DayTally;
}

export function move(selection: Selection, key: string): Selection {
  if (key === 'tab') {
    const keys = Object.keys(measures.zh) as (keyof DayTally)[];
    return { ...selection, metric: keys[(keys.indexOf(selection.metric) + 1) % keys.length]! };
  }
  const offsets: Record<string, number> = { up: -1, down: 1, left: -7, right: 7 };
  const date = new Date(selection.date);
  const year = date.getUTCFullYear();
  if (key === '[' || key === ']') {
    const month = date.getUTCMonth() + (key === '[' ? -1 : 1);
    const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    date.setUTCMonth(month, Math.min(lastDay, date.getUTCDate()));
  } else date.setUTCDate(date.getUTCDate() + (offsets[key] ?? 0));
  const clamped = Math.max(
    Date.UTC(year, 0),
    Math.min(Date.UTC(year + 1, 0) - DAY, date.getTime())
  );
  return { ...selection, date: new Date(clamped).toISOString().slice(0, 10) };
}

function shade(level: number, style: Style): string {
  if (!style.enabled) return ['⋅', '░', '▒', '▓', '█'][level]!;
  const colors = ['75;71;70', '136;69;55', '213;78;55', '252;144;72', '255;218;132'];
  return `\x1b[38;2;${colors[level]}m▪\x1b[0m`;
}

/** Monday first. Work in calendar days, independent of the machine's time zone and DST. */
export function calendar(
  report: Report,
  width: number,
  style: Style,
  selection?: Selection,
  lang: Lang = 'zh'
): string[] {
  const { year, days } = report;
  const metric = selection?.metric ?? 'prompts';
  const start = Date.UTC(year, 0);
  const offset = (new Date(start).getUTCDay() + 6) % 7;
  const length = (Date.UTC(year + 1, 0) - start) / DAY;
  const weeks = Math.ceil((offset + length) / 7);
  const stride = width >= 4 + weeks * 2 ? 2 : 1;
  const visible = Math.min(weeks, Math.floor((width - 4) / stride));
  const selected = selection
    ? Math.floor(((Date.parse(selection.date) - start) / DAY + offset) / 7)
    : 0;
  const first = Math.max(0, Math.min(weeks - visible, selected - Math.floor(visible / 2)));
  const peak = Math.max(Number.EPSILON, ...Object.values(days).map((day) => day[metric]));
  const legend = [0, 1, 2, 3, 4].map((level) => shade(level, style)).join(' ');
  const heading = lang === 'en' ? 'Activity' : '年度灯墙';
  const [less, more] = lang === 'en' ? ['Less ', ' More'] : ['少 ', ' 多'];
  const title = style.amber(heading) + style.stone(`  /  ${measures[lang][metric]}`);
  const rows = [
    edges(title, width >= 36 ? style.muted(less) + legend + style.muted(more) : '', width),
  ];
  // Insert gutters at month boundaries when an extra eleven columns fit.
  const gutters = visible === weeks && width >= 4 + weeks * stride + 11;
  const breaks = new Set<number>();
  const labels = Array<string>(visible * stride + (gutters ? 11 : 0)).fill(' ');
  for (let month = 0; month < 12; month++) {
    const week = Math.floor(((Date.UTC(year, month) - start) / DAY + offset) / 7);
    if (gutters && month > 0) breaks.add(week);
    const x = (week - first) * stride + breaks.size;
    if (x >= 0 && x + 2 <= labels.length)
      labels.splice(x, 2, ...String(month + 1).padStart(2, '0'));
  }
  rows.push(style.muted('    ' + labels.join('')));
  const pad = lang === 'en' ? '   ' : '  ';
  for (const [weekday, name] of weekdaySingle(lang).entries()) {
    let line = style.muted(name + pad);
    for (let week = first; week < first + visible; week++) {
      if (breaks.has(week)) line += ' ';
      const day = week * 7 + weekday - offset;
      const date = new Date(start + day * DAY).toISOString().slice(0, 10);
      const ratio = (days[date]?.[metric] ?? 0) / peak;
      line +=
        day < 0 || day >= length
          ? ' '
          : date === selection?.date
            ? style.sealBg('◆')
            : shade(Math.ceil(Math.sqrt(ratio) * 4), style);
      if (stride === 2) line += ' ';
    }
    rows.push(line);
  }
  return rows;
}
