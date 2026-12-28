import type { SinceYouCameStory, StoryWorkspace } from '@/lib/annual-review';
import { paperDark } from '../art';
import type { KeepsakeInPicture } from '../keepsake/keepsake-card';
import { layBehind, paintBehind } from '../keepsake/behind-card';
import { photograph } from '../keepsake/keepsake';
import { pressFlat } from '../keepsake/keepsake-layers';
import type { EndingCopy } from '../story-copy';
import { prepareSign, signCard } from '../sign-picture';
import { loadImage } from '../paint/texture';
import { toPng } from '../wallpaper';
import { drawWorkspaceTile } from '../workspace-tile';
import { paintEnding, thingsFor } from './ending-art';
import { layoutEnding, TYPE, type EndingSprite, type Measure } from './ending-layout';

type Draw = CanvasRenderingContext2D;

/** How strongly the painting shows behind everything, on the page and in the picture. */
export const BACKDROP_OPACITY = 0.42;
/** A small print of the window has a white edge, in units of the layout. */
export const PRINT_EDGE = 7;
export const PRINT_PAPER = '#e4dccb';

const fontFamily = () => getComputedStyle(document.body).fontFamily || 'sans-serif';

/** Letters that have not arrived yet would be measured as other ones. */
export async function lettersReady(): Promise<void> {
  const family = fontFamily();
  await Promise.all(
    [400, 600].map((weight) => document.fonts?.load(`${weight} 20px ${family}`))
  ).catch(() => {});
}

/** Measures with the page's own letters, so lines break in the picture where they do on the page. */
export function createMeasure(): Measure {
  const g = document.createElement('canvas').getContext('2d');
  const family = fontFamily();
  return (text, size, weight) => {
    if (!g) return text.length * size;
    g.font = `${weight} ${size}px ${family}`;
    return g.measureText(text).width;
  };
}

function sheet(width: number, height: number): [HTMLCanvasElement, Draw] {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const g = canvas.getContext('2d');
  if (!g) throw new Error('Image rendering failed');
  g.imageSmoothingQuality = 'high';
  return [canvas, g];
}

/** The card alone, in front of their painting. The last frame of its film is the same picture. */
export async function drawCardPicture(
  story: SinceYouCameStory,
  card: KeepsakeInPicture
): Promise<Blob> {
  const [canvas, g] = sheet(1600, 2000);
  layBehind(g, await paintBehind(story, canvas.width, canvas.height));
  drawCard(g, card, 0, 0, canvas.height);
  signCard(g, await prepareSign());
  return toPng(canvas);
}

async function layPaper(g: Draw): Promise<void> {
  const grain = await loadImage(paperDark);
  g.fillStyle = g.createPattern(grain, 'repeat') ?? '#10151f';
  g.fillRect(0, 0, g.canvas.width, g.canvas.height);
}

/** The photograph is 4:5 and leaves room around the card for its shadow. */
function drawCard(
  g: Draw,
  { layers, fog, glare }: KeepsakeInPicture,
  x: number,
  y: number,
  height: number
) {
  const scale = height / 2000;
  if (fog) g.drawImage(photograph(layers, fog, glare), x, y, 1600 * scale, height);
  else {
    const flat = pressFlat(layers);
    g.drawImage(flat, x + 230 * scale, y + 191 * scale, 1140 * scale, 1618.8 * scale);
  }
}

/** Pixels, and pixels to a unit of the layout. A narrow picture is as long as what lies on it. */
const LANDSCAPE = { width: 2400, height: 1500, unit: 1.96 } as const;
const PORTRAIT = { width: 1440, unit: 1440 / 390 } as const;
/** Where it is signed: under the last row of a narrow picture, which gets longer by this much. */
const SIGN_ROOM = 34;

