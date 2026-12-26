import { SCENE_VERTEX } from '../paint/scene-shaders';
import { createProgram, releaseContext, type Program } from '../paint/webgl';
import { CARD_HEIGHT, Fog, FOG_COLUMNS, FOG_ROWS, rimBreath, type CardPoint } from './fog';
import type { KeepsakeLayers } from './keepsake-layers';
import { KEEPSAKE_FRAGMENT } from './keepsake-shader';

/** Card widths the picture shows, so the tilted corners and the shadow have room. */
export const VIEW_WIDTH = 1.36;
export const VIEW_HEIGHT = 1.78;
const EYE = 3.2;

type Tilt = readonly [x: number, y: number];
type Matrix = readonly number[];

/** How the card is looked at. */
type Shot = {
  readonly tilt: Tilt;
  readonly seconds: number;
  /** From the eye to the card. Farther away is a longer lens: the sides run straighter. */
  readonly eye: number;
  /** How far the room is moved, so its reflection falls elsewhere on the card. */
  readonly aside: readonly [x: number, y: number];
};

function rotation([x, y]: Tilt): Matrix {
  const [sx, cx, sy, cy] = [Math.sin(x), Math.cos(x), Math.sin(y), Math.cos(y)];
  /* Rows of Ry * Rx: from the card to the room. */
  return [cy, sy * sx, sy * cx, 0, cx, -sx, -sy, cy * sx, cy * cx];
}

/** Where a point of the picture (0–1) falls on the front sheet, in card units from its corner. */
export function pointOnCard(x: number, y: number, tilt: Tilt): CardPoint {
  const m = rotation(tilt);
  const from = [0, 0, EYE];
  const to = [(x - 0.5) * VIEW_WIDTH, (y - 0.5) * VIEW_HEIGHT, 0];
  const intoCard = (v: readonly number[]) =>
    [0, 1, 2].map((i) => v[0]! * m[i]! + v[1]! * m[i + 3]! + v[2]! * m[i + 6]!);
  const eye = intoCard(from);
  const ray = intoCard(to.map((v, i) => v - from[i]!));
  const along = -eye[2]! / ray[2]!;
  return [eye[0]! + ray[0]! * along + 0.5, eye[1]! + ray[1]! * along + CARD_HEIGHT / 2];
}

const WATER_WIDTH = 512;
const SPRITE = 64;

/** A drop as a lens: which way its surface leans, in red and green. */
function dropSprite(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SPRITE;
  const g = canvas.getContext('2d')!;
  const image = g.createImageData(SPRITE, SPRITE);
  for (let y = 0; y < SPRITE; y += 1) {
    for (let x = 0; x < SPRITE; x += 1) {
      const u = ((x + 0.5) / SPRITE) * 2 - 1;
      const v = ((y + 0.5) / SPRITE) * 2 - 1;
      const r = Math.hypot(u, v);
      const steep = Math.min(1, r) ** 1.6;
      image.data.set(
        [
          127.5 + ((u / (r || 1)) * steep * 127.5 || 0),
          127.5 + ((v / (r || 1)) * steep * 127.5 || 0),
          0,
          Math.max(0, Math.min(1, (1 - r) * 9)) * 255,
        ],
        (y * SPRITE + x) * 4
      );
    }
  }
  g.putImageData(image, 0, 0);
  return canvas;
}

/** Draws the card into one canvas. Owns its context. */
export class KeepsakeRenderer {
  private gl: WebGL2RenderingContext | null;
  private readonly program: Program;
  private readonly textures: WebGLTexture[] = [];
  private readonly water = document.createElement('canvas');
  private readonly sprite = dropSprite();
  private readonly breath = new Uint8Array(FOG_COLUMNS * FOG_ROWS);

