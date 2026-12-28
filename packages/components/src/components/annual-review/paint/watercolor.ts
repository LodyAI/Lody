import { paintUnit, type Wash } from './composition';
import { FULLSCREEN_VERTEX, VIEW_FRAGMENT, WASH_FRAGMENT } from './watercolor-shader';
import {
  beginProgram,
  programsReady,
  releaseContext,
  type PendingProgram,
  type Program,
} from './webgl';

const PAPER_LIGHT = '#f8f4ea';
const PAPER_DARK = '#111a2b';

export type PaintOptions = {
  readonly seed: number;
  readonly dark: boolean;
  /** Leave the paper out, so the paint lies on whatever is behind the canvas. */
  readonly transparent?: boolean;
};

/** Answers which wash is on top at a canvas pixel, or -1. */
export type StrokeMap = {
  readonly width: number;
  readonly height: number;
  readonly at: (x: number, y: number) => number;
};

export type LivePainting = {
  /** Ask for the first `count` washes. Close gaps bleed in one by one, wide ones catch up. */
  readonly show: (count: number) => void;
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
    let transparent = options.transparent ?? false;
    let done = 0;
    let wanted = 0;
    let bleeding = 0;
    let pace = 0;
    let catchingUp = false;
    let stopped = false;
    let map: StrokeMap | null = null;
    let last = performance.now();
    let frame = 0;
    const look = () => ({ ...options, transparent });
    const develop = () => this.develop(canvas, look());
    develop();

    const step = (now: number) => {
      if (stopped || this.disposed || !this.gl) return;
      frame = requestAnimationFrame(step);
      const elapsed = Math.min(120, now - last);
      last = now;
      if (wanted < done && !bleeding) {
        this.clear(canvas.width, canvas.height);
        done = 0;
        catchingUp = true;
        map = null;
      }
      if (done >= wanted && !bleeding) {
        if (catchingUp) {
          catchingUp = false;
          develop();
        }
        return;
      }
      map = null;
      const gap = wanted - done;
      if (!pace && (gap > 6 || catchingUp)) {
        for (let i = 0; i < 10 && done < wanted; i += 1) this.lay(washes[done++]!, options);
        bleeding = 0;
        if (done >= wanted || !catchingUp) {
          catchingUp = false;
          develop();
        }
        return;
      }
      const wash = washes[done]!;
      const duration = pace || (wash.peak ? 1700 : done === 0 ? 2800 : gap > 2 ? 190 : 430);
      bleeding += elapsed / duration;
      if (bleeding >= 1) {
        this.lay(wash, options);
        done += 1;
        bleeding = 0;
        onWash?.(wash);
      } else {
        this.lay(wash, options, Math.min(0.999, 1 - (1 - bleeding) ** 2.6));
      }
      develop();
    };
    frame = requestAnimationFrame(step);

    return {
      show: (count) => {
        if (!pace) wanted = Math.min(count, washes.length);
      },
      paintTo: (count, durationMs) => {
        pace = durationMs / Math.max(1, count - done);
        wanted = Math.min(count, washes.length);
      },
      replay: (durationMs) => {
        pace = durationMs / Math.max(1, washes.length);
        this.clear(canvas.width, canvas.height);
        done = 0;
        bleeding = 0;
        wanted = washes.length;
        map = null;
      },
      settle: () => {
        pace = 0;
      },
      setTransparent: (next) => {
        if (next === transparent) return;
        transparent = next;
        if (!stopped && this.gl) develop();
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
      this.width = this.surface.width = width;
      this.height = this.surface.height = height;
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
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        throw new Error('This device cannot mix paint precisely enough');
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

  /** `growth` below 1 is water still spreading: it stays on the draft layer. */
  private lay(wash: Wash, options: PaintOptions, growth = 1): void {
    const gl = this.gl!;
    const unit = paintUnit(this.width, this.height);
    const [cx, cy, zoom] = wash.cam ?? [0, 0, 1];
    const reach = (wash.r * 1.9 * unit) / zoom;
    const px = this.width / 2 + ((wash.x - cx) / zoom) * unit;
    const py = this.height / 2 - ((wash.y - cy) / zoom) * unit;
    const x0 = Math.max(0, Math.floor(px - reach));
    const y0 = Math.max(0, Math.floor(py - reach));
    const x1 = Math.min(this.width, Math.ceil(px + reach));
    const y1 = Math.min(this.height, Math.ceil(py + reach));
    if (x1 <= x0 || y1 <= y0) return;

    this.use(this.washProgram, options, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.layers[1]!.buffer);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    gl.viewport(0, 0, this.width, this.height);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(x0, y0, x1 - x0, y1 - y0);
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
    if (growth < 1) return;

    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.layers[1]!.buffer);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.layers[0]!.buffer);
    for (const index of [0, 1]) {
      gl.readBuffer(gl.COLOR_ATTACHMENT0 + index);
      gl.drawBuffers(index ? [gl.NONE, gl.COLOR_ATTACHMENT1] : [gl.COLOR_ATTACHMENT0, gl.NONE]);
      gl.blitFramebuffer(x0, y0, x1, y1, x0, y0, x1, y1, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    }
  }

  private develop(canvas: HTMLCanvasElement, options: PaintOptions): void {
    const gl = this.gl!;
    this.use(this.viewProgram, options, 1);
    const at = this.viewProgram.at;
    gl.uniform3f(at('paper'), ...channels(options.dark ? PAPER_DARK : PAPER_LIGHT));
    gl.uniform1f(at('dk'), options.dark ? 1 : 0);
    gl.uniform1f(at('clr'), options.transparent ? 1 : 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.width, this.height);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const context = canvas.getContext('2d');
    context?.clearRect(0, 0, this.width, this.height);
    context?.drawImage(this.surface, 0, 0);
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
