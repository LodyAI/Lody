import { paintUnit, type Wash } from './composition';
import { FULLSCREEN_VERTEX, VIEW_FRAGMENT, WASH_FRAGMENT } from './watercolor-shader';
import {
  beginProgram,
  programsReady,
  releaseContext,
  type PendingProgram,
  type Program,
} from '@/lib/webgl-program';

const PAPER_LIGHT = '#f8f4ea';
const PAPER_DARK = '#111a2b';

export type PaintOptions = {
  readonly seed: number;
  readonly dark: boolean;
  /** Leave the paper out, so the paint lies on whatever is behind the canvas. */
  readonly transparent?: boolean;
};

/** Part of the sheet in canvas pixels, counted from the bottom left as WebGL does. */
type Patch = { readonly x: number; readonly y: number; readonly w: number; readonly h: number };

const around = (a: Patch | null, b: Patch | null): Patch | null => {
  if (!a || !b) return a ?? b;
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    w: Math.max(a.x + a.w, b.x + b.w) - x,
    h: Math.max(a.y + a.h, b.y + b.h) - y,
  };
};

/** The largest piece developed at once; larger ones are put together from several. */
const MOST_PATCH = 2048;
/** Pixels laid, or developed, in one frame while nobody is looking. */
const UNSEEN_PIXELS = 1_000_000;
/** A frame that took longer than this has nothing to spare. */
const BUSY_FRAME_MS = 24;

/** Answers which wash is on top at a canvas pixel, or -1. */
export type StrokeMap = {
  readonly width: number;
  readonly height: number;
  readonly at: (x: number, y: number) => number;
};

export type LivePainting = {
  /** Ask for the first `count` washes. Close gaps bleed in one by one, wide ones catch up. */
  readonly show: (count: number) => void;
  /** Have the first `count` washes there, a few at a time, while nobody can see this canvas. */
  readonly ready: (count: number) => void;
  /** Paint on at an even pace until `count`. */
  readonly paintTo: (count: number, durationMs: number) => void;
  /** Start again from blank paper. */
  readonly replay: (durationMs: number) => void;
  /** Return from an even pace to following `show`. */
  readonly settle: () => void;
  readonly setTransparent: (transparent: boolean) => void;
  readonly painted: () => number;
  readonly isDone: () => boolean;
  readonly strokes: () => StrokeMap | null;
  readonly stop: () => void;
};

const channels = (hex: string): [number, number, number] => [
  parseInt(hex.slice(1, 3), 16) / 255,
  parseInt(hex.slice(3, 5), 16) / 255,
  parseInt(hex.slice(5, 7), 16) / 255,
];
/** Pigment is stored as absorbance, so layers add up the way glazes do. */
const absorbance = (hex: string) =>
  channels(hex).map((v) => -Math.log(Math.max(v, 0.02))) as [number, number, number];

/** Whether this device was seen to hold paint at the precision it needs. */
let mixesPrecisely = false;

type Layer = { readonly buffer: WebGLFramebuffer; readonly textures: readonly WebGLTexture[] };

/**
 * Watercolour in WebGL2. Each wash is one puddle: pigment gathers at its edge,
 * thins in the middle, bleeds where the paper is wet and settles in the grain.
 *
 * One painter owns one context and one sheet of paper, so a painter that is
 * painting live must not be borrowed for anything else.
 */
export class WatercolorPainter {
  private gl: WebGL2RenderingContext | null = null;
  private readonly surface = document.createElement('canvas');
  private pending: readonly PendingProgram[] = [];
  private washProgram!: Program;
  private viewProgram!: Program;
  private layers: Layer[] = [];
  private width = 0;
  private height = 0;
  private disposed = false;

  dispose(): void {
    this.disposed = true;
    releaseContext(this.gl);
    this.gl = null;
    this.layers = [];
  }

  /** Gets the brushes ready without holding up the page. */
  async prepare(): Promise<void> {
    if (this.gl) return;
    this.open();
    await programsReady(this.pending);
  }

