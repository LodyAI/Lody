import type { SinceYouCameStory } from '@/lib/annual-review';
import {
  aimAt,
  composePainting,
  DAILY_STROKES,
  paintUnit,
  type PaintedDay,
  type PaintingInput,
  type Wash,
} from '../paint/composition';
import { layPlainWash } from '../paint/plain-wash';
import { SceneRenderer, windowView, type JellyfishFrame, type WindowFrame } from '../paint/scene';
import { WatercolorPainter, type LivePainting, type PaintOptions } from '../paint/watercolor';
import type { CalendarGrid } from './calendar-grid';
import type { DayFrame } from './day-frames';
import { Fleet, type PaperView } from './fleet';
import { drawJellyfish, Jellyfish, type JellyfishPose } from './jellyfish';
import { foldPaperBoat, type PaperBoatParts } from './paper-boat';
import {
  clamp,
  ease,
  createReel,
  keyframes,
  mix,
  mixLog,
  Passage,
  SCROLL_PER_UNIT,
  stillAt,
  WINDOW_LENGTH,
  WINDOW_START,
} from './timeline';

export type FilmArt = {
  readonly skies: readonly [dawn: string, day: string, dusk: string, night: string];
  readonly wall: string;
  readonly jellyfish: readonly [pale: string, blue: string, coral: string];
};

export type FilmInput = {
  readonly root: HTMLElement;
  readonly scroller: HTMLElement;
  readonly story: SinceYouCameStory;
  readonly grid: CalendarGrid;
  readonly frames: readonly DayFrame[];
  readonly dark: boolean;
  readonly still: boolean;
  readonly art: FilmArt;
  /** Words for the days a reader points at. Asked every time, so hiding names takes effect. */
  readonly describe: (from: number, to: number) => { title: string; lines: readonly string[] };
  /** While the painting repaints itself, the days it has reached; `null` when it is done. */
  readonly onReplay: (days: { readonly from: number; readonly to: number } | null) => void;
  /** This device has no way to paint, so there is nothing to replay or save. */
  readonly onPlain: () => void;
};

/** The reader's mug in the window painting: centre, rim width, and how far down the water is. */
const MUG = { x: 0.4623, y: 0.731, rim: 0.0843, foot: 0.0135 };
/** Longest side of the painting's canvas. */
const MOST_CANVAS = 3400;

export const toPaintingInput = (story: SinceYouCameStory): PaintingInput => ({
  days: story.days,
  peakIndex: story.peakIndex,
  seed: story.seed,
});

/** How long the light takes to change from one look out of the window to the next. */
const LIGHT_TURNS_MS = 950;
/** The window is painted in 1248 pixels. Drawn much finer it costs more and shows no more. */
const MOST_WINDOW = 1900;
/** Least time between two drawings of what moves by itself: every frame, but 60 a second is plenty. */
const DRAW_EVERY_MS = 12;
/** The whole painting is painted while the page is under water, long before it is seen. */
const PAINTING_FROM = 2.35;
/** Scrolling back, it stays until the first stroke is wanted alone again. */
const PAINTING_UNTIL = 1.6;
/** The boats are met up close until here; then the camera pulls back to the whole painting. */
const CLOSE_UP_ENDS = 10.9;

/** Drops thrown clear of it: where they fall and how large, against its radius. */
const SPLASHES: readonly (readonly [x: number, y: number, size: number])[] = [
  [-0.98, -0.62, 0.05],
  [-1.12, -0.5, 0.024],
  [-0.72, -0.96, 0.034],
  [-1.3, 0.72, 0.045],
  [-1.46, 0.6, 0.02],
];
/** How long the first water takes to run across the page. Most of it happens under the dive. */
const FLOOD_MS = 2400;
/** Lets the last of the way in be seen first. */
const REST_AFTER_MS = 400;
/** On the dark sheet a whole stage of paint would glare. */
const FLOOD_AT_NIGHT = 0.68;

/**
 * The first day's stroke, so close that it fills the stage, with more of the same
 * paint laid into it while it is wet. The left stays paper, for the words.
 */
function floodWashes(
  first: Wash,
  stage: { readonly width: number; readonly height: number },
  [x, y]: readonly [number, number],
  radius: number
): Wash[] {
  const pool = (dx: number, dy: number, size: number, more: Partial<Wash>): Wash =>
    aimAt({ ...first, peak: false, ...more }, stage, {
      x: x + dx * radius,
      y: y + dy * radius,
      radius: size * radius,
    });
  /* Coral is strong enough thin. */
  const deep = first.load * (first.peak ? 0.62 : 1);
  return [
    pool(0, 0, 1, { load: deep * 1.2 }),
    /* Thin water running out along the foot of the page. */
    pool(-1.25, 1.02, 0.66, { seed: 0.81, load: deep * 0.42, wet: 0.7, rot: 1.2, asp: 1.5 }),
    pool(0.62, -0.7, 0.86, { seed: 0.12, load: deep * 0.95, wet: 0.3, rot: 4.4 }),
    pool(0.5, 0.74, 0.92, { seed: 0.67, load: deep * 1.25, wet: 0.2, rot: 2.1 }),
    pool(0.95, 0.1, 0.62, { seed: 0.44, load: deep * 1.1, wet: 0.45, rot: 5.3 }),
    ...SPLASHES.map(([dx, dy, size], i) =>
      pool(dx, dy, size, { seed: (i * 0.37 + 0.09) % 1, load: deep, wet: 0.1, rot: i, back: 0 })
    ),
  ];
}

/** Between two pieces of work, lets the page draw. */
const breath = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));

/** Shifts the paper no further than keeps it covering the stage. */
const keepCovered = (shift: number, paper: number, stage: number): number => {
  const slack = Math.max(0, (paper - stage) / 2);
  return clamp(shift, -slack, slack);
};

type Cup = readonly [x: number, y: number, diameter: number];
const CUPS_FEW: readonly Cup[] = [
  [-262, 74, 256],
  [18, 122, 214],
  [250, 52, 170],
];
const CUPS_MANY: readonly Cup[] = [
  [-292, 72, 232],
  [-62, 112, 196],
  [128, 30, 152],
  [268, 140, 136],
  [392, 18, 128],
];
const CUPS_PORTRAIT: readonly Cup[] = [
  [-215, -225, 390],
  [215, -20, 350],
  [-215, 240, 280],
  [190, 410, 240],
  [-120, 610, 230],
];

type Geometry = {
  readonly vw: number;
  readonly vh: number;
  readonly paperWidth: number;
  readonly paperHeight: number;
  readonly portrait: boolean;
  readonly unit: number;
  readonly washes: readonly Wash[];
  readonly firstWash: Wash;
  /** The first day's paint seen from inside: it runs off the stage. */
  readonly flood: readonly Wash[];
  readonly floodPoint: readonly [number, number];
  readonly cover: number;
  readonly openingZoom: number;
  readonly fleetZoom: number;
  readonly firstCell: readonly [number, number];
  readonly firstRadius: number;
  readonly peakCell: readonly [number, number];
  readonly peakRadius: number;
  readonly lastCell: readonly [number, number];
  readonly dabs: readonly Wash[];
  readonly dabCells: readonly (readonly [number, number])[];
  readonly coral: Wash | null;
  readonly coralPoint: readonly [number, number];
  readonly coralRadius: number;
  readonly cups: readonly Cup[];
  readonly letter: readonly [number, number];
};

/**
 * Plays the page as one continuous shot. Scrolling moves the camera; passages
 * that need time, like ink or folding, play once they are reached. It writes
 * styles straight to the elements React rendered, and never touches their text.
 */
export class Film {
  private readonly painter = new WatercolorPainter();
  private readonly calendarPainter = new WatercolorPainter();
  private readonly floodPainter = new WatercolorPainter();
  private readonly scenes: SceneRenderer[] = [];
  private paintWindow: ((canvas: HTMLCanvasElement, frame: WindowFrame) => void) | null = null;
  private paintJellyfish: ((frame: JellyfishFrame) => void) | null = null;

  private readonly parts;
  private readonly jellyfish: Jellyfish;
  private readonly fleet: Fleet;
  private readonly ink = new Passage(8.36, 9.05, 3000);
  private readonly folding = new Passage(9.3, 10.3, 5000);
  private readonly resize: ResizeObserver;
  private readonly listeners = new AbortController();

