import { lodyMark } from './art';
import { loadImage } from './paint/texture';

const ADDRESS = 'lody.ai';

export type Sign = (
  g: CanvasRenderingContext2D,
  at: {
    readonly x: number;
    /** Where the letters stand. */
    readonly y: number;
    readonly size: number;
    /** Which part of it lies at `x`. */
    readonly align: 'center' | 'right';
    readonly opacity?: number;
    /** On the white of a print instead of on paint. */
    readonly ink?: string;
  }
) => void;

/** Where Lody can be found, small, on every picture and film that leaves this device. */
export async function prepareSign(): Promise<Sign> {
  const mark = await loadImage(lodyMark);
  const font = getComputedStyle(document.body).fontFamily || 'sans-serif';
  return (g, { x, y, size, align, opacity = 1, ink }) => {
    if (opacity <= 0) return;
    g.save();
    g.globalAlpha = 0.85 * opacity;
    g.font = `500 ${size}px ${font}`;
    g.textAlign = 'left';
    g.textBaseline = 'alphabetic';
    g.fillStyle = ink ?? '#fbf5e8';
    if (!ink) {
      g.shadowColor = 'rgb(8 14 28/.55)';
      g.shadowBlur = size * 0.4;
    }
    const icon = size * 1.2;
    const width = icon + size * 0.24 + g.measureText(ADDRESS).width;
    const left = align === 'center' ? x - width / 2 : x - width;
    g.drawImage(mark, left, y - size * 0.96, icon, icon);
    g.fillText(ADDRESS, left + icon + size * 0.24, y);
    g.restore();
  };
}

/** Under the card, on the painting. A picture and a film of any size have it in the same place. */
export function signCard(g: CanvasRenderingContext2D, sign: Sign, opacity = 1): void {
  const { width, height } = g.canvas;
  sign(g, { x: width / 2, y: height * 0.955, size: height * 0.017, align: 'center', opacity });
}
