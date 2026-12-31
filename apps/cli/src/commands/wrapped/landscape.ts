import { yearName } from './han';
import type { Style } from './terminal';

// Two pixels per cell vertically. The year is also the wordmark on the smallest cover.
const digits = [
  [' ▄█████▄ ', '██▀   ▀██', '██     ██', '██     ██', '██▄   ▄██', ' ▀█████▀ '],
  ['   ▄██   ', ' ▀▀███   ', '    ██   ', '    ██   ', '    ██   ', ' ▄██████▄'],
  [' ▄█████▄ ', '██▀   ▀██', '     ▄██▀', '  ▄███▀  ', '▄██▀     ', '█████████'],
  ['▄██████▄ ', '      ▀██', '   ▄███▀ ', '      ▀██', '██▄   ▄██', ' ▀█████▀ '],
  ['     ▄██ ', '   ▄████ ', ' ▄██▀ ██ ', '██▄▄▄▄██▄', '▀▀▀▀▀▀██▀', '      ██ '],
  ['█████████', '██       ', '███████▄ ', '      ▀██', '██▄   ▄██', ' ▀█████▀ '],
  ['  ▄████▄ ', '▄██▀     ', '██▄████▄ ', '██▀   ▀██', '██▄   ▄██', ' ▀█████▀ '],
  ['█████████', '      ▄██', '    ▄██▀ ', '   ▄██   ', '  ▄██    ', '  ██     '],
  [' ▄█████▄ ', '██▀   ▀██', ' ▀█████▀ ', '▄██▀  ▀██', '██▄   ▄██', ' ▀█████▀ '],
  [' ▄█████▄ ', '██▀   ▀██', '██▄   ▄██', ' ▀████▀██', '     ▄██▀', ' ▀████▀  '],
];

const tones = ['255;222;167', '255;194;124', '255;163;92', '251;131;76', '238;96;65', '209;67;51'];
const dots = [
  [1, 2, 4, 64],
  [8, 16, 32, 128],
];
const ink = ['', '250;158;81', '152;91;73', '206;110;73', '248;168;98', '255;216;152'];

// Draw at 2 × 4 dots per terminal cell. Each ridge has its own stipple and
// a solid crest, so the depth survives NO_COLOR as well as different themes.
function landscape(width: number, row: number, color: boolean): string {
  const sun = Math.round(width * 1.3);
  let line = '';
  let previous = 0;
  for (let col = 0; col < width; col++) {
    let mask = 0;
    let tone = 0;
    for (let dx = 0; dx < 2; dx++) {
      const x = col * 2 + dx;
      const u = x / (2 * width);
      const ridge = (phase: number) =>
        Math.sin(x * 0.23 + phase) * 1.3 +
        Math.cos(x * 0.64 + phase) * 0.6 +
        Math.sin(x * 2.6) * 0.38;
      const summit = (center: number, height: number) =>
        Math.max(0, height - Math.abs(u - center) * 62);
      const far = 16 - Math.max(summit(0.27, 13), summit(0.4, 9), summit(0.8, 9)) + ridge(0);
      const middle = 19 - Math.max(summit(0.16, 8), summit(0.35, 6), summit(0.92, 13)) + ridge(3);
      const near = 24 - 10 * u ** 4 - summit(0.09, 7) + ridge(5);
      for (let dy = 0; dy < 4; dy++) {
        const y = row * 4 + dy;
        const grain = (x * 31 + y * 11 + x * y * 7) % 17;
        let layer = 0;
        if (y >= near) layer = y - near < 2 || grain < 12 ? 4 : 0;
        else if (y >= middle) layer = y - middle < 1.5 || grain < 8 ? 3 : 0;
        else if (y >= far) layer = y - far < 1.5 || grain < 5 ? 2 : 0;
        else if ((x - sun) ** 2 + (y - 8) ** 2 <= 38 && y !== 10) layer = y < 6 ? 5 : 1;
        if (layer && x > 3 && y >= 24 - u * 90) {
          mask |= dots[dx]![dy]!;
          tone = Math.max(tone, layer);
        }
      }
    }
    // A pair of geese above the valley.
    if (width >= 48 && row <= 1) {
      const bird = [0x11, 0x22, 0x0a, 0x01][col - Math.round(width * (row ? 0.46 : 0.52))];
      if (bird) {
        mask = bird << 1;
        tone = 5;
      }
    }
    if (color && tone && previous !== tone) {
      line += `\x1b[38;2;${ink[tone]}m`;
      previous = tone;
    }
    line += mask ? String.fromCodePoint(0x2800 + mask) : ' ';
  }
  return line + (color ? '\x1b[0m' : '');
}

export function renderBanner(year: number, style: Style, shimmer?: number, width = 76): string[] {
  const chars = [...String(year)];
  const han = chars.map((c) => [...'〇一二三四五六七八九'][Number(c)]).join('');
  const plaque = [
    '┏━━━━━━┓',
    '┃印  岁┃',
    `┃ ${han.slice(0, 2)} ┃`,
    `┃ ${han.slice(2)} ┃`,
    `┃ ${yearName(year)} ┃`,
    '┗━━━━━━┛',
  ];
  return tones.map((tone, row) => {
    const art = chars.map((c) => digits[Number(c)]![row]).join('  ');
    const highlight = shimmer === undefined ? -1 : (shimmer % 48) - 4;
    let line = art;
    if (style.enabled) {
      const paint = `\x1b[38;2;${tone}m`;
      if (highlight >= 0)
        line =
          art.slice(0, highlight) +
          '\x1b[38;2;255;237;196m' +
          art.slice(highlight, highlight + 3) +
          paint +
          art.slice(highlight + 3);
      line = paint + line + '\x1b[0m';
    }
    if (width >= 53)
      line +=
        '   ' +
        (row === 1
          ? style.cinnabar('┃') + style.sealBg('印  岁') + style.cinnabar('┃')
          : style.cinnabar(plaque[row]!));
    if (width >= 70) line += landscape(width - 53, row, style.enabled);
    return line;
  });
}