  /** Paints a finished picture, a few washes per frame. Resolves `false` when abandoned. */
  async paint(
    canvas: HTMLCanvasElement,
    washes: readonly Wash[],
    options: PaintOptions,
    abandoned: () => boolean = () => false
  ): Promise<boolean> {
    const gl = this.context();
    if (gl.getParameter(gl.MAX_TEXTURE_SIZE) < Math.max(canvas.width, canvas.height)) {
      throw new Error('This device cannot paint a sheet that large');
    }
    this.clear(canvas.width, canvas.height);
    /* Put together from a few pieces costs less than waiting for another size. */
    if (this.surface.width * this.surface.height * 8 < canvas.width * canvas.height) {
      this.fitSurface(canvas.width, canvas.height);
    }
    for (let i = 0; i < washes.length; i += 1) {
      if (this.disposed || abandoned()) return false;
      this.lay(washes[i]!, options);
      if (i % 4 === 3) {
        gl.flush();
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    }
    if (this.disposed || abandoned()) return false;
    this.develop(canvas, options);
    return true;
  }

  /** Paints as the reader moves. Runs its own frame loop until `stop`. */
  live(
    canvas: HTMLCanvasElement,
    washes: readonly Wash[],
    options: PaintOptions,
    onWash?: (wash: Wash) => void
  ): LivePainting {
    this.context();
    this.clear(canvas.width, canvas.height);
    const patches = washes.map((wash) => this.patchOf(wash));
    this.fitSurface(
      Math.max(1, ...patches.map((patch) => patch?.w ?? 0)),
      Math.max(1, ...patches.map((patch) => patch?.h ?? 0))
    );
    let transparent = options.transparent ?? false;
    let done = 0;
    let wanted = 0;
    let bleeding = 0;
    let pace = 0;
    let catchingUp = false;
    let stopped = false;
    let unseen = false;
    let map: StrokeMap | null = null;
    let last = performance.now();
    let frame = 0;
    /* Only what changed is drawn again. A whole sheet for one dab is what makes scrolling stutter. */
    const sheet: Patch = { x: 0, y: 0, w: canvas.width, h: canvas.height };
    let painted: Patch | null = null;
    let stale: Patch | null = null;
    let blank = true;
    const lay = (wash: Wash, growth?: number): number => {
      const patch = this.lay(wash, options, growth);
      painted = around(painted, patch);
      stale = around(stale, patch);
      return patch ? patch.w * patch.h : 0;
    };
    const wipe = () => {
      this.clear(canvas.width, canvas.height);
      done = 0;
      painted = stale = map = null;
      blank = true;
    };
    const develop = () => {
      if (blank) {
        blank = false;
        canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
        stale = transparent ? painted : sheet;
      }
      if (!stale) return;
      const rows = unseen ? Math.max(1, Math.floor(UNSEEN_PIXELS / stale.w)) : stale.h;
      const now: Patch = { ...stale, h: Math.min(rows, stale.h) };
      stale = now.h < stale.h ? { ...stale, y: stale.y + now.h, h: stale.h - now.h } : null;
      this.develop(canvas, { ...options, transparent }, now);
    };
    develop();

    const step = (now: number) => {
      if (stopped || this.disposed || !this.gl) return;
      frame = requestAnimationFrame(step);
      const elapsed = Math.min(120, now - last);
      last = now;
      if (unseen && bleeding) {
        lay(washes[done++]!);
        bleeding = 0;
      }
      if (wanted < done && !bleeding) {
        wipe();
        catchingUp = true;
      }
      if (done < wanted || bleeding) {
        map = null;
        const gap = wanted - done;
        if (unseen) {
          let room = elapsed > BUSY_FRAME_MS ? 0 : UNSEEN_PIXELS;
          do room -= lay(washes[done++]!);
          while (done < wanted && room > 0);
          if (done < wanted) return;
        } else if (!pace && (gap > 6 || catchingUp)) {
          for (let i = 0; i < 10 && done < wanted; i += 1) lay(washes[done++]!);
          if (done < wanted && catchingUp) return;
        } else {
          const wash = washes[done]!;
          const duration = pace || (wash.peak ? 1700 : done === 0 ? 2800 : gap > 2 ? 190 : 430);
          bleeding += elapsed / duration;
          if (bleeding >= 1) {
            lay(wash);
            done += 1;
            bleeding = 0;
            onWash?.(wash);
          } else {
            lay(wash, Math.min(0.999, 1 - (1 - bleeding) ** 2.6));
          }
        }
      }
      catchingUp = false;
      develop();
    };
    frame = requestAnimationFrame(step);

    return {
      show: (count) => {
        unseen = false;
        if (!pace) wanted = Math.min(count, washes.length);
      },
      ready: (count) => {
        unseen = true;
        pace = 0;
        wanted = Math.min(count, washes.length);
      },
      paintTo: (count, durationMs) => {
        unseen = false;
        pace = durationMs / Math.max(1, count - done);
        wanted = Math.min(count, washes.length);
      },
      replay: (durationMs) => {
        unseen = false;
        pace = durationMs / Math.max(1, washes.length);
        wipe();
        bleeding = 0;
        wanted = washes.length;
      },
      settle: () => {
        pace = 0;
      },
      setTransparent: (next) => {
        if (next === transparent) return;
        transparent = next;
        blank = true;
      },
      painted: () => done,
      isDone: () => done >= washes.length && !bleeding,
      strokes: () => {
        if (done < washes.length || bleeding || !this.gl) return null;
        return (map ??= this.readStrokes());
      },
      stop: () => {
        stopped = true;
        cancelAnimationFrame(frame);
      },
    };
  }

  private context(): WebGL2RenderingContext {
    const gl = this.open();
    [this.washProgram, this.viewProgram] = this.pending.map((program) => program(true)!) as [
      Program,
      Program,
    ];
    return gl;
  }

  private open(): WebGL2RenderingContext {
    if (this.disposed) throw new Error('The painter has been put away');
    if (this.gl) return this.gl;
    const gl = this.surface.getContext('webgl2', { preserveDrawingBuffer: true, antialias: false });
    if (
      !gl ||
      !(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'))
    ) {
      releaseContext(gl);
      throw new Error('This device cannot paint in watercolor');
    }
    this.pending = [WASH_FRAGMENT, VIEW_FRAGMENT].map((fragment) =>
      beginProgram(gl, FULLSCREEN_VERTEX, fragment)
    );
    this.surface.addEventListener('webglcontextlost', () => {
      this.gl = null;
      this.layers = [];
      this.width = 0;
    });
    return (this.gl = gl);
  }

  /** Two layers: the dry paper, and a draft where a wash still bleeding is drawn over it. */
  private clear(width: number, height: number): void {
    const gl = this.gl!;
    if (width !== this.width || height !== this.height) {
      for (const layer of this.layers) {
        for (const texture of layer.textures) gl.deleteTexture(texture);
        gl.deleteFramebuffer(layer.buffer);
      }
      this.width = width;
      this.height = height;
      this.layers = [0, 1].map(() => {
        const buffer = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, buffer);
        const textures = [gl.RGBA16F, gl.RGBA8].map((format, index) => {
          const texture = gl.createTexture();
          gl.bindTexture(gl.TEXTURE_2D, texture);
          gl.texStorage2D(gl.TEXTURE_2D, 1, format, width, height);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
          gl.framebufferTexture2D(
            gl.FRAMEBUFFER,
            gl.COLOR_ATTACHMENT0 + index,
            gl.TEXTURE_2D,
            texture,
            0
          );
          return texture;
        });
        return { buffer, textures };
      });
      /* The answer waits for everything drawn so far, and is the same for every painter. */
      if (!mixesPrecisely) {
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
          throw new Error('This device cannot mix paint precisely enough');
        }
        mixesPrecisely = true;
      }
    }
    gl.disable(gl.SCISSOR_TEST);
    for (const layer of this.layers) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, layer.buffer);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
  }

  private use(program: Program, options: PaintOptions, layer: number): void {
    const gl = this.gl!;
    gl.useProgram(program.handle);
    gl.uniform2f(program.at('S'), this.width, this.height);
    gl.uniform1f(program.at('U'), paintUnit(this.width, this.height));
    gl.uniform1f(program.at('sd'), options.seed % 97 || 1);
    gl.uniform1i(program.at('St'), 0);
    gl.uniform1i(program.at('Id'), 1);
    this.layers[layer]!.textures.forEach((texture, index) => {
      gl.activeTexture(gl.TEXTURE0 + index);
      gl.bindTexture(gl.TEXTURE_2D, texture);
    });
  }

  /** The part of the sheet a wash can reach. */
  private patchOf(wash: Wash): Patch | null {
    const unit = paintUnit(this.width, this.height);
    const [cx, cy, zoom] = wash.cam ?? [0, 0, 1];
    const reach = (wash.r * 1.9 * unit) / zoom;
    const px = this.width / 2 + ((wash.x - cx) / zoom) * unit;
    const py = this.height / 2 - ((wash.y - cy) / zoom) * unit;
    const x = Math.max(0, Math.floor(px - reach));
    const y = Math.max(0, Math.floor(py - reach));
    const w = Math.min(this.width, Math.ceil(px + reach)) - x;
    const h = Math.min(this.height, Math.ceil(py + reach)) - y;
    return w > 0 && h > 0 ? { x, y, w, h } : null;
  }

  /**
   * `growth` below 1 is water still spreading: it stays on the draft layer.
   * Answers what it may have touched.
   */
  private lay(wash: Wash, options: PaintOptions, growth = 1): Patch | null {
    const gl = this.gl!;
    const patch = this.patchOf(wash);
    if (!patch) return null;
    const { x, y, w, h } = patch;
    const [cx, cy, zoom] = wash.cam ?? [0, 0, 1];

    this.use(this.washProgram, options, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.layers[1]!.buffer);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    gl.viewport(0, 0, this.width, this.height);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(x, y, w, h);
    const at = this.washProgram.at;
    gl.uniform4f(at('a'), wash.x, wash.y, wash.r, wash.load);
    gl.uniform4f(at('b'), ...absorbance(wash.c1), wash.rot);
    gl.uniform4f(at('c'), ...absorbance(wash.c2), wash.asp);
    gl.uniform4f(at('e'), wash.wet, wash.back, wash.mix, wash.seed);
    gl.uniform1f(at('g'), growth);
    gl.uniform3f(at('cam'), cx, cy, zoom);
    gl.uniform1f(at('idx'), wash.n);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.disable(gl.SCISSOR_TEST);
    if (growth < 1) return patch;

    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.layers[1]!.buffer);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.layers[0]!.buffer);
    for (const index of [0, 1]) {
      gl.readBuffer(gl.COLOR_ATTACHMENT0 + index);
      gl.drawBuffers(index ? [gl.NONE, gl.COLOR_ATTACHMENT1] : [gl.COLOR_ATTACHMENT0, gl.NONE]);
      gl.blitFramebuffer(x, y, x + w, y + h, x, y, x + w, y + h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    }
    return patch;
  }

  /** Turns the paint on `patch` into light and puts it on the canvas. The rest stays as it is. */
  private develop(
    canvas: HTMLCanvasElement,
    options: PaintOptions,
    patch: Patch = { x: 0, y: 0, w: this.width, h: this.height }
  ): void {
    const gl = this.gl!;
    const { surface } = this;
    this.use(this.viewProgram, options, 1);
    const at = this.viewProgram.at;
    gl.uniform3f(at('paper'), ...channels(options.dark ? PAPER_DARK : PAPER_LIGHT));
    gl.uniform1f(at('dk'), options.dark ? 1 : 0);
    gl.uniform1f(at('clr'), options.transparent ? 1 : 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const context = canvas.getContext('2d');
    for (let y = patch.y; y < patch.y + patch.h; y += surface.height) {
      const h = Math.min(surface.height, patch.y + patch.h - y);
      for (let x = patch.x; x < patch.x + patch.w; x += surface.width) {
        const w = Math.min(surface.width, patch.x + patch.w - x);
        gl.uniform2f(at('off'), x, y);
        gl.viewport(0, 0, w, h);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        const top = this.height - y - h;
        context?.clearRect(x, top, w, h);
        context?.drawImage(surface, 0, surface.height - h, w, h, x, top, w, h);
      }
    }
  }

  /**
   * Browsers copy all of a WebGL canvas however little of it is drawn, so it is only as large as
   * the largest piece developed at once. Resizing waits for the graphics card, so it is done once
   * for a sheet and never while painting.
   */
  private fitSurface(width: number, height: number): void {
    const fit = (size: number) => Math.ceil(size / Math.ceil(size / MOST_PATCH));
    const { surface } = this;
    if (surface.width === fit(width) && surface.height === fit(height)) return;
    surface.width = fit(width);
    surface.height = fit(height);
  }

  private readStrokes(): StrokeMap {
    const gl = this.gl!;
    const { width, height } = this;
    const pixels = new Uint8Array(width * height * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.layers[0]!.buffer);
    gl.readBuffer(gl.COLOR_ATTACHMENT1);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    return {
      width,
      height,
      at: (x, y) => {
        const i = ((height - 1 - y) * width + x) * 4;
        return pixels[i + 2] ? pixels[i]! + 256 * pixels[i + 1]! : -1;
      },
    };
  }
}
