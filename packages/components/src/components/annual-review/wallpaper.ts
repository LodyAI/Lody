import type { SinceYouCameStory } from '@/lib/annual-review';
import { jellyfishBlue } from './art';
import { toPaintingInput } from './film/film';
import { composePainting } from './paint/composition';
import { WatercolorPainter } from './paint/watercolor';

export const WALLPAPERS = {
  desktop: { width: 3840, height: 2160 },
  phone: { width: 1290, height: 2796 },
} as const;
export type WallpaperKind = keyof typeof WALLPAPERS;

export async function loadImage(source: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = source;
  await image.decode();
  return image;
}

export const toPng = (canvas: HTMLCanvasElement): Promise<Blob> =>
  new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('PNG encoding failed'))),
      'image/png'
    );
  });

/** Paints the reader's own picture at wallpaper size, signed with the jellyfish. */
export async function paintWallpaper(
  story: SinceYouCameStory,
  kind: WallpaperKind,
  dark: boolean,
  assertCurrent: () => void
): Promise<Blob> {
  const { width, height } = WALLPAPERS[kind];
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const painter = new WatercolorPainter();
  const isStale = () => {
    try {
      assertCurrent();
      return false;
    } catch {
      return true;
    }
  };
  try {
    const washes = composePainting(toPaintingInput(story), { portrait: height > width, dark });
    await painter.paint(canvas, washes, { seed: story.seed, dark }, isStale);
  } finally {
    painter.dispose();
  }
  assertCurrent();
  const size = Math.min(width, height) * 0.115;
  canvas
    .getContext('2d')!
    .drawImage(
      await loadImage(jellyfishBlue),
      width - size * 1.25,
      height - size * 1.35,
      size,
      size
    );
  return toPng(canvas);
}
