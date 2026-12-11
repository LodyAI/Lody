'use client';

/**
 * The landing's signature visual: the Lody logo drawn as ASCII glyphs on a
 * Canvas2D grid. Glyph density follows `/landing/lody-mark-mask.png`, a gray
 * tone map of the transparent app logo (alpha = shape, gray = the logo's light
 * and dark bands), so the bell and tentacles keep their inner structure. The
 * static HTML (and reduced motion, no-JS, failed canvas) shows a CSS dot-matrix
 * silhouette of the same mask; the canvas fades in over it after load + idle.
 *
 * Cost model: one 2D canvas, glyphs blitted from a pre-rendered atlas (the glow
 * variant is baked once, never blurred per frame), ~14fps, only while the canvas
 * is on screen and the tab is visible. No WebGL, no filters, no backdrop blur.
 */

import { useEffect, useRef } from 'react';
import { scheduleAfterLoadIdle } from '@site/lib/after-first-paint';
import { cn } from './landing-replica/utils';

const CELL_W = 7;
const CELL_H = 11;
const FRAME_MS = 1000 / 14;
const RAMP = ' .·:-=+*#%@';
const SCRAMBLE = '01<>/{}[]+*#';
const GLYPHS = Array.from(new Set([...RAMP, ...SCRAMBLE]));
const GLYPH_INDEX = new Map(GLYPHS.map((glyph, index) => [glyph, index]));
const POINTER_RADIUS_PX = 96;
/** Rows below this fraction of the mark sway like tentacles; the bell stays put. */
const TENTACLE_START = 0.36;
const MARK_MASK_URL = '/landing/lody-mark-mask.png';

type Grid = {
  cols: number;
  rows: number;
  /** Mark coverage per cell, 0..1 (alpha × the logo's normalised luminance). */
  mask: Float32Array;
  /** Per-cell random phase for shimmer and scatter. */
  phase: Float32Array;
  markTop: number;
  markRows: number;
  bounds: { x0: number; x1: number; y0: number; y1: number };
};

type Particle = { x: number; y: number; speed: number; phase: number };

function buildGrid(
  mark: HTMLImageElement,
  cols: number,
  rows: number,
  cssW: number,
  cssH: number
): Grid {
  const supersample = 2;
  const canvas = document.createElement('canvas');
  canvas.width = cols * supersample;
  canvas.height = rows * supersample;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const mask = new Float32Array(cols * rows);
  const phase = new Float32Array(cols * rows);
  for (let i = 0; i < phase.length; i++) phase[i] = Math.random() * Math.PI * 2;

  const aspect = mark.naturalWidth / mark.naturalHeight;
  const heightPx = Math.min(cssH * 0.92, (cssW * 0.92) / aspect);
  const markCols = (heightPx * aspect) / CELL_W;
  const markRows = heightPx / CELL_H;
  const left = (cols - markCols) / 2;
  const top = (rows - markRows) / 2;
  if (!ctx) {
    return {
      cols,
      rows,
      mask,
      phase,
      markTop: top,
      markRows,
      bounds: { x0: 0, x1: cols, y0: 0, y1: rows },
    };
  }

  ctx.drawImage(
    mark,
    left * supersample,
    top * supersample,
    markCols * supersample,
    markRows * supersample
  );
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);

  const alpha = new Float32Array(cols * rows);
  const luma = new Float32Array(cols * rows);
  let lumaLo = 1;
  let lumaHi = 0;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      let a = 0;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let sy = 0; sy < supersample; sy++) {
        for (let sx = 0; sx < supersample; sx++) {
          const px = ((y * supersample + sy) * canvas.width + (x * supersample + sx)) * 4;
          const pa = data[px + 3] ?? 0;
          a += pa;
          r += (data[px] ?? 0) * pa;
          g += (data[px + 1] ?? 0) * pa;
          b += (data[px + 2] ?? 0) * pa;
        }
      }
      const cell = y * cols + x;
      alpha[cell] = a / (255 * supersample * supersample);
      if (a === 0) continue;
      r /= a;
      g /= a;
      b /= a;
      luma[cell] = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      if (alpha[cell]! > 0.6) {
        lumaLo = Math.min(lumaLo, luma[cell]!);
        lumaHi = Math.max(lumaHi, luma[cell]!);
      }
    }
  }

  let x0 = cols;
  let x1 = 0;
  let y0 = rows;
  let y1 = 0;
  const lumaRange = Math.max(0.01, lumaHi - lumaLo);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const cell = y * cols + x;
      // Bright logo bands read as denser glyphs; the page itself stays gray.
      const tone = 0.6 + 0.4 * Math.min(1, Math.max(0, (luma[cell]! - lumaLo) / lumaRange));
      const coverage = alpha[cell]! * tone;
      mask[cell] = coverage;
      if (coverage > 0.02) {
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y);
      }
    }
  }
  const pad = 4;
  return {
    cols,
    rows,
    mask,
    phase,
    markTop: top,
    markRows,
    bounds: {
      x0: Math.max(0, x0 - pad),
      x1: Math.min(cols - 1, x1 + pad),
      y0: Math.max(0, y0 - 1),
      y1: Math.min(rows - 1, y1 + 1),
    },
  };
}