  private geometry!: Geometry;
  private painting: LivePainting | null = null;
  private calendarPainting: LivePainting | null = null;
  private floodPainting: LivePainting | null = null;
  private calendarStarted = false;
  private job = 0;
  private disposed = false;
  /** The whole painting is on the paper, not only its first stroke. */
  private whole = false;
  private moveOn = () => {};
  private readonly movedOn = new Promise<void>((resolve) => {
    this.moveOn = resolve;
  });
  private approachWindow = () => {};
  /** The first scenes are ready, or the reader is on the way to the window already. */
  private readonly windowNear = new Promise<void>((resolve) => {
    this.approachWindow = resolve;
  });
  private replaying = false;
  private raf = 0;
  private resizeTimer = 0;
  private last = 0;
  private position: number | null = null;
  private elapsed = 16;
  private sailing = 0;
  private readonly reel: ReturnType<typeof createReel>;
  private frameIndex = -1;
  private frameBefore = 0;
  private frameBlend = 1;
  /** Hour outside the window. It passes through every light between two frames. */
  private skyHour = 0;
  private skyHourBefore = 0;
  private windowDrawnAt = 0;
  private teaDrawnAt = 0;
  private inkDrawnAt = 0;
  private picked = -1;
  private sharpness = Math.min(devicePixelRatio || 1, 1.5);
  private windowDensity = 1;
  private windowEvery = DRAW_EVERY_MS;
  private frameTime = 33;
  /** What this display and machine manage when nothing much is drawn. */
  private bestFrameTime = 33;

  constructor(private readonly input: FilmInput) {
    this.parts = this.collectParts();
    const { parts } = this;
    this.jellyfish = new Jellyfish(
      parts.jellyfish,
      parts.jellyfishCanvas,
      parts.young,
      input.still
    );
    this.fleet = new Fleet(parts.fleet, parts.boats, input.still);
    this.reel = createReel(input.frames.length);
    parts.film.style.height = `${(this.reel.length * SCROLL_PER_UNIT + 1) * 100}cqh`;
    const side = Math.round(840 * Math.min(this.sharpness, 1.25));
    parts.jellyfishCanvas.width = parts.jellyfishCanvas.height = side;
    this.geometry = this.measure();
    this.listen();

    let width = parts.stage.clientWidth;
    let height = parts.stage.clientHeight;
    this.resize = new ResizeObserver(() => {
      const next = [parts.stage.clientWidth, parts.stage.clientHeight] as const;
      if (Math.abs(next[0] - width) < 1 && Math.abs(next[1] - height) < 1) return;
      if (!next[0] || !next[1]) return;
      [width, height] = next;
      window.clearTimeout(this.resizeTimer);
      this.resizeTimer = window.setTimeout(() => {
        this.sizeWindow();
        void this.startPainting();
      }, 200);
    });
    this.resize.observe(parts.stage);
    void this.open();
  }