  constructor(
    private readonly canvas: HTMLCanvasElement,
    layers: KeepsakeLayers
  ) {
    const gl = canvas.getContext('webgl2', {
      premultipliedAlpha: true,
      preserveDrawingBuffer: true,
      antialias: false,
    });
    if (!gl) throw new Error('This device cannot light the card');
    this.gl = gl;
    this.program = createProgram(gl, SCENE_VERTEX, KEEPSAKE_FRAGMENT);
    this.water.width = WATER_WIDTH;
    this.water.height = Math.round(WATER_WIDTH * CARD_HEIGHT);
    const { painting, days, jellyfish, boats, words } = layers;
    for (const source of [painting, days, jellyfish, boats, words]) {
      this.texture(true);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      gl.generateMipmap(gl.TEXTURE_2D);
    }
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    this.texture(false);
    this.texture(false);
    canvas.addEventListener('webglcontextlost', () => {
      this.gl = null;
    });
  }

  dispose(): void {
    releaseContext(this.gl);
    this.gl = null;
  }

  /** `keep` thins the breath at a point of the card, for a picture that must be readable. */
  soak(fog: Fog, keep?: (x: number, y: number) => number): void {
    const { gl, breath, water, sprite } = this;
    if (!gl) return;
    for (let i = 0; i < breath.length; i += 1) {
      const x = ((i % FOG_COLUMNS) + 0.5) / FOG_COLUMNS;
      const y = (Math.floor(i / FOG_COLUMNS) + 0.5) / FOG_COLUMNS;
      breath[i] = Math.min(fog.cells[i]!, keep ? keep(x, y) : 1) * 255;
    }
    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_2D, this.textures[5]!);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.R8,
      FOG_COLUMNS,
      FOG_ROWS,
      0,
      gl.RED,
      gl.UNSIGNED_BYTE,
      breath
    );
    const g = water.getContext('2d')!;
    g.clearRect(0, 0, water.width, water.height);
    for (const { x, y, r, speed } of fog.beads) {
      const size = r * 2 * WATER_WIDTH;
      const tall = size * (1.12 + Math.min(0.55, speed * 1.4));
      g.drawImage(sprite, x * WATER_WIDTH - size / 2, y * WATER_WIDTH - tall / 2, size, tall);
    }
    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(gl.TEXTURE_2D, this.textures[6]!);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, water);
    fog.changed = false;
  }

  draw({ tilt, seconds, eye, aside }: Shot): void {
    const { gl, canvas, program } = this;
    if (!gl || !canvas.width || !canvas.height) return;
    gl.useProgram(program.handle);
    ['Painting', 'Days', 'Jelly', 'Boats', 'Words', 'Breath', 'Water'].forEach((name, index) => {
      gl.activeTexture(gl.TEXTURE0 + index);
      gl.bindTexture(gl.TEXTURE_2D, this.textures[index]!);
      gl.uniform1i(program.at(name), index);
    });
    /* The whole card stays in view whatever the shape of the canvas. */
    const aspect = canvas.width / canvas.height;
    const height = Math.max(VIEW_HEIGHT, VIEW_WIDTH / aspect);
    gl.uniform2f(program.at('view'), (height * aspect) / 2, height / 2);
    gl.uniformMatrix3fv(program.at('R'), true, rotation(tilt));
    gl.uniform1f(program.at('T'), seconds);
    gl.uniform1f(program.at('eyeAt'), eye);
    gl.uniform2f(program.at('aside'), aside[0], aside[1]);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private texture(mipmapped: boolean): void {
    const gl = this.gl!;
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + this.textures.length);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(
      gl.TEXTURE_2D,
      gl.TEXTURE_MIN_FILTER,
      mipmapped ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.textures.push(texture);
  }
}

const REST: Tilt = [0.08, -0.17];
const LEAN: Tilt = [0.3, 0.42];
const SPRING = 62;
const DAMPING = 9.5;
const DRIP_EVERY = 6.5;

