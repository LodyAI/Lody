import { JELLYFISH_FRAGMENT, SCENE_VERTEX, WINDOW_FRAGMENT } from './scene-shaders';
import { createProgram, releaseContext, type Program } from './webgl';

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
  readonly fromHour: number;
  readonly toHour: number;
  readonly blend: number;
  readonly camera: readonly [x: number, y: number, zoom: number];
  readonly softness: number;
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

/** Moves the hand-painted window and jellyfish. Owns one context for both. */
export class SceneRenderer {
  private gl: WebGL2RenderingContext | null;
  private readonly surface = document.createElement('canvas');
  private readonly window: Program;
  private readonly jellyfish: Program;

  constructor() {
    const gl = this.surface.getContext('webgl2', {
      premultipliedAlpha: true,
      preserveDrawingBuffer: true,
      antialias: false,
    });
    if (!gl) throw new Error('This device cannot animate the paintings');
    this.gl = gl;
    this.window = createProgram(gl, SCENE_VERTEX, WINDOW_FRAGMENT);
    this.jellyfish = createProgram(gl, SCENE_VERTEX, JELLYFISH_FRAGMENT);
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
    const textures = await this.load([...sources.skies, sources.wall]);
    return (canvas, frame) => {
      const view = windowView(canvas.width / canvas.height);
      const [x, y, zoom] = frame.camera;
      const from = skyAt(frame.fromHour);
      const to = skyAt(frame.toHour);
      const sky = from.map((v, i) => v + (to[i]! - v) * frame.blend) as SkyMix;
      this.draw(this.window, canvas, ['A', 'B', 'C', 'D', 'E'], textures, (gl, at) => {
        gl.uniform1f(at('T'), frame.seconds);
        gl.uniform4f(at('w'), ...sky);
        gl.uniform4f(at('view'), x, y, view.width / zoom, view.height / zoom);
        gl.uniform1f(at('soft'), frame.softness);
        gl.uniform1f(at('boat'), (frame.seconds / 46 + 0.25) % 1);
      });
    };
  }

  async loadJellyfish(
    sources: readonly [pale: string, blue: string, coral: string]
  ): Promise<(canvas: HTMLCanvasElement, frame: JellyfishFrame) => void> {
    const textures = await this.load(sources);
    return (canvas, frame) =>
      this.draw(this.jellyfish, canvas, ['A', 'B', 'C'], textures, (gl, at) => {
        gl.uniform1f(at('T'), frame.seconds);
        gl.uniform3f(at('m'), ...frame.mix);
        gl.uniform1f(at('lean'), frame.lean);
        gl.uniform1f(at('glow'), frame.glow);
        gl.uniform1f(at('go'), frame.speed);
      });
  }

  private load(sources: readonly string[]): Promise<WebGLTexture[]> {
    return Promise.all(
      sources.map(async (source) => {
        const image = new Image();
        image.src = source;
        await image.decode();
        const gl = this.gl;
        if (!gl) throw new Error('The scene was put away');
        const texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        return texture;
      })
    );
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
    if (surface.width < width) surface.width = width;
    if (surface.height < height) surface.height = height;
    const bottom = surface.height - height;
    gl.useProgram(program.handle);
    gl.viewport(0, bottom, width, height);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, bottom, width, height);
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
    context?.drawImage(surface, 0, 0, width, height, 0, 0, width, height);
  }
}
