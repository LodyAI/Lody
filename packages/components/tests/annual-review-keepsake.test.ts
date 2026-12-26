import { describe, expect, it } from 'vitest';
import { CARD_HEIGHT, Fog } from '../src/components/annual-review/keepsake/fog';
import { pointOnCard } from '../src/components/annual-review/keepsake/keepsake';

function run(fog: Fog, seconds: number): void {
  for (let i = 0; i < seconds * 60; i += 1) fog.step(1 / 60);
}

function fogged(): Fog {
  const fog = new Fog(1);
  run(fog, 5);
  return fog;
}

describe('the breath on the card', () => {
  it('starts clear, so the card is seen before it clouds over', () => {
    const fog = new Fog(1);
    expect(fog.at(0.5, 0.7)).toBe(0);
    run(fog, 5);
    expect(fog.at(0.03, 0.03)).toBeGreaterThan(0.95);
    expect(fog.at(0.97, CARD_HEIGHT - 0.03)).toBeGreaterThan(0.95);
  });

  it('clears the whole path of a quick stroke and nothing beside it', () => {
    const fog = new Fog(1);
    run(fog, 2.6);
    fog.wipe([0.2, 0.4], [0.8, 0.4]);
    for (const x of [0.2, 0.35, 0.5, 0.65, 0.8]) expect(fog.at(x, 0.4)).toBe(0);
    expect(fog.at(0.5, 0.15)).toBeGreaterThan(0.95);
  });

  it('gathers the wiped water into beads, and clouds over again when left alone', () => {
    const fog = fogged();
    fog.beads.length = 0;
    for (let i = 0; i < 6; i += 1) fog.wipe([0.1, 0.3 + i * 0.05], [0.9, 0.3 + i * 0.05]);
    expect(fog.beads.length).toBeGreaterThan(0);
    const wiped = fog.cells.reduce((sum, cell) => sum + cell, 0);
    run(fog, 60);
    expect(fog.cells.reduce((sum, cell) => sum + cell, 0)).toBeGreaterThan(wiped);
  });

  it('lets a heavy bead run down, clear a path and leave the card', () => {
    const fog = fogged();
    fog.beads.length = 0;
    fog.drip();
    const bead = fog.beads[0]!;
    const from = bead.y;
    let cleared = false;
    for (let i = 0; i < 60 * 20 && fog.beads.includes(bead); i += 1) {
      fog.step(1 / 60);
      cleared ||= bead.y > from + 0.2 && fog.at(bead.x, bead.y - 0.005) < 0.3;
    }
    expect(cleared).toBe(true);
    expect(bead.y).toBeGreaterThan(from + 0.2);
  });

  it('lifts by itself once most of it is wiped, and stays clear for a picture', () => {
    const fog = fogged();
    for (let y = 0.25; y < 1.2; y += 0.1) fog.wipe([0.1, y], [0.9, y]);
    run(fog, 2);
    expect(fog.at(0.5, 0.2)).toBe(0);
    expect(fog.at(0.5, 1.22)).toBe(0);
    run(fog, 60);
    fog.drip();
    expect(fog.at(0.5, 0.7)).toBe(0);
    expect(Math.max(...fog.cells)).toBeLessThan(0.31);
  });

  it('never keeps more beads than it can draw', () => {
    const fog = fogged();
    /* Always the same corner, so the rest never lifts. */
    for (let i = 0; i < 200; i += 1) {
      fog.wipe([0.1, 0.1 + (i % 4) * 0.1], [0.9, 0.1 + (i % 4) * 0.1]);
      run(fog, 0.5);
    }
    expect(fog.lifted).toBe(false);
    expect(fog.beads.length).toBeLessThanOrEqual(90);
  });
});

describe('where the hand touches the card', () => {
  it('is the middle of the card at the middle of the picture, however it leans', () => {
    for (const tilt of [
      [0, 0],
      [0.3, -0.4],
    ] as const) {
      const [x, y] = pointOnCard(0.5, 0.5, tilt);
      expect(x).toBeCloseTo(0.5);
      expect(y).toBeCloseTo(CARD_HEIGHT / 2);
    }
  });

  it('follows the side that turns away, which looks shorter', () => {
    const flat = pointOnCard(0.8, 0.5, [0, 0])[0];
    const near = pointOnCard(0.8, 0.5, [0, 0.4])[0];
    const far = pointOnCard(0.8, 0.5, [0, -0.4])[0];
    expect(flat).toBeCloseTo(0.5 + 0.3 * 1.36);
    expect(Math.max(near, far)).toBeGreaterThan(flat + 0.03);
  });
});
