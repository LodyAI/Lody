import type { SinceYouCameStory } from '@/lib/annual-review';
import { BOATS, deepWater, jellyfishBlue, lodyMark } from '../art';
import { toPaintingInput } from '../film/film';
import { composePainting } from '../paint/composition';
import { WatercolorPainter } from '../paint/watercolor';
import { wrapWords } from '../postcard-image';
import { loadImage } from '../wallpaper';
import { CARD_HEIGHT } from './fog';

export type KeepsakeText = {
  /** The day count, large, in foil. */
  readonly days: string;
  readonly range: string;
  readonly today: string;
  readonly name: string;
  readonly line: string;
  /** Set apart by room alone, never by a dot. */
  readonly facts: readonly string[];
};

/** What is printed on each sheet, from the back one to the front one. */
export type KeepsakeLayers = {
  readonly painting: TexImageSource & CanvasImageSource;
  readonly days: HTMLCanvasElement;
  readonly jellyfish: HTMLImageElement;
  readonly boats: HTMLCanvasElement;
  readonly words: HTMLCanvasElement;
};

const WIDTH = 1024;
const HEIGHT = Math.round(WIDTH * CARD_HEIGHT);
const CREAM = '#fbf5e8';
const MARGIN = WIDTH * 0.125;
/** Boats bob and shift against the words as the card leans. */
const BOAT_CLEARANCE = 22;

function blankSheet(): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const g = canvas.getContext('2d');
  if (!g) throw new Error('Image rendering failed');
  g.imageSmoothingQuality = 'high';
  return [canvas, g];
}

/** Always the night version: plastic, light and breath only show against something deep. */
async function paintBack(story: SinceYouCameStory): Promise<KeepsakeLayers['painting']> {
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const painter = new WatercolorPainter();
  try {
    const washes = composePainting(toPaintingInput(story), { portrait: true, dark: true });
    await painter.paint(canvas, washes, { seed: story.seed, dark: true }, () => false);
    return canvas;
  } catch {
    return loadImage(deepWater);
  } finally {
    painter.dispose();
  }
}

function printDays(text: string, font: string): HTMLCanvasElement {
  const [canvas, g] = blankSheet();
  const width = WIDTH * 0.8;
  g.font = `700 400px ${font}`;
  g.letterSpacing = '-16px';
  const box = g.measureText(text);
  const size = Math.min(400 * (width / box.width), WIDTH * 0.52);
  g.font = `700 ${size}px ${font}`;
  g.letterSpacing = `${-size * 0.04}px`;
  g.textAlign = 'center';
  g.textBaseline = 'alphabetic';
  g.fillStyle = '#fff';
  g.fillText(text, WIDTH / 2 - size * 0.02, HEIGHT * 0.295 + size * 0.36);
  return canvas;
}

/** `floor` is the top of the name: a longer line lifts it, and no boat may lie on it. */
async function floatBoats(merged: number, floor: number): Promise<HTMLCanvasElement> {
  const [canvas, g] = blankSheet();
  const places = [
    { boat: 0, x: 0.2, y: 0.695, w: 0.25, tilt: -0.05 },
    { boat: 2, x: 0.81, y: 0.655, w: 0.18, tilt: 0.06 },
    { boat: 4, x: 0.54, y: 0.735, w: 0.13, tilt: -0.03 },
  ].slice(0, Math.max(1, Math.min(3, merged)));
  const images = await Promise.all(places.map(({ boat }) => loadImage(BOATS[boat]!)));
  places.forEach(({ x, y, w, tilt }, index) => {
    const image = images[index]!;
    const width = w * WIDTH;
    const height = (width * image.naturalHeight) / image.naturalWidth;
    g.save();
    g.translate(x * WIDTH, Math.min(y * HEIGHT, floor - BOAT_CLEARANCE - height / 2));
    g.rotate(tilt);
    g.drawImage(image, -width / 2, -height / 2, width, height);
    g.restore();
  });
  return canvas;
}

