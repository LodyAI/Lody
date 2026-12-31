const ANSI = /\x1b(?:\[[0-9;?]*[a-zA-Z]|\]8;;.*?(?:\x07|\x1b\\))/g;
const WIDE =
  /[\u1100-\u115F\u2E80-\u303E\u3040-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/;
export interface Style {
  enabled: boolean;
  sealBg: (text: string) => string;
  cinnabar: (text: string) => string;
  amber: (text: string) => string;
  ink: (text: string) => string;
  stone: (text: string) => string;
  muted: (text: string) => string;
  border: (text: string) => string;
  bold: (text: string) => string;
  dim: (text: string) => string;
  green: (text: string) => string;
}

export function createStyle(enabled: boolean): Style {
  const wrap = (code: string) =>
    enabled ? (text: string) => `${code}${text}\x1b[0m` : (text: string) => text;
  return {
    enabled,
    sealBg: wrap('\x1b[48;2;186;48;34m\x1b[38;2;251;246;236m\x1b[1m'),
    cinnabar: wrap('\x1b[38;2;245;96;70m'),
    amber: wrap('\x1b[38;2;248;177;104m'),
    ink: wrap('\x1b[1m'),
    stone: wrap('\x1b[38;2;183;174;161m'),
    muted: wrap('\x1b[38;2;147;141;132m'),
    border: wrap('\x1b[38;2;90;84;79m'),
    bold: wrap('\x1b[1m'),
    dim: wrap('\x1b[2m'),
    green: wrap('\x1b[38;2;114;182;126m'),
  };
}

export const stripAnsi = (text: string): string => text.replace(ANSI, '');

const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
function cells(text: string): Iterable<string> {
  if (!/[\p{Mark}\u200d]/u.test(text)) return text;
  return Array.from(segments.segment(text), (part) => part.segment);
}

function cellWidth(char: string): number {
  return (char.codePointAt(0) ?? 0) > 0x1f000 || WIDE.test(char) || char.includes('\ufe0f') ? 2 : 1;
}

export function displayWidth(text: string): number {
  let width = 0;
  for (const char of cells(stripAnsi(text))) {
    width += cellWidth(char);
  }
  return width;
}

export function padRight(text: string, target: number): string {
  const extra = target - displayWidth(text);
  return extra > 0 ? text + ' '.repeat(extra) : text;
}

export function truncate(text: string, maxWidth: number): string {
  if (maxWidth < 1) return '';
  if (displayWidth(text) <= maxWidth) return text;
  const plain = stripAnsi(text);
  let out = '';
  let width = 0;
  for (const char of cells(plain)) {
    const step = cellWidth(char);
    if (width + step > maxWidth - 1) break;
    out += char;
    width += step;
  }
  return `${out}…`;
}

/** Give the right-hand figure priority when space is tight. */
export function edges(left: string, right: string, width: number): string {
  if (displayWidth(right) >= width) return truncate(right, width);
  const free = width - displayWidth(right);
  return padRight(truncate(left, free - (right ? 1 : 0)), free) + right;
}

export function columns(groups: string[][], widths: number[], separator: string): string[] {
  return Array.from({ length: Math.max(0, ...groups.map((g) => g.length)) }, (_, row) =>
    groups
      .map((group, i) => padRight(truncate(group[row] ?? '', widths[i]!), widths[i]!))
      .join(separator)
  );
}
