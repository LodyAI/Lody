import { SCENE_VERTEX } from '../paint/scene-shaders';
import { mix } from '../film/timeline';
import { createProgram, releaseContext, type Program } from '@/lib/webgl-program';
import {
  CARD_HEIGHT,
  Fog,
  FOG_COLUMNS,
  FOG_ROWS,
  rimBreath,
  type BreathPlume,
  type CardPoint,
} from './fog';
import type { KeepsakeLayers } from './keepsake-layers';
import { KEEPSAKE_FRAGMENT } from './keepsake-shader';

/** Card widths the picture shows, so the tilted corners and the shadow have room. */
export const VIEW_WIDTH = 1.36;
export const VIEW_HEIGHT = 1.78;
const EYE = 3.2;

type Tilt = readonly [x: number, y: number];
type Matrix = readonly number[];

type Point = readonly [x: number, y: number];

/** How the card is looked at. */
export type Shot = {
  readonly tilt: Tilt;
  /** Turned in its own plane, before it is tilted. */
  readonly roll: number;
  /** Where its water and light are in their own time. */
  readonly seconds: number;
  /** From the eye to the card. Farther away is a longer lens: the sides run straighter. */
  readonly eye: number;
  /** How far the room is moved, so its reflection falls elsewhere on the card. */
  readonly aside: Point;
  /** How bright the window's reflection is. */
  readonly gleam: number;
  /** 0 leaves nothing of the window and the lamp on the card. */
  readonly glare: number;
  /** 1 shows the whole card with room around it. */
  readonly zoom: number;
  /** What the middle of the picture looks at, in the room. */
  readonly centre: Point;
  /** The depth in focus, in the room, and how wide the lens is open. */
  readonly focus: number;
  readonly lens: number;
  /** Live airborne vapor plume in front of the glass during an active exhale. */
  readonly puff?: BreathPlume;
};

/** As the reader holds it. */
const IN_HAND = {
  roll: 0,
  eye: EYE,
  aside: [0, 0],
  gleam: 1,
  glare: 1,
  zoom: 1,
  centre: [0, 0],
  focus: 0,
  lens: 0,
} as const satisfies Partial<Shot>;

function rotation([x, y]: Tilt, roll = 0): Matrix {
  const [sx, cx, sy, cy] = [Math.sin(x), Math.cos(x), Math.sin(y), Math.cos(y)];
  const [sz, cz] = [Math.sin(roll), Math.cos(roll)];
  /* Rows of Ry * Rx * Rz: from the card to the room. */
  return [
    [cy, sy * sx, sy * cx],
    [0, cx, -sx],
    [-sy, cy * sx, cy * cx],
  ].flatMap(([a, b, c]) => [a! * cz + b! * sz, b! * cz - a! * sz, c!]);
}