  /**
   * The first scene is up before anything else is touched: it is being uncovered
   * while the rest is still paint in its tubes. The rest follows once nothing is
   * moving, or as soon as the reader moves on.
   */
  private async open(): Promise<void> {
    await Promise.all([this.startScene(), this.startPainting()]);
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.tick);
  }

  dispose(): void {
    this.disposed = true;
    this.moveOn();
    this.approachWindow();
    cancelAnimationFrame(this.raf);
    window.clearTimeout(this.resizeTimer);
    this.listeners.abort();
    this.resize.disconnect();
    this.painting?.stop();
    this.calendarPainting?.stop();
    this.floodPainting?.stop();
    this.painter.dispose();
    this.calendarPainter.dispose();
    this.floodPainter.dispose();
    for (const scene of this.scenes) scene.dispose();
  }

  /** Nothing is moving any more, so what lies further down can be got ready. */
  prepareRest(): void {
    window.setTimeout(this.moveOn, REST_AFTER_MS);
  }

  /** Goes back to the whole painting and paints it again from the first day. */
  replay(): void {
    const { film } = this.parts;
    this.pick(-1);
    this.input.scroller.scrollTo({
      top: film.offsetTop + film.offsetHeight - this.input.scroller.clientHeight,
      behavior: this.input.still ? 'instant' : 'smooth',
    });
    if (this.input.still || !this.painting) return;
    this.replaying = true;
    this.painting.replay(this.geometry.washes.length < 40 ? 6500 : 10000);
  }

  private collectParts() {
    const { root } = this.input;
    const all = (name: string): HTMLElement[] => [
      ...root.querySelectorAll<HTMLElement>(`[data-part="${name}"]`),
    ];
    const one = <T extends HTMLElement = HTMLElement>(name: string): T => {
      const element = root.querySelector<T>(`[data-part="${name}"]`);
      if (!element) throw new Error(`The film is missing its ${name}`);
      return element;
    };
    const boat: PaperBoatParts = {
      paper: one('origami'),
      flap: one('origami-flap'),
      hat: one('hat'),
      hatLeft: one('hat-left'),
      hatRight: one('hat-right'),
      hatBrim: one('hat-brim'),
      dry: one('boat-dry'),
      afloat: one('boat-afloat'),
    };
    return {
      film: root,
      stage: one('stage'),
      pool: one('pool'),
      paper: one('paper'),
      painting: one<HTMLCanvasElement>('painting'),
      veil: one<HTMLCanvasElement>('veil'),
      flood: one<HTMLCanvasElement>('flood'),
      paintingTip: one('painting-tip'),
      fleet: one('fleet'),
      boats: all('fleet-boat'),
      calendar: one('calendar'),
      calendarInner: one('calendar-inner'),
      cellGrid: one('cells'),
      cells: new Map(all('cell').map((cell) => [Number(cell.dataset.day), cell])),
      dabs: one<HTMLCanvasElement>('dabs'),
      calendarTip: one('calendar-tip'),
      legend: all('legend-dab') as HTMLCanvasElement[],
      coral: one<HTMLCanvasElement>('coral'),
      sea: one('sea'),
      world: one('world'),
      window: one<HTMLCanvasElement>('window'),
      skies: all('sky'),
      desk: one('desk'),
      desktop: one('desktop'),
      wood: one('wood'),
      lamp: one('lamp'),
      cups: all('cup'),
      cupLabels: all('cup-label'),
      cupBody: one('cup-body'),
      tea: one<HTMLCanvasElement>('tea'),
      letter: one('letter'),
      sheet: one('sheet'),
      pages: all('page'),
      replies: all('reply'),
      letterJellyfish: one<HTMLCanvasElement>('letter-jellyfish'),
      water: one('water'),
      jellyfish: one('jellyfish'),
      jellyfishCanvas: one<HTMLCanvasElement>('jellyfish-canvas'),
      young: all('young') as HTMLCanvasElement[],
      heroText: one('text-hero'),
      onward: one('onward'),
      dayText: one('text-day'),
      dayFrames: all('day-frame'),
      cupsText: one('text-cups'),
      boatsText: one('text-boats'),
      boatsTitle: one('text-boats-title'),
      boat,
    };
  }

  private sizeWindow(): void {
    const { stage, window: canvas } = this.parts;
    const long = Math.max(stage.clientWidth, stage.clientHeight);
    this.windowDensity = Math.min(this.sharpness, MOST_WINDOW / long);
    canvas.width = Math.round(stage.clientWidth * this.windowDensity);
    canvas.height = Math.round(stage.clientHeight * this.windowDensity);
    this.windowDrawnAt = 0;
  }

  /* ---------------------------------------------------------------- layout */

  private measure(): Geometry {
    const { parts, input } = this;
    const { story, dark } = input;
    const vw = parts.stage.clientWidth;
    const vh = parts.stage.clientHeight;
    const paperWidth = parts.paper.offsetWidth;
    const paperHeight = parts.paper.offsetHeight;
    const portrait = paperWidth < paperHeight;
    const unit = portrait ? paperWidth : paperHeight;
    const look = { portrait, dark };
    const painting = toPaintingInput(story);
    const washes = composePainting(painting, look);
    const firstWash = washes.find((wash) => wash.n === 0) ?? washes[0]!;
    const cover = Math.max(vw / paperWidth, vh / paperHeight);
    const floodPoint = portrait
      ? ([0.54 * vw, 0.7 * vh] as const)
      : ([0.77 * vw, 0.5 * vh] as const);
    const floodRadius = portrait ? 0.3 * vh : Math.max(0.52 * vh, 0.27 * vw);

    const centreOf = (element: HTMLElement): [number, number] => {
      let x = element.offsetWidth / 2;
      let y = element.offsetHeight / 2;
      let at: HTMLElement | null = element;
      while (at && at !== parts.stage) {
        x += at.offsetLeft;
        y += at.offsetTop;
        at = at.offsetParent as HTMLElement | null;
      }
      return [x, y];
    };
    const few = input.grid.layout === 'few';
    /* Few days leave room for a number under each dab. */
    const lift = few ? 6 : 0;
    const radiusOf = (cell: HTMLElement, sessions: number): number =>
      cell.offsetWidth *
      Math.min(0.72, few ? 0.37 + 0.065 * Math.sqrt(sessions) : 0.46 + 0.06 * Math.sqrt(sessions));
    const cellPoint = (index: number): [number, number] => {
      const [x, y] = centreOf(parts.cells.get(index)!);
      return [x, y - lift];
    };

    /* The calendar uses each day's own stroke from the painting, laid out by date. */
    const dabs: Wash[] = [];
    const dabCells: [number, number][] = [];
    let peakDab: Wash | null = null;
    let coralSource: Wash | null = null;
    const bleed = -parts.dabs.offsetLeft;
    const dabCanvas = { width: parts.dabs.offsetWidth, height: parts.dabs.offsetHeight };
    const visited = [...parts.cells.keys()]
      .filter((index) => story.days[index])
      .sort((a, b) => a - b);
    for (const index of visited) {
      const day = story.days[index]!;
      const cell = parts.cells.get(index)!;
      const wash = this.dayWash(painting, index, look);
      const aimed = aimAt({ ...wash, peak: index === story.peakIndex }, dabCanvas, {
        x: cell.offsetLeft + cell.offsetWidth / 2 + bleed,
        y: cell.offsetTop + cell.offsetHeight / 2 + bleed - lift,
        radius: radiusOf(cell, day.sessions),
      });
      if (index === story.peakIndex) {
        peakDab = aimed;
        coralSource = wash;
      } else {
        dabs.push(aimed);
        dabCells.push(cellPoint(index));
      }
    }
    if (peakDab) dabs.push(peakDab);

    /* Whoever came before the calendar begins enters it at its first day. */
    const firstVisible = visited[0]!;
    const peakVisible = parts.cells.has(story.peakIndex) ? story.peakIndex : visited.at(-1)!;
    const lastDay = story.days.length - 1;

    const cupScale = (portrait ? vw : Math.min(vw, vh * 1.6)) / 1000;
    const layout = portrait ? CUPS_PORTRAIT : parts.cups.length > 3 ? CUPS_MANY : CUPS_FEW;
    const cups = layout
      .slice(0, parts.cups.length)
      .map(([x, y, d]): Cup => [x * cupScale, y * cupScale, d * cupScale]);
    parts.cups.forEach((cup, i) => {
      const [x, y, d] = cups[i]!;
      cup.style.width = cup.style.height = `${d}px`;
      cup.style.left = `${x - d / 2}px`;
      cup.style.top = `${y - d / 2}px`;
    });
    const letter = portrait
      ? ([0, vh / 2 + parts.sheet.offsetHeight / 2 - 46] as const)
      : ([vw / 2 + parts.sheet.offsetWidth / 2 - 34 * cupScale, 18 * cupScale] as const);
    const plank = (portrait ? 2600 : 1500) * cupScale;
    Object.assign(parts.wood.style, {
      left: `${(portrait ? -1300 : -1080) * cupScale}px`,
      width: `${plank * 2}px`,
      top: `${-vh * 3.2}px`,
      height: `${letter[1] + vh * 4.7}px`,
      backgroundSize: `${plank * 2}px auto`,
    });

    const fleetZoom = Math.max(cover * 1.25, portrait ? 2 : 2.3);
    const scale = unit * fleetZoom;
    this.fleet.arrange({
      stageWidth: vw,
      stageHeight: vh,
      paperWidth,
      paperHeight,
      unit,
      portrait,
      zoom: fleetZoom,
      /* What the close-up really is centred on, once it has been kept off the paper's edge. */
      centre: {
        x: -keepCovered(-firstWash.x * scale, paperWidth * fleetZoom, vw) / scale,
        y: -keepCovered(-firstWash.y * scale, paperHeight * fleetZoom, vh) / scale,
      },
    });

    return {
      vw,
      vh,
      paperWidth,
      paperHeight,
      portrait,
      unit,
      washes,
      firstWash,
      cover,
      openingZoom: floodRadius / (firstWash.r * unit),
      flood: floodWashes(firstWash, { width: vw, height: vh }, floodPoint, floodRadius),
      floodPoint,
      fleetZoom,
      firstCell: cellPoint(firstVisible),
      firstRadius: radiusOf(parts.cells.get(firstVisible)!, story.days[firstVisible]!.sessions),
      peakCell: cellPoint(peakVisible),
      peakRadius: radiusOf(parts.cells.get(peakVisible)!, story.days[peakVisible]!.sessions),
      lastCell: centreOf(parts.cells.get(lastDay)!),
      dabs,
      dabCells: dabCells.length > 0 ? dabCells : [cellPoint(peakVisible)],
      coral: coralSource,
      coralPoint: portrait
        ? [0.66 * vw, 0.42 * vh]
        : [Math.min(0.68 * vw, vw / 2 + 330), 0.44 * vh],
      coralRadius: portrait ? 0.3 * vw : 0.3 * Math.min(vh, vw * 0.62),
      cups,
      letter,
    };
  }

  /** The stroke a day has in the painting; past the daily ones, the stroke it would have had. */
  private dayWash(
    painting: PaintingInput,
    index: number,
    look: { portrait: boolean; dark: boolean }
  ): Wash {
    const slot = index % DAILY_STROKES;
    const own = index < DAILY_STROKES;
    const days: PaintedDay[] = Array.from({ length: slot + 1 }, (_, i) =>
      i === slot ? painting.days[index]! : null
    );
    const washes = composePainting(
      {
        days,
        peakIndex: index === painting.peakIndex ? slot : -1,
        seed: own ? painting.seed : painting.seed + index,
      },
      look
    );
    return washes[0]!;
  }

  /* -------------------------------------------------------------- painting */

  /** Resolves once the first scene is being painted. */
  private async startPainting(): Promise<void> {
    const job = ++this.job;
    const { parts, input } = this;
    const stale = () => this.disposed || job !== this.job;
    this.painting?.stop();
    this.calendarPainting?.stop();
    this.floodPainting?.stop();
    this.painting = this.calendarPainting = this.floodPainting = null;
    this.calendarStarted = false;
    this.whole = false;
    this.pick(-1);
    const g = (this.geometry = this.measure());
    const options: PaintOptions = {
      seed: input.story.seed,
      dark: input.dark,
      transparent: true,
    };
    const orPlainly = () => {
      if (!stale() && !this.painting) this.paintPlainly();
    };
    try {
      await this.floodPainter.prepare();
      if (stale()) return;
      const q = Math.min(devicePixelRatio || 1, 1.5);
      parts.flood.width = Math.round(g.vw * q);
      parts.flood.height = Math.round(g.vh * q);
      this.floodPainting = this.floodPainter.live(parts.flood, g.flood, options);
      if (input.still) this.floodPainting.show(g.flood.length);
      else this.floodPainting.paintTo(g.flood.length, FLOOD_MS);
    } catch {
      orPlainly();
      return;
    }
    void this.paintRest(g, options, stale)
      .catch(orPlainly)
      .then(() => {
        if (!stale()) this.approachWindow();
      });
  }

  /** Everything further down the page. */
  private async paintRest(g: Geometry, options: PaintOptions, stale: () => boolean): Promise<void> {
    const { parts, input } = this;
    await this.movedOn;
    if (stale()) return;
    const q = Math.min(devicePixelRatio || 1, 1.5);
    await this.calendarPainter.prepare();
    if (stale()) return;
    parts.dabs.width = Math.round(parts.dabs.offsetWidth * q);
    parts.dabs.height = Math.round(parts.dabs.offsetHeight * q);
    this.calendarPainting = this.calendarPainter.live(parts.dabs, g.dabs, options);
    this.calendarPainting.ready(1);

    await breath();
    if (stale()) return;
    await this.painter.prepare();
    if (stale()) return;
    const long = Math.max(g.paperWidth, g.paperHeight);
    const density = Math.min(
      MOST_CANVAS / long,
      Math.max(1.9, Math.min(devicePixelRatio || 1, 2) * 1.35)
    );
    parts.painting.width = Math.round(g.paperWidth * density);
    parts.painting.height = Math.round(g.paperHeight * density);
    this.painting = this.painter.live(parts.painting, g.washes, options, (wash) => {
      if (this.replaying) input.onReplay({ from: wash.from, to: wash.to });
    });

    /* The rest is further down and waits for the water, whose painter is free after that. */
    const patience = performance.now() + 10_000;
    do await breath();
    while (!stale() && !this.floodPainting?.isDone() && performance.now() < patience);
    if (stale()) return;
    this.floodPainting?.stop();
    this.floodPainting = null;
    const painter = this.floodPainter;
    if (g.coral) {
      parts.coral.width = Math.round(g.vw * q);
      parts.coral.height = Math.round(g.vh * q);
      const aimed = aimAt(
        { ...g.coral, peak: true },
        { width: g.vw, height: g.vh },
        { x: g.coralPoint[0], y: g.coralPoint[1], radius: g.coralRadius }
      );
      if (!(await painter.paint(parts.coral, [aimed], options, stale))) return;
    }
    const look = { portrait: g.portrait, dark: input.dark };
    for (const canvas of parts.legend) {
      const pigment = Number(canvas.dataset.pigment) as 0 | 1 | 2 | 3;
      const [dab] = composePainting(
        { days: [{ sessions: 2, pigment }], peakIndex: -1, seed: 40 + pigment },
        look
      );
      const aimed = aimAt(dab!, canvas, { x: 33, y: 33, radius: 25 });
      if (stale() || !(await painter.paint(canvas, [aimed], options, stale))) return;
    }
  }

  /** Without WebGL: the same places and colors, laid with plain canvas layers. */
  private paintPlainly(): void {
    const { parts, input } = this;
    const g = this.geometry;
    const q = Math.min(devicePixelRatio || 1, 1.5);
    const stain = (canvas: HTMLCanvasElement, washes: readonly Wash[], w: number, h: number) => {
      canvas.width = Math.round(w * q);
      canvas.height = Math.round(h * q);
      const context = canvas.getContext('2d');
      if (!context) return;
      const unit = paintUnit(canvas.width, canvas.height);
      for (const wash of washes) {
        const [cx, cy, zoom] = wash.cam ?? [0, 0, 1];
        const x = canvas.width / 2 + ((wash.x - cx) / zoom) * unit;
        const y = canvas.height / 2 + ((wash.y - cy) / zoom) * unit;
        const r = (wash.r / zoom) * unit;
        layPlainWash(context, wash, { x, y, radius: r });
      }
    };
    stain(parts.dabs, g.dabs, parts.dabs.offsetWidth, parts.dabs.offsetHeight);
    stain(parts.flood, g.flood, g.vw, g.vh);
    for (const canvas of parts.legend) {
      const pigment = Number(canvas.dataset.pigment) as 0 | 1 | 2 | 3;
      const [dab] = composePainting(
        { days: [{ sessions: 2, pigment }], peakIndex: -1, seed: 40 + pigment },
        { portrait: g.portrait, dark: input.dark }
      );
      const context = canvas.getContext('2d');
      context?.clearRect(0, 0, canvas.width, canvas.height);
      if (context) layPlainWash(context, dab!, { x: 33, y: 33, radius: 28 });
    }
    if (g.coral) {
      const point = { x: g.coralPoint[0], y: g.coralPoint[1], radius: g.coralRadius };
      stain(parts.coral, [aimAt(g.coral, { width: g.vw, height: g.vh }, point)], g.vw, g.vh);
    }
    let shown = -1;
    const show = (count: number) => {
      if (count === shown) return;
      shown = count;
      const washes = count === 1 ? [g.firstWash] : g.washes;
      stain(parts.painting, washes, g.paperWidth, g.paperHeight);
    };
    this.painting = {
      show,
      ready: show,
      paintTo: () => {},
      replay: () => {},
      settle: () => {},
      setTransparent: () => {},
      painted: () => shown,
      isDone: () => true,
      strokes: () => null,
      stop: () => {},
    };
    input.onPlain();
  }

  /** Resolves once the jellyfish can be drawn. */
  private async startScene(): Promise<void> {
    const { art } = this.input;
    try {
      const scene = new SceneRenderer();
      this.scenes.push(scene);
      const jellyfish = await scene.loadJellyfish(art.jellyfish);
      if (this.disposed) return;
      this.paintJellyfish = (frame) => jellyfish(this.parts.jellyfishCanvas, frame);
      /* Until it is there, and if it never is, the sky images stand in for the window. */
      void this.windowNear
        .then(() => {
          if (this.disposed) throw new Error('The film was put away');
          this.sizeWindow();
          const outside = new SceneRenderer();
          this.scenes.push(outside);
          return outside.loadWindow({ skies: art.skies, wall: art.wall });
        })
        .then(
          (view) => {
            this.paintWindow = view;
          },
          () => {}
        );
    } catch {
      /* The jellyfish holds still. */
      const images = await Promise.all(
        art.jellyfish.map(async (source) => {
          const image = new Image();
          image.src = source;
          await image.decode();
          return image;
        })
      ).catch(() => []);
      if (this.disposed) return;
      this.paintJellyfish = (frame) => {
        const canvas = this.parts.jellyfishCanvas;
        const context = canvas.getContext('2d');
        if (!context) return;
        const w = canvas.width;
        context.clearRect(0, 0, w, w);
        images.forEach((image, i) => {
          if (frame.mix[i]! <= 0.02) return;
          context.globalAlpha = clamp(frame.mix[i]!);
          context.drawImage(image, w / 6, w * 0.18, w / 1.5, w / 1.5);
        });
      };
    }
  }

  /* ------------------------------------------------------------- the shot */

  private readonly tick = (now: number): void => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.tick);
    const raw = now - this.last;
    this.last = now;
    this.elapsed = Math.min(100, raw);
    const { film, world } = this.parts;
    const { scroller, still } = this.input;

    /* The window covers the whole stage; on a slow machine it gives up sharpness, not frames. */
    if (raw < 1000) {
      this.frameTime = this.frameTime * 0.94 + raw * 0.06;
      if (world.style.visibility !== 'visible') {
        this.bestFrameTime = Math.min(this.bestFrameTime, this.frameTime);
      } else if (this.frameTime > clamp(this.bestFrameTime * 1.45, 24, 38)) {
        this.frameTime = this.bestFrameTime;
        if (this.windowDensity > 0.55) {
          this.sharpness = this.windowDensity * 0.75;
          this.sizeWindow();
        } else {
          this.windowEvery = 30;
        }
      }
    }

    const reach = this.geometry.vh * SCROLL_PER_UNIT;
    const wanted = clamp((scroller.scrollTop - film.offsetTop) / reach, 0, this.reel.length);
    if (wanted > 0.02) this.moveOn();
    if (wanted > PAINTING_FROM) this.approachWindow();
    if (this.replaying && (this.painting?.isDone() || wanted < this.reel.length - 0.4)) {
      this.replaying = false;
      this.painting?.settle();
      this.input.onReplay(null);
    }
    /* The camera has a little weight. */
    const from = this.position;
    let position =
      from === null || still || Math.abs(wanted - from) > 2.5
        ? wanted
        : from + (wanted - from) * (1 - Math.exp(-this.elapsed / 130));
    if (Math.abs(wanted - position) < 0.0004) position = wanted;
    this.position = position;
    if (film.offsetTop + film.offsetHeight - scroller.scrollTop > -50)
      this.render(this.reel.at(position), now);
  };

  private render(u: number, now: number): void {
    const { parts, geometry: g, input } = this;
    const { still } = input;
    const { vw, vh, portrait } = g;
    const c = still ? stillAt(u) : u;

    /* Fold the letter, then carry the boat back over the mug and set it down. */
    const passage = still ? (c >= 10 ? 1 : 0) : this.folding.at(u, this.elapsed, false);
    const fold = passage < 0.6 ? (passage / 0.6) * 0.8 : 0.8 + ((passage - 0.6) / 0.4) * 0.2;
    const homeward = ease(passage, 0.58, 0.96);
    const landing = ease(passage, 0.76, 0.92);
    const onWater = landing > 0;

    const paper = this.movePaper(c, onWater);
    if (this.painting && !this.replaying) {
      this.whole = u >= PAINTING_FROM || (this.whole && u > PAINTING_UNTIL);
      const count = this.whole ? g.washes.length : 1;
      this.painting.setTransparent(!this.whole);
      if (onWater) this.painting.show(count);
      else this.painting.ready(count);
      parts.paper.dataset.dry = String(!this.whole);
    }

    const zoomIn = ease(c, 1.75, 2.2);
    const cellZoom = mixLog(1, g.coralRadius / g.peakRadius, zoomIn);
    const focus: [number, number] = [
      mix(g.peakCell[0], g.coralPoint[0], zoomIn),
      mix(g.peakCell[1], g.coralPoint[1], zoomIn),
    ];
    this.playCalendar(u, c, zoomIn, cellZoom, focus);

    const dive = clamp((c - 2.3) / 1.75);
    const rise = ease(c, 4.08, 4.6);
    this.dive(c, dive, rise, zoomIn, cellZoom, focus);

    if (passage >= 1 && c > 9.6) this.sailing += this.elapsed;
    else this.sailing = 0;
    this.fleet.sail(
      passage >= 1,
      this.sailing,
      paper.transform,
      c <= CLOSE_UP_ENDS ? paper.view : null
    );

    const windowIn = ease(c, 4.3, 4.6);
    const view = this.lookOutside(u, c, windowIn, now);
    const desk = this.leanOverDesk(c, passage, homeward, view.rimWidth, now);
    this.lookIntoTea(onWater, landing, passage, desk);
    this.readLetter(u, c, fold, desk, now);
    foldPaperBoat(fold, parts.boat, {
      stageHeight: vh,
      portrait,
      boatWidth: this.fleet.leadWidth || 200,
      sheetWidth: parts.sheet.offsetWidth,
      sheetHeight: parts.sheet.offsetHeight,
    });

    this.say(parts.heroText, u, -0.3, 0.55);
    parts.onward.dataset.on = String(u < 0.06);
    this.say(parts.dayText, u, 4.42, 6.8);
    this.say(parts.cupsText, u, 7.42, 8.2);
    this.say(parts.boatsText, u, 9.3, 11.3);
    parts.boatsTitle.style.opacity = still ? '1' : String(ease(this.sailing, 500, 1300));

    const pose = this.poseJellyfish(c, {
      windowIn,
      zoomIn,
      focus,
      dive,
      rise,
      camera: view.camera,
      passage,
    });
    /* It slips behind the mug's rim on its way into the tea. */
    const entering = c > 6.62 && c < 7.2;
    const waterline = (MUG.y + MUG.foot - view.camera[1]) / (view.height / view.camera[2]) + 0.5;
    parts.water.style.clipPath = entering ? `inset(0 0 ${(1 - waterline) * vh}px 0)` : 'none';
    this.jellyfish.swim(pose, now, this.elapsed, vw, this.paintJellyfish);
  }

  /** The sheet of paper: first a close-up of one wash, later a whole painting. */
  private movePaper(
    c: number,
    onWater: boolean
  ): { readonly transform: string; readonly view: PaperView } {
    const { parts, geometry: g } = this;
    const { vw, vh, unit, firstWash: first } = g;
    const whole = c >= 12.08;
    let view: PaperView;
    if (!onWater) {
      const t = ease(c, 0.35, 0.9);
      const zoom = mixLog(g.openingZoom, g.firstRadius / (first.r * unit), t);
      const x = mix(g.floodPoint[0], g.firstCell[0], t);
      const y = mix(g.floodPoint[1], g.firstCell[1], t);
      /* All that water turns out to be one dab, the first on the calendar. */
      const wet = 1 - ease(t, 0.15, 0.55);
      const away = zoom / g.openingZoom;
      parts.flood.style.opacity = String(wet * (this.input.dark ? FLOOD_AT_NIGHT : 1));
      parts.flood.style.setProperty('--dry', String(clamp((1 - away) * 8)));
      parts.flood.style.visibility = wet > 0 ? 'visible' : 'hidden';
      if (wet <= 0) this.floodPainting?.ready(g.flood.length);
      parts.flood.style.transform = `translate(${x - g.floodPoint[0] * away}px,${y - g.floodPoint[1] * away}px) scale(${away})`;
      parts.painting.style.opacity = String(ease(t, 0.05, 0.3));
      view = {
        x: x - vw / 2 - first.x * unit * zoom,
        y: y - vh / 2 - first.y * unit * zoom,
        zoom,
      };
    } else {
      parts.painting.style.opacity = '1';
      parts.flood.style.visibility = 'hidden';
      const [x, y, logZoom] = keyframes<[number, number, number]>(c, [
        [9.3, first.x, first.y, Math.log(g.fleetZoom)],
        [CLOSE_UP_ENDS, first.x, first.y, Math.log(g.fleetZoom * 1.04)],
        [12.1, 0, 0, 0],
      ]);
      const zoom = Math.exp(logZoom);
      /* Near the edge of the paper, keep it covering the stage until the camera pulls back. */
      const hold = 1 - ease(c, 11, 11.5);
      const place = (at: number, paper: number, stage: number) => {
        const free = -at * unit * zoom;
        return mix(free, keepCovered(free, paper * zoom, stage), hold);
      };
      view = { x: place(x, g.paperWidth, vw), y: place(y, g.paperHeight, vh), zoom };
    }
    const transform = `translate(${view.x}px,${view.y}px) scale(${view.zoom})`;
    parts.paper.style.transform = whole ? 'none' : transform;
    parts.paper.dataset.whole = String(c > 11.1);
    parts.paper.style.cursor = whole ? 'crosshair' : '';
    if (!whole) this.pick(-1);
    parts.pool.style.zIndex = onWater ? '6' : '1';
    parts.pool.style.visibility = c < 0.9 || onWater ? 'visible' : 'hidden';
    return { transform, view };
  }

  /** The calendar paints itself day by day, then the camera goes up to the reddest one. */
  private playCalendar(
    u: number,
    c: number,
    zoomIn: number,
    zoom: number,
    focus: readonly [number, number]
  ): void {
    const { calendar, calendarInner, dabs, calendarTip } = this.parts;
    const { peakCell } = this.geometry;
    const visible = c > 0.4 && zoomIn < 1;
    const pointable = c > 0.9 && zoomIn === 0;
    calendar.style.visibility = visible ? 'visible' : 'hidden';
    calendar.style.pointerEvents = pointable ? 'auto' : 'none';
    if (!pointable) calendarTip.dataset.on = 'false';
    if (visible) {
      calendarInner.style.setProperty('--in', String(ease(c, 0.5, 0.85)));
      dabs.style.opacity = c >= 0.9 ? '1' : '0';
      calendar.style.opacity = String(1 - ease(zoomIn, 0.45, 0.85));
      calendar.style.transform = zoomIn
        ? `translate(${focus[0] - peakCell[0] * zoom}px,${focus[1] - peakCell[1] * zoom}px) scale(${zoom})`
        : 'none';
    }
    const live = this.calendarPainting;
    if (!live) return;
    const count = this.geometry.dabs.length;
    if (u < 0.7 && this.calendarStarted) {
      this.calendarStarted = false;
      live.ready(1);
    }
    if (u >= 0.85 && !this.calendarStarted) {
      this.calendarStarted = true;
      if (this.input.still) live.show(count);
      else live.paintTo(count, this.input.grid.layout === 'few' ? 5200 : 7600);
    }
    if (this.calendarStarted && u > 1.7) live.settle();
  }

  /** The most devoted day: down through it from the first morning message, up again the next day. */
  private dive(
    c: number,
    depth: number,
    rise: number,
    zoomIn: number,
    cellZoom: number,
    focus: readonly [number, number]
  ): void {
    const { sea, coral } = this.parts;
    const { vh, coralPoint, coralRadius, peakRadius } = this.geometry;
    const into = ease(c, 2, 2.35);
    const outOf = ease(c, 4.3, 4.6);
    const visible = into > 0 && outOf < 1;
    const y = -(sea.offsetHeight - vh) * mix(depth, 0.3, rise);
    sea.style.visibility = visible ? 'visible' : 'hidden';
    if (visible) {
      sea.style.opacity = String(into);
      sea.style.transform = `translateY(${y}px)`;
      sea.style.setProperty('--words', String(1 - ease(c, 4.06, 4.24)));
    }
    const coloured = zoomIn > 0.3 && depth < 0.3;
    coral.style.visibility = coloured ? 'visible' : 'hidden';
    if (!coloured) return;
    const zoom = (cellZoom / (coralRadius / peakRadius)) * (1 + depth * 1.6);
    coral.style.opacity = String(ease(zoomIn, 0.45, 0.8) * (1 - ease(c, 2.15, 2.6)));
    coral.style.transform = `translate(${focus[0] - coralPoint[0] * zoom}px,${focus[1] - coralPoint[1] * zoom + y * 0.5}px) scale(${zoom})`;
  }

  /** The window. Each stretch of scrolling is one still moment; skies melt into each other. */
  private lookOutside(u: number, c: number, windowIn: number, now: number) {
    const { parts, input, geometry: g } = this;
    const { frames, still } = input;
    const { vw, vh, portrait } = g;
    const visible = windowIn > 0 && c < 7.18;
    parts.world.style.opacity = String(windowIn * (1 - ease(c, 7, 7.18)));
    parts.world.style.zIndex = c > 6.9 ? '6' : '3';
    parts.world.style.visibility = visible ? 'visible' : 'hidden';

    const at = Math.floor((u - WINDOW_START) / (WINDOW_LENGTH / frames.length));
    const index = clamp(at, 0, frames.length - 1);
    if (index !== this.frameIndex) {
      this.frameBefore = this.frameIndex < 0 || !visible ? index : this.frameIndex;
      this.frameIndex = index;
      this.frameBlend = this.frameBefore === index || still ? 1 : 0;
      this.skyHourBefore = this.skyHour;
    }
    this.frameBlend = Math.min(1, this.frameBlend + this.elapsed / LIGHT_TURNS_MS);
    const t = this.frameBlend;
    this.skyHour = mix(this.skyHourBefore, frames[index]!.hour, ease(t, 0, 1));
    parts.dayFrames.forEach((text, i) => {
      const settled = this.frameBefore === index;
      const opacity =
        i === index
          ? settled
            ? 1
            : clamp((t - 0.42) / 0.4)
          : i === this.frameBefore
            ? clamp(1 - t / 0.32)
            : 0;
      text.style.opacity = String(opacity);
      text.style.visibility = opacity > 0.01 ? 'inherit' : 'hidden';
    });

    const { width, height } = windowView(vw / vh);
    const zoom = portrait ? 1.16 : 1.06;
    const x = portrait ? 0.475 : 0.405;
    const y = 0.06 + height / zoom / 2;
    /* Come down to the window first; at the end lean towards the mug until it fills the view. */
    const [x0, y0, z0] = keyframes<[number, number, number]>(c, [
      [4.25, x, y - 0.06, 1.35],
      [4.75, x, y, zoom],
      [6.66, x, y, zoom * 1.03],
    ]);
    const lean = ease(c, 6.66, 7.14);
    const rimFrom = (MUG.rim / width) * z0 * vw;
    const rimTo = portrait ? 0.74 * vw : Math.min(0.44 * vw, 0.62 * vh);
    const rimWidth = mixLog(rimFrom, rimTo, lean);
    const near = (1 - rimFrom / rimWidth) / (1 - rimFrom / rimTo);
    const z = (z0 * rimWidth) / rimFrom;
    const camera = [
      MUG.x - (mix((MUG.x - x0) / (width / z0), 0, near) * width) / z,
      MUG.y - (mix((MUG.y - y0) / (height / z0), 0, near) * height) / z,
      z,
    ] as const;

    if (visible) {
      if (!this.paintWindow) {
        const hour = this.skyHour % 24;
        const sky = hour < 5 || hour >= 21 ? 3 : hour < 8 ? 0 : hour < 17 ? 1 : 2;
        parts.skies.forEach((image, i) => (image.style.opacity = i === sky ? '1' : '0'));
      } else if (now - this.windowDrawnAt > this.windowEvery) {
        this.windowDrawnAt = now;
        this.paintWindow(parts.window, {
          seconds: still ? 0 : now / 1000,
          hour: this.skyHour,
          camera,
          softness: ease(c, 6.8, 7.2) * 0.8,
          grain: this.windowDensity / Math.min(devicePixelRatio || 1, 1.5),
        });
      }
    }
    return { camera, width, height, rimWidth };
  }

  /** From beside the mug to above the desk, along it to the letter, and back into the mug. */
  private leanOverDesk(
    c: number,
    passage: number,
    homeward: number,
    rimWidth: number,
    now: number
  ) {
    const { parts, geometry: g, input } = this;
    const { vw, vh, portrait, letter } = g;
    const [mugX, mugY, mugSize] = g.cups[0]!;
    const visible = c > 6.98 && passage < 1;
    const up = ease(c, 7.08, 7.66);
    const along = ease(c, 8, 8.5);
    const inside = (Math.hypot(vw, vh) * 1.03) / (mugSize * 0.76);
    const tilt = 70 * (1 - ease(c, 7.02, 7.52));
    const scale = homeward > 0 ? mixLog(1, inside, homeward) : mixLog(rimWidth / mugSize, 1, up);
    const near = homeward > 0 ? (1 - 1 / scale) / (1 - 1 / inside) : 0;
    const x = homeward > 0 ? mix(letter[0], mugX, near) : mix(mix(mugX, 0, up), letter[0], along);
    const y = homeward > 0 ? mix(letter[1], mugY, near) : mix(mix(mugY, 0, up), letter[1], along);
    const lean = Math.sin((tilt * Math.PI) / 180);
    const tilted = tilt > 0.05 ? `perspective(${vh * 2.2}px) rotateX(${tilt}deg) ` : '';
    const transform = `translate(${vw / 2}px,${vh / 2}px) ${tilted}scale3d(${scale},${scale},${scale}) translate(${-x}px,${-y}px)`;

    for (const element of [parts.desk, parts.desktop, parts.lamp]) {
      element.style.visibility = visible ? 'visible' : 'hidden';
    }
    if (visible) {
      parts.desktop.style.transform = transform;
      parts.lamp.style.opacity = String(ease(c, 7, 7.16));
      parts.desktop.style.setProperty('--depth', `${-mugSize * 0.8 * lean}px`);
      parts.desktop.style.setProperty('--lean', String(lean));
      parts.cupBody.style.visibility = tilt > 0.05 ? 'inherit' : 'hidden';
      const labels = 1 - ease(homeward, 0.12, 0.42);
      parts.cups.forEach((cup, i) => {
        const label = parts.cupLabels[i]!;
        if (i === 0) {
          label.style.opacity = String(ease(c, 7.45, 7.65) * labels);
          return;
        }
        /* The others are pushed in from the edge of the desk. */
        const t = input.still ? 1 : clamp((c - 7.24 - 0.07 * i) / 0.36);
        const left = Math.pow(1 - t, 3);
        const fromSide = portrait
          ? (g.cups[i]![0] > 0 ? 0.8 : -0.8) * vw
          : (i % 2 ? 0.12 : 0.55) * vw;
        const fromBelow = portrait ? 0.1 * vh : (i % 2 ? 0.75 : 0.2) * vh;
        cup.style.transform = `translate(${fromSide * left}px,${fromBelow * left}px) rotate(${left * 50}deg)`;
        label.style.opacity = String(ease(t, 0.8, 1) * labels);
      });
      this.stirTea(c, mugSize, now);
    }
    return {
      transform,
      mug: {
        x: vw / 2 + (mugX - x) * scale,
        y: vh / 2 + (mugY - y) * scale,
        radius: mugSize * 0.392 * scale,
      },
    };
  }

  private stirTea(c: number, mugSize: number, now: number): void {
    const { tea } = this.parts;
    if (c <= 7 || !this.paintJellyfish || now - this.teaDrawnAt <= DRAW_EVERY_MS) return;
    this.teaDrawnAt = now;
    drawJellyfish(this.jellyfish.canvas, tea);
    const angle = this.input.still ? 1 : (now / 1000) * 0.42;
    const orbit = mugSize * 0.17;
    const width = mugSize * 0.8;
    tea.style.width = tea.style.height = `${width}px`;
    tea.style.transform = `translate(${mugSize * 0.395 - width / 2 + Math.cos(angle) * orbit}px,${mugSize * 0.395 - width * 0.32 + Math.sin(angle) * orbit}px) rotate(${angle + Math.PI}rad)`;
    tea.style.opacity = String(ease(c, 7.04, 7.2));
  }

  /** Seen through the rim, the tea is the painting. */
  private lookIntoTea(
    onWater: boolean,
    landing: number,
    passage: number,
    desk: ReturnType<Film['leanOverDesk']>
  ): void {
    const { pool } = this.parts;
    const { vw, vh } = this.geometry;
    const { x, y, radius } = desk.mug;
    const farthest = Math.hypot(vw / 2 + Math.abs(x - vw / 2), vh / 2 + Math.abs(y - vh / 2));
    const inside = passage >= 1 || radius > farthest * 1.01;
    pool.style.opacity = String(onWater ? landing : 1);
    pool.style.maskImage =
      onWater && !inside
        ? `radial-gradient(circle at ${x}px ${y}px,#000 ${radius * 0.965}px,transparent ${radius}px)`
        : 'none';
  }

  /** The letter: how the longest piece of work began, and how it ended. */
  private readLetter(
    u: number,
    c: number,
    fold: number,
    desk: ReturnType<Film['leanOverDesk']>,
    now: number
  ): void {
    const { parts, geometry: g, input } = this;
    const { letter, pages, replies, letterJellyfish } = parts;
    const sheet: HTMLElement = parts.sheet;
    const written = this.ink.at(u, this.elapsed, input.still);
    const visible = c > 7.2 && fold < 0.1;
    const here = input.still ? 1 : ease(c, 8.02, 8.42);
    sheet.style.visibility = visible ? 'visible' : 'hidden';
    letter.style.transform =
      fold >= 0.04
        ? 'none'
        : `${desk.transform} translate(${g.letter[0] - g.vw / 2}px,${g.letter[1] - g.vh / 2}px)`;
    if (!visible) return;
    sheet.style.transform = `rotate(${(1 - here) * 3.2}deg)`;
    sheet.style.filter =
      here < 1 ? `brightness(${mix(0.66, 1, here)}) sepia(${mix(0.35, 0, here)})` : '';
    const open = 1 - ease(fold, 0, 0.09);
    for (const page of pages) page.style.opacity = String(open);
    /* Looked up each time, as the words may arrive late. However many, they take the same time. */
    const strokes = sheet.querySelectorAll<HTMLElement>('[data-part="stroke"]');
    const share = 0.4 / Math.max(3, strokes.length);
    strokes.forEach((stroke, i) =>
      stroke.style.setProperty(
        '--ink',
        String(ease(written, 0.04 + i * share, 0.04 + i * share + 0.14))
      )
    );
    replies.forEach((reply, i) => {
      reply.style.opacity = String(ease(written, 0.56 + i * 0.1, 0.68 + i * 0.1));
    });

    /* It is printed on the paper and reads along, from the first page to the second. */
    if (here <= 0 || !this.paintJellyfish || now - this.inkDrawnAt <= DRAW_EVERY_MS) return;
    this.inkDrawnAt = now;
    drawJellyfish(this.jellyfish.canvas, letterJellyfish);
    const width = sheet.offsetWidth * (g.portrait ? 0.44 : 0.29);
    const t = ease(written, 0.3, 0.8);
    const arc = Math.sin(t * Math.PI);
    const x = (g.portrait ? mix(0.7, 0.74, t) : mix(0.37, 0.635, t)) * sheet.offsetWidth;
    const y =
      ((g.portrait ? mix(0.27, 0.475, t) : mix(0.5, 0.1, t)) - arc * 0.04) * sheet.offsetHeight;
    letterJellyfish.style.width = letterJellyfish.style.height = `${width}px`;
    letterJellyfish.style.opacity = String(ease(written, 0.02, 0.22) * open * 0.9);
    letterJellyfish.style.transform = `translate(${x - width / 2}px,${y}px) rotate(${mix(-0.12, 0.16, t) + 0.35 * arc}rad)`;
  }

  /** Words come into focus as they arrive and lose it as they leave. */
  private say(element: HTMLElement, u: number, from: number, to: number, fade = 0.2): void {
    const arrived = ease(u, from, from + fade);
    const gone = ease(u, to - fade, to);
    const presence = Math.min(arrived, 1 - gone);
    element.style.opacity = String(presence);
    element.style.visibility = presence > 0.01 ? 'visible' : 'hidden';
    if (this.input.still) return;
    element.style.filter = presence < 0.995 ? `blur(${(1 - presence) * 9}px)` : '';
    element.style.transform = `translateY(${(1 - arrived) * 26 - gone * 26}px)`;
  }

  private poseJellyfish(
    c: number,
    s: {
      windowIn: number;
      zoomIn: number;
      focus: readonly [number, number];
      dive: number;
      rise: number;
      camera: readonly [number, number, number];
      passage: number;
    }
  ): JellyfishPose {
    const { geometry: g, input } = this;
    const { vw, vh, portrait } = g;
    const night = input.dark ? 0.35 : 0;
    const view = windowView(vw / vh);
    const onStage = (x: number, y: number) => ({
      x: ((x - s.camera[0]) / (view.width / s.camera[2]) + 0.5) * vw,
      y: ((y - s.camera[1]) / (view.height / s.camera[2]) + 0.5) * vh,
    });

    if (c < 0.55) {
      /* In the first of the water, close enough to see it breathe. */
      return {
        x: (portrait ? 0.56 : 0.755) * vw,
        y: (portrait ? 0.56 : 0.37) * vh,
        width: portrait ? Math.min(0.34 * vw, 0.17 * vh) : Math.min(0.17 * vw, 0.27 * vh),
        turn: 0.2,
        glow: night,
      };
    }
    if (s.zoomIn <= 0) {
      /* Over the calendar, one day after another. */
      const few = input.grid.layout === 'few';
      const cells = g.dabCells;
      const live = this.calendarPainting;
      const progress =
        this.calendarStarted && live
          ? Math.min(1, live.painted() / Math.max(1, g.dabs.length - 1))
          : 0;
      const base = {
        width: few ? 46 : 36,
        glow: night,
      };
      if (progress >= 1) {
        const [x, y] = g.lastCell;
        return { ...base, x: x + (few ? 0 : 22), y: y - (few ? 14 : 6), ease: 420 };
      }
      if (few) {
        const [x, y] = cells[Math.min(cells.length - 1, Math.floor(progress * cells.length))]!;
        return { ...base, x: x + 26, y: y - 30, turn: 0.3, ease: 190 };
      }
      return {
        ...base,
        x: vw / 2 + Math.sin(progress * Math.PI * 5 - 1.4) * this.parts.cellGrid.offsetWidth * 0.42,
        y: mix(cells[0]![1], cells.at(-1)![1], progress),
        turn: 0.3,
        ease: 190,
      };
    }
    if (s.windowIn <= 0) {
      /* That day it turned coral. */
      const t = ease(s.zoomIn, 0.15, 0.9);
      const red = ease(s.zoomIn, 0.2, 0.85);
      const drift =
        s.dive > 0
          ? Math.sin(s.dive * 7) * (portrait ? 0.02 : 0.045) * vw +
            (portrait ? 0.13 * vw * Math.min(1, s.dive * 4) : 0)
          : 0;
      return {
        x: mix(g.lastCell[0], g.coralPoint[0], t) + drift,
        y: mix(g.lastCell[1], g.coralPoint[1], t) + vh * (0.1 * s.dive - 0.16 * s.rise),
        width: mix(40, portrait ? 0.27 * vw : Math.min(0.185 * vw, 0.3 * vh), t),
        mix: [0, 1 - red + s.rise * 0.6 * red, red * (1 - s.rise * 0.6)],
        glow: Math.max(night, s.dive * 0.95),
        turn: Math.cos(s.dive * 7) * 0.12,
        ease: 170,
      };
    }
    if (c < 6.62) {
      const { spot } = input.frames[Math.max(0, this.frameIndex)]!;
      const hour = this.skyHour % 24;
      const crowded = portrait && spot.size > 0.12 ? 0.72 : 1;
      const daylight = hour > 7 && hour < 17.5;
      return {
        /* On a narrow stage the words lie across the sky, so it stays below them. */
        ...onStage(spot.x, portrait ? Math.max(spot.y, 0.45) : spot.y),
        width: (spot.size / (view.width / s.camera[2])) * vw * crowded,
        glow: daylight ? 0.13 : 0.5,
        turn: spot.turn,
        young: spot.young ? 1 : 0,
        ease: 360,
      };
    }
    if (c < 7.2) {
      /* Over the mug, then into the tea. */
      const rim = ((MUG.rim * s.camera[2]) / view.width) * vw;
      const t = ease(c, 6.76, 6.98);
      const mug = onStage(MUG.x, MUG.y);
      return {
        x: mug.x,
        y: mug.y + rim * mix(-1.25, 0.5, t),
        width: rim * 0.44,
        glow: 0.35,
        turn: mix(0.18, 0, t),
        opacity: c < 7.02 ? 1 : 0,
        ease: 130,
      };
    }
    const small = portrait ? 64 : Math.min(104, 0.145 * vh);
    if (s.passage < 0.86) {
      /* It is in the tea and on the letter now, so there is none out here. */
      return { x: vw / 2, y: vh * 0.66, width: small, opacity: 0, ease: 1 };
    }
    if (c < 11.2) {
      /* Under the boats, showing the way. */
      const ahead = clamp((this.sailing - 1500) / 9000);
      const go = this.fleet.direction;
      return {
        x: vw / 2 + go * (portrait ? 0.1 : 0.13) * vw + go * ahead * 0.24 * vw,
        y: vh * (portrait ? 0.76 : 0.67) - ahead * 0.08 * vh,
        width: small,
        glow: input.dark ? 0.12 : 0,
        opacity: ease(s.passage, 0.86, 1) * 0.86,
        turn: go * (0.25 + 0.35 * ease(ahead, 0, 0.2)),
        ease: 600,
      };
    }
    /* In the corner of the painting, like a signature. */
    const t = ease(c, 11.2, 12);
    return {
      x: mix(vw * 0.72, vw / 2 + g.paperWidth / 2 - (portrait ? 36 : 52), t),
      y: mix(vh * 0.72, vh / 2 + g.paperHeight / 2 - (portrait ? 74 : 96), t),
      width: portrait ? 26 : 36,
      glow: night,
      ease: 420,
    };
  }

  /* ------------------------------------------------------------- pointing */

  private listen(): void {
    const { signal } = this.listeners;
    const { paper, painting, cellGrid, calendar, calendarTip } = this.parts;
    const { grid, story } = this.input;

    const pointAt = (event: PointerEvent) => {
      const strokes = this.strokesIfWhole();
      if (!strokes) return;
      const box = paper.getBoundingClientRect();
      const x = event.clientX - box.left;
      const y = event.clientY - box.top;
      const column = clamp(Math.floor((x / box.width) * strokes.width), 0, strokes.width - 1);
      const row = clamp(Math.floor((y / box.height) * strokes.height), 0, strokes.height - 1);
      this.pick(strokes.at(column, row), x, y);
    };
    paper.addEventListener('pointermove', pointAt, { signal });
    paper.addEventListener('pointerdown', pointAt, { signal });
    paper.addEventListener(
      'pointerleave',
      (event) => event.pointerType === 'mouse' && this.pick(-1),
      { signal }
    );
    painting.addEventListener('blur', () => this.pick(-1), { signal });
    painting.addEventListener(
      'keydown',
      (event) => {
        if (event.key === 'Escape') this.pick(-1);
        const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
        if (!step || !this.strokesIfWhole()) return;
        event.preventDefault();
        const order = [...new Set(this.geometry.washes.map((wash) => wash.n))].sort(
          (a, b) => a - b
        );
        const at = order.indexOf(this.picked);
        const next = at < 0 ? (step > 0 ? 0 : order.length - 1) : at + step;
        this.pick(order[(next + order.length) % order.length]!);
      },
      { signal }
    );

    cellGrid.addEventListener(
      'pointerover',
      (event) => {
        const cell = (event.target as HTMLElement).closest<HTMLElement>('[data-part="cell"]');
        const index = Number(cell?.dataset.day);
        const wanted = cell && calendar.style.pointerEvents === 'auto' && story.days[index];
        calendarTip.dataset.on = String(Boolean(wanted));
        if (!wanted) return;
        this.fillTip(calendarTip, index, index);
        const half = Math.min(140, cellGrid.offsetWidth / 2);
        const x = cell.offsetLeft + cell.offsetWidth / 2;
        calendarTip.style.left = `${clamp(x, half, cellGrid.offsetWidth - half)}px`;
        calendarTip.style.top = `${cell.offsetTop - (grid.layout === 'few' ? 4 : 2)}px`;
      },
      { signal }
    );
    cellGrid.addEventListener('pointerleave', () => (calendarTip.dataset.on = 'false'), {
      signal,
    });
  }

  private strokesIfWhole() {
    if (this.parts.paper.style.transform !== 'none' || this.replaying) return null;
    return this.painting?.strokes() ?? null;
  }

  private fillTip(tip: HTMLElement, from: number, to: number): void {
    const { title, lines } = this.input.describe(from, to);
    const heading = document.createElement('strong');
    heading.textContent = title;
    tip.replaceChildren(
      heading,
      ...lines.map((line) => {
        const row = document.createElement('div');
        row.textContent = line;
        return row;
      })
    );
  }

  /** Dims everything but one wash and says which days it is. */
  private pick(n: number, x?: number, y?: number): void {
    if (n < 0 && this.picked < 0) return;
    const { veil, paintingTip } = this.parts;
    const { washes, paperWidth, paperHeight } = this.geometry;
    const changed = n !== this.picked;
    this.picked = n;
    const strokes = n < 0 ? null : this.painting?.strokes();
    const wash = washes.find((candidate) => candidate.n === n);
    veil.dataset.on = paintingTip.dataset.on = String(Boolean(strokes && wash));
    if (!strokes || !wash) return;
    if (changed) {
      const step = Math.max(1, Math.round(strokes.width / 480));
      veil.width = Math.floor(strokes.width / step);
      veil.height = Math.floor(strokes.height / step);
      const context = veil.getContext('2d')!;
      const shade = context.createImageData(veil.width, veil.height);
      const [r, g, b] = this.input.dark ? [17, 26, 43] : [248, 244, 234];
      let sumX = 0;
      let sumY = 0;
      let count = 0;
      for (let j = 0; j < veil.height; j += 1) {
        for (let i = 0; i < veil.width; i += 1) {
          const hit = strokes.at(i * step, j * step) === n;
          shade.data.set([r!, g!, b!, hit ? 0 : 150], (j * veil.width + i) * 4);
          if (!hit) continue;
          sumX += i;
          sumY += j;
          count += 1;
        }
      }
      context.putImageData(shade, 0, 0);
      this.pickedAt = count ? [sumX / count / veil.width, sumY / count / veil.height] : [0.5, 0.5];
      this.fillTip(paintingTip, wash.from, wash.to);
    }
    const left = x ?? this.pickedAt[0] * paperWidth;
    const top = y ?? this.pickedAt[1] * paperHeight;
    paintingTip.style.left = `${clamp(left, 130, paperWidth - 130)}px`;
    paintingTip.style.top = `${Math.max(96, top - 10)}px`;
  }

  private pickedAt: readonly [number, number] = [0.5, 0.5];
}
