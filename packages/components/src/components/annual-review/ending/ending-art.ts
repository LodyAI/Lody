import type { PigmentIndex, SinceYouCameStory } from '@/lib/annual-review';
import { BOATS, CUP_OF_YOURS, cupsFor, FILM_ART } from '../art';
import { toPaintingInput } from '../film/film';
import { aimAt, composePainting } from '../paint/composition';
import { layPlainWash } from '../paint/plain-wash';
import { skyAt } from '../paint/scene';
import { WatercolorPainter } from '../paint/watercolor';
import type { EndingCopy } from '../story-copy';
import { PEAK_DAB, pigmentDab, type EndingThings } from './ending-layout';

const MOST_COMPANIONS = 3;
const DAB_SIZE = 320;

export function thingsFor(story: SinceYouCameStory): EndingThings {
  const sky = skyAt(story.routine.busiestHour + 0.5);
  const fleet = [BOATS[1], BOATS[3], BOATS[2]];
  return {
    cups: [CUP_OF_YOURS, ...cupsFor(story.companions).slice(0, MOST_COMPANIONS)],
    boats: fleet.slice(0, Math.max(1, story.mergedPrs)),
    window: FILM_ART.skies[sky.indexOf(Math.max(...sky))]!,
  };
}

export type EndingPaint = {
  /** Their painting without its paper, to lie on whatever is behind it. */
  readonly backdrop: HTMLCanvasElement;
  readonly dabs: ReadonlyMap<string, HTMLCanvasElement>;
};

/** Paints everything on the last picture that is paint. `null` when abandoned. */
export async function paintEnding(
  story: SinceYouCameStory,
  copy: EndingCopy,
  size: { readonly width: number; readonly height: number },
  dark: boolean,
  abandoned: () => boolean = () => false
): Promise<EndingPaint | null> {
  const backdrop = canvasOf(size.width, size.height);
  const look = { portrait: size.height > size.width, dark };
  const options = { seed: story.seed, dark, transparent: true };
  const dabs = new Map<string, HTMLCanvasElement>();
  const middle = { x: DAB_SIZE / 2, y: DAB_SIZE / 2, radius: DAB_SIZE * 0.4 };
  const dabOf = (pigment: PigmentIndex, peak: boolean) =>
    composePainting(
      { days: [{ sessions: 4, pigment }], peakIndex: peak ? 0 : -1, seed: 40 + pigment },
      look
    )[0]!;

  /* As small as these are shown, a simple puddle reads better than a painted one. */
  for (const { pigment } of copy.projects?.rows ?? []) {
    if (pigment === null) continue;
    const canvas = canvasOf(DAB_SIZE, DAB_SIZE);
    const g = canvas.getContext('2d');
    /* Twice, to stand out from the painting it may lie on. */
    for (let i = 0; g && i < 2; i += 1) layPlainWash(g, dabOf(pigment, false), middle);
    dabs.set(pigmentDab(pigment), canvas);
  }

  const painter = new WatercolorPainter();
  const peak = canvasOf(DAB_SIZE, DAB_SIZE);
  const coral = { ...dabOf(0, true), asp: 1, wet: 0.25, back: 0.2, load: 1.1 };
  if (copy.peak) dabs.set(PEAK_DAB, peak);
  try {
    if (copy.peak) await painter.paint(peak, [aimAt(coral, peak, middle)], options, abandoned);
    await painter.paint(
      backdrop,
      composePainting(toPaintingInput(story), look),
      options,
      abandoned
    );
  } catch {
    /* No watercolor on this device: the picture is whole without the painting behind it. */
    const g = peak.getContext('2d');
    if (copy.peak && g) {
      g.clearRect(0, 0, DAB_SIZE, DAB_SIZE);
      layPlainWash(g, coral, middle);
    }
  } finally {
    painter.dispose();
  }
  return abandoned() ? null : { backdrop, dabs };
}

function canvasOf(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}
