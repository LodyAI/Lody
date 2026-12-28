import { clamp, ease, mix } from '../film/timeline';
import type { Water } from './water';

export type Point = { readonly x: number; readonly y: number };
/** Middle and size of the square the jellyfish is painted in, and how far it is turned. */
export type JellyfishPlace = Point & { readonly size: number; readonly turn: number };

export type DiveInput = {
  readonly dark: boolean;
  /** What was pressed; `null` when nothing on screen was. */
  readonly origin: Point | null;
  /** The sheet, once it is mounted and until it is gone. */
  readonly sheet: () => HTMLElement | null;
  /** What darkens the workspace behind the sheet. */
  readonly dim: () => HTMLElement | null;
  /** The film's own jellyfish, once the film is up. */
  readonly filmJellyfish: () => JellyfishPlace | null;
  /** The dive has the sheet in hand, so nobody else needs to hide it. */
  readonly onHold: () => void;
  /** The workspace is under water, and what is set up now is not seen to hold anything up. */
  readonly onSunk: () => void;
  /** Nothing is left on screen, and the dive has disposed itself. */
  readonly onEnd: () => void;
};

const SINK_MS = 520;
const SWIM_MS = 1100;
const LIGHT_MS = 1150;
/** Where in the swim the light starts to spread. */
const LIGHT_FROM = 0.86;
/** By then it is in its place in the film, and the film's own one carries on. */
const HANDED_OVER = 0.84;
const RETURN_MS = 720;
/** How long the jellyfish hovers for a story that is still being read. */
const PATIENCE_MS = 1500;
/** How long the water may take to be ready before the story opens without it. */
const WATER_PATIENCE_MS = 1200;
/** A machine too slow to show this is not made to sit through it: from here on it hurries. */
const LONGEST_MS = 4500;
/** One slow frame is a hitch, and no part of the way is skipped. Two are a slow machine. */
const HITCH_MS = 50;
const SLOW_FRAME_MS = 250;
/** Without water the sheet comes and goes by fading. */
const FADE_MS = 240;
/** The painting's square when its animal is the size of an icon beside a label. */
const RESTING_SIZE = 66;
const ABOVE_DIALOG = '81';
/** How briskly it comes and goes. */
const COMING = 4.2;
const GOING = 5.5;

type Floating = { value: number; speed: number };
/** Floats to its goal, a touch past it, and settles. The same at any frame rate. */
function float(at: Floating, goal: number, brisk: number, seconds: number): void {
  const damping = 0.7 * brisk;
  const swing = Math.sqrt(brisk ** 2 - damping ** 2);
  const fade = Math.exp(-damping * seconds);
  const [cos, sin] = [Math.cos(swing * seconds), Math.sin(swing * seconds)];
  const from = at.value - goal;
  const lead = (at.speed + damping * from) / swing;
  const off = fade * (from * cos + lead * sin);
  at.speed = fade * swing * (lead * cos - from * sin) - damping * off;
  at.value = goal + off;
}

/**
 * The way in and out of the story. The workspace sinks under water, the
 * jellyfish swims up from what was pressed, and the paper comes to light around
 * it. Leaving is the same way back. It only draws over the page: focus, keys
 * and the dialog never wait for it.
 *
 * Nothing else keeps time here. The sheet and the dark behind it stay until the
 * water says so, because a machine that stalls would otherwise lose them before the
 * water covers what is underneath, and the workspace would flash through.
 */
