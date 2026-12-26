import { dice, type Wash } from './composition';

type Point = readonly [x: number, y: number];

/** Pushes the middle of every side in or out; soft sides wander further than firm ones. */
function deform(
  points: readonly Point[],
  softness: readonly number[],
  roll: () => number
): [Point[], number[]] {
  const nextPoints: Point[] = [];
  const nextSoftness: number[] = [];
  points.forEach((from, index) => {
    const to = points[(index + 1) % points.length]!;
    const soft = softness[index]!;
    const [dx, dy] = [to[0] - from[0], to[1] - from[1]];
    const push = (roll() + roll() + roll() - 1.5) * soft;
    const along = 0.35 + roll() * 0.3;
    nextPoints.push(from, [from[0] + dx * along - dy * push, from[1] + dy * along + dx * push]);
    nextSoftness.push(soft, soft * (0.8 + roll() * 0.4));
  });
  return [nextPoints, nextSoftness];
}

const LAYERS = 20;

/**
 * A puddle without WebGL: many thin layers of one ragged shape, each strayed a
 * little further, so the edge is firm in places and bled in others.
 */
export function layPlainWash(
  context: CanvasRenderingContext2D,
  wash: Pick<Wash, 'c1' | 'c2' | 'seed'>,
  { x, y, radius }: { readonly x: number; readonly y: number; readonly radius: number }
): void {
  const roll = dice(Math.floor(wash.seed * 1e9));
  const turn = roll() * Math.PI * 2;
  let points: Point[] = Array.from({ length: 9 }, (_, index) => {
    const angle = turn + (index / 9) * Math.PI * 2;
    const reach = radius * (0.72 + roll() * 0.3);
    return [x + Math.cos(angle) * reach, y + Math.sin(angle) * reach];
  });
  let softness = points.map(() => 0.12 + roll() * 0.5);
  /* A small dab needs no more corners than it has pixels to show them. */
  const detail = radius > 60 ? 3 : 2;
  for (let i = 0; i < detail; i++) [points, softness] = deform(points, softness, roll);

  /* Where the pigment gathered: a smaller pool inside the puddle, off to one side. */
  const pool: Point = [x + (roll() - 0.5) * radius * 0.7, y + (roll() - 0.5) * radius * 0.7];
  const trace = (outline: readonly Point[], scale: number) => {
    context.beginPath();
    for (const [px, py] of outline) {
      context.lineTo(pool[0] + (px - pool[0]) * scale, pool[1] + (py - pool[1]) * scale);
    }
    context.closePath();
  };

  context.save();
  context.globalAlpha = 0.045;
  for (let layer = 0; layer < LAYERS; layer++) {
    let [outline, loose] = deform(points, softness, roll);
    for (let i = 1; i < detail; i++) [outline, loose] = deform(outline, loose, roll);
    const pooled = layer % 3 === 2;
    context.fillStyle = pooled ? wash.c2 : wash.c1;
    trace(outline, pooled ? 0.45 + roll() * 0.4 : 1);
    context.fill();
  }
  /* Water dries from the middle and leaves the edge darker. */
  context.globalAlpha = 0.22;
  context.strokeStyle = wash.c2;
  context.lineWidth = Math.max(0.6, radius * 0.012);
  trace(points, 0.985);
  context.stroke();
  context.restore();
}