function sampleMask(grid: Grid, x: number, y: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const at = (cx: number, cy: number) =>
    cx < 0 || cy < 0 || cx >= grid.cols || cy >= grid.rows ? 0 : grid.mask[cy * grid.cols + cx]!;
  const top = at(ix, iy) * (1 - fx) + at(ix + 1, iy) * fx;
  const bottom = at(ix, iy + 1) * (1 - fx) + at(ix + 1, iy + 1) * fx;
  return top * (1 - fy) + bottom * fy;
}

/** Glyph atlas: row 0 plain, row 1 with a baked glow. Rebuilt on theme / DPR change. */
function buildAtlas(color: string, dpr: number, glowAlpha: number) {
  const cw = Math.ceil(CELL_W * dpr);
  const ch = Math.ceil(CELL_H * dpr);
  const atlas = document.createElement('canvas');
  atlas.width = cw * GLYPHS.length;
  atlas.height = ch * 2;
  const ctx = atlas.getContext('2d');
  if (!ctx) return null;
  ctx.font = `${Math.round(9.5 * dpr)}px ui-monospace, 'SF Mono', 'JetBrains Mono', Menlo, Consolas, monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = color;
  GLYPHS.forEach((glyph, index) => {
    ctx.fillText(glyph, index * cw + cw / 2, ch / 2);
  });
  ctx.save();
  ctx.shadowColor = color;
  ctx.shadowBlur = 7 * dpr;
  ctx.globalAlpha = glowAlpha;
  GLYPHS.forEach((glyph, index) => {
    ctx.fillText(glyph, index * cw + cw / 2, ch + ch / 2);
  });
  ctx.restore();
  GLYPHS.forEach((glyph, index) => {
    ctx.fillText(glyph, index * cw + cw / 2, ch + ch / 2);
  });
  return { canvas: atlas, cw, ch };
}

/**
 * `interactive={false}` skips pointer tracking: the stage's tilted side marks are
 * rotated by CSS, so their layout box no longer matches pointer coordinates.
 */
export function AsciiJellyfish({
  className,
  interactive = true,
}: {
  className?: string;
  interactive?: boolean;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const host = hostRef.current;
    const canvas = canvasRef.current;
    if (!host || !canvas) return undefined;
    let disposed = false;
    let teardown: (() => void) | undefined;

    const start = (mark: HTMLImageElement) => {
      if (disposed) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
      const finePointer = window.matchMedia('(hover: hover) and (pointer: fine)');

      let grid: Grid | null = null;
      let atlas: ReturnType<typeof buildAtlas> = null;
      let particles: Particle[] = [];
      let dpr = 1;
      let visible = false;
      let raf = 0;
      let lastFrame = 0;
      let time = 0;
      const pointer = { x: -1e4, y: -1e4, active: false, energy: 0 };

      const rebuildAtlas = () => {
        const color = getComputedStyle(canvas).color || '#fff';
        const dark = document.documentElement.classList.contains('dark');
        atlas = buildAtlas(color, dpr, dark ? 0.9 : 0.35);
      };

      const layout = () => {
        // Untransformed size: ancestors may rotate or scale this host.
        const rect = { width: host.clientWidth, height: host.clientHeight };
        if (rect.width < 40 || rect.height < 40) return;
        dpr = Math.min(2, window.devicePixelRatio || 1);
        canvas.width = Math.round(rect.width * dpr);
        canvas.height = Math.round(rect.height * dpr);
        const cols = Math.floor(rect.width / CELL_W);
        const rows = Math.floor(rect.height / CELL_H);
        grid = buildGrid(mark, cols, rows, rect.width, rect.height);
        const count = Math.round((cols * rows) / 180);
        particles = Array.from({ length: count }, () => ({
          x: Math.random() * cols,
          y: Math.random() * rows,
          speed: 0.04 + Math.random() * 0.08,
          phase: Math.random() * Math.PI * 2,
        }));
        rebuildAtlas();
        draw();
      };

      const blit = (glyph: string, glow: boolean, x: number, y: number, alpha: number) => {
        if (!atlas || alpha < 0.03) return;
        const index = GLYPH_INDEX.get(glyph);
        if (index === undefined) return;
        ctx.globalAlpha = Math.min(1, alpha);
        ctx.drawImage(
          atlas.canvas,
          index * atlas.cw,
          glow ? atlas.ch : 0,
          atlas.cw,
          atlas.ch,
          Math.round(x * CELL_W * dpr),
          Math.round(y * CELL_H * dpr),
          atlas.cw,
          atlas.ch
        );
      };

      const pointerBoost = (x: number, y: number) => {
        if (pointer.energy <= 0) return 0;
        const dx = (x + 0.5) * CELL_W - pointer.x;
        const dy = (y + 0.5) * CELL_H - pointer.y;
        const d = Math.sqrt(dx * dx + dy * dy) / POINTER_RADIUS_PX;
        if (d >= 1) return 0;
        const falloff = 1 - d;
        return falloff * falloff * pointer.energy;
      };

      const draw = () => {
        if (!grid || !atlas) return;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        const t = time;
        const { bounds, cols, rows } = grid;
        const bob = Math.sin(t * 0.55) * 0.35;

        for (let y = bounds.y0; y <= bounds.y1; y++) {
          const v = (y - grid.markTop) / grid.markRows;
          const tentacle = v > TENTACLE_START ? (v - TENTACLE_START) / (1 - TENTACLE_START) : 0;
          const sway = Math.sin(t * 0.9 - v * 5.2) * tentacle * tentacle * 1.4;
          const shade = 1 - 0.18 * Math.min(1, Math.max(0, v));
          for (let x = bounds.x0; x <= bounds.x1; x++) {
            const coverage = sampleMask(grid, x - sway, y - bob);
            const boost = pointerBoost(x, y);
            if (coverage < 0.04) {
              if (boost > 0.18) {
                const glyph = Math.random() < boost * 0.4 ? SCRAMBLE[(x * 7 + y) % 12]! : '·';
                blit(glyph, false, x, y, boost * 0.4);
              }
              continue;
            }
            const cell = y * cols + x;
            const shimmer = 0.86 + 0.14 * Math.sin(t * 1.4 + grid.phase[cell]!);
            let intensity = Math.min(1, Math.sqrt(coverage) * shade * shimmer + boost * 0.55);
            let glyph = RAMP[Math.min(RAMP.length - 1, Math.max(1, Math.round(intensity * 10)))]!;
            if (boost > 0.08 && Math.random() < boost * 0.55) {
              glyph = SCRAMBLE[Math.floor(Math.random() * SCRAMBLE.length)]!;
              intensity = Math.min(1, intensity + 0.15);
            }
            // The mark rests dimmed so the pointer's glow row reads as light.
            blit(glyph, boost > 0.22, x, y, 0.18 + intensity * 0.6 + boost * 0.4);
          }
        }

        for (const particle of particles) {
          const twinkle = 0.5 + 0.5 * Math.sin(t * 1.7 + particle.phase);
          const px = Math.floor(particle.x + Math.sin(t * 0.4 + particle.phase) * 0.6);
          const py = Math.floor(particle.y);
          if (px < 0 || px >= cols || py < 0 || py >= rows) continue;
          if (sampleMask(grid, px, py) > 0.04) continue;
          blit(twinkle > 0.85 ? '+' : '·', twinkle > 0.92, px, py, 0.1 + twinkle * 0.28);
        }
        ctx.globalAlpha = 1;
      };

      const step = (now: number) => {
        raf = 0;
        if (!visible || document.hidden || reducedMotion.matches) return;
        raf = requestAnimationFrame(step);
        if (now - lastFrame < FRAME_MS) return;
        const dt = Math.min(0.2, (now - (lastFrame || now)) / 1000);
        lastFrame = now;
        time += dt;
        pointer.energy = pointer.active
          ? Math.min(1, pointer.energy + dt * 4)
          : Math.max(0, pointer.energy - dt * 2.5);
        if (grid) {
          for (const particle of particles) {
            particle.y -= particle.speed;
            if (particle.y < 0) {
              particle.y = grid.rows;
              particle.x = Math.random() * grid.cols;
            }
          }
        }
        draw();
      };

      const sync = () => {
        if (visible && !document.hidden && !reducedMotion.matches) {
          if (!raf) {
            lastFrame = 0;
            raf = requestAnimationFrame(step);
          }
        } else {
          if (raf) cancelAnimationFrame(raf);
          raf = 0;
          draw();
        }
      };

      const onPointerMove = (event: PointerEvent) => {
        if (!finePointer.matches) return;
        const rect = host.getBoundingClientRect();
        pointer.x = event.clientX - rect.left;
        pointer.y = event.clientY - rect.top;
        pointer.active = true;
      };
      const onPointerLeave = () => {
        pointer.active = false;
      };

      const resizeObserver = new ResizeObserver(layout);
      resizeObserver.observe(host);
      const intersection = new IntersectionObserver(([entry]) => {
        visible = Boolean(entry?.isIntersecting);
        sync();
      });
      intersection.observe(host);
      const themeObserver = new MutationObserver(() => {
        rebuildAtlas();
        draw();
      });
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class'],
      });
      document.addEventListener('visibilitychange', sync);
      reducedMotion.addEventListener('change', sync);
      if (interactive) {
        host.addEventListener('pointermove', onPointerMove, { passive: true });
        host.addEventListener('pointerleave', onPointerLeave);
      }

      layout();
      host.dataset.ready = 'true';

      teardown = () => {
        if (raf) cancelAnimationFrame(raf);
        resizeObserver.disconnect();
        intersection.disconnect();
        themeObserver.disconnect();
        document.removeEventListener('visibilitychange', sync);
        reducedMotion.removeEventListener('change', sync);
        host.removeEventListener('pointermove', onPointerMove);
        host.removeEventListener('pointerleave', onPointerLeave);
      };
    };

    const cancelStart = scheduleAfterLoadIdle(() => {
      const mark = new Image();
      mark.src = MARK_MASK_URL;
      // A failed mask keeps the CSS dot silhouette.
      mark.decode().then(
        () => start(mark),
        () => {}
      );
    });
    return () => {
      disposed = true;
      cancelStart();
      teardown?.();
    };
  }, [interactive]);

  return (
    <div ref={hostRef} className={cn('ascii-jellyfish', className)} aria-hidden="true">
      <span className="ascii-jellyfish__dots" />
      <canvas ref={canvasRef} className="ascii-jellyfish__canvas" />
    </div>
  );
}
