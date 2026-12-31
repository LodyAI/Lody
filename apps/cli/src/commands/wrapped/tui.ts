import { calendar, type Selection } from './calendar';
import {
  colophonEn,
  cutLabel,
  cutReasonText,
  fmtClock,
  fmtDay,
  fmtHour,
  fmtInt,
  fmtMoney,
  fmtSpoken,
  LODY_BRAND,
  type Lang,
  legendInfo,
  personaReasonText,
  plural,
  toolLabel,
  VERSES,
} from './i18n';
import { renderBanner } from './landscape';
import {
  columns,
  createStyle,
  displayWidth,
  edges,
  padRight,
  truncate,
  type Style,
} from './terminal';
export { renderBanner } from './landscape';
export { createStyle, displayWidth, stripAnsi, type Style } from './terminal';
import type { Cut, Report } from './report';
import type { ScanProgress } from './scan';

const LODY_NAME = 'Lody';
export const LODY_URL = 'https://lody.ai/zh/';
const POWERED_BY = `Powered by ${LODY_NAME}`;
const SPARK = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'] as const;
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;
const VERSE_INTERVAL_MS = 3200;

const fmtElapsed = (ms: number): string =>
  ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
const shortModel = (id: string): string =>
  id
    .replace(
      /^claude-([a-z])([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/,
      (_: string, head: string, tail: string, major: string, minor?: string) =>
        `${head.toUpperCase()}${tail} ${major}${minor ? `.${minor}` : ''}`
    )
    .replace(/^gpt/, 'GPT')
    .replace(/^grok-/, 'Grok ');

/** Renders the seal stamp in traditional right-to-left, top-to-bottom order. */
export function renderSeal(text: string, cutId: Cut['id'], style: Style): string[] {
  const chars = [...text];
  let top = '      ';
  let bottom = '      ';
  if (chars.length >= 4) {
    top = ` ${chars[2]}${chars[0]} `;
    bottom = ` ${chars[3]}${chars[1]} `;
  } else if (chars.length === 3) {
    top = ` ${chars[2]}${chars[0]} `;
    bottom = `   ${chars[1]} `;
  } else if (chars.length === 2) {
    top = `  ${chars[0]}  `;
    bottom = `  ${chars[1]}  `;
  } else if (chars.length === 1) {
    top = `  ${chars[0]}  `;
    bottom = '      ';
  }
  const [upper, lower, side]: [string, string, string] =
    cutId === 'round'
      ? ['╭──────╮', '╰──────╯', '│']
      : cutId === 'xi'
        ? ['┏━━━━━━┓', '┗━━━━━━┛', '┃']
        : ['┌──────┐', '└──────┘', '│'];
  const red = (row: string) => style.cinnabar(style.bold(row));
  function face(row: string) {
    if (chars.length >= 3) {
      const left = row === top ? chars[2]! : (chars[3] ?? '  ');
      const right = row === top ? chars[0]! : chars[1]!;
      if (cutId === 'mixed') return red(' ' + left) + style.sealBg(right + ' ');
      if (cutId === 'qin') return style.sealBg(left + '│' + right + ' ');
    }
    return cutId === 'han' || cutId === 'qin' || cutId === 'mixed' ? style.sealBg(row) : red(row);
  }
  const border = style.cinnabar(side);
  return [
    style.cinnabar(upper),
    border + face(top) + border,
    border + face(bottom) + border,
    style.cinnabar(lower),
  ];
}

function monthlySparkline(report: Report, style: Style): string {
  const months = Array<number>(12).fill(0);
  for (const [date, day] of Object.entries(report.days)) {
    const month = Number(date.slice(5, 7)) - 1;
    if (month >= 0 && month < 12) months[month]! += day.prompts;
  }
  const peak = Math.max(0, ...months);
  return months
    .map((value) => {
      if (peak === 0 || value === 0) return style.muted('·');
      const ratio = value / peak;
      const glyph = SPARK[Math.min(SPARK.length - 1, Math.floor(ratio * SPARK.length))]!;
      return ratio >= 0.55 ? style.amber(glyph) : style.stone(glyph);
    })
    .join('');
}

function punchlineParts(report: Report, lang: Lang): string[] {
  const { typedChars, replyChars } = report.totals;
  const parts: string[] = [];
  if (typedChars > 0 && replyChars > 0) {
    const ratio = replyChars / typedChars;
    if (lang === 'en') {
      if (ratio >= 1.5)
        parts.push(`For every 1 char you typed, it replied with ${Math.round(ratio)}.`);
      else if (ratio <= 0.67)
        parts.push(`For every 1 char it replied, you typed ${Math.round(1 / ratio)}.`);
      else parts.push('You two talked about the same amount.');
    } else {
      if (ratio >= 1.5) parts.push(`你说 1 个字，它回 ${Math.round(ratio)} 个。`);
      else if (ratio <= 0.67) parts.push(`它回 1 个字，你说 ${Math.round(1 / ratio)} 个。`);
      else parts.push('你俩说得差不多多。');
    }
  }
  const marathon = report.longest[0];
  if (marathon && marathon.ms > 86_400_000) {
    const hours = (marathon.ms / 3_600_000).toFixed(1);
    parts.push(
      lang === 'en' ? `Longest session ran ${hours} hours.` : `最长一个会话干了 ${hours} 小时。`
    );
  }
  return parts;
}

function punchline(report: Report, lang: Lang): string | undefined {
  const parts = punchlineParts(report, lang);
  return parts.length > 0 ? parts.join('  ') : undefined;
}

function carveLabel(ratio: number, lang: Lang): string {
  if (lang === 'en') {
    if (ratio < 0.25) return 'Rough cut';
    if (ratio < 0.6) return 'Carving days';
    if (ratio < 0.9) return 'Refining seal';
    return 'Ready to stamp';
  }
  if (ratio < 0.25) return '落刀起稿';
  if (ratio < 0.6) return '逐日刻纹';
  if (ratio < 0.9) return '细修边款';
  return '蘸泥待印';
}

function lodyLink(label: string, style: Style, lang: Lang): string {
  const url = LODY_BRAND[lang].url;
  return style.enabled ? style.amber(`\x1b]8;;${url}\x07${label}\x1b]8;;\x07`) : label;
}

/** Reserve a row outside the scrolling content, even at 28 × 14. */
function lodyFooter(width: number, style: Style, lang: Lang): string {
  const brand = style.bold((width >= 34 ? '🪼 ' : '') + POWERED_BY);
  const key = style.enabled ? style.sealBg(' L ') : '[L]';
  const actionLabel =
    lang === 'en'
      ? width >= 38
        ? 'Open lody.ai ↗'
        : 'lody.ai'
      : width >= 38
        ? '打开 lody.ai ↗'
        : 'lody.ai';
  const action = key + ' ' + lodyLink(actionLabel, style, lang);
  const introduction = brand + style.stone('   ' + LODY_BRAND[lang].what);
  const left = displayWidth(introduction + action) + 2 <= width ? introduction : brand;
  return edges(left, action, width);
}

export interface SummaryMeta {
  color: boolean;
  lang?: Lang;
  columns?: number;
  linkLength: number;
  opened: boolean;
  elapsedMs?: number;
  cached?: number;
  read?: number;
  sourceLabel?: string;
}

function heading(
  report: Report,
  meta: SummaryMeta,
  width: number,
  style: Style,
  lang: Lang
): string {
  const en = lang === 'en';
  const brand = style.bold(
    en
      ? `🪼 ${LODY_NAME} / Suiyin  ${report.year} Wrapped`
      : `🪼 ${LODY_NAME} / 岁印  ${report.year} 年度报告`
  );
  const source =
    report.unreadable && !report.demo
      ? en
        ? `${report.unreadable} unreadable`
        : `${report.unreadable} 个文件未读全`
      : report.demo
        ? en
          ? 'demo data'
          : '示例数据'
        : (meta.sourceLabel ?? (en ? 'local sessions' : '本机会话'));
  const mark = width >= 66 ? style.stone('S U I Y I N    /    ') : '';
  return edges(
    width < 42 ? style.bold(en ? `Suiyin  ${report.year}` : `岁印  ${report.year}`) : brand,
    mark + style.amber(source),
    width
  );
}

function imprint(report: Report, width: number, style: Style, lang: Lang): string[] {
  const en = lang === 'en';
  const { totals, persona, streak, cut, colophon, spend } = report;
  const seal = renderSeal(persona.text, cut.id, style);
  const legend = en ? legendInfo(persona.text) : undefined;
  const title =
    style.amber(style.bold(persona.text)) +
    (legend ? style.stone(`  ${legend.pinyin}`) : '') +
    style.stone(`   /   ${cutLabel(cut, lang)}`);
  const why = legend
    ? `“${legend.meaning}” — ${personaReasonText(persona, lang)}`
    : personaReasonText(persona, lang);
  const days = en
    ? style.bold(`${plural(totals.activeDays, 'active day')}`) +
      (streak.days > 1 ? style.stone(`, best streak ${streak.days}d`) : '')
    : style.bold(`${totals.activeDays} 天亮着灯`) +
      (streak.days > 1 ? style.stone(`，最长连续 ${streak.days} 天`) : '');
  const sideNote = en
    ? `${colophon.text} (${colophonEn(report.year, totals.prompts, true)})`
    : `边款「${colophon.text}」`;
  const texts = [title, why, days, style.muted(sideNote)];
  const facts = en
    ? [
        ['Sessions', fmtInt(totals.sessions)],
        ['Prompts', fmtInt(totals.prompts)],
        ['Tool calls', fmtInt(totals.toolCalls)],
        ['Subagents', fmtInt(totals.subagents)],
        ['Active time', fmtInt(totals.activeHours) + ' h'],
        ['Projects', fmtInt(totals.projects)],
        ['Tokens', fmtSpoken(totals.tokens.total, lang)],
        ['Est. value', spend.cost ? fmtMoney(spend.cost) : '—'],
      ]
    : [
        ['会话', fmtInt(totals.sessions)],
        ['说话', fmtInt(totals.prompts) + ' 句'],
        ['工具调用', fmtInt(totals.toolCalls)],
        ['分身', fmtInt(totals.subagents)],
        ['活跃时长', fmtInt(totals.activeHours) + ' h'],
        ['项目', fmtInt(totals.projects)],
        ['Token', fmtSpoken(totals.tokens.total, lang)],
        ['按标价估算', spend.cost ? fmtMoney(spend.cost) : '—'],
      ];
  const wide = width >= 99;
  const slots = wide || width >= 54 ? 4 : 2;
  const slot = Math.floor((wide ? width - 47 : width) / slots);
  const stats: string[] = [];
  for (let i = 0; i < facts.length; i += slots) {
    const group = facts.slice(i, i + slots);
    for (const field of [0, 1]) {
      stats.push(
        group
          .map((pair) => {
            const text = padRight(truncate(pair[field]!, slot - 1), slot);
            return field ? style.bold(text) : style.muted(text);
          })
          .join('')
      );
    }
  }
  const left = wide ? width - slots * slot : width;
  if (wide) {
    return seal.map(
      (row, i) => row + '  ' + padRight(truncate(texts[i]!, left - 10), left - 10) + stats[i]
    );
  }
  // When stacked vertically there is no right-hand column to align against, so let seal lines render untruncated.
  return [...seal.map((row, i) => row + '  ' + texts[i]!), '', ...stats];
}

function rhythm(report: Report, width: number, style: Style, lang: Lang): string[] {
  const en = lang === 'en';
  const { hours, peakHour, latest, busiest } = report;
  const peak = Math.max(1, ...hours);
  const tick = (hour: number) => Math.floor((hour * width) / 24);
  const rows = [
    edges(
      style.amber(en ? 'Rhythm' : '作息'),
      style.stone(en ? 'prompts / hour' : '每小时句数'),
      width
    ),
    '',
  ];
  for (let row = 3; row >= 0; row--) {
    rows.push(
      hours
        .map((value, hour) => {
          const height = Math.ceil((value * 32) / peak) - row * 8;
          const block = height <= 0 ? ' ' : SPARK[Math.min(8, height) - 1]!;
          const gap = tick(hour + 1) - tick(hour);
          const bar = block.repeat(width < 48 ? gap : gap - 1);
          return (
            (hour === peakHour ? style.amber(bar) : style.cinnabar(bar)) + (width < 48 ? '' : ' ')
          );
        })
        .join('')
    );
  }
  rows.push(
    style.muted(
      ['00', '06', '12', '18'].map((h) => h.padEnd(tick(Number(h) + 6) - tick(Number(h)))).join('')
    )
  );
  if (report.totals.prompts)
    rows.push(
      edges(
        en ? `Peak ${fmtHour(peakHour, lang)}` : fmtHour(peakHour, lang) + '最忙',
        latest ? style.stone((en ? 'Latest ' : '最晚 ') + fmtClock(latest.minute)) : '',
        width
      )
    );
  if (busiest)
    rows.push(
      edges(
        style.stone(en ? 'Busiest day' : '最亮的一天'),
        en
          ? `${fmtDay(busiest.date, lang)}  ${plural(busiest.prompts, 'prompt')}`
          : `${fmtDay(busiest.date, lang)}  ${busiest.prompts} 句`,
        width
      )
    );
  return rows;
}

function activity(
  report: Report,
  width: number,
  style: Style,
  lang: Lang,
  selection?: Selection
): string[] {
  const en = lang === 'en';
  if (width >= 92) {
    const left = width >= 145 ? 112 : width >= 102 ? 69 : 60;
    const right = width - left - 5;
    return columns(
      [calendar(report, left, style, selection, lang), rhythm(report, right, style, lang)],
      [left, right],
      style.border('  │  ')
    );
  }
  const { busiest, latest, peakHour } = report;
  const rows =
    width >= 58 || selection
      ? calendar(report, width, style, selection, lang)
      : [style.amber(en ? 'By month' : '每月灯墙') + '  ' + monthlySparkline(report, style)];
  if (!selection && busiest) {
    const time = en
      ? `Peak ${fmtHour(peakHour, lang)}` + (latest ? '   Latest ' + fmtClock(latest.minute) : '')
      : fmtHour(peakHour, lang) + '最忙' + (latest ? '   最晚 ' + fmtClock(latest.minute) : '');
    const date = en
      ? `Busiest ${fmtDay(busiest.date, lang)}  ${plural(busiest.prompts, 'prompt')}`
      : `最亮 ${fmtDay(busiest.date, lang)}  ${busiest.prompts} 句`;
    if (width >= 58) rows.push(edges(time, date, width));
    else rows.push(date, time);
  }
  return rows;
}

function rankings(report: Report, width: number, style: Style, lang: Lang): string[] {
  const en = lang === 'en';
  const groups = [
    {
      kind: 'share' as const,
      title: en ? 'Agents' : '班底',
      unit: en ? 'sessions' : '会话',
      entries: report.agents.map((a) => ({ name: a.name, count: a.sessions })),
    },
    {
      kind: 'share' as const,
      title: en ? 'Models' : '笔锋',
      unit: en ? 'calls' : '调用',
      entries: report.models.map((m) => ({ name: shortModel(m.name), count: m.count })),
    },
    {
      kind: 'count' as const,
      title: en ? 'Phrases' : '嘴边',
      unit: en ? 'times' : '次数',
      entries: report.phrases.map((p) => ({
        name: en ? `"${p.text}"` : `「${p.text}」`,
        count: p.count,
      })),
    },
  ].filter((group) => group.entries.length);
  if (!groups.length) return [];
  const stacked = width < groups.length * 22;
  const cell = stacked ? width : Math.floor((width + 5) / groups.length) - 5;
  const lists = groups.map(({ kind, title, unit, entries }) => {
    const total = entries.reduce((sum, e) => sum + e.count, 0) || 1;
    const rows = [edges(style.amber(title), style.muted(unit), cell)];
    for (const { name, count } of entries.slice(0, 3)) {
      const share = count / total;
      const figure = fmtInt(count);
      const barSize = Math.min(20, cell - 22);
      const size = Math.round(barSize * share);
      const bar =
        barSize >= 5 && kind === 'share'
          ? style.cinnabar('━'.repeat(size)) + style.border('─'.repeat(barSize - size)) + '  '
          : '';
      const right =
        kind === 'count'
          ? style.bold(figure)
          : bar + style.stone(`${Math.round(share * 100)}%`.padStart(4));
      rows.push(edges(name, right, cell));
    }
    return rows;
  });
  if (stacked) return lists.flat();
  return columns(
    lists,
    lists.map(() => cell),
    style.border('  │  ')
  );
}

function box(rows: string[], width: number, rule: Style['border']): string[] {
  const line = '─'.repeat(width - 2);
  return [
    rule(`╭${line}╮`),
    ...rows.map(
      (text) => rule('│') + '  ' + padRight(truncate(text, width - 6), width - 6) + '  ' + rule('│')
    ),
    rule(`╰${line}╯`),
  ];
}

function layout(meta: SummaryMeta) {
  const screen = Math.max(1, meta.columns ?? 80);
  const margin = screen >= 44 ? '  ' : '';
  const width = screen - margin.length * 2;
  const style = createStyle(meta.color);
  const fit = (row: string) => margin + truncate(row, width);
  return { width, margin, style, fit };
}

/** The persistent report goes to stderr. stdout remains a plain, pipeable URL. */
export function renderSummary(report: Report, meta: SummaryMeta): string {
  const lang = meta.lang ?? 'zh';
  const en = lang === 'en';
  const { width, margin, style } = layout(meta);
  const framed = width >= 64;
  const inner = framed ? width - 6 : width;
  const lines = ['', heading(report, meta, width, style, lang), ''];
  if (width >= 42) lines.push(...renderBanner(report.year, style, undefined, width), '');
  lines.push(...imprint(report, width, style, lang), '');
  const body = activity(report, inner, style, lang);
  const ranks = rankings(report, inner, style, lang);
  if (ranks.length) body.push(style.border('─'.repeat(inner)), ...ranks);
  const parts = punchlineParts(report, lang);
  if (parts.length > 0) {
    const joined = parts.join('  ');
    if (framed && displayWidth(joined) > inner) body.push('', ...parts.map(style.stone));
    else body.push('', style.stone(joined));
  }
  lines.push(...(framed ? box(body, width, style.border) : body), '');

  const url = LODY_BRAND[lang].url;
  const what = LODY_BRAND[lang].what;
  const cta = lodyLink(
    style.enabled ? (en ? 'Visit lody.ai ↗' : '访问 lody.ai ↗') : url,
    style,
    lang
  );
  const brand = style.bold(`🪼 ${POWERED_BY}`);
  const intro = brand + style.stone('   ' + what);
  const promo =
    displayWidth(intro + cta) + 2 <= inner
      ? [edges(intro, cta, inner)]
      : displayWidth(brand + cta) + 2 <= inner
        ? [edges(brand, cta, inner), what]
        : [brand, cta];
  lines.push(...(framed ? box(promo, width, style.cinnabar) : promo));
  lines.push('');
  if (report.unreadable > 0)
    lines.push(
      style.amber(
        en
          ? `${fmtInt(report.unreadable)} files could not be read completely and will retry next run`
          : `有 ${fmtInt(report.unreadable)} 个文件没能完整读取，下次扫描会重试`
      )
    );
  const stats: string[] = [];
  if (meta.cached !== undefined && meta.read !== undefined) {
    const total = meta.cached + meta.read;
    stats.push(
      en
        ? meta.cached > 0
          ? `cached ${fmtInt(meta.cached)} / ${fmtInt(total)}`
          : `read ${plural(total, 'session')}`
        : meta.cached > 0
          ? `缓存 ${fmtInt(meta.cached)} / ${fmtInt(total)}`
          : `读了 ${fmtInt(total)} 个会话`
    );
  }
  if (meta.elapsedMs !== undefined) stats.push(fmtElapsed(meta.elapsedMs));
  stats.push(en ? `link ${fmtInt(meta.linkLength)} chars` : `链接 ${fmtInt(meta.linkLength)} 字符`);
  const action =
    style.green('✓ ') +
    (en
      ? meta.opened
        ? 'Sealed. Opening in browser'
        : 'Sealed. Copy the link to open in your browser'
      : meta.opened
        ? '印好了，正在打开浏览器'
        : '印好了，复制链接用浏览器打开');
  const info = style.muted(stats.join('   '));
  if (displayWidth(action + info) + 2 <= width) lines.push(edges(action, info, width));
  else lines.push(info, action);
  return lines.map((row) => margin + row).join('\n') + '\n';
}

/** Keep the selected day and keyboard hints on screen before adding optional sections. */
export function renderExplorer(
  report: Report,
  meta: SummaryMeta,
  height: number,
  selection: Selection
): string {
  const lang = meta.lang ?? 'zh';
  const en = lang === 'en';
  const { width, style, fit } = layout(meta);
  if (width < 28 || height < 14) return fit(en ? 'Widen terminal   q quit' : '请放大终端   q 退出');
  const frame = width >= 64 && height >= 17;
  const inner = frame ? width - 6 : width;
  const day = report.days[selection.date];
  const focus = style.sealBg(` ${selection.date} `);
  const facts = en
    ? {
        prompts: plural(day?.prompts ?? 0, 'prompt'),
        tools: plural(day?.tools ?? 0, 'tool call'),
        tokens: `${fmtSpoken(day?.tokens ?? 0, lang)} tokens`,
        cost: day?.cost ? '~' + fmtMoney(day.cost) : '—',
      }
    : {
        prompts: `${fmtInt(day?.prompts ?? 0)} 句`,
        tools: `${fmtInt(day?.tools ?? 0)} 次工具调用`,
        tokens: `${fmtSpoken(day?.tokens ?? 0, lang)} Token`,
        cost: day?.cost ? '约 ' + fmtMoney(day.cost) : '—',
      };
  const all = Object.values(facts).join('    ');
  const detail =
    inner >= 14 + displayWidth(all) ? all : truncate(facts[selection.metric], inner - 13);
  const body = activity(report, inner, style, lang, selection);
  body.push('', edges(focus, style.bold(detail), inner));
  const header = [heading(report, meta, width, style, lang)];
  const help = en
    ? width < 64
      ? '↑↓day ←→wk Tab i info q quit'
      : [
          ['↑↓', 'day'],
          ['←→', 'week'],
          ['[ ]', 'month'],
          ['Tab', 'metric'],
          ['i', 'details'],
          ['q', 'quit'],
        ]
          .map(([key, label]) => style.amber(key!) + ' ' + style.stone(label!))
          .join('   ')
    : width < 64
      ? '↑↓日 ←→周 Tab i详情 q退出'
      : [
          ['↑↓', '逐日'],
          ['←→', '逐周'],
          ['[ ]', '换月'],
          ['Tab', '切换指标'],
          ['i', '详情'],
          ['q', '退出'],
        ]
          .map(([key, label]) => style.amber(key!) + ' ' + style.stone(label!))
          .join('   ');
  const footer = [lodyFooter(width, style, lang), help];
  let space = height - body.length - header.length - footer.length - (frame ? 2 : 0);
  const identity = imprint(report, width, style, lang);
  const ranks = rankings(report, inner, style, lang);
  if (width >= 42 && space >= 8) {
    header.push('', ...renderBanner(report.year, style, undefined, width), '');
    space -= 8;
  }
  if (space >= identity.length + 1) {
    header.push(...identity, '');
    space -= identity.length + 1;
  } else if (space >= 2) {
    header.push(
      style.amber(report.persona.text) + '   ' + personaReasonText(report.persona, lang),
      ''
    );
    space -= 2;
  }
  if (ranks.length && space >= ranks.length + 1) {
    body.push(style.border('─'.repeat(inner)), ...ranks);
    space -= ranks.length + 1;
  }
  const note = punchline(report, lang);
  if (note && space >= 4) {
    body.push('', style.stone(note));
    space -= 2;
  }
  if (space > 0) {
    footer.unshift('');
    space--;
  }
  if (space > 0) {
    header.unshift('');
    space--;
  }
  const lines = [
    ...header,
    ...(frame ? box(body, width, style.border) : body),
    ...Array<string>(space).fill(''),
    ...footer,
  ];
  return lines.map(fit).join('\r\n');
}

/** A scrollable second view for tiles that did not fit beside the calendar. */
export function renderDetails(report: Report, meta: SummaryMeta, height: number, offset: number) {
  const lang = meta.lang ?? 'zh';
  const en = lang === 'en';
  const { width, style, fit } = layout(meta);
  if (width < 28 || height < 14)
    return { screen: fit(en ? 'Widen terminal   q quit' : '请放大终端   q 退出'), offset: 0 };
  const divider = style.border('─'.repeat(width));
  const lines = [
    ...imprint(report, width, style, lang),
    '',
    style.stone(cutReasonText(report.cut, lang)),
  ];
  if (en)
    lines.push(
      style.muted(
        `Side inscription: “${report.colophon.text}” — ${colophonEn(report.year, report.totals.prompts)}`
      )
    );
  const note = punchline(report, lang);
  if (note) lines.push(style.stone(note));
  const ranks = rankings(report, width, style, lang);
  if (ranks.length) lines.push(divider, ...ranks);
  const counts = (title: string, list: Report['tools'], size: number, translate = false) => [
    style.amber(title),
    ...list.map((item) =>
      edges(translate ? toolLabel(item.name, lang) : item.name, fmtInt(item.count), size)
    ),
  ];
  const groups = [
    ...(report.tools.length
      ? [{ title: en ? 'Tool calls' : '工具调用', list: report.tools, translate: true }]
      : []),
    ...(report.languages.length
      ? [{ title: en ? 'Languages' : '语言', list: report.languages, translate: false }]
      : []),
  ];
  if (width >= 88 && groups.length) {
    const size = Math.floor((width - 5 * groups.length) / (groups.length + 1));
    const parts = [
      rhythm(report, size, style, lang),
      ...groups.map((g) => counts(g.title, g.list, size, g.translate)),
    ];
    lines.push(
      divider,
      ...columns(
        parts,
        parts.map(() => size),
        style.border('  │  ')
      )
    );
  } else {
    lines.push(divider, ...rhythm(report, width, style, lang));
    for (const group of groups)
      lines.push(divider, ...counts(group.title, group.list, width, group.translate));
  }
  const room = height - 4;
  const limit = Math.max(0, lines.length - room);
  offset = Math.min(limit, Math.max(0, offset));
  const visible = lines.slice(offset, offset + room);
  const help = en
    ? limit
      ? '↑↓ scroll  i calendar  q quit'
      : 'i back   q quit'
    : limit
      ? '↑↓ 滚动  i 灯墙  q 退出'
      : 'i 返回灯墙   q 退出';
  const footer = edges(
    style.stone(help),
    limit && width >= 40 ? `${offset + 1}–${offset + room} / ${lines.length}` : '',
    width
  );
  const screen = [
    heading(report, meta, width, style, lang),
    '',
    ...visible,
    ...Array<string>(room - visible.length).fill(''),
    lodyFooter(width, style, lang),
    footer,
  ];
  return { screen: screen.map(fit).join('\r\n'), offset };
}

function paintBar(filled: number, total: number, enabled: boolean): string {
  const head = filled > 0 && filled < total ? 1 : 0;
  const rest = Math.max(0, total - filled - head);
  if (!enabled) return `${'━'.repeat(filled)}${head ? '◆' : ''}${'─'.repeat(rest)}`;
  let out = '';
  const denom = Math.max(1, filled - 1);
  for (let i = 0; i < filled; i++) {
    const t = i / denom;
    // Deep cinnabar tail warming into amber near the leading ember.
    const r = Math.round(192 + 46 * t);
    const g = Math.round(58 + 104 * t);
    const b = Math.round(42 + 48 * t);
    out += `\x1b[38;2;${r};${g};${b}m━`;
  }
  if (head) out += '\x1b[38;2;255;214;153m◆';
  if (rest > 0) out += `\x1b[38;2;72;68;64m${'─'.repeat(rest)}`;
  return `${out}\x1b[0m`;
}

/** Live full-width scanning progress view on stderr (gracefully silent for non-TTY). */
export class ProgressView {
  readonly #stream: NodeJS.WriteStream;
  readonly #style: Style;
  readonly #year: number;
  readonly #lang: Lang;
  readonly #started = Date.now();
  readonly #tty: boolean;
  #readStarted?: number;
  #lines = 0;
  #frame = 0;
  #lastDraw = 0;
  #closed = false;
  #onExit = () => this.finish();

  constructor(stream: NodeJS.WriteStream, year: number, color: boolean, lang: Lang = 'zh') {
    this.#stream = stream;
    this.#year = year;
    this.#lang = lang;
    this.#tty = Boolean(stream.isTTY);
    this.#style = createStyle(color && this.#tty);
    if (this.#tty) {
      this.#stream.write('\x1b[?25l');
      process.once('exit', this.#onExit);
    }
  }

  update(progress: ScanProgress): void {
    if (!this.#tty || this.#closed) return;
    const now = Date.now();
    if (progress.stage === 'read' && this.#readStarted === undefined) this.#readStarted = now;
    const force = progress.done === 0 || (progress.total > 0 && progress.done >= progress.total);
    if (!force && now - this.#lastDraw < 70) return;
    this.#lastDraw = now;
    const columns = this.#stream.columns ?? 80;
    const width = Math.max(1, columns - 4);
    const spin = this.#style.cinnabar(SPINNER[this.#frame++ % SPINNER.length]!);
    const brand =
      this.#style.bold(`岁印  ${this.#year}`) +
      (width >= 54 ? this.#style.stone(`   🪼 ${POWERED_BY}`) : '');
    const banner =
      width >= 42 && (this.#stream.rows ?? 24) >= 14
        ? [
            ...renderBanner(this.#year, this.#style, this.#frame * 3, width).map(
              (row) => '  ' + row
            ),
            '',
          ]
        : [];

    const rightMeta = (left: string): string => {
      const entry = VERSES[Math.floor((now - this.#started) / VERSE_INTERVAL_MS) % VERSES.length]!;
      const options =
        this.#lang === 'en' ? [`${entry.zh} — ${entry.en}`, entry.en, entry.zh] : [entry.zh];
      const chosen = options.find((text) => displayWidth(left) + displayWidth(text) + 3 <= width);
      return chosen ? this.#style.muted(chosen) : '';
    };

    if (progress.stage === 'scan') {
      const right = `${spin} ${this.#style.stone(this.#lang === 'en' ? 'Finding sessions…' : '翻箱倒柜找会话…')}`;
      const sweep = (this.#frame * 4) % width;
      const track = this.#style.enabled
        ? Array.from({ length: width }, (_, i) => {
            const dist = Math.min(Math.abs(i - sweep), width - Math.abs(i - sweep));
            return dist <= 3
              ? this.#style.cinnabar('━')
              : dist <= 8
                ? this.#style.amber('─')
                : this.#style.border('─');
          }).join('')
        : '─'.repeat(width);
      const verse = rightMeta('');
      this.#paint([
        '',
        ...banner,
        `  ${edges(brand, right, width)}`,
        `  ${track}`,
        verse ? `  ${edges('', verse, width)}` : '',
        '',
      ]);
      return;
    }

    const ratio = progress.total > 0 ? Math.min(1, progress.done / progress.total) : 0;
    const filled = Math.round(ratio * width);
    const pct = `${Math.round(ratio * 100)}%`;
    const right = `${spin} ${this.#style.stone(carveLabel(ratio, this.#lang))}   ${this.#style.ink(pct.padStart(4))}`;
    const leftMeta: string[] = [
      this.#style.stone(`${fmtInt(progress.done)} / ${fmtInt(progress.total)}`),
    ];
    if (progress.cached !== undefined && progress.cached > 0)
      leftMeta.push(
        this.#style.muted(
          this.#lang === 'en'
            ? `cached ${fmtInt(progress.cached)}`
            : `缓存 ${fmtInt(progress.cached)}`
        )
      );
    if (progress.missed !== undefined && progress.missed > 0)
      leftMeta.push(
        this.#style.muted(
          this.#lang === 'en'
            ? `read ${fmtInt(progress.missed)}`
            : `重读 ${fmtInt(progress.missed)}`
        )
      );
    const readDone = Math.max(0, progress.done - (progress.cached ?? 0));
    const readElapsed = (now - (this.#readStarted ?? now)) / 1000;
    if (readDone > 0 && readElapsed >= 0.2)
      leftMeta.push(
        this.#style.amber(
          this.#lang === 'en'
            ? `${fmtInt(Math.round(readDone / readElapsed))}/s`
            : `${fmtInt(Math.round(readDone / readElapsed))} 个/s`
        )
      );
    const leftLine = leftMeta.join('   ');

    this.#paint([
      '',
      ...banner,
      `  ${edges(brand, right, width)}`,
      `  ${paintBar(filled, width, this.#style.enabled)}`,
      `  ${edges(leftLine, rightMeta(leftLine), width)}`,
      '',
    ]);
  }

  #paint(rows: string[]): void {
    const height = Math.max(1, (this.#stream.rows ?? 24) - 1);
    if (height < rows.length) rows = rows.slice(-4, -1).slice(0, height);
    rows = rows.map((row) => truncate(row, Math.max(1, (this.#stream.columns ?? 80) - 1)));
    let out = '';
    if (this.#lines > 0) out += `\x1b[${this.#lines}F\x1b[J`;
    out += `${rows.join('\n')}\n`;
    this.#lines = rows.length;
    this.#stream.write(out);
  }

  finish(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (!this.#tty) return;
    process.removeListener('exit', this.#onExit);
    let out = '';
    if (this.#lines > 0) out += `\x1b[${this.#lines}F\x1b[J`;
    this.#lines = 0;
    out += '\x1b[?25h';
    this.#stream.write(out);
  }
}
