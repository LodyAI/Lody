import type { JellyfishFrame } from '../paint/scene';
import { clamp, ease, mix } from './timeline';

/** Where the jellyfish should be, and how it should look, at this point of the film. */
export type JellyfishPose = {
  readonly x: number;
  readonly y: number;
  /** Width of the bell in pixels. */
  readonly width: number;
  readonly turn?: number;
  readonly glow?: number;
  /** Pale, blue, coral. */
  readonly mix?: readonly [number, number, number];
  readonly opacity?: number;
  /** How far the young ones have come out, 0 to 1. */
  readonly young?: number;
  /** Milliseconds it takes to get most of the way there. */
  readonly ease?: number;
};

type Swimmer = {
  x: number;
  y: number;
  width: number;
  turn: number;
  glow: number;
  mix: [number, number, number];
  opacity: number;
  young: number;
  vx: number;
  vy: number;
};

/** The painted canvas has room around the animal for its glow; this is the part with the animal. */
export const JELLYFISH_CROP = { x: 1 / 6, y: 0.18, size: 1 / 1.5 };
/** Bell width as a fraction of that part. */
const BELL = 0.36;

export function drawJellyfish(
  source: HTMLCanvasElement,
  target: HTMLCanvasElement | OffscreenCanvas
): void {
  const context = target.getContext('2d') as CanvasRenderingContext2D | null;
  if (!context) return;
  const w = source.width;
  context.clearRect(0, 0, target.width, target.height);
  context.drawImage(
    source,
    w * JELLYFISH_CROP.x,
    w * JELLYFISH_CROP.y,
    w * JELLYFISH_CROP.size,
    w * JELLYFISH_CROP.size,
    0,
    0,
    target.width,
    target.height
  );
}

/**
 * The one jellyfish of the page. Scenes only say where it belongs; it swims
 * there itself, so a scene change never makes it jump.
 */
export class Jellyfish {
  private body: Swimmer | null = null;
  private drawnAt = 0;

  constructor(
    private readonly element: HTMLElement,
    readonly canvas: HTMLCanvasElement,
    private readonly young: readonly HTMLCanvasElement[],
    private readonly still: boolean
  ) {}

  swim(
    pose: JellyfishPose,
    now: number,
    elapsed: number,
    stageWidth: number,
    paint: ((frame: JellyfishFrame) => void) | null
  ): void {
    const target: Swimmer = {
      x: pose.x,
      y: pose.y,
      width: pose.width,
      turn: pose.turn ?? 0,
      glow: pose.glow ?? 0,
      mix: [...(pose.mix ?? [0, 1, 0])],
      opacity: pose.opacity ?? 1,
      young: pose.young ?? 0,
      vx: 0,
      vy: 0,
    };
    const body = this.body;
    const lost = body && Math.hypot(target.x - body.x, target.y - body.y) > stageWidth * 1.6;
    if (!body || this.still || lost || (body.opacity < 0.01 && target.opacity > 0)) {
      this.body = target;
    } else {
      const time = pose.ease ?? 300;
      const follow = 1 - Math.exp(-elapsed / time);
      const settle = 1 - Math.exp(-elapsed / (time * 1.1));
      const inertia = 1 - Math.exp(-elapsed / 140);
      const x = mix(body.x, target.x, follow);
      const y = mix(body.y, target.y, follow);
      body.vx += ((x - body.x) / Math.max(8, elapsed) - body.vx) * inertia;
      body.vy += ((y - body.y) / Math.max(8, elapsed) - body.vy) * inertia;
      body.x = x;
      body.y = y;
      body.width *= Math.pow(target.width / body.width, settle);
      body.turn = mix(body.turn, target.turn, settle);
      body.glow = mix(body.glow, target.glow, settle);
      body.young = mix(body.young, target.young, settle);
      body.mix = body.mix.map((v, i) => mix(v, target.mix[i]!, settle)) as Swimmer['mix'];
      body.opacity = target.opacity;
    }
    this.render(this.body!, now, paint);
  }

  private render(
    body: Swimmer,
    now: number,
    paint: ((frame: JellyfishFrame) => void) | null
  ): void {
    const seconds = now / 1000;
    const bob = this.still ? 0 : Math.sin(seconds * 1.7) * 0.05 * body.width;
    const sway = this.still ? 0 : Math.sin(seconds * 0.6) * 0.05;
    const turn = body.turn + sway + clamp(body.vx * 0.55, -0.55, 0.55);
    const size = body.width / BELL;
    this.element.style.opacity = String(body.opacity);
    this.element.style.visibility = body.opacity > 0.01 ? 'visible' : 'hidden';
    this.element.style.transform = `translate(${body.x - size * 0.75}px,${body.y + bob - size * 0.45}px) rotate(${turn}rad) scale(${size / 600})`;
    if (now - this.drawnAt <= 24) return;
    this.drawnAt = now;
    paint?.({
      seconds: this.still ? 1.2 : seconds,
      mix: body.mix,
      lean: clamp(body.vx * 0.5, -0.35, 0.35),
      glow: body.glow,
      speed: clamp(Math.hypot(body.vx, body.vy) * 1.2),
    });
    this.young.forEach((canvas, i) => {
      const out = body.young > 0.02;
      canvas.style.visibility = out ? 'visible' : 'hidden';
      if (!out) return;
      drawJellyfish(this.canvas, canvas);
      const angle = i * 1.2566 + seconds * 0.16;
      const orbit = body.width * (1.15 + 0.25 * (i % 2)) * body.young;
      const scale = (body.width * (0.3 + 0.06 * (i % 3))) / BELL / canvas.width;
      const half = canvas.width / 2;
      canvas.style.opacity = String(ease(body.young, 0.1 + i * 0.12, 0.4 + i * 0.12) * 0.95);
      canvas.style.transform = `translate(${body.x + Math.cos(angle) * orbit * 1.35 - half}px,${body.y + body.width * 0.45 + Math.sin(angle) * orbit * 0.75 - half}px) rotate(${Math.sin(seconds * 0.8 + i) * 0.2}rad) scale(${scale})`;
    });
  }
}
