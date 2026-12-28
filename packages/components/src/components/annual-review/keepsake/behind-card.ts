import type { SinceYouCameStory } from '@/lib/annual-review';
import { paperDark } from '../art';
import { toPaintingInput } from '../film/film';
import { clamp } from '../film/timeline';
import { composePainting } from '../paint/composition';
import { WatercolorPainter } from '../paint/watercolor';
import { loadImage } from '../paint/texture';
import { PORTRAIT, type Shot } from './keepsake';

/** What a picture of the card has behind it: sharp, and as an open lens sees it. */
export type BehindCard = { readonly sharp: HTMLCanvasElement; readonly soft: HTMLCanvasElement };

/** How much larger than the picture it is, so it still covers it when it moves. */
const SPARE = 1.24;

function sheet(width: number, height: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width);
  canvas.height = Math.round(height);
  const g = canvas.getContext('2d');
  if (!g) throw new Error('Image rendering failed');
  g.imageSmoothingQuality = 'high';
  return [canvas, g];
}

/** Their own painting on the night's paper, for a picture of this size. */
export async function paintBehind(
  story: SinceYouCameStory,
  pictureWidth: number,
  pictureHeight: number
): Promise<BehindCard> {
  const [sharp, g] = sheet(pictureWidth * SPARE, pictureHeight * SPARE);
  const { width, height } = sharp;
  g.fillStyle = g.createPattern(await loadImage(paperDark), 'repeat') ?? '#10151f';
  g.fillRect(0, 0, width, height);
  const painter = new WatercolorPainter();
  try {
    const [painting] = sheet(width, height);
    const washes = composePainting(toPaintingInput(story), { portrait: true, dark: true });
    const options = { seed: story.seed, dark: true, transparent: true };
    await painter.paint(painting, washes, options, () => false);
    g.globalAlpha = 0.85;
    g.drawImage(painting, 0, 0);
    g.globalAlpha = 1;
  } catch {
    /* No watercolor on this device: the paper and the light on it are enough. */
  } finally {
    painter.dispose();
  }
  /* The card is as dark as the night, so there is some light behind it. */
  const light = g.createRadialGradient(
    width * 0.5,
    height * 0.46,
    width * 0.22,
    width * 0.5,
    height * 0.46,
    width * 0.74
  );
  light.addColorStop(0, 'rgb(150 200 235/.26)');
  light.addColorStop(1, 'rgb(8 12 26/.34)');
  g.fillStyle = light;
  g.fillRect(0, 0, width, height);

  /* Shrunk and stretched again: canvas filters are missing from some browsers. */
  const [small, s] = sheet(width / 8, height / 8);
  s.drawImage(sharp, 0, 0, small.width, small.height);
  const [tiny, t] = sheet(width / 36, height / 36);
  t.drawImage(small, 0, 0, tiny.width, tiny.height);
  const [soft, f] = sheet(width / 4, height / 4);
  f.drawImage(tiny, 0, 0, soft.width, soft.height);
  return { sharp, soft };
}

/** It lies far behind, so it moves less than the card, and is as soft as the lens makes it. */
export function layBehind(
  g: CanvasRenderingContext2D,
  { sharp, soft }: BehindCard,
  { tilt, lens }: Pick<Shot, 'tilt' | 'lens'> = PORTRAIT
): void {
  const { width, height } = g.canvas;
  const [w, h] = [width * SPARE, height * SPARE];
  const x = (width - w) / 2 + (tilt[1] - PORTRAIT.tilt[1]) * width * 0.2;
  const y = (height - h) / 2 - (tilt[0] - PORTRAIT.tilt[0]) * height * 0.1;
  g.drawImage(sharp, x, y, w, h);
  if (lens <= 0) return;
  g.globalAlpha = clamp(lens / 0.12);
  g.drawImage(soft, x, y, w, h);
  g.globalAlpha = 1;
}
