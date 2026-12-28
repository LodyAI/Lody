import { dice } from '../paint/composition';

/** The card is one unit wide; everything here is in card units, from its top left. */
export const CARD_HEIGHT = 1.42;

export const FOG_COLUMNS = 128;
export const FOG_ROWS = Math.round(FOG_COLUMNS * CARD_HEIGHT);
const CELL = 1 / FOG_COLUMNS;

export type Bead = {
  x: number;
  y: number;
  r: number;
  speed: number;
  /** Where its last small droplet was left behind. */
  shed: number;
  /** Which way the plastic leads it, a little to one side and then the other. */
  drift: number;
};
export type CardPoint = readonly [x: number, y: number];

const FINGER = 0.075;
/** A bead heavier than this no longer holds on to the plastic. */
const HOLDS = 0.0135;
const MOST_BEADS = 90;
/** Seconds for the first breath to cover the card, and for wiped plastic to cloud over again. */
const BREATH = 2.4;
const CLOUDS_OVER = 26;
/** Once this little is left the rest lifts by itself, and the card stays clear. */
const LIFTS_BELOW = 0.55;
const LIFTING = 1.1;

/** How much breath stays along the edges of a card that was wiped clear. */
export const rimBreath = (x: number, y: number): number => {
  const edge = Math.min(x, 1 - x, y, CARD_HEIGHT - y);
  return Math.max(0, Math.min(1, 1 - edge / 0.17)) ** 1.5 * 0.3;
};

const RIM = Float32Array.from({ length: FOG_COLUMNS * FOG_ROWS }, (_, i) =>
  rimBreath(((i % FOG_COLUMNS) + 0.5) * CELL, (Math.floor(i / FOG_COLUMNS) + 0.5) * CELL)
);

/**
 * The breath on the front sheet. A finger takes fog off and pushes the water to the
 * rim of its stroke, where it gathers into beads that run down and clear a path.
 */
export class Fog {
  /** 0 is clear plastic, 1 is fully clouded. */
  readonly cells = new Float32Array(FOG_COLUMNS * FOG_ROWS);
  readonly beads: Bead[] = [];
  /** Whether anything moved since the picture was last taken. */
  changed = true;
  /** Wiped clear by the reader; it does not cloud over again. */
  lifted = false;
  private touched = false;
  private age = 0;
  private carried = 0;
  private readonly roll: () => number;

  constructor(seed: number) {
    this.roll = dice(seed + 77);
  }

  at(x: number, y: number): number {
    const column = Math.floor(x / CELL);
    const row = Math.floor(y / CELL);
    if (column < 0 || row < 0 || column >= FOG_COLUMNS || row >= FOG_ROWS) return 0;
    return this.cells[row * FOG_COLUMNS + column]!;
  }

  wipe(from: CardPoint, to: CardPoint, radius = FINGER): void {
    this.touched = true;
    this.carried += this.clear(from, to, radius);
    for (let i = this.beads.length - 1; i >= 0; i -= 1) {
      const bead = this.beads[i]!;
      if (distanceTo(bead.x, bead.y, from, to) > radius * 0.8) continue;
      this.carried += (bead.r / CELL) ** 2 * 2;
      this.beads.splice(i, 1);
    }
    const [dx, dy] = [to[0] - from[0], to[1] - from[1]];
    const length = Math.hypot(dx, dy) || 1;
    while (this.carried > 60) {
      /* Many small ones, now and then one heavy enough to run. */
      const amount = 6 + this.roll() ** 4 * 150;
      this.carried -= amount;
      const side = this.roll() < 0.5 ? -1 : 1;
      const along = this.roll();
      /* Water leaves over the sides of the stroke, and mostly downwards. */
      const x = from[0] + dx * along + (-dy / length) * side * radius * 0.92;
      const y = from[1] + dy * along + Math.abs(dx / length) * radius * (0.8 + this.roll() * 0.3);
      this.add(x, y, 0.0022 + 0.00105 * Math.sqrt(amount));
    }
  }

  /** One bead that lets go by itself, so the card shows what the fog is. */
  drip(): void {
    if (this.lifted) return;
    this.add(0.24 + this.roll() * 0.5, 0.2 + this.roll() * 0.12, HOLDS * 1.25);
  }

  step(seconds: number): void {
    const dt = Math.min(0.05, seconds);
    this.age += dt;
    if (this.lifted) this.lift(dt);
    else this.cloudOver(dt);
    if (!this.lifted && this.age > BREATH && this.roll() < dt * 5) {
      const [x, y] = [this.roll(), this.roll() * CARD_HEIGHT];
      if (this.at(x, y) > 0.8) this.add(x, y, 0.0022 + this.roll() ** 3 * 0.006);
    }
    this.run(dt);
  }