export class Dive {
  private readonly canvas: HTMLCanvasElement;
  private readonly lost = () => this.end();
  private startedAt = performance.now();
  private leavingAt = 0;
  private dark = 0;
  private deep = 0;
  private swum = 0;
  private lit = 0;
  private hovered = 0;
  private sunk = false;
  private last = 0;
  private lastTook = 0;
  private raf = 0;
  private sharpness = Math.min(devicePixelRatio || 1, 1.5);
  private frameTime = 16;
  private held: HTMLElement | null = null;
  /** The window size the sheet was last measured in. */
  private measured = '';
  /** Keeps the closed dialog from taking its sheet away. */
  private stay: Animation | null = null;
  /** The film's own jellyfish, looked up once a frame. */
  private film: JellyfishPlace | null = null;
  private stage = { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
  private body: { x: number; y: number; size: number; turn: number; vx: number; vy: number };
  /** On its way. `size` is a logarithm. */
  private readonly way: Record<'x' | 'y' | 'size', Floating>;
  private disposed = false;

  constructor(
    private readonly input: DiveInput,
    private readonly water: Water,
    leaving: boolean
  ) {
    const { canvas } = water;
    this.canvas = canvas;
    canvas.addEventListener('webglcontextlost', this.lost);
    canvas.dataset.part = 'dive';
    canvas.setAttribute('aria-hidden', 'true');
    Object.assign(canvas.style, {
      position: 'fixed',
      inset: '0',
      width: '100%',
      height: '100%',
      pointerEvents: 'none',
      opacity: '1',
      zIndex: ABOVE_DIALOG,
    });
    this.film = input.filmJellyfish();
    if (leaving) this.dark = this.deep = this.swum = this.lit = 1;
    this.hold();
    if (leaving) this.leave();
    const from = leaving ? this.film : null;
    this.body = { ...this.start, size: RESTING_SIZE, turn: 0, ...from, vx: 0, vy: 0 };
    this.way = {
      x: { value: this.body.x, speed: 0 },
      y: { value: this.body.y, speed: 0 },
      size: { value: Math.log(this.body.size), speed: 0 },
    };
    this.shade();
    this.draw(this.startedAt);
    document.body.append(canvas);
    this.raf = requestAnimationFrame(this.tick);
  }

  /** Turns back towards what was pressed, from wherever it has got to. */
  leave(): void {
    if (this.leavingAt) return;
    this.leavingAt = performance.now();
    this.stay = this.held?.animate?.([{ opacity: 1 }, { opacity: 1 }], 60_000) ?? null;
  }

  /** Opened again before it was gone: goes on from here instead of starting over. */
  comeBack(): void {
    if (!this.leavingAt) return;
    this.leavingAt = 0;
    this.startedAt = performance.now();
    this.canvas.style.opacity = '1';
    this.stay?.finish();
    this.stay = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.canvas.removeEventListener('webglcontextlost', this.lost);
    this.canvas.remove();
    /* A drawing buffer as large as the window is not kept while nothing is drawn. */
    this.canvas.width = this.canvas.height = 1;
    this.light(null);
    const dim = this.input.dim();
    if (dim) dim.style.opacity = '1';
    this.stay?.finish();
  }

  private end(): void {
    if (this.disposed) return;
    /* Cut short, whatever is not there yet, or not gone yet, still has to come or go. */
    const abrupt = this.leavingAt ? this.lit > 0 : this.lit < 1;
    const { held, leavingAt, stay } = this;
    const dim = this.input.dim();
    const fades = abrupt && typeof held?.animate === 'function';
    if (fades && leavingAt) this.stay = null;
    this.dispose();
    if (dim && leavingAt) dim.style.opacity = '0';
    if (fades) {
      const between = (from: number, to: number) => [{ opacity: from }, { opacity: to }];
      const fading = held.animate(leavingAt ? between(1, 0) : between(0, 1), FADE_MS);
      dim?.animate(leavingAt ? between(this.dark, 0) : between(this.dark, 1), FADE_MS);
      if (leavingAt) fading.onfinish = () => stay?.finish();
    }
    this.input.onHold();
    if (!leavingAt) this.input.onSunk();
    this.input.onEnd();
  }

  /** Takes over the sheet as soon as the dialog has mounted it. */
  private hold(): void {
    const sheet = this.input.sheet();
    if (!sheet) return;
    if (sheet !== this.held) {
      this.held = sheet;
      this.measured = '';
      this.shine();
      this.input.onHold();
    }
    const size = `${window.innerWidth} ${window.innerHeight}`;
    if (this.leavingAt || this.measured === size) return;
    this.measured = size;
    const { offsetWidth: width, offsetHeight: height } = sheet;
    this.stage = {
      x: (window.innerWidth - width) / 2,
      y: (window.innerHeight - height) / 2,
      width,
      height,
    };
  }

  /** There is only ever one jellyfish on screen. */
  private get handedOver(): boolean {
    return !this.leavingAt && this.lit >= HANDED_OVER && this.film !== null;
  }

  /** On the way out the film's own one stays until this one can be drawn. */
  private get theirs(): boolean {
    return this.handedOver || (this.leavingAt > 0 && this.water.textures.length < 3);
  }

  private light(shape: string | null): void {
    if (!this.held) return;
    this.held.style.clipPath = shape ?? '';
    const own = this.held.querySelector<HTMLElement>('[data-part="jellyfish"]');
    own?.style.setProperty('scale', shape === null || this.theirs ? 'none' : '0');
  }

  /** The dark behind the sheet comes with the water and goes with it. */
  private shade(): void {
    const dim = this.input.dim();
    if (dim) dim.style.opacity = this.dark.toFixed(3);
  }

  private readonly tick = (now: number): void => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.tick);
    const raw = this.last ? now - this.last : 16;
    this.last = now;
    const slow = this.lastTook > HITCH_MS;
    this.lastTook = raw;
    let elapsed = Math.min(raw, slow ? SLOW_FRAME_MS : HITCH_MS);
    this.film = this.input.filmJellyfish();
    const { programs, lost } = this.water;
    if (lost) return this.end();
    this.frameTime = this.frameTime * 0.85 + raw * 0.15;
    if (this.frameTime > 28 && this.sharpness > 0.5) {
      this.sharpness *= 0.75;
      this.frameTime = 16;
    }
    this.hold();
    const since = now - (this.leavingAt || this.startedAt);
    if (since > LONGEST_MS) elapsed = Math.max(elapsed, Math.min(raw, SLOW_FRAME_MS * 2));

