import type { StoryWorkspace } from '@/lib/annual-review';
import { resolveAvatarEntry } from '@/lib/avatar-cache';
import { workspaceLetterTile } from '@/lib/workspace-identity';
import { loadImage } from './paint/texture';

/** A picture must not wait for a logo that is slow to come. */
const LOGO_PATIENCE_MS = 2000;
/** With less of it filled than this, a logo is a bare mark and needs something behind it. */
const BARE_MARK = 0.7;

/** Only from the avatar cache: a picture drawn from another site's image can never be saved. */
async function loadLogo(logo: string): Promise<HTMLImageElement | null> {
  let timer = 0;
  const patience = new Promise<null>((resolve) => {
    timer = window.setTimeout(() => resolve(null), LOGO_PATIENCE_MS);
  });
  try {
    const found = resolveAvatarEntry(logo).then((entry) => entry && loadImage(entry.blobUrl));
    return (await Promise.race([found, patience])) ?? null;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

function canvasOf(size: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d');
  if (!g) throw new Error('Image rendering failed');
  g.imageSmoothingQuality = 'high';
  return [canvas, g];
}

function filledShare(image: HTMLImageElement): number {
  const [, g] = canvasOf(16);
  g.drawImage(image, 0, 0, 16, 16);
  const { data } = g.getImageData(0, 0, 16, 16);
  let filled = 0;
  for (let i = 3; i < data.length; i += 4) filled += data[i]!;
  return filled / (255 * 256);
}

/** The workspace's icon as the sidebar has it, for pictures: its logo, or its letter. */
export async function drawWorkspaceTile(
  { name, logo }: StoryWorkspace,
  size: number
): Promise<HTMLCanvasElement> {
  const [canvas, g] = canvasOf(size);
  g.beginPath();
  g.roundRect(0, 0, size, size, size * 0.25);
  g.clip();
  const image = logo ? await loadLogo(logo) : null;
  if (image) {
    const bare = filledShare(image) < BARE_MARK;
    if (bare) {
      g.fillStyle = '#fffdf7';
      g.fillRect(0, 0, size, size);
    }
    const { naturalWidth: w, naturalHeight: h } = image;
    /* A photograph fills the tile; a bare mark is shown whole. */
    const scale = bare ? (size * 0.8) / Math.max(w, h) : size / Math.min(w, h);
    g.drawImage(image, (size - w * scale) / 2, (size - h * scale) / 2, w * scale, h * scale);
    return canvas;
  }
  const tile = workspaceLetterTile(name);
  if (!tile) return canvas;
  g.fillStyle = tile.background;
  g.fillRect(0, 0, size, size);
  g.fillStyle = tile.color;
  g.font = `600 ${size * 0.54}px ${getComputedStyle(document.body).fontFamily || 'sans-serif'}`;
  g.textAlign = 'center';
  g.textBaseline = 'alphabetic';
  const { actualBoundingBoxAscent: up, actualBoundingBoxDescent: down } = g.measureText(
    tile.letter
  );
  g.fillText(tile.letter, size / 2, (size + up - down) / 2);
  return canvas;
}