  private cloudOver(dt: number): void {
    const { cells } = this;
    let moved = false;
    let left = 0;
    for (let row = 0; row < FOG_ROWS; row += 1) {
      /* The breath comes from below and reaches the top last. */
      const low = 1 - row / FOG_ROWS;
      const breath = Math.max(0, Math.min(1, (this.age / BREATH) * 2 - low));
      const rate = this.age < BREATH * 1.2 ? dt * 3.2 : dt / CLOUDS_OVER;
      for (let i = row * FOG_COLUMNS, end = i + FOG_COLUMNS; i < end; i += 1) {
        const fog = cells[i]!;
        left += fog;
        if (fog >= breath) continue;
        cells[i] = Math.min(breath, fog + rate);
        moved = true;
      }
    }
    if (moved) this.changed = true;
    this.lifted = this.touched && this.age > BREATH * 1.2 && left < cells.length * LIFTS_BELOW;
  }

  private lift(dt: number): void {
    const { cells } = this;
    for (let i = 0; i < cells.length; i += 1) {
      if (cells[i]! <= RIM[i]!) continue;
      cells[i] = Math.max(RIM[i]!, cells[i]! - dt * LIFTING);
      this.changed = true;
    }
  }

  private run(dt: number): void {
    const { beads } = this;
    for (let i = beads.length - 1; i >= 0; i -= 1) {
      const bead = beads[i]!;
      if (bead.r <= HOLDS) continue;
      /* It sticks, gathers, and lets go again. */
      const wanted = Math.min(0.62, (bead.r - HOLDS * 0.8) * 58) * (0.35 + this.roll() * 1.3);
      bead.speed += (wanted - bead.speed) * Math.min(1, dt * 7);
      const before: CardPoint = [bead.x, bead.y];
      bead.y += bead.speed * dt;
      if (this.roll() < dt * 5) bead.drift = (this.roll() - 0.5) * 1.1;
      bead.x += bead.drift * bead.speed * dt * (this.roll() + 0.3);
      const drunk = this.clear(before, [bead.x, bead.y], bead.r * 0.82);
      bead.r = Math.min(0.024, bead.r + drunk * 0.000035 - bead.speed * dt * 0.0052);
      if (bead.y - bead.shed > bead.r * (3 + this.roll() * 5)) {
        bead.shed = bead.y;
        this.add(bead.x + (this.roll() - 0.5) * bead.r, bead.y - bead.r * 2, bead.r * 0.26);
      }
      this.changed = true;
      if (bead.y > CARD_HEIGHT + bead.r) {
        beads.splice(i, 1);
        continue;
      }
      for (let j = beads.length - 1; j >= 0; j -= 1) {
        const other = beads[j]!;
        if (other === bead || other.r > bead.r || other.y < bead.y - bead.r) continue;
        if (Math.hypot(other.x - bead.x, other.y - bead.y) > other.r + bead.r) continue;
        bead.r = Math.min(0.024, Math.cbrt(bead.r ** 3 + other.r ** 3));
        beads.splice(j, 1);
        if (j < i) i -= 1;
      }
    }
  }

  private add(x: number, y: number, r: number): void {
    if (x < 0.01 || x > 0.99 || y < 0 || y > CARD_HEIGHT) return;
    if (this.beads.length >= MOST_BEADS) this.beads.shift();
    this.beads.push({ x, y, r: Math.min(r, 0.021), speed: 0, shed: y, drift: 0 });
    this.clear([x, y], [x, y], r);
    this.changed = true;
  }

  /** Takes the fog off along a stroke with a soft rim, and returns how much came away. */
  private clear(from: CardPoint, to: CardPoint, radius: number): number {
    const reach = radius + CELL;
    const cell = (value: number, most: number) =>
      Math.max(0, Math.min(most - 1, Math.floor(value / CELL)));
    const left = cell(Math.min(from[0], to[0]) - reach, FOG_COLUMNS);
    const right = cell(Math.max(from[0], to[0]) + reach, FOG_COLUMNS);
    const top = cell(Math.min(from[1], to[1]) - reach, FOG_ROWS);
    const bottom = cell(Math.max(from[1], to[1]) + reach, FOG_ROWS);
    const soft = Math.max(CELL, radius * 0.3);
    let taken = 0;
    for (let row = top; row <= bottom; row += 1) {
      for (let column = left; column <= right; column += 1) {
        const away = distanceTo((column + 0.5) * CELL, (row + 0.5) * CELL, from, to);
        const rest = Math.max(0, Math.min(1, (away - radius + soft) / soft));
        const i = row * FOG_COLUMNS + column;
        const fog = this.cells[i]!;
        if (fog <= rest) continue;
        this.cells[i] = rest;
        taken += fog - rest;
      }
    }
    if (taken > 0) this.changed = true;
    return taken;
  }
}

function distanceTo(x: number, y: number, from: CardPoint, to: CardPoint): number {
  const [dx, dy] = [to[0] - from[0], to[1] - from[1]];
  const length = dx * dx + dy * dy;
  const along = length
    ? Math.max(0, Math.min(1, ((x - from[0]) * dx + (y - from[1]) * dy) / length))
    : 0;
  return Math.hypot(x - from[0] - dx * along, y - from[1] - dy * along);
}
