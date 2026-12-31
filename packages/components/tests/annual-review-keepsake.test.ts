import { describe, expect, it } from 'vitest';
import { CARD_HEIGHT, Fog } from '../src/components/annual-review/keepsake/fog';
import {
  pointInRoom,
  pointOnCard,
  PORTRAIT,
} from '../src/components/annual-review/keepsake/keepsake';
import { CLIP_SECONDS, clipShot } from '../src/components/annual-review/keepsake/keepsake-clip';

function run(fog: Fog, seconds: number): void {
  for (let i = 0; i < seconds * 60; i += 1) fog.step(1 / 60);
}

function fogged(): Fog {
  const fog = new Fog(1);
  run(fog, 5);
  return fog;
}

describe('the breath on the card', () => {
  it('clouds over step by step across distinct exhales before covering every corner', () => {
    const fog = new Fog(1);
    expect(fog.at(0.5, 0.7)).toBe(0);
    /* After the first exhale, the lower-center is misted while the top corner is still clear. */
    run(fog, 1.3);
    expect(fog.at(0.45, 0.9)).toBeGreaterThan(0.75);
    expect(fog.at(0.05, 0.05)).toBeLessThan(0.05);
    const afterFirst = fog.cells.reduce((sum, cell) => sum + cell, 0);
    /* Each subsequent breath expands coverage until all corners are fogged. */
    run(fog, 1.2);
    const afterSecond = fog.cells.reduce((sum, cell) => sum + cell, 0);
    expect(afterSecond).toBeGreaterThan(afterFirst * 1.4);
    run(fog, 2.5);
    expect(fog.at(0.03, 0.03)).toBeGreaterThan(0.95);
    expect(fog.at(0.97, CARD_HEIGHT - 0.03)).toBeGreaterThan(0.95);
  });

  it('can breathe a fresh puff onto a card that was wiped clear', () => {
    const fog = fogged();
    for (let y = 0.25; y < 1.2; y += 0.1) fog.wipe([0.1, y], [0.9, y]);
    run(fog, 2);
    expect(fog.lifted).toBe(true);
    expect(fog.at(0.5, 0.7)).toBe(0);
    fog.breathe([0.5, 0.7]);
    run(fog, 0.9);
    expect(fog.lifted).toBe(false);
    expect(fog.at(0.5, 0.7)).toBeGreaterThan(0.8);
    expect(fog.at(0.05, 0.05)).toBeLessThan(0.35);
  });

  it('clears the whole path of a quick stroke and nothing beside it', () => {
    const fog = fogged();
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

describe('the film of the card', () => {
  it('ends as the saved picture shows it', () => {
    const { tilt, centre, focus: _focus, ...last } = clipShot(CLIP_SECONDS);
    const { tilt: stands, centre: middle, focus: _still, ...picture } = PORTRAIT;
    for (const [name, value] of Object.entries(picture)) {
      expect([last[name as keyof typeof last]].flat()).toEqual(
        [value].flat().map((number) => expect.closeTo(number, 6))
      );
    }
    expect(tilt).toEqual(stands.map((angle) => expect.closeTo(angle, 6)));
    expect(centre).toEqual(middle.map((at) => expect.closeTo(at, 6)));
  });

  it('keeps the jellyfish in focus first and the name later, however the card leans', () => {
    const depth = (point: readonly [number, number, number], seconds: number) =>
      pointInRoom(point, clipShot(seconds))[2];
    expect(clipShot(0).focus).toBeCloseTo(depth([-0.02, -0.2, -0.06], 0));
    expect(clipShot(3.9).focus).toBeCloseTo(depth([-0.12, 0.33, 0], 3.9));
  });

  it('only ever moves away from the card', () => {
    const zooms = Array.from({ length: 71 }, (_, i) => clipShot((i / 70) * CLIP_SECONDS).zoom);
    expect(zooms).toEqual([...zooms].sort((a, b) => b - a));
    expect(zooms[0]).toBeGreaterThan(2);
  });

  it('leaves quickly and sets the card down slowly, never at one speed', () => {
    const away = (share: number) =>
      1 - Math.log(clipShot(share * CLIP_SECONDS).zoom) / Math.log(clipShot(0).zoom);
    const steps = Array.from({ length: 20 }, (_, i) => away((i + 1) / 20) - away(i / 20));
    expect(Math.max(...steps)).toBeGreaterThan(2.5 / 20);
    expect(away(0.15)).toBeLessThan(0.15);
    expect(away(0.5)).toBeGreaterThan(0.8);
    const settling = steps.slice(10);
    expect(settling).toEqual([...settling].sort((a, b) => b - a));
  });
});
