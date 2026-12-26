import { FILM_ART } from '../art';
import { clamp, ease, mix } from '../film/timeline';
import { JELLYFISH_FRAGMENT, SCENE_VERTEX } from '../paint/scene-shaders';
import { createProgram, releaseContext, type Program } from '../paint/webgl';
import { loadImage } from '../wallpaper';
import { PLACED_VERTEX, WATER_FRAGMENT } from './dive-shader';

export type Point = { readonly x: number; readonly y: number };
/** Middle and size of the square the jellyfish is painted in, and how far it is turned. */
export type JellyfishPlace = Point & { readonly size: number; readonly turn: number };

export type DiveInput = {
  readonly dark: boolean;
  /** What was pressed; `null` when nothing on screen was. */
  readonly origin: Point | null;
  /** The sheet, once it is mounted and until it is gone. */
  readonly sheet: () => HTMLElement | null;
  /** The film's own jellyfish, once the film is up. */
  readonly filmJellyfish: () => JellyfishPlace | null;
  /** The dive has the sheet in hand, so nobody else needs to hide it. */
  readonly onHold: () => void;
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
/** A machine too slow to show this is not made to sit through it. */
const LONGEST_MS = 4500;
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

export function canDive(): boolean {
  return (
    typeof WebGL2RenderingContext !== 'undefined' &&
    !window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/**
 * The way in and out of the story. The workspace sinks under water, the
 * jellyfish swims up from what was pressed, and the paper comes to light around
 * it. Leaving is the same way back. It only draws over the page: focus, keys
 * and the dialog never wait for it.
 */
export class Dive {
  private readonly veil = document.createElement('div');
  private readonly canvas = document.createElement('canvas');
  private readonly gl: WebGL2RenderingContext;
  private readonly water: Program;
  private readonly jellyfish: Program;
  private textures: WebGLTexture[] = [];
  private readonly startedAt = performance.now();
  private leavingAt = 0;
  private deep = 0;
  private swum = 0;
  private lit = 0;
  private hovered = 0;
  private last = 0;
  private raf = 0;
  private sharpness = Math.min(devicePixelRatio || 1, 1.5);
  private frameTime = 16;
  private held: HTMLElement | null = null;
  private stage = { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
  private body: { x: number; y: number; size: number; turn: number; vx: number; vy: number };
  /** On its way. `size` is a logarithm. */
  private readonly way: Record<'x' | 'y' | 'size', Floating>;
  private disposed = false;

  constructor(
    private readonly input: DiveInput,
    leaving: boolean
  ) {
    const { canvas, veil } = this;
    const gl = canvas.getContext('webgl2', { premultipliedAlpha: true, antialias: false });
    if (!gl) throw new Error('This device cannot draw the water');
    this.gl = gl;
    this.water = createProgram(gl, SCENE_VERTEX, WATER_FRAGMENT);
    this.jellyfish = createProgram(gl, PLACED_VERTEX, JELLYFISH_FRAGMENT);
    canvas.addEventListener('webglcontextlost', () => this.end());
    canvas.dataset.part = 'dive';
    for (const element of [veil, canvas]) {
      element.setAttribute('aria-hidden', 'true');
      Object.assign(element.style, {
        position: 'fixed',
        inset: '0',
        width: '100%',
        height: '100%',
        pointerEvents: 'none',
      });
    }
    canvas.style.zIndex = ABOVE_DIALOG;
    /* Under the dialog, so only the workspace blurs. */
    veil.style.zIndex = '1';
    if (leaving) {
      this.deep = this.swum = this.lit = 1;
      this.leavingAt = this.startedAt;
    }
    this.hold();
    const from = leaving ? input.filmJellyfish() : null;
    this.body = { ...this.start, size: RESTING_SIZE, turn: 0, ...from, vx: 0, vy: 0 };
    this.way = {
      x: { value: this.body.x, speed: 0 },
      y: { value: this.body.y, speed: 0 },
      size: { value: Math.log(this.body.size), speed: 0 },
    };
    document.body.append(veil, canvas);
    void this.loadJellyfish();
    this.draw(this.startedAt);
    this.raf = requestAnimationFrame(this.tick);
  }

  /** Turns back towards what was pressed, from wherever it has got to. */
  leave(): void {
    if (!this.leavingAt) this.leavingAt = performance.now();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.canvas.remove();
    this.veil.remove();
    this.light(null);
    releaseContext(this.gl);
  }

  private end(): void {
    if (this.disposed) return;
    this.dispose();
    this.input.onHold();
    this.input.onEnd();
  }

  private async loadJellyfish(): Promise<void> {
    const images = await Promise.all(FILM_ART.jellyfish.map(loadImage)).catch(() => []);
    if (this.disposed) return;
    const { gl } = this;
    this.textures = images.map((image) => {
      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return texture;
    });
  }

  /** Takes over the sheet as soon as the dialog has mounted it. */
  private hold(): void {
    const sheet = this.input.sheet();
    if (!sheet) return;
    if (sheet !== this.held) {
      this.held = sheet;
      this.shine();
      this.input.onHold();
    }
    if (this.leavingAt) return;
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
    return !this.leavingAt && this.lit >= HANDED_OVER && this.input.filmJellyfish() !== null;
  }

  /** On the way out the film's own one stays until this one can be drawn. */
  private get theirs(): boolean {
    return this.handedOver || (this.leavingAt > 0 && this.textures.length < 3);
  }

  private light(mask: string | null): void {
    if (!this.held) return;
    this.held.style.maskImage = mask ?? '';
    const own = this.held.querySelector<HTMLElement>('[data-part="jellyfish"]');
    own?.style.setProperty('scale', mask === null || this.theirs ? 'none' : '0');
  }

  private readonly tick = (now: number): void => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.tick);
    const raw = this.last ? now - this.last : 16;
    this.last = now;
    /* The first frames share the machine with a film being set up; no part of the way is skipped. */
    const elapsed = Math.min(raw, 50);
    this.frameTime = this.frameTime * 0.85 + raw * 0.15;
    if (this.frameTime > 28 && this.sharpness > 0.5) {
      this.sharpness *= 0.75;
      this.frameTime = 16;
    }
    this.hold();

    if (this.leavingAt) {
      this.lit = Math.max(0, this.lit - elapsed / (LIGHT_MS * 0.42));
      this.deep = Math.max(this.deep, this.lit > 0 ? 1 : 0);
      if (this.lit < 0.45) this.swum = Math.max(0, this.swum - elapsed / RETURN_MS);
      if (this.swum < 0.5) this.deep = Math.min(this.deep, ease(this.swum, 0, 0.5));
      /* Nothing waits where it was pressed, so it fades on arrival. */
      this.canvas.style.opacity = `${ease(this.swum, 0, 0.25)}`;
      if (this.swum <= 0 || now - this.leavingAt > LONGEST_MS) return this.end();
    } else {
      this.deep = Math.min(1, this.deep + elapsed / SINK_MS);
      this.swum = Math.min(1, this.swum + elapsed / SWIM_MS);
      if (this.swum >= LIGHT_FROM) {
        this.hovered += elapsed;
        if (this.lit > 0 || this.input.filmJellyfish() || this.hovered > PATIENCE_MS)
          this.lit += elapsed / LIGHT_MS;
      }
      if (this.lit >= 1 || now - this.startedAt > LONGEST_MS) return this.end();
    }
    this.shine();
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
    const at = `${middle.x - stage.x}px ${middle.y - stage.y}px`;
    this.light(
      ring > 0.5
        ? `radial-gradient(circle at ${at},#000 ${Math.max(0, ring - 2)}px,transparent ${ring}px)`
        : 'linear-gradient(transparent,transparent)'
    );
    this.veil.style.backdropFilter = `blur(${(ease(this.deep, 0, 1) * 9).toFixed(1)}px)`;
  }

  /** From the button straight to its place in the film, upright all the way, and back. */
  private swim(elapsed: number): void {
    const { body, stage, way } = this;
    const film = this.input.filmJellyfish();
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
    const { gl, canvas, water, jellyfish, body } = this;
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

    if (this.textures.length < 3 || this.handedOver) return;
    const half = body.size / 2;
    const [cos, sin] = [Math.cos(body.turn) * half, Math.sin(body.turn) * half];
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(jellyfish.handle);
    ['A', 'B', 'C'].forEach((name, index) => {
      gl.activeTexture(gl.TEXTURE0 + index);
      gl.bindTexture(gl.TEXTURE_2D, this.textures[index]!);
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
