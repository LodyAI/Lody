import type { PigmentIndex } from '@/lib/annual-review';
import { shorten, wrapWords } from '../postcard-image';
import { plainPhrase, splitWords } from '../phrase';
import type { EndingCopy, EndingFact } from '../story-copy';

/** The things met along the way, lying around the card. Sources are images; dabs are painted. */
export type EndingThings = {
  /** The reader's own cup first. */
  readonly cups: readonly string[];
  readonly boats: readonly string[];
  /** The view at the hour they came most often. */
  readonly window: string;
};

type Box = { readonly x: number; readonly y: number; readonly width: number };
export type EndingSprite = Box & {
  readonly kind: 'cup' | 'boat' | 'print' | 'dab' | 'tile';
  /** An image, or which dab: a pigment, or the coral of the deepest day. A tile needs none. */
  readonly source: string;
  readonly height: number;
  /** Degrees. */
  readonly turn: number;
  /** How far it moves when the reader looks around the card. */
  readonly depth: number;
  /** Things that lie together arrive together. */
  readonly group: number;
};
export type EndingText = {
  /** `x` is the left edge, or the middle of centred text; `y` is the top of the first line. */
  readonly x: number;
  readonly y: number;
  readonly lines: readonly string[];
  readonly role: keyof typeof TYPE;
  readonly centred: boolean;
  readonly group: number;
};
export type EndingLayout = {
  readonly width: number;
  readonly height: number;
  /** Middle of the card's stage and its height. */
  readonly card: { readonly x: number; readonly y: number; readonly height: number };
  readonly sprites: readonly EndingSprite[];
  readonly texts: readonly EndingText[];
};
export type Measure = (text: string, size: number, weight: number) => number;

export const TYPE = {
  title: { size: 39, leading: 49, weight: 600 },
  narrowTitle: { size: 33, leading: 42, weight: 600 },
  figure: { size: 25, leading: 32, weight: 600 },
  name: { size: 19, leading: 31, weight: 600 },
  label: { size: 15, leading: 22, weight: 400 },
} as const;

export const WIDE = { width: 1180, height: 700 } as const;
export const NARROW_WIDTH = 390;
export const PEAK_DAB = 'peak';
export const pigmentDab = (pigment: PigmentIndex): string => `pigment-${pigment}`;

/** From one column to the next on a narrow sheet. */
const COLUMN = 184;
/** The workspace's icon in front of its name. */
const TILE = 28;
const TILE_GAP = 11;
const BOAT_PLACES = [
  [0, 14, 132, 0],
  [142, 0, 92, -4],
  [240, 26, 64, 5],
] as const;
/** Between two things in a column that is full, and how large the cups are then. */
const LEAST_GAP = 14;
/** Tokens are left out where they would push the things closer together than this. */
const ROOMY_GAP = 20;
const CROWDED = 0.76;
const CUP_PLACES = [
  [0, 10, 146],
  [140, 0, 106],
  [118, 98, 74],
  [226, 66, 84],
] as const;

/** One thing and what it stands for. It is measured first and laid down later. */
type Block = { readonly height: number; readonly lay: (x: number, y: number) => void };

/**
 * Where everything on the last picture lies, in units of its own frame, so the
 * page and the saved picture are the same picture. On a wide sheet the things
 * lie on both sides of the card; on a narrow one, in two columns under it.
 */