/** The whole ending as one picture: the card, and their days lying around it. */
export async function drawEnding(
  story: SinceYouCameStory,
  copy: EndingCopy,
  workspace: StoryWorkspace | null,
  card: KeepsakeInPicture,
  portrait: boolean
): Promise<Blob> {
  await lettersReady();
  const layout = layoutEnding(copy, thingsFor(story), portrait, createMeasure());
  const { width, unit } = portrait ? PORTRAIT : LANDSCAPE;
  const height = portrait ? Math.round((layout.height + SIGN_ROOM) * unit) : LANDSCAPE.height;
  const [canvas, g] = sheet(width, height);
  await layPaper(g);
  const [sign, tile, paint, images] = await Promise.all([
    prepareSign(),
    workspace && drawWorkspaceTile(workspace, 128),
    paintEnding(story, copy, { width, height }),
    Promise.all(
      layout.sprites.map(({ kind, source }) =>
        kind === 'dab' || kind === 'tile' ? null : loadImage(source)
      )
    ),
  ]);

  const top = portrait ? 0 : (height - layout.height * unit) / 2;
  const left = (width - layout.width * unit) / 2;
  const middle = top + layout.card.y * unit;
  if (paint) {
    const [faded, p] = sheet(width, height);
    p.drawImage(paint.backdrop, 0, 0);
    p.globalCompositeOperation = 'destination-in';
    p.translate(width / 2, middle);
    p.scale(width * (portrait ? 0.72 : 0.54), portrait ? width * 1.05 : height * 0.6);
    const fade = p.createRadialGradient(0, 0, 0, 0, 0, 1);
    fade.addColorStop(0.35, '#000');
    fade.addColorStop(1, 'rgb(0 0 0/0)');
    p.fillStyle = fade;
    p.fillRect(-9, -9, 18, 18);
    g.globalAlpha = BACKDROP_OPACITY;
    g.drawImage(faded, 0, 0);
    g.globalAlpha = 1;
  }

  g.save();
  g.translate(left, top);
  g.scale(unit, unit);
  layout.sprites.forEach((sprite, i) => {
    const image = sprite.kind === 'tile' ? tile : (images[i] ?? paint?.dabs.get(sprite.source));
    if (image) drawSprite(g, sprite, image, unit);
  });
  const { x, y, height: stage } = layout.card;
  drawCard(g, card, x - (stage * 4) / 10, y - stage / 2, stage);

  const family = fontFamily();
  g.textBaseline = 'alphabetic';
  for (const { role, lines, centred, ...at } of layout.texts) {
    const { size, leading, weight } = TYPE[role];
    g.font = `${weight} ${size}px ${family}`;
    g.textAlign = centred ? 'center' : 'left';
    g.fillStyle = role === 'label' ? '#a9a294' : '#ece5d8';
    lines.forEach((line, i) =>
      g.fillText(line, at.x, at.y + i * leading + leading / 2 + size * 0.35)
    );
  }
  sign(g, {
    x,
    y: portrait ? layout.height + 6 : y + stage / 2 + 4,
    size: portrait ? 14 : 15,
    align: 'center',
  });
  g.restore();
  return toPng(canvas);
}

function drawSprite(
  g: Draw,
  { kind, x, y, width, height, turn }: EndingSprite,
  image: CanvasImageSource,
  unit: number
) {
  g.save();
  g.translate(x + width / 2, y + height / 2);
  g.rotate((turn * Math.PI) / 180);
  if (kind === 'cup' || kind === 'print') {
    /* Shadows are measured in pixels, whatever the scale. */
    g.shadowColor = 'rgb(0 0 0/.55)';
    g.shadowBlur = 18 * unit;
    g.shadowOffsetY = 8 * unit;
  }
  if (kind === 'print') {
    g.fillStyle = PRINT_PAPER;
    g.fillRect(-width / 2, -height / 2, width, height);
    g.shadowColor = 'transparent';
    const edge = PRINT_EDGE;
    g.drawImage(image, edge - width / 2, edge - height / 2, width - edge * 2, height - edge * 2);
  } else g.drawImage(image, -width / 2, -height / 2, width, height);
  g.restore();
}
