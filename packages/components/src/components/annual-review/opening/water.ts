import { FILM_ART } from '../art';
import { JELLYFISH_FRAGMENT, SCENE_VERTEX } from '../paint/scene-shaders';
import { createTexture, loadImage, nextFrame } from '../paint/texture';
import { beginProgram, programsReady, releaseContext, type Program } from '@/lib/webgl-program';
import { PLACED_VERTEX, WATER_FRAGMENT } from './dive-shader';

export function canDive(): boolean {
  return (
    typeof WebGL2RenderingContext !== 'undefined' &&
    !window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/** What the dive is drawn with. It takes a moment to get ready, and serves both ways. */
export class Water {
  readonly canvas = document.createElement('canvas');
  readonly gl: WebGL2RenderingContext;
  programs: { readonly water: Program; readonly jellyfish: Program } | null = null;
  /** Pale, blue, coral. The jellyfish is seen once all three are there. */
  readonly textures: WebGLTexture[] = [];
  /** It cannot draw any more. */
  lost = false;

  constructor() {
    const gl = this.canvas.getContext('webgl2', { premultipliedAlpha: true, antialias: false });
    if (!gl) throw new Error('This device cannot draw the water');
    this.gl = gl;
    this.canvas.addEventListener('webglcontextlost', () => {
      this.lost = true;
    });
    void this.prepare();
  }

  dispose(): void {
    this.lost = true;
    this.canvas.remove();
    releaseContext(this.gl);
  }

  private async prepare(): Promise<void> {
    const { gl } = this;
    try {
      const images = Promise.all(FILM_ART.jellyfish.map(loadImage)).catch(() => []);
      const [water, jellyfish] = await programsReady([
        beginProgram(gl, SCENE_VERTEX, WATER_FRAGMENT),
        beginProgram(gl, PLACED_VERTEX, JELLYFISH_FRAGMENT),
      ]);
      this.programs = { water: water!, jellyfish: jellyfish! };
      for (const image of await images) {
        if (this.lost) return;
        this.textures.push(createTexture(gl, image));
        await nextFrame();
      }
    } catch {
      this.lost = true;
    }
  }
}

/** How long water drawn for someone who only came near is kept. */
const KEEP_MS = 30_000;

let kept: Water | null = null;
let dryUp = 0;

/** Gets the water ready before it is asked for, so pressing has nothing to wait for. */
export function prepareWater(): void {
  if (!canDive()) return;
  try {
    if (!kept || kept.lost) kept = new Water();
  } catch {
    return;
  }
  window.clearTimeout(dryUp);
  dryUp = window.setTimeout(releaseWater, KEEP_MS);
}

/** The water, for as long as the story is open. */
export function takeWater(): Water {
  window.clearTimeout(dryUp);
  if (!kept || kept.lost) kept = new Water();
  return kept;
}

/** Browsers cap live contexts, so it is given back once the story has closed. */
export function releaseWater(): void {
  window.clearTimeout(dryUp);
  kept?.dispose();
  kept = null;
}
