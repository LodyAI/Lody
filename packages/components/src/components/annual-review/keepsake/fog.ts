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

/** Live airborne vapor plume right in front of the glass during an active exhale. */
export type BreathPlume = readonly [x: number, y: number, radius: number, strength: number];

type BreathPuff = {
  readonly x: number;
  readonly y: number;
  readonly start: number;
  readonly exhale: number;
  readonly radiusX: number;
  readonly radiusY: number;
  readonly driftX: number;
  readonly driftY: number;
  readonly strength: number;
  readonly halo: number;
  readonly tilt: readonly [number, number];
};

const FINGER = 0.075;
/** A bead heavier than this no longer holds on to the plastic. */
const HOLDS = 0.0135;
const MOST_BEADS = 90;
/** Seconds for the opening breaths to cloud the card, and for wiped plastic to cloud over again. */
const BREATH_DONE = 4.75;
const CLOUDS_OVER = 26;
/** Once this little is left the rest lifts by itself, and the card stays clear. */
const LIFTS_BELOW = 0.55;
const LIFTING = 1.1;
/** How quickly the thin outer halo of an exhale evaporates once the breath pauses. */
const HALO_EVAPORATE = 3.2;

/** How much breath stays along the edges of a card that was wiped clear. */
export const rimBreath = (x: number, y: number): number => {
  const edge = Math.min(x, 1 - x, y, CARD_HEIGHT - y);
  return Math.max(0, Math.min(1, 1 - edge / 0.17)) ** 1.5 * 0.3;
};

const RIM = Float32Array.from({ length: FOG_COLUMNS * FOG_ROWS }, (_, i) =>
  rimBreath(((i % FOG_COLUMNS) + 0.5) * CELL, (Math.floor(i / FOG_COLUMNS) + 0.5) * CELL)
);