/** Where a point of the card, from its middle, is in the room. */
export function pointInRoom(
  [x, y, z]: readonly [number, number, number],
  { tilt, roll }: Pick<Shot, 'tilt' | 'roll'>
): readonly [x: number, y: number, z: number] {
  const m = rotation(tilt, roll);
  const row = (i: number) => m[i]! * x + m[i + 1]! * y + m[i + 2]! * z;
  return [row(0), row(3), row(6)];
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

type FilmRoll = {
  readonly texture: WebGLTexture;
  readonly buffer: WebGLFramebuffer;
  readonly develop: Program;
};
/** The card's own sheets take the units before it. */
const FILM_UNIT = 7;
const DEVELOP_FRAGMENT = `#version 300 es
precision highp float;uniform sampler2D film;uniform float looks;out vec4 o;
void main(){o=texelFetch(film,ivec2(gl_FragCoord.xy),0)/looks;}`;

/** Draws the card into one canvas. Owns its context. */
export class KeepsakeRenderer {
  private gl: WebGL2RenderingContext | null;
  private readonly program: Program;
  private readonly textures: WebGLTexture[] = [];
  private readonly water = document.createElement('canvas');
  private readonly sprite = dropSprite();
  private readonly breath = new Uint8Array(FOG_COLUMNS * FOG_ROWS);
  private film: FilmRoll | null = null;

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
    for (let i = 0; i < 5; i += 1) this.texture(true);
    this.print(layers);
    this.texture(false);
    this.texture(false);
    canvas.addEventListener('webglcontextlost', () => {
      this.gl = null;
    });
  }

  /** Puts what is printed onto the sheets, over whatever was there. */
  print({ painting, days, jellyfish, boats, words }: KeepsakeLayers): void {
    const { gl } = this;
    if (!gl) return;
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    [painting, days, jellyfish, boats, words].forEach((source, i) => {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, this.textures[i]!);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      gl.generateMipmap(gl.TEXTURE_2D);
    });
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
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

  draw(shot: Shot): void {
    const { gl, canvas } = this;
    if (!gl || !canvas.width || !canvas.height) return;
    this.aim(shot);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** One frame of film: many looks through the open lens, laid over each other. */
  expose(shot: Shot, looks: number): void {
    const { gl, canvas, program } = this;
    if (!gl || !canvas.width || !canvas.height) throw new Error('The light on the card went out');
    const film = (this.film ??= this.loadFilm(gl, canvas.width, canvas.height));
    this.aim(shot);
    gl.bindFramebuffer(gl.FRAMEBUFFER, film.buffer);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    for (let i = 0; i < looks; i += 1) {
      const from = Math.sqrt((i + 0.5) / looks) * shot.lens;
      const turn = i * 2.39996;
      gl.uniform2f(program.at('lens'), Math.cos(turn) * from, Math.sin(turn) * from);
      gl.uniform2f(
        program.at('nudge'),
        (((i * 0.7548777) % 1) - 0.5) / canvas.width,
        (((i * 0.5698403) % 1) - 0.5) / canvas.height
      );
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.disable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.useProgram(film.develop.handle);
    gl.activeTexture(gl.TEXTURE0 + FILM_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, film.texture);
    gl.uniform1i(film.develop.at('film'), FILM_UNIT);
    gl.uniform1f(film.develop.at('looks'), looks);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    /* Waits for the graphics card, so frames never pile up behind it. */
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
  }

  /** Sums of many looks go past what an ordinary canvas can hold. */
  private loadFilm(gl: WebGL2RenderingContext, width: number, height: number): FilmRoll {
    if (
      !gl.getExtension('EXT_color_buffer_float') &&
      !gl.getExtension('EXT_color_buffer_half_float')
    )
      throw new Error('This device cannot film the card');
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + FILM_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, width, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const buffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, buffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    return { texture, buffer, develop: createProgram(gl, SCENE_VERTEX, DEVELOP_FRAGMENT) };
  }

  private aim({
    tilt,
    roll,
    seconds,
    eye,
    aside,
    gleam,
    glare,
    zoom,
    centre,
    focus,
    puff,
  }: Shot): void {
    const { canvas, program } = this;
    const gl = this.gl!;
    gl.useProgram(program.handle);
    ['Painting', 'Days', 'Jelly', 'Boats', 'Words', 'Breath', 'Water'].forEach((name, index) => {
      gl.activeTexture(gl.TEXTURE0 + index);
      gl.bindTexture(gl.TEXTURE_2D, this.textures[index]!);
      gl.uniform1i(program.at(name), index);
    });
    /* The whole card stays in view whatever the shape of the canvas. */
    const aspect = canvas.width / canvas.height;
    const height = Math.max(VIEW_HEIGHT, VIEW_WIDTH / aspect) / zoom;
    gl.uniform2f(program.at('view'), (height * aspect) / 2, height / 2);
    gl.uniformMatrix3fv(program.at('R'), true, rotation(tilt, roll));
    gl.uniform1f(program.at('T'), seconds);
    gl.uniform1f(program.at('eyeAt'), eye);
    gl.uniform2f(program.at('aside'), aside[0], aside[1]);
    gl.uniform1f(program.at('gleam'), gleam);
    gl.uniform1f(program.at('glare'), glare);
    gl.uniform2f(program.at('centre'), centre[0], centre[1]);
    gl.uniform1f(program.at('focus'), focus);
    gl.uniform2f(program.at('lens'), 0, 0);
    gl.uniform2f(program.at('nudge'), 0, 0);
    const [px, py, pr, ps] = puff ?? [0, 0, 0, 0];
    gl.uniform4f(program.at('puff'), px, py, pr, ps);
    gl.viewport(0, 0, canvas.width, canvas.height);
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
  private glare = 1;
  private wantedGlare = 1;
  private sinceDrip = DRIP_EVERY - 0.6;
  private frame = 0;
  private before = 0;
  private frameTime = 16;
  private sharpness = 1;
  private playing = false;
  private held = 0;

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

  /** Says something else on the same card; its breath and its lean stay. */
  print(layers: KeepsakeLayers): void {
    this.renderer.print(layers);
  }

  /** The reflections fade rather than jump. */
  setGlare(on: boolean): void {
    this.wantedGlare = on ? 1 : 0;
  }

  release(): void {
    this.last = null;
    this.hand = null;
  }

  play(): void {
    this.playing = true;
    if (this.frame || this.held) return;
    this.before = performance.now();
    this.frame = requestAnimationFrame(this.tick);
  }

  pause(): void {
    this.playing = false;
    this.stop();
  }

  /** Keeps it still while the graphics card is needed elsewhere, or it would give up sharpness. */
  hold(): () => void {
    this.held += 1;
    this.stop();
    let letGo = false;
    return () => {
      if (letGo) return;
      letGo = true;
      this.held -= 1;
      if (this.playing) this.play();
    };
  }

  private stop(): void {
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
    this.glare = this.still
      ? this.wantedGlare
      : mix(this.wantedGlare, this.glare, Math.exp(-dt * 9));
    if (!this.still) {
      this.seconds += dt;
      this.lean(dt);
      if (!this.fog.breathing && this.fog.at(0.5, 0.28) > 0.85) {
        this.sinceDrip += dt;
        if (this.sinceDrip > DRIP_EVERY) {
          this.sinceDrip = 0;
          this.fog.drip();
        }
      }
    }
    if (this.fog.changed) this.renderer.soak(this.fog);
    const [px, py, pr, ps] = this.fog.plume;
    this.renderer.draw({
      ...IN_HAND,
      tilt: this.tilt,
      seconds: this.seconds,
      glare: this.glare,
      puff: ps > 0 ? [px - 0.5, py - CARD_HEIGHT / 2, pr, ps] : undefined,
    });
  };

  private lean(dt: number): void {
    const t = this.seconds;
    const [ix, iy] = this.fog.impulse;
    const wanted = this.hand ?? [
      REST[0] + Math.sin(t * 0.53) * 0.055 + ix,
      REST[1] + Math.sin(t * 0.37 + 1) * 0.17 + iy,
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
export const PORTRAIT: Shot = {
  ...IN_HAND,
  tilt: [0.035, -0.075],
  seconds: 2.6,
  eye: 6.4,
  aside: [-0.05, 0.6],
};

/** Breath is left only along the edges, whatever state the card on screen is in. */
export function photograph(
  layers: KeepsakeLayers,
  fog: Fog | null,
  glare: boolean
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = PICTURE.width;
  canvas.height = PICTURE.height;
  const renderer = new KeepsakeRenderer(canvas, layers);
  try {
    if (fog) {
      renderer.soak(fog, rimBreath);
      fog.changed = true;
    }
    renderer.draw({ ...PORTRAIT, glare: glare ? 1 : 0 });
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