const FACT_GAP = 44;

async function printWords(
  text: KeepsakeText,
  font: string
): Promise<{ readonly sheet: HTMLCanvasElement; readonly nameTop: number }> {
  const [canvas, g] = blankSheet();
  const mark = await loadImage(lodyMark);
  g.fillStyle = CREAM;
  g.textBaseline = 'alphabetic';
  g.shadowColor = 'rgb(8 14 28/.55)';
  g.shadowBlur = 10;
  const room = WIDTH - MARGIN * 2;
  const top = MARGIN + 34;
  g.font = `600 34px ${font}`;
  const signature = g.measureText('Lody').width;
  g.fillText('Lody', WIDTH - MARGIN - signature, top);
  g.drawImage(mark, WIDTH - MARGIN - signature - 48, top - 32, 40, 40);
  g.font = `500 31px ${font}`;
  g.fillText(text.range, MARGIN, top, room - signature - 70);
  g.globalAlpha = 0.8;
  g.font = `400 28px ${font}`;
  g.fillText(text.today, MARGIN, top + 44, room);

  /* Set from the bottom up, so a longer line pushes the name and not the edge. */
  const fits = (line: string) => g.measureText(line).width <= room;
  let y = HEIGHT - MARGIN - 6;
  const widths = text.facts.map((fact) => g.measureText(fact).width);
  const gaps = FACT_GAP * (widths.length - 1);
  /* A long language narrows the words a little and keeps the room between them. */
  const squeeze = Math.min(1, (room - gaps) / widths.reduce((sum, width) => sum + width, 0));
  let x = MARGIN;
  text.facts.forEach((fact, i) => {
    const width = widths[i]! * squeeze;
    g.fillText(fact, x, y, width);
    x += width + FACT_GAP;
  });
  g.globalAlpha = 1;
  g.font = `400 33px ${font}`;
  y -= 62;
  for (const line of wrapWords(text.line, fits).toReversed()) {
    g.fillText(line, MARGIN, y, room);
    y -= 46;
  }
  g.font = `600 70px ${font}`;
  g.fillText(text.name, MARGIN, y - 18, room);
  return { sheet: canvas, nameTop: y - 18 - g.measureText(text.name).actualBoundingBoxAscent };
}

export async function printLayers(
  story: SinceYouCameStory,
  text: KeepsakeText
): Promise<KeepsakeLayers> {
  await document.fonts?.ready;
  const font = getComputedStyle(document.body).fontFamily || 'sans-serif';
  const [painting, jellyfish, { boats, words }] = await Promise.all([
    paintBack(story),
    loadImage(jellyfishBlue),
    printWords(text, font).then(async ({ sheet, nameTop }) => ({
      words: sheet,
      boats: await floatBoats(story.mergedPrs, nameTop),
    })),
  ]);
  return { painting, days: printDays(text.days, font), jellyfish, boats, words };
}

/** Every sheet pressed flat: the card where nothing can be traced. */
export function pressFlat(layers: KeepsakeLayers): HTMLCanvasElement {
  const [canvas, g] = blankSheet();
  g.beginPath();
  g.roundRect(0, 0, WIDTH, HEIGHT, WIDTH * 0.052);
  g.clip();
  g.drawImage(layers.painting, 0, 0, WIDTH, HEIGHT);
  const shade = g.createLinearGradient(0, HEIGHT * 0.55, 0, HEIGHT);
  shade.addColorStop(0, 'rgb(8 14 28/0)');
  shade.addColorStop(1, 'rgb(8 14 28/.6)');
  g.fillStyle = shade;
  g.fillRect(0, 0, WIDTH, HEIGHT);
  g.drawImage(layers.days, 0, 0);
  g.drawImage(layers.jellyfish, WIDTH * 0.12, HEIGHT * 0.22, WIDTH * 0.8, WIDTH * 0.8);
  g.drawImage(layers.boats, 0, 0);
  g.drawImage(layers.words, 0, 0);
  return canvas;
}
