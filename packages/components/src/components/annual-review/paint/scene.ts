import { JELLYFISH_FRAGMENT, SCENE_VERTEX, WINDOW_FRAGMENT } from './scene-shaders';
import { beginProgram, programsReady, releaseContext, type Program } from '@/lib/webgl-program';
import { createTexture, loadImage, nextFrame } from './texture';

/** Weights of the four painted skies: dawn, day, dusk, night. */
type SkyMix = [number, number, number, number];
const SKY_KEYS: readonly (readonly [hour: number, sky: 0 | 1 | 2 | 3])[] = [
  [0, 3],
  [4.4, 3],
  [6, 0],
  [7.2, 0],
  [8.8, 1],
  [16, 1],
  [17.6, 0],
  [19.2, 2],
  [20.2, 2],
  [21.8, 3],
  [24, 3],
];

export function skyAt(hour: number): SkyMix {
  const at = ((hour % 24) + 24) % 24;
  const mix: SkyMix = [0, 0, 0, 0];
  for (let i = 0; i < SKY_KEYS.length - 1; i += 1) {
    const [from, before] = SKY_KEYS[i]!;
    const [to, after] = SKY_KEYS[i + 1]!;
    if (at < from || at > to) continue;
    const t = (at - from) / (to - from);
    const eased = t * t * (3 - 2 * t);
    mix[before] += 1 - eased;
    mix[after] += eased;
    break;
  }
  return mix;
}

export type WindowFrame = {
  readonly seconds: number;
  /** May run past 24. */
  readonly hour: number;
  readonly camera: readonly [x: number, y: number, zoom: number];
  readonly softness: number;
  /** Size of the paper's grain in canvas pixels, so it looks the same at any sharpness. */
  readonly grain: number;
};

export type JellyfishFrame = {
  readonly seconds: number;
  /** Pale, blue, coral. */
  readonly mix: readonly [number, number, number];
  readonly lean: number;
  readonly glow: number;
  readonly speed: number;
};

const WINDOW_ASPECT = 1.5;

/** How much of the window painting a stage of this shape sees at zoom 1. */
export function windowView(aspect: number): { readonly width: number; readonly height: number } {
  return aspect > WINDOW_ASPECT
    ? { width: 1, height: WINDOW_ASPECT / aspect }
    : { width: aspect / WINDOW_ASPECT, height: 1 };
}

/**
 * Moves the hand-painted window or the jellyfish. Each has a renderer of its own: whatever is
 * drawn costs a copy of the whole context, and the window's is many times the jellyfish's.
 */
export class SceneRenderer {
  private gl: WebGL2RenderingContext | null;
  private readonly surface = document.createElement('canvas');

  constructor() {
    const gl = this.surface.getContext('webgl2', {
      premultipliedAlpha: true,
      preserveDrawingBuffer: true,
      antialias: false,
    });
    if (!gl) throw new Error('This device cannot animate the paintings');
    this.gl = gl;
    this.surface.addEventListener('webglcontextlost', () => {
      this.gl = null;
    });
  }

  dispose(): void {
    releaseContext(this.gl);
    this.gl = null;
  }

  async loadWindow(sources: {
    readonly skies: readonly [string, string, string, string];
    readonly wall: string;
  }): Promise<(canvas: HTMLCanvasElement, frame: WindowFrame) => void> {
    const program = await this.program(WINDOW_FRAGMENT);
    const textures = await this.load([...sources.skies, sources.wall]);
    return (canvas, frame) => {
      const view = windowView(canvas.width / canvas.height);
      const [x, y, zoom] = frame.camera;
      this.draw(program, canvas, ['A', 'B', 'C', 'D', 'E'], textures, (gl, at) => {
        gl.uniform1f(at('T'), frame.seconds);
        gl.uniform4f(at('w'), ...skyAt(frame.hour));
        gl.uniform4f(at('view'), x, y, view.width / zoom, view.height / zoom);
        gl.uniform1f(at('soft'), frame.softness);
        gl.uniform1f(at('px'), frame.grain);
        gl.uniform1f(at('boat'), (frame.seconds / 46 + 0.25) % 1);
      });
    };
  }

  async loadJellyfish(
    sources: readonly [pale: string, blue: string, coral: string]
  ): Promise<(canvas: HTMLCanvasElement, frame: JellyfishFrame) => void> {
    const program = await this.program(JELLYFISH_FRAGMENT);
    const textures = await this.load(sources);
    return (canvas, frame) =>
      this.draw(program, canvas, ['A', 'B', 'C'], textures, (gl, at) => {
        gl.uniform1f(at('T'), frame.seconds);
        gl.uniform3f(at('m'), ...frame.mix);
        gl.uniform1f(at('lean'), frame.lean);
        gl.uniform1f(at('glow'), frame.glow);
        gl.uniform1f(at('go'), frame.speed);
      });
  }

  private async program(fragment: string): Promise<Program> {
    if (!this.gl) throw new Error('The scene was put away');
    const [program] = await programsReady([beginProgram(this.gl, SCENE_VERTEX, fragment)]);
    return program!;
  }

  private async load(sources: readonly string[]): Promise<WebGLTexture[]> {
    const images = await Promise.all(sources.map(loadImage));
    const textures: WebGLTexture[] = [];
    for (const image of images) {
      if (!this.gl) throw new Error('The scene was put away');
      textures.push(createTexture(this.gl, image));
      await nextFrame();
    }
    return textures;
  }

  private draw(
    program: Program,
    canvas: HTMLCanvasElement,
    names: readonly string[],
    textures: readonly WebGLTexture[],
    setUniforms: (gl: WebGL2RenderingContext, at: Program['at']) => void
  ): void {
    const { gl, surface } = this;
    const { width, height } = canvas;
    if (!gl || !width || !height) return;
    if (surface.width !== width) surface.width = width;
    if (surface.height !== height) surface.height = height;
    gl.useProgram(program.handle);
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    names.forEach((name, index) => {
      gl.activeTexture(gl.TEXTURE0 + index);
      gl.bindTexture(gl.TEXTURE_2D, textures[index]!);
      gl.uniform1i(program.at(name), index);
    });
    setUniforms(gl, program.at);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const context = canvas.getContext('2d');
    context?.clearRect(0, 0, width, height);
    context?.drawImage(surface, 0, 0);
  }
}
