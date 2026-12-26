import { dice } from '../paint/composition';
import { clamp, ease } from './timeline';

/** Positions are painting units from the middle of the paper, so boats stay put as it moves. */
type Boat = {
  readonly element: HTMLElement;
  readonly width: number;
  readonly x: number;
  readonly y: number;
  readonly exitX: number;
  readonly exitY: number;
  readonly delay: number;
  readonly speed: number;
};

export type FleetGeometry = {
  readonly stageWidth: number;
  readonly stageHeight: number;
  readonly paperWidth: number;
  readonly paperHeight: number;
  readonly unit: number;
  readonly portrait: boolean;
  /** Paper zoom while the boats are on it, and the point it is centred on. */
  readonly zoom: number;
  readonly centre: { readonly x: number; readonly y: number };
};

/** Where the middle of the paper is on the stage, in pixels from the stage's own middle. */
export type PaperView = { readonly x: number; readonly y: number; readonly zoom: number };

/** How far below the middle of the stage the folded boat touches the water, in stage heights. */
export const TOUCHDOWN = 0.1;

const SMALL_FLEET = 6;
const HARBOUR: readonly (readonly [number, number])[] = [
  [0.27, 0.5],
  [0.74, 0.66],
  [0.22, 0.78],
  [0.8, 0.44],
];

/** One boat per merged pull request. They settle, then leave one after another. */
export class Fleet {
  private boats: readonly Boat[] = [];
  private unit = 1;
  private halfPaper = 1;
  private stageHeight = 1;
  /** Where the folded boat came down on the paper, so the painted one takes over in place. */
  private berth: { readonly x: number; readonly y: number; readonly width: number } | null = null;
  /** Which way they sail: 1 is right. */
  direction: 1 | -1 = 1;
  /** Screen width of the boat folded from the letter. */
  leadWidth = 200;

  constructor(
    private readonly container: HTMLElement,
    private readonly elements: readonly HTMLElement[],
    private readonly still: boolean
  ) {}

  arrange(g: FleetGeometry): void {
    const roll = dice(77);
    const count = this.elements.length;
    const toPaper = 1 / (g.unit * g.zoom);
    this.unit = g.unit;
    this.halfPaper = g.paperWidth / 2 / g.unit;
    this.stageHeight = g.stageHeight;
    this.berth = null;
    this.direction = g.centre.x > 0 ? -1 : 1;
    const half = g.paperHeight / 2 / g.unit - 0.05;
    this.boats = this.elements.map((element, i) => {
      let sx = 0.5;
      let sy = 0.6;
      if (i > 0 && count < SMALL_FLEET) [sx, sy] = HARBOUR[i - 1]!;
      else if (i > 0) {
        const angle = i * 2.39996;
        const reach = Math.sqrt(i / count);
        sx = 0.5 + Math.cos(angle) * reach * 0.44;
        sy = 0.6 + Math.sin(angle) * reach * 0.3;
      }
      sx += (roll() - 0.5) * 0.03;
      const scale = i === 0 ? 1 : count < SMALL_FLEET ? 0.72 : 0.34 + 0.2 * roll();
      const full = g.portrait ? 0.36 * g.stageWidth : clamp(0.21 * g.stageWidth, 190, 300);
      const width = ((scale * full) / g.zoom) * (count >= SMALL_FLEET && i === 0 ? 0.8 : 1);
      const x = g.centre.x + (sx - 0.5) * g.stageWidth * toPaper;
      const y = g.centre.y + (sy - 0.5) * g.stageHeight * toPaper;
      element.style.width = `${width}px`;
      return {
        element,
        width,
        x,
        y,
        exitX: this.direction * (this.halfPaper + 0.1),
        exitY: clamp(y - 0.16 - 0.22 * roll(), -half, half) + (roll() - 0.5) * 0.12,
        delay: i * (count < SMALL_FLEET ? 1100 : 150) + roll() * 300,
        speed: 15000 + roll() * 5000,
      };
    });
    this.leadWidth = (this.boats[0]?.width ?? 0) * g.zoom;
  }

  /**
   * `sailing` is how long ago the folded boat touched the water, and `view` is the close-up
   * it came down in, if there was one.
   */
  sail(landed: boolean, sailing: number, paperTransform: string, view: PaperView | null): void {
    this.container.style.transform = paperTransform;
    if (!landed) this.berth = null;
    else if (!this.berth && view) {
      const scale = this.unit * view.zoom;
      this.berth = {
        x: -view.x / scale,
        y: (TOUCHDOWN * this.stageHeight - view.y) / scale,
        width: this.leadWidth / view.zoom,
      };
    }
    this.boats.forEach((painted, i) => {
      const boat = i === 0 && this.berth ? { ...painted, ...this.berth } : painted;
      const { element, width } = boat;
      if (i === 0) element.style.width = `${width}px`;
      const entry = 250 + (1700 * i) / this.boats.length;
      const here = i > 0 ? ease(sailing, entry, entry + 700) : landed ? 1 : 0;
      const arriving = i > 0 && !this.still ? Math.pow(1 - clamp((sailing - entry) / 2300), 3) : 0;
      const t = this.still ? 0 : Math.max(0, sailing - 3300 - boat.delay) / boat.speed;
      const away = ((t * t) / (t + 0.12)) * 1.12;
      const x = boat.x + (boat.exitX - boat.x) * away - this.direction * arriving * 0.2;
      const y =
        boat.y +
        (boat.exitY - boat.y) * away +
        arriving * 0.05 +
        Math.sin(away * 7 + i) * 0.012 * Math.min(1, away * 4);
      const toEdge = this.halfPaper - Math.abs(x);
      const leaving = Math.sign(x) === this.direction ? clamp(toEdge / 0.06) : 1;
      const opacity = here * leaving;
      element.style.opacity = String(opacity);
      element.style.visibility = opacity > 0.01 ? 'visible' : 'hidden';
      if (opacity <= 0.01) return;
      element.style.transform = `translate(${x * this.unit - width / 2}px,${y * this.unit - width * 0.45}px) scale(${1 - 0.45 * Math.min(1, away)}) scaleX(${-this.direction})`;
      element.style.setProperty(
        '--wake',
        String(Math.max(clamp(away * 9), clamp(arriving * 3) * 0.8))
      );
    });
  }
}
