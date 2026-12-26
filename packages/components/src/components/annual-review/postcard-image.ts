import type { PostcardArt } from './art';
import { paperLight } from './art';
import { splitWords } from './phrase';
import { loadImage, toPng } from './wallpaper';

export type PostcardText = {
  readonly name: string;
  readonly line: string;
  readonly summary: string;
  readonly note: string;
  readonly address: readonly string[];
};

const WIDTH = 1872;
const HEIGHT = 1248;
const INK = '#26221d';
const CREAM = '#f7f2e6';

type Draw = CanvasRenderingContext2D;

function drawCover(
  g: Draw,
  image: HTMLImageElement,
  box: { x: number; y: number; w: number; h: number },
  at = 0.5
): void {
  const scale = Math.max(box.w / image.naturalWidth, box.h / image.naturalHeight);
  const w = box.w / scale;
  const h = box.h / scale;
  g.drawImage(
    image,
    (image.naturalWidth - w) * at,
    (image.naturalHeight - h) / 2,
    w,
    h,
    box.x,
    box.y,
    box.w,
    box.h
  );
}

/** Breaks text the way the page does. A word longer than the line is broken where it must be. */
export function wrapWords(text: string, fits: (line: string) => boolean): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text
    .split('\n')
    .flatMap((part, i) => (i ? ['\n', ...splitWords(part)] : splitWords(part)))) {
    if (word === '\n') {
      lines.push(line.trimEnd());
      line = '';
      continue;
    }
    if (fits((line + word).trimEnd())) {
      line += word;
      continue;
    }
    if (line) lines.push(line.trimEnd());
    line = '';
    for (const char of word) {
      if (line && !fits(line + char)) {
        lines.push(line);
        line = '';
      }
      line += char;
    }
  }
  if (line) lines.push(line.trimEnd());
  return lines;
}

function paragraph(
  g: Draw,
  text: string,
  x: number,
  y: number,
  width: number,
  leading: number
): number {
  const lines = wrapWords(text, (line) => g.measureText(line).width <= width);
  lines.forEach((line, index) => g.fillText(line, x, y + index * leading));
  return y + lines.length * leading;
}

function drawFront(
  g: Draw,
  image: HTMLImageElement,
  art: PostcardArt,
  text: PostcardText,
  font: string
) {
  g.fillStyle = CREAM;
  g.fillRect(0, 0, WIDTH, HEIGHT);
  drawCover(g, image, { x: 36, y: 36, w: WIDTH - 72, h: HEIGHT - 72 });
  g.fillStyle = art.pale ? '#1d2c46' : '#fbf5e8';
  g.textBaseline = 'alphabetic';
  const top = art.pale ? 150 : HEIGHT - 156;
  g.font = `600 96px ${font}`;
  g.fillText(text.name, 84, top, WIDTH - 168);
  g.font = `400 34px ${font}`;
  paragraph(g, text.line, 86, top + 62, WIDTH * 0.62, 48);
}

function drawBack(
  g: Draw,
  image: HTMLImageElement,
  grain: HTMLImageElement,
  art: PostcardArt,
  text: PostcardText,
  font: string
) {
  g.fillStyle = CREAM;
  g.fillRect(0, 0, WIDTH, HEIGHT);
  const pattern = g.createPattern(grain, 'repeat');
  if (pattern) {
    g.fillStyle = pattern;
    g.fillRect(0, 0, WIDTH, HEIGHT);
  }
  const middle = WIDTH / 2;
  const rule = 'rgb(38 34 29/.16)';
  g.fillStyle = rule;
  g.fillRect(middle, 84, 2, HEIGHT - 168);
  g.fillStyle = INK;
  g.textBaseline = 'alphabetic';
  g.font = `400 32px ${font}`;
  const below = paragraph(g, text.summary, 88, 124, middle - 172, 56);

  const leading = 76;
  const first = below + 70;
  g.fillStyle = rule;
  for (let y = first; y < HEIGHT - 80; y += leading) g.fillRect(88, y + 18, middle - 172, 2);
  g.fillStyle = INK;
  g.font = `500 38px ${font}`;
  paragraph(g, text.note, 88, first, middle - 172, leading);

  /* The stamp, slightly askew, with its perforated edge. */
  const [w, h] = [234, 288];
  g.save();
  g.translate(WIDTH - 88 - w / 2, 88 + h / 2);
  g.rotate((2 * Math.PI) / 180);
  g.shadowColor = 'rgb(38 34 29/.35)';
  g.shadowBlur = 5;
  g.shadowOffsetY = 2;
  g.fillStyle = '#fffdf7';
  g.beginPath();
  g.rect(-w / 2, -h / 2, w, h);
  const hole = 7;
  for (let x = -w / 2 + 13; x < w / 2; x += 26) {
    for (const y of [-h / 2, h / 2]) {
      g.moveTo(x + hole, y);
      g.arc(x, y, hole, 0, Math.PI * 2, true);
    }
  }
  for (let y = -h / 2 + 14; y < h / 2; y += 26) {
    for (const x of [-w / 2, w / 2]) {
      g.moveTo(x + hole, y);
      g.arc(x, y, hole, 0, Math.PI * 2, true);
    }
  }
  g.fill('evenodd');
  g.shadowColor = 'transparent';
  drawCover(g, image, { x: -w / 2 + 20, y: -h / 2 + 20, w: w - 40, h: h - 40 }, art.stamp);
  g.restore();

  g.font = `400 32px ${font}`;
  text.address.forEach((line, index) => {
    const y = HEIGHT - 110 - (text.address.length - 1 - index) * 80;
    g.fillStyle = INK;
    g.fillText(line, middle + 88, y, middle - 176);
    g.fillStyle = rule;
    g.fillRect(middle + 88, y + 24, middle - 176, 2);
  });
}

/** Draws one face of the postcard for saving. A postcard is paper in both themes. */
export async function drawPostcard(
  side: 'front' | 'back',
  art: PostcardArt,
  text: PostcardText
): Promise<Blob> {
  const font = getComputedStyle(document.body).fontFamily || 'sans-serif';
  const [image, grain] = await Promise.all([loadImage(art.image), loadImage(paperLight)]);
  await document.fonts?.ready;
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const g = canvas.getContext('2d');
  if (!g) throw new Error('Image rendering failed');
  g.imageSmoothingQuality = 'high';
  if (side === 'front') drawFront(g, image, art, text, font);
  else drawBack(g, image, grain, art, text, font);
  return toPng(canvas);
}