    if (!programs) {
      /* It darkens at once; the water follows as soon as it can. */
      if (!this.leavingAt) this.dark = Math.min(1, this.dark + elapsed / SINK_MS);
      this.shade();
      if (since > WATER_PATIENCE_MS) this.end();
      return;
    }
    if (this.leavingAt) {
      this.lit = Math.max(0, this.lit - elapsed / (LIGHT_MS * 0.42));
      this.deep = Math.max(this.deep, this.lit > 0 ? 1 : 0);
      if (this.lit < 0.45) this.swum = Math.max(0, this.swum - elapsed / RETURN_MS);
      if (this.lit <= 0 && this.swum < 0.5)
        this.deep = Math.min(this.deep, ease(this.swum, 0, 0.5));
      this.dark = Math.min(this.dark, this.deep);
      /* Nothing waits where it was pressed, so it fades on arrival. */
      this.canvas.style.opacity = `${ease(this.swum, 0, 0.25)}`;
      if (this.lit <= 0 && this.swum <= 0) return this.end();
    } else {
      this.dark = Math.min(1, this.dark + elapsed / SINK_MS);
      this.deep = Math.min(1, this.deep + elapsed / SINK_MS);
      if (this.deep >= 1 && !this.sunk) {
        this.sunk = true;
        this.input.onSunk();
      }
      this.swum = Math.min(1, this.swum + elapsed / SWIM_MS);
      if (this.swum >= LIGHT_FROM) {
        this.hovered += elapsed;
        if (this.lit > 0 || this.film || this.hovered > PATIENCE_MS) this.lit += elapsed / LIGHT_MS;
      }
      if (this.lit >= 1) return this.end();
    }
    this.shine();
    this.shade();
    this.swim(elapsed);
    this.draw(now);
  };

  private get start(): Point {
    const { x, y, width, height } = this.stage;
    return this.input.origin ?? { x: x + width / 2, y: y + height * 0.72 };
  }

  /** Where the jellyfish stops and the light begins. */
  private get middle(): Point {
    const { x, y, width, height } = this.stage;
    return { x: x + width / 2, y: y + height * 0.47 };
  }

  private get ring(): number {
    const { width, height } = this.stage;
    /* Swells before it runs. */
    const t = clamp(this.lit);
    return (Math.hypot(width, height) / 2 + 440) * (t * t * (1.9 - 0.9 * t));
  }

  private get soft(): number {
    return 20 + Math.min(420, this.ring * 0.8);
  }

  /** The paper is seen only where the light has got to. */
  private shine(): void {
    if (!this.held) return;
    const { ring, middle, stage } = this;
    const at = `${(middle.x - stage.x).toFixed(1)}px ${(middle.y - stage.y).toFixed(1)}px`;
    this.light(`circle(${ring > 0.5 ? ring.toFixed(1) : 0}px at ${at})`);
  }

  /** From the button straight to its place in the film, upright all the way, and back. */
  private swim(elapsed: number): void {
    const { body, film, stage, way } = this;
    const large = Math.min(stage.width * 1.5, stage.height * 1.15, 980);
    const leaving = this.leavingAt > 0;
    if (leaving && this.theirs) return;
    /* Until the film is up it makes for the middle. */
    const goal = leaving
      ? { ...this.start, size: RESTING_SIZE }
      : (film ?? { ...this.middle, size: large });
    const [brisk, seconds] = [leaving ? GOING : COMING, elapsed / 1000];
    float(way.x, goal.x, brisk, seconds);
    float(way.y, goal.y, brisk, seconds);
    float(way.size, Math.log(goal.size), brisk, seconds);
    /* The film's own one is never quite still, so it ends exactly on it. */
    const settle = film && !leaving ? ease(this.lit, 0.3, HANDED_OVER) : 0;
    const x = mix(way.x.value, goal.x, settle);
    const y = mix(way.y.value, goal.y, settle);
    const inertia = 1 - Math.exp(-elapsed / 110);
    body.vx += ((x - body.x) / elapsed - body.vx) * inertia;
    body.vy += ((y - body.y) / elapsed - body.vy) * inertia;
    body.x = x;
    body.y = y;
    body.size = mix(Math.exp(way.size.value), goal.size, settle);
    const lean = clamp(body.vx * 0.2, -0.2, 0.2) * (1 - settle);
    body.turn = mix((film?.turn ?? 0) * settle + lean, body.turn, Math.exp(-elapsed / 120));
  }

  private draw(now: number): void {
    const { canvas, body } = this;
    const { gl, programs, textures } = this.water;
    if (!programs) return;
    const { water, jellyfish } = programs;
    const { innerWidth: width, innerHeight: height } = window;
    const w = Math.max(1, Math.round(width * this.sharpness));
    const h = Math.max(1, Math.round(height * this.sharpness));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const seconds = now / 1000;
    const { start, middle } = this;
    /* As the paper fills the sheet, the water around it drains to the dialog's own dimness. */
    const left = this.leavingAt ? 1 : 1 - ease(this.lit, 0.62, 1);
    gl.viewport(0, 0, w, h);
    gl.disable(gl.BLEND);
    gl.useProgram(water.handle);
    gl.uniform2f(water.at('size'), width, height);
    gl.uniform2f(water.at('origin'), start.x, start.y);
    gl.uniform2f(water.at('centre'), middle.x, middle.y);
    gl.uniform2f(water.at('swimmer'), body.x, body.y - body.size * 0.16);
    gl.uniform1f(water.at('pixel'), h / height);
    gl.uniform1f(water.at('wide'), Math.max(40, body.size * 0.42));
    gl.uniform1f(water.at('deep'), this.deep * left);
    gl.uniform1f(water.at('ring'), this.ring);
    gl.uniform1f(water.at('soft'), this.soft);
    gl.uniform1f(water.at('glow'), 1 - ease(this.lit, 0, 0.6) * 0.9);
    gl.uniform1f(water.at('day'), this.input.dark ? 0 : 1);
    gl.uniform1f(water.at('T'), seconds);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    if (textures.length < 3 || this.handedOver) return;
    const half = body.size / 2;
    const [cos, sin] = [Math.cos(body.turn) * half, Math.sin(body.turn) * half];
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(jellyfish.handle);
    ['A', 'B', 'C'].forEach((name, index) => {
      gl.activeTexture(gl.TEXTURE0 + index);
      gl.bindTexture(gl.TEXTURE_2D, textures[index]!);
      gl.uniform1i(jellyfish.at(name), index);
    });
    gl.uniform2f(jellyfish.at('middle'), (body.x / width) * 2 - 1, 1 - (body.y / height) * 2);
    gl.uniform2f(jellyfish.at('across'), (cos / width) * 2, (-sin / height) * 2);
    gl.uniform2f(jellyfish.at('down'), (-sin / width) * 2, (-cos / height) * 2);
    gl.uniform1f(jellyfish.at('T'), seconds);
    gl.uniform3f(jellyfish.at('m'), 0, 1, 0);
    gl.uniform1f(jellyfish.at('lean'), Math.max(-0.35, Math.min(0.35, body.vx * 0.5)));
    gl.uniform1f(jellyfish.at('glow'), 1.5 * (1 - ease(this.lit, 0.1, 0.7)));
    gl.uniform1f(jellyfish.at('go'), clamp(Math.hypot(body.vx, body.vy) * 1.6));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