/** Holds the card up to the light: it leans after the hand, and fogs over when left alone. */
export class LivingKeepsake {
  readonly fog: Fog;
  private readonly renderer: KeepsakeRenderer;
  private tilt: Tilt = [0.34, -0.75];
  private speed: Tilt = [0, 0];
  private hand: Tilt | null = null;
  private last: CardPoint | null = null;
  private seconds = 2;
  private sinceDrip = 0;
  private frame = 0;
  private before = 0;
  private frameTime = 16;
  private sharpness = 1;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    layers: KeepsakeLayers,
    seed: number,
    private readonly still: boolean
  ) {
    this.fog = new Fog(seed);
    this.renderer = new KeepsakeRenderer(canvas, layers);
    if (still) this.tilt = REST;
  }

  /** `x` and `y` run from 0 to 1 over the canvas. */
  touch(x: number, y: number): void {
    const at = pointOnCard(x, y, this.tilt);
    this.fog.wipe(this.last ?? at, at);
    this.last = at;
    if (!this.still) this.hand = [(0.5 - y) * 2 * LEAN[0], (x - 0.5) * 2 * LEAN[1]];
  }

  release(): void {
    this.last = null;
    this.hand = null;
  }

  play(): void {
    if (this.frame) return;
    this.before = performance.now();
    this.frame = requestAnimationFrame(this.tick);
  }

  pause(): void {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
  }

  dispose(): void {
    this.pause();
    this.renderer.dispose();
  }

  private readonly tick = (now: number): void => {
    this.frame = requestAnimationFrame(this.tick);
    const passed = now - this.before;
    this.before = now;
    const dt = Math.min(0.05, passed / 1000);
    this.fit(passed);
    this.fog.step(dt);
    if (!this.still) {
      this.seconds += dt;
      this.lean(dt);
      this.sinceDrip += dt;
      if (this.sinceDrip > DRIP_EVERY) {
        this.sinceDrip = 0;
        this.fog.drip();
      }
    }
    if (this.fog.changed) this.renderer.soak(this.fog);
    this.renderer.draw({ tilt: this.tilt, seconds: this.seconds, eye: EYE, aside: [0, 0] });
  };

  private lean(dt: number): void {
    const t = this.seconds;
    const wanted = this.hand ?? [
      REST[0] + Math.sin(t * 0.53) * 0.055,
      REST[1] + Math.sin(t * 0.37 + 1) * 0.17,
    ];
    /* Small steps: a slow frame must not fling the card. */
    for (let left = dt; left > 0; left -= 0.008) {
      const step = Math.min(left, 0.008);
      const speed = this.speed.map(
        (v, i) => v + ((wanted[i]! - this.tilt[i]!) * SPRING - v * DAMPING) * step
      );
      this.speed = [speed[0]!, speed[1]!];
      this.tilt = [this.tilt[0] + speed[0]! * step, this.tilt[1] + speed[1]! * step];
    }
  }

  /** Matches the screen, and gives up sharpness before smoothness. */
  private fit(passed: number): void {
    if (passed < 1000) this.frameTime = this.frameTime * 0.94 + passed * 0.06;
    if (this.frameTime > 34 && this.sharpness > 0.5) {
      this.sharpness *= 0.8;
      this.frameTime = 16;
    }
    const scale = Math.min(2, window.devicePixelRatio || 1) * this.sharpness;
    const width = Math.round(this.canvas.clientWidth * scale);
    const height = Math.round(this.canvas.clientHeight * scale);
    if (width === this.canvas.width && height === this.canvas.height) return;
    this.canvas.width = width;
    this.canvas.height = height;
  }
}

const PICTURE = { width: 1600, height: 2000 } as const;
/**
 * Almost straight on, through a long lens, with the window's reflection kept off the words:
 * a picture cannot be tilted out of the glare the way the card on screen can.
 */
const PORTRAIT: Shot = { tilt: [0.035, -0.075], seconds: 2.6, eye: 6.4, aside: [-0.05, 0.6] };

/** Breath is left only along the edges, whatever state the card on screen is in. */
export function photograph(layers: KeepsakeLayers, fog: Fog | null): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = PICTURE.width;
  canvas.height = PICTURE.height;
  const renderer = new KeepsakeRenderer(canvas, layers);
  try {
    if (fog) {
      renderer.soak(fog, rimBreath);
      fog.changed = true;
    }
    renderer.draw(PORTRAIT);
    /* The context is given back below, so what it drew has to be kept elsewhere. */
    const copy = document.createElement('canvas');
    copy.width = canvas.width;
    copy.height = canvas.height;
    copy.getContext('2d')!.drawImage(canvas, 0, 0);
    return copy;
  } finally {
    renderer.dispose();
  }
}