const smoothstep = (edge0: number, edge1: number, value: number): number => {
  const t = Math.max(0, Math.min(1, (value - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
};

function hash2(ix: number, iy: number, seed: number): number {
  let h = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function noise2(x: number, y: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy, seed);
  const b = hash2(ix + 1, iy, seed);
  const c = hash2(ix, iy + 1, seed);
  const d = hash2(ix + 1, iy + 1, seed);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

function fbm(x: number, y: number, seed: number): number {
  return (
    noise2(x * 2.8, y * 2.8, seed) * 0.55 +
    noise2(x * 6.3 + 5.2, y * 6.3 + 1.3, seed + 19) * 0.3 +
    noise2(x * 13.7 + 9.4, y * 13.7 + 7.1, seed + 41) * 0.15
  );
}

/**
 * Four stepped exhales that fog the card one breath at a time:
 * lower-center, mid-upper right, upper-left, then a broad finishing breath across the corners.
 */
function openingPuffs(roll: () => number): BreathPuff[] {
  const jitter = (range: number) => (roll() - 0.5) * range;
  return [
    {
      x: 0.45 + jitter(0.05),
      y: 0.96 + jitter(0.04),
      start: 0.35,
      exhale: 0.85,
      radiusX: 0.43,
      radiusY: 0.35,
      driftX: 0.03 + jitter(0.03),
      driftY: -0.1,
      strength: 1.08,
      halo: 0.3,
      tilt: [-0.04, 0.018],
    },
    {
      x: 0.64 + jitter(0.05),
      y: 0.58 + jitter(0.04),
      start: 1.5,
      exhale: 0.88,
      radiusX: 0.48,
      radiusY: 0.41,
      driftX: -0.05 + jitter(0.03),
      driftY: -0.09,
      strength: 1.12,
      halo: 0.28,
      tilt: [0.028, -0.038],
    },
    {
      x: 0.27 + jitter(0.05),
      y: 0.36 + jitter(0.04),
      start: 2.66,
      exhale: 0.9,
      radiusX: 0.58,
      radiusY: 0.52,
      driftX: 0.06 + jitter(0.03),
      driftY: 0.03,
      strength: 1.16,
      halo: 0.25,
      tilt: [0.034, 0.038],
    },
    {
      x: 0.52 + jitter(0.04),
      y: 0.7 + jitter(0.04),
      start: 3.82,
      exhale: 0.9,
      radiusX: 1.48,
      radiusY: 1.72,
      driftX: -0.02,
      driftY: -0.04,
      strength: 1.38,
      halo: 0.16,
      tilt: [0.018, -0.012],
    },
  ];
}

const MANUAL_SPOTS: readonly CardPoint[] = [
  [0.44, 0.96],
  [0.64, 0.56],
  [0.28, 0.36],
  [0.52, 0.7],
];

/**
 * The breath on the front sheet. Warm air lands in distinct exhales that bloom outward with
 * turbulent edges and a thin evaporating halo; a finger wipes fog off and gathers beads.
 */
export class Fog {
  /** 0 is clear plastic, 1 is fully clouded. */
  readonly cells = new Float32Array(FOG_COLUMNS * FOG_ROWS);
  readonly beads: Bead[] = [];
  /** Whether anything moved since the picture was last taken. */
  changed = true;
  /** Wiped clear by the reader; it does not cloud over again until breathed on again. */
  lifted = false;
  /** Active airborne vapor plume over the glass during an exhale. */
  plume: BreathPlume = [0, 0, 0, 0];
  /** Gentle tilt pressure exerted on the card by the active breath. */
  impulse: readonly [number, number] = [0, 0];

  private readonly settled = new Float32Array(FOG_COLUMNS * FOG_ROWS);
  private readonly vapor = new Float32Array(FOG_COLUMNS * FOG_ROWS);
  private readonly warpX = new Float32Array(FOG_COLUMNS * FOG_ROWS);
  private readonly warpY = new Float32Array(FOG_COLUMNS * FOG_ROWS);
  private readonly grain = new Float32Array(FOG_COLUMNS * FOG_ROWS);
  private readonly puffs: BreathPuff[] = [];
  private touched = false;
  private age = 0;
  private carried = 0;
  private manualCount = 0;
  private autoCloud = true;
  private readonly roll: () => number;

  constructor(seed: number, options?: { readonly auto?: boolean }) {
    this.roll = dice(seed + 77);
    this.autoCloud = options?.auto ?? true;
    const base = Math.floor(this.roll() * 100_000) + 1;
    for (let row = 0; row < FOG_ROWS; row += 1) {
      const y = (row + 0.5) * CELL;
      for (let col = 0; col < FOG_COLUMNS; col += 1) {
        const x = (col + 0.5) * CELL;
        const i = row * FOG_COLUMNS + col;
        this.warpX[i] = fbm(x, y, base) * 2 - 1;
        this.warpY[i] = fbm(x + 17.3, y + 9.1, base + 97) * 2 - 1;
        this.grain[i] =
          (noise2(x * 8.5 + 3.1, y * 8.5 + 4.7, base + 211) * 0.65 +
            noise2(x * 19.2 + 11.7, y * 19.2 + 2.9, base + 331) * 0.35) *
            2 -
          1;
      }
    }
    if (this.autoCloud) this.puffs.push(...openingPuffs(this.roll));
  }

  /** Whether any queued or active breath puff is still running. */
  get breathing(): boolean {
    return this.puffs.length > 0;
  }

  at(x: number, y: number): number {
    const column = Math.floor(x / CELL);
    const row = Math.floor(y / CELL);
    if (column < 0 || row < 0 || column >= FOG_COLUMNS || row >= FOG_ROWS) return 0;
    return this.cells[row * FOG_COLUMNS + column]!;
  }

  /** Exhales one fresh warm breath onto the card, even if it was previously wiped clear. */
  breathe(at?: CardPoint): void {
    this.lifted = false;
    this.touched = false;
    const index = this.manualCount;
    this.manualCount += 1;
    const [baseX, baseY] = at ?? MANUAL_SPOTS[index % MANUAL_SPOTS.length]!;
    const jitter = (range: number) => (this.roll() - 0.5) * range;
    const finalSweep = !at && index % MANUAL_SPOTS.length === MANUAL_SPOTS.length - 1;
    const x = Math.max(0.08, Math.min(0.92, baseX + jitter(0.04)));
    const y = Math.max(0.1, Math.min(CARD_HEIGHT - 0.1, baseY + jitter(0.04)));
    this.puffs.push({
      x,
      y,
      start: this.age,
      exhale: finalSweep ? 0.96 : 0.9,
      radiusX: finalSweep ? 1.48 : 0.44 + this.roll() * 0.08,
      radiusY: finalSweep ? 1.72 : 0.46 + this.roll() * 0.08,
      driftX: (0.5 - x) * 0.12 + jitter(0.03),
      driftY: -0.09,
      strength: finalSweep ? 1.38 : 1.12,
      halo: finalSweep ? 0.16 : 0.28,
      tilt: [(0.5 - y / CARD_HEIGHT) * 0.075, (0.5 - x) * 0.075],
    });
    this.changed = true;
  }

  /** Clears all mist and beads back to clean plastic; optionally restarts the stepped breaths. */
  reset(auto = true): void {
    this.cells.fill(0);
    this.settled.fill(0);
    this.vapor.fill(0);
    this.beads.length = 0;
    this.puffs.length = 0;
    this.lifted = false;
    this.touched = false;
    this.age = 0;
    this.carried = 0;
    this.manualCount = 0;
    this.autoCloud = auto;
    this.plume = [0, 0, 0, 0];
    this.impulse = [0, 0];
    if (auto) this.puffs.push(...openingPuffs(this.roll));
    this.changed = true;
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
    if (this.lifted) {
      this.plume = [0, 0, 0, 0];
      this.impulse = [0, 0];
      this.lift(dt);
    } else {
      this.cloudOver(dt);
    }
    if (!this.lifted && this.age > BREATH_DONE && this.roll() < dt * 5) {
      const [x, y] = [this.roll(), this.roll() * CARD_HEIGHT];
      if (this.at(x, y) > 0.8) this.add(x, y, 0.0022 + this.roll() ** 3 * 0.006);
    }
    this.run(dt);
  }

  private cloudOver(dt: number): void {
    const { cells, settled, vapor, warpX, warpY, grain, puffs } = this;
    let moved = false;
    let plumeX = 0;
    let plumeY = 0;
    let plumeR = 0;
    let plumeStrength = 0;
    let tiltX = 0;
    let tiltY = 0;

    /* Evaporate the thin outer vapor halo from earlier exhales before laying down new breath. */
    const decay = Math.exp(-dt * HALO_EVAPORATE);
    for (let i = 0; i < vapor.length; i += 1) {
      const v = vapor[i]!;
      if (v <= 0) continue;
      vapor[i] = v < 0.003 ? 0 : v * decay;
      moved = true;
    }

    /* Apply any active breath puffs, step by step. */
    for (let k = puffs.length - 1; k >= 0; k -= 1) {
      const puff = puffs[k]!;
      const elapsed = this.age - puff.start;
      if (elapsed <= 0) continue;
      if (elapsed > puff.exhale + 0.12) {
        puffs.splice(k, 1);
        continue;
      }
      const p = Math.min(1, elapsed / puff.exhale);
      const spread = 1 - (1 - p) ** 2.6;
      const onset = smoothstep(0, 0.22, p);
      const surge = Math.sin(Math.min(1, p) * Math.PI) ** 0.65 * onset;
      const cx = puff.x + puff.driftX * spread;
      const cy = puff.y + puff.driftY * spread;
      const curRx = Math.max(0.05, puff.radiusX * (0.14 + 0.86 * spread));
      const curRy = Math.max(0.05, puff.radiusY * (0.14 + 0.86 * spread));
      const haloScale = 1 + puff.halo;
      const warpAmp = 0.14 * Math.min(1, curRx * 2.2);
      const reachX = curRx * (haloScale + 0.32) + warpAmp;
      const reachY = curRy * (haloScale + 0.32) + warpAmp;

      const left = Math.max(0, Math.floor((cx - reachX) / CELL));
      const right = Math.min(FOG_COLUMNS - 1, Math.ceil((cx + reachX) / CELL));
      const top = Math.max(0, Math.floor((cy - reachY) / CELL));
      const bottom = Math.min(FOG_ROWS - 1, Math.ceil((cy + reachY) / CELL));
      const invRx = 1 / curRx;
      const invRy = 1 / curRy;
      const invHalo = 1 / haloScale;
      const stepRate = Math.min(1, dt * 6.4);

      for (let row = top; row <= bottom; row += 1) {
        const y = (row + 0.5) * CELL;
        const dyBase = y - cy;
        let i = row * FOG_COLUMNS + left;
        for (let col = left; col <= right; col += 1, i += 1) {
          const x = (col + 0.5) * CELL;
          const wx = (x - cx + warpX[i]! * warpAmp) * invRx;
          const wy = (dyBase + warpY[i]! * warpAmp) * invRy;
          const dist = Math.hypot(wx, wy) + grain[i]! * 0.11;

          const core = smoothstep(1.04, 0.42, dist) * puff.strength * onset;
          if (core > 0.002) {
            const current = settled[i]!;
            const target = Math.min(1, Math.max(core, current + core * 0.24));
            if (target > current) {
              settled[i] = current + (target - current) * stepRate;
              moved = true;
            }
          }

          if (surge > 0.005) {
            const haloVal = smoothstep(1.06, 0.45, dist * invHalo) * 0.48 * surge;
            if (haloVal > vapor[i]!) {
              vapor[i] = haloVal;
              moved = true;
            }
          }
        }
      }

      if (surge > plumeStrength) {
        plumeX = cx;
        plumeY = cy;
        plumeR = Math.min(0.68, Math.max(curRx, curRy) * 1.15);
        plumeStrength = surge;
      }
      tiltX += puff.tilt[0] * surge;
      tiltY += puff.tilt[1] * surge;
    }

    this.plume = plumeStrength > 0.005 ? [plumeX, plumeY, plumeR, plumeStrength] : [0, 0, 0, 0];
    this.impulse = [tiltX, tiltY];

    /* Once the opening breaths finish, wiped patches slowly cloud back over when left alone. */
    const recloud = this.autoCloud && this.age > BREATH_DONE ? dt / CLOUDS_OVER : 0;
    let leftTotal = 0;
    for (let i = 0; i < cells.length; i += 1) {
      let s = settled[i]!;
      if (recloud > 0 && s < 1) {
        s = Math.min(1, s + recloud);
        settled[i] = s;
        moved = true;
      }
      const next = Math.min(1, s + vapor[i]!);
      if (next !== cells[i]) {
        cells[i] = next;
        moved = true;
      }
      leftTotal += next;
    }

    if (moved) this.changed = true;
    this.lifted =
      this.touched &&
      this.age > BREATH_DONE &&
      puffs.length === 0 &&
      leftTotal < cells.length * LIFTS_BELOW;
  }

  private lift(dt: number): void {
    const { cells, settled, vapor } = this;
    for (let i = 0; i < cells.length; i += 1) {
      vapor[i] = 0;
      if (settled[i]! > RIM[i]!) {
        settled[i] = Math.max(RIM[i]!, settled[i]! - dt * LIFTING);
        this.changed = true;
      }
      if (cells[i]! !== settled[i]!) {
        cells[i] = settled[i]!;
        this.changed = true;
      }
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
        this.settled[i] = Math.min(this.settled[i]!, rest);
        this.vapor[i] = Math.min(this.vapor[i]!, rest);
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