export function layoutEnding(
  copy: EndingCopy,
  things: EndingThings,
  narrow: boolean,
  measure: Measure
): EndingLayout {
  const sprites: EndingSprite[] = [];
  const texts: EndingText[] = [];
  let group = 0;
  /** Things are smaller on a narrow sheet; words are not. */
  const s = narrow ? 0.56 : 1;
  const room = narrow ? 164 : 300;

  const wrap = (text: string, role: keyof typeof TYPE, width: number) => {
    const { size, weight } = TYPE[role];
    const within = (limit: number) =>
      wrapWords(text, (line) => measure(line, size, weight) <= limit).map((line) => line.trim());
    const lines = within(width);
    if (lines.length === 1) return lines;
    /* As many lines, but even ones, and broken after a comma where there is one. */
    const longest = Math.max(
      ...splitWords(text).map((word) => measure(word.trimEnd(), size, weight))
    );
    let best = lines;
    for (let limit = width - 6; limit >= longest; limit -= 6) {
      const narrower = within(limit);
      if (narrower.length > lines.length) break;
      best = narrower;
      if (narrower.slice(0, -1).every((line) => /[,，、;；.。]$/.test(line))) break;
    }
    return best;
  };
  const words = (role: keyof typeof TYPE, lines: readonly string[]) => ({
    height: lines.length * TYPE[role].leading,
    lay: (x: number, y: number, centred = false) =>
      void texts.push({ x, y, lines, role, centred, group }),
  });
  const caption = ({ figure, label }: EndingFact, width: number) => {
    const first = words('figure', wrap(figure, 'figure', width));
    const second = words('label', wrap(label, 'label', width));
    return {
      height: first.height + second.height,
      lay: (x: number, y: number) => {
        first.lay(x, y);
        second.lay(x, y + first.height);
      },
    };
  };
  const sprite = (
    kind: EndingSprite['kind'],
    source: string,
    [x, y, width, height]: readonly [number, number, number, number],
    turn = 0,
    depth = 1
  ) => sprites.push({ kind, source, x, y, width, height, turn, depth, group });

  /** A thing with its words under it, or beside it when it has a whole row to itself. */
  const captioned = (
    fact: EndingFact,
    beside: boolean,
    gap: number,
    art: { readonly height: number; readonly lay: (x: number, y: number) => void }
  ): Block => {
    const text = caption(fact, room);
    if (!beside) {
      return {
        height: art.height + gap + text.height,
        lay: (x, y) => {
          art.lay(x, y);
          text.lay(x, y + art.height + gap);
        },
      };
    }
    const height = Math.max(art.height, text.height);
    return {
      height,
      lay: (x, y) => {
        art.lay(x, y + (height - art.height) / 2);
        text.lay(x + COLUMN, y + (height - text.height) / 2);
      },
    };
  };

  const window = (fact: EndingFact): Block =>
    captioned(fact, false, 18, {
      height: 148 * s,
      lay: (x, y) =>
        sprite('print', things.window, [x, y, 222 * s, 148 * s], narrow ? -2 : 2.6, 1.3),
    });
  const boats = (fact: EndingFact, beside = false): Block =>
    captioned(fact, beside, 8, {
      height: 98 * s,
      lay: (x, y) =>
        BOAT_PLACES.slice(0, things.boats.length).forEach(([dx, dy, width, turn], i) =>
          sprite(
            'boat',
            things.boats[i]!,
            [x + dx * s, y + dy * s, width * s, width * s * 0.625],
            turn,
            1.6 - i * 0.4
          )
        ),
    });
  const cups = (fact: EndingFact, beside = false, size = s): Block => {
    const places = CUP_PLACES.slice(0, things.cups.length);
    return captioned(fact, beside, 12, {
      height: Math.max(...places.map(([, y, width]) => y + width)) * size,
      lay: (x, y) =>
        places.forEach(([dx, dy, width], i) =>
          sprite(
            'cup',
            things.cups[i]!,
            [x + dx * size, y + dy * size, width * size, width * size],
            i * 40,
            1 + (i % 3) * 0.3
          )
        ),
    });
  };
  const peak = (fact: EndingFact): Block => {
    /* The words lie half on the paint, as if noted there while it was wet. */
    const size = narrow ? 104 : 150;
    const inset = narrow ? 0 : 92;
    const text = caption(fact, room - inset);
    const top = narrow ? 84 : (size - text.height) / 2;
    return {
      height: Math.max(narrow ? 0 : size, top + text.height),
      lay: (x, y) => {
        sprite('dab', PEAK_DAB, [x - 12 * s, y - (narrow ? 8 : 0), size, size], 0, 0.5);
        text.lay(x + inset, y + top);
      },
    };
  };
  const projects = ({ title, rows }: NonNullable<EndingCopy['projects']>): Block => {
    const heading = words('label', wrap(title, 'label', room));
    const { leading } = TYPE.name;
    return {
      height: heading.height + 6 + rows.length * leading,
      lay: (x, y) => {
        heading.lay(x, y);
        rows.forEach(({ name, days, pigment }, i) => {
          const top = y + heading.height + 6 + i * leading;
          const from = x + (pigment === null ? 0 : 34);
          if (pigment !== null) {
            sprite('dab', pigmentDab(pigment), [x - 5, top - 0.5, 32, 32], i * 70, 0);
          }
          const space = x + room - from;
          const widthOf = (text: string) => measure(text, TYPE.name.size, TYPE.name.weight);
          const shown = shorten(name, space, widthOf);
          const after = widthOf(shown) + 10;
          words('name', [shown]).lay(from, top);
          /* The name matters more than its days when there is room for only one. */
          if (after + measure(days, TYPE.label.size, TYPE.label.weight) <= space) {
            words('label', [days]).lay(from + after, top + 6);
          }
        });
      },
    };
  };
  /** Whose days these are, over the title. */
  const place = (width: number) => {
    const { size, weight, leading } = TYPE.name;
    const widthOf = (text: string) => measure(text, size, weight);
    const from = TILE + TILE_GAP;
    const name = copy.workspace && shorten(copy.workspace, width - from, widthOf);
    return {
      height: name ? leading + 11 : 0,
      width: name ? from + widthOf(name) : 0,
      lay: (x: number, y: number) => {
        if (!name) return;
        sprite('tile', '', [x, y + (leading - TILE) / 2, TILE, TILE], 0, 0);
        words('name', [name]).lay(x + from, y);
      },
    };
  };
  const plain = (fact: EndingFact, width: number): Block => caption(fact, width);
  const some = <T>(value: T | null, block: (value: T) => Block): Block[] =>
    value ? [block(value)] : [];

  if (narrow) {
    const title = words('narrowTitle', wrap(plainPhrase(copy.title), 'narrowTitle', 350));
    const whose = place(340);
    whose.lay((NARROW_WIDTH - whose.width) / 2, 34);
    const top = 34 + whose.height;
    title.lay(NARROW_WIDTH / 2, top, true);
    const card = { x: NARROW_WIDTH / 2, y: top + title.height + 222, height: 480 };
    let y = card.y + 226;
    const row = (blocks: readonly Block[]) => {
      blocks.forEach((block, i) => {
        group += 1;
        block.lay(22 + i * COLUMN, y);
      });
      if (blocks.length > 0) y += Math.max(...blocks.map(({ height }) => height)) + 34;
    };
    row([plain(copy.came, room), ...some(copy.lines, (fact) => plain(fact, room))]);
    const rest = [
      ...some(copy.projects, projects),
      ...some(copy.hour, window),
      ...some(copy.opened, (fact) => plain(fact, room)),
      ...some(copy.tokens, (fact) => plain(fact, room)),
      ...some(copy.peak, peak),
    ];
    /* The last ones fill the row that is left, one of them alone if need be. */
    const alone = rest.length % 2 === (copy.merged ? 1 : 0);
    if (!copy.merged) rest.push(cups(copy.beside, alone));
    else rest.push(cups(copy.beside), boats(copy.merged, alone));
    for (let i = 0; i < rest.length; i += 2) row(rest.slice(i, i + 2));
    return { width: NARROW_WIDTH, height: y, card, sprites, texts };
  }

  const card = { x: WIDE.width / 2, y: WIDE.height / 2, height: WIDE.height };
  const title = words(
    'title',
    copy.title.split('|').flatMap((line) => wrap(line.trim(), 'title', 330))
  );
  const came = plain(copy.came, copy.lines ? 158 : room);
  const lines = copy.lines ? plain(copy.lines, 130) : null;
  const whose = place(330);
  const under = whose.height + title.height + 20;
  const opening: Block = {
    height: under + Math.max(came.height, lines?.height ?? 0),
    lay: (x, y) => {
      whose.lay(x, y);
      title.lay(x, y + whose.height);
      came.lay(x, y + under);
      lines?.lay(x + 178, y + under);
    },
  };
  const right = [
    ...some(copy.hour, window),
    ...some(copy.opened, (fact) => plain(fact, room)),
    ...some(copy.projects, projects),
    ...some(copy.merged, (fact) => boats(fact)),
  ];
  if (copy.tokens) {
    const tokens = plain(copy.tokens, room);
    const tall = [...right, tokens].reduce((sum, { height }) => sum + height, 0);
    /* The boats, or whatever is last, stay at the foot of the page. */
    if (tall + ROOMY_GAP * right.length <= WIDE.height - 44) right.splice(-1, 0, tokens);
  }
  const left = [opening, ...some(copy.peak, peak)];
  /* Early on there may be nothing else to put on that side. */
  const side = right.length > 0 ? left : right;
  const heightOf = (blocks: readonly Block[]) =>
    blocks.reduce((sum, { height }) => sum + height, 0) + LEAST_GAP * (blocks.length - 1);
  const full = heightOf([...side, cups(copy.beside)]) > WIDE.height - LEAST_GAP * 2;
  side.push(cups(copy.beside, false, full ? CROWDED : s));

  const column = (blocks: readonly Block[], x: number, steps: readonly number[]) => {
    const tall = blocks.reduce((sum, { height }) => sum + height, 0);
    const gaps = Math.max(1, blocks.length - 1);
    const gap = Math.max(LEAST_GAP, Math.min(54, (WIDE.height - 44 - tall) / gaps));
    let y = (WIDE.height - tall - gap * (blocks.length - 1)) / 2;
    blocks.forEach((block, i) => {
      group += 1;
      block.lay(x + steps[i % steps.length]!, y);
      y += block.height + gap;
    });
  };
  column(left, 34, [0, 26, 4]);
  column(right, 822, [34, 0, 24]);
  return { ...WIDE, card, sprites, texts };
}
