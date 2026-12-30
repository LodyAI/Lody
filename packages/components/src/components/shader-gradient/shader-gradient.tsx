import { useEffect, useRef } from 'react';
import * as stylex from '@stylexjs/stylex';
import type { StyleXStyles } from '@stylexjs/stylex';
import { beginProgram, releaseContext, type Program } from '@/lib/webgl-program';
import {
  mixStops,
  paletteStops,
  resolvePalette,
  type GradientPalette,
  type GradientPaletteName,
  type Oklab,
} from './palettes';
import {
  FRAGMENT,
  GRADIENT_SHAPES,
  GRADIENT_SURFACES,
  VERTEX,
  type GradientShape,
  type GradientSurface,
} from './shader';

/** Past this many pixels a softer canvas is not visible, but its cost is. */
const MAX_PIXELS = 2_400_000;
const MAX_DENSITY = 2;
const PALETTE_MS = 1800;
/** Where the still frame sits: every shape is well composed here. */
const STILL_TIME = 3.2;

export interface ShaderGradientProps {
  shape?: GradientShape;
  surface?: GradientSurface;
  /** A named palette, or colours listed dark to light. Changes cross-fade in OKLab. */
  palette?: GradientPaletteName | GradientPalette;
  /**
   * How far, in CSS pixels, the picture may break up past the left edge of its box.
   * Whatever lies there stays visible between the cells and belongs above this element.
   */
  spill?: number;
  paused?: boolean;
  xstyle?: StyleXStyles;
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

/** What the box shows before the first frame, and for good where WebGL is missing. */
function fallbackImage(palette: GradientPalette): string {
  return `linear-gradient(100deg in oklab, ${palette.join(', ')})`;
}

export function ShaderGradient({
  shape = 'ribbon',
  surface = 'silk',
  palette = 'analogous',
  spill = 0,
  paused = false,
  xstyle,
}: ShaderGradientProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const colors = resolvePalette(palette);
  const input = { shape, surface, palette: colors, spill, paused };
  const inputRef = useRef(input);
  inputRef.current = input;
  const refreshRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    // A released context cannot be taken again from the same canvas, so each mount brings its own.
    const canvas = document.createElement('canvas');
    canvas.className = stylex.props(styles.canvas).className ?? '';
    const gl = canvas.getContext('webgl2', {
      antialias: false,
      depth: false,
      powerPreference: 'low-power',
    });
    if (!gl) return undefined;
    host.append(canvas);

    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    let pending = beginProgram(gl, VERTEX, FRAGMENT);
    let program: Program | null = null;
    let frame = 0;
    let elapsed = STILL_TIME;
    let lastAt = 0;
    let visible = true;
    let lost = false;
    let size = { width: 0, height: 0, spill: 0, density: 1 };
    let shownPalette = inputRef.current.palette;
    let from: Oklab[] = paletteStops(shownPalette);
    let to = from;
    let fadeAt = 0;

    const resize = () => {
      const width = host.clientWidth;
      const height = host.clientHeight;
      const { spill } = inputRef.current;
      const density = Math.min(
        window.devicePixelRatio || 1,
        MAX_DENSITY,
        Math.sqrt(MAX_PIXELS / Math.max(1, (width + spill) * height))
      );
      if (
        width === size.width &&
        height === size.height &&
        spill === size.spill &&
        density === size.density
      ) {
        return false;
      }
      size = { width, height, spill, density };
      canvas.style.left = `${-spill}px`;
      canvas.style.width = `${width + spill}px`;
      canvas.width = Math.max(1, Math.round((width + spill) * density));
      canvas.height = Math.max(1, Math.round(height * density));
      return true;
    };

    const still = () => Boolean(motion?.matches);

    const draw = (now: number) => {
      if (!program || lost || size.width === 0 || size.height === 0) return;
      const { shape, surface, palette } = inputRef.current;
      const fade = clamp01((now - fadeAt) / PALETTE_MS);
      const eased = fade * fade * (3 - 2 * fade);
      if (palette !== shownPalette && palette.join() !== shownPalette.join()) {
        from = still() ? paletteStops(palette) : mixStops(from, to, eased);
        to = paletteStops(palette);
        fadeAt = now;
      }
      shownPalette = palette;
      const amount = clamp01((now - fadeAt) / PALETTE_MS);
      const stops = mixStops(from, to, amount * amount * (3 - 2 * amount));
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.useProgram(program.handle);
      gl.uniform2f(program.at('uSize'), size.width, size.height);
      gl.uniform1f(program.at('uSpill'), size.spill);
      gl.uniform1f(program.at('uDensity'), canvas.width / (size.width + size.spill));
      gl.uniform1f(program.at('uTime'), elapsed);
      gl.uniform1i(program.at('uShape'), GRADIENT_SHAPES.indexOf(shape));
      gl.uniform1i(program.at('uSurface'), GRADIENT_SURFACES.indexOf(surface));
      gl.uniform3fv(program.at('uStops'), stops.flat());
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      canvas.dataset.painted = '';
    };

    const moving = () =>
      !lost && visible && document.visibilityState !== 'hidden' && !inputRef.current.paused;

    const tick = (now: number) => {
      frame = 0;
      if (!program) {
        program = pending();
        if (!program) {
          frame = requestAnimationFrame(tick);
          return;
        }
        // The first frame is drawn even while paused: a pause holds a picture, not a blank.
        lastAt = now;
        draw(now);
      }
      if (!moving() || still()) return;
      // Every display frame: a lower rate of its own beats against the screen's and stutters.
      // A returning tab resumes where it stopped instead of jumping ahead.
      elapsed += Math.min(0.1, Math.max(0, now - lastAt) / 1000);
      lastAt = now;
      draw(now);
      frame = requestAnimationFrame(tick);
    };

    const refresh = () => {
      if (lost) return;
      resize();
      const now = performance.now();
      lastAt = now;
      // Settle a change that arrives while nothing moves: there are no frames left to fade over.
      if (!moving() || still()) {
        draw(now);
        if (inputRef.current.paused || still()) {
          fadeAt = now - PALETTE_MS;
          draw(now);
        }
      }
      if (!frame) frame = requestAnimationFrame(tick);
    };

    // The observer runs after layout and before paint, so a resized canvas is never shown empty.
    const resizes =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            if (resize()) draw(performance.now());
          });
    const visibility =
      typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver((entries) => {
            visible = entries.at(-1)?.isIntersecting ?? true;
            refresh();
          });
    // Moving between screens changes the density without changing the box.
    const onWindowResize = () => {
      if (resize()) draw(performance.now());
    };
    const onLost = (event: Event) => {
      event.preventDefault();
      lost = true;
      delete canvas.dataset.painted;
      cancelAnimationFrame(frame);
      frame = 0;
    };
    const onRestored = () => {
      lost = false;
      program = null;
      pending = beginProgram(gl, VERTEX, FRAGMENT);
      refresh();
    };

    resize();
    resizes?.observe(host);
    visibility?.observe(host);
    window.addEventListener('resize', onWindowResize);
    document.addEventListener('visibilitychange', refresh);
    motion?.addEventListener?.('change', refresh);
    canvas.addEventListener('webglcontextlost', onLost);
    canvas.addEventListener('webglcontextrestored', onRestored);
    refreshRef.current = refresh;
    refresh();

    return () => {
      refreshRef.current = null;
      cancelAnimationFrame(frame);
      resizes?.disconnect();
      visibility?.disconnect();
      window.removeEventListener('resize', onWindowResize);
      document.removeEventListener('visibilitychange', refresh);
      motion?.removeEventListener?.('change', refresh);
      canvas.removeEventListener('webglcontextlost', onLost);
      canvas.removeEventListener('webglcontextrestored', onRestored);
      canvas.remove();
      releaseContext(gl);
    };
  }, []);

  const paletteKey = colors.join();
  useEffect(() => refreshRef.current?.(), [shape, surface, paletteKey, spill, paused]);

  return (
    <div
      ref={hostRef}
      aria-hidden="true"
      {...stylex.props(styles.host, xstyle)}
      style={{ backgroundImage: fallbackImage(colors) }}
    />
  );
}

const styles = stylex.create({
  host: {
    position: 'absolute',
    inset: 0,
    pointerEvents: 'none',
  },
  canvas: {
    position: 'absolute',
    top: 0,
    height: '100%',
    opacity: { default: 0, ':is([data-painted])': 1 },
    transitionProperty: 'opacity',
    transitionDuration: '500ms',
    transitionTimingFunction: 'ease-out',
  },
});
