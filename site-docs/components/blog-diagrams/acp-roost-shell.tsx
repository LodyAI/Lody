import { useEffect, useRef, useState, type ReactNode } from 'react';
import './acp-roost-diagrams.css';

export type DiagramLocale = 'zh' | 'zh-hant' | 'en' | 'ja' | 'ko' | 'es' | 'fr' | 'ru';

/**
 * Continuous 0..1 progress loop driven by requestAnimationFrame.
 * Automatically pauses when scrolled offscreen or when prefers-reduced-motion is active.
 */
export function useTimelineLoop(
  durationMs: number,
  reducedProgress: number
): {
  ref: React.RefObject<HTMLElement | null>;
  t: number;
} {
  const ref = useRef<HTMLElement | null>(null);
  const [t, setT] = useState(reducedProgress);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;

    const reduceMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduceMotion) {
      setT(reducedProgress);
      return;
    }

    let rafId = 0;
    let visible = true;
    let elapsed = 0;
    let lastNow = 0;

    const tick = (now: number) => {
      if (!visible) return;
      if (lastNow > 0) {
        elapsed = (elapsed + Math.min(now - lastNow, 64)) % durationMs;
      }
      lastNow = now;
      setT(elapsed / durationMs);
      rafId = requestAnimationFrame(tick);
    };

    const start = () => {
      lastNow = 0;
      rafId = requestAnimationFrame(tick);
    };

    const stop = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
    };

    start();

    if (typeof IntersectionObserver === 'undefined') {
      return stop;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        const nextVisible = entries[0]?.isIntersecting ?? true;
        if (nextVisible === visible) return;
        visible = nextVisible;
        if (visible) {
          start();
        } else {
          stop();
        }
      },
      { rootMargin: '120px 0px' }
    );
    observer.observe(node);

    return () => {
      observer.disconnect();
      stop();
    };
  }, [durationMs, reducedProgress]);

  return { ref, t };
}

/** Clamp and remap t from [start, end] to [0, 1]. */
export function phase(t: number, start: number, end: number): number {
  if (t <= start) return 0;
  if (t >= end) return 1;
  return (t - start) / (end - start);
}

/** Smooth cubic ease-in-out. */
export function easeInOut(u: number): number {
  return u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2;
}

/** Smooth cubic ease-out. */
export function easeOut(u: number): number {
  return 1 - (1 - u) ** 3;
}

/** Smooth fade-in and fade-out bell envelope over u in [0, 1]. */
export function envelope(u: number, inFrac = 0.16, outFrac = 0.2): number {
  if (u <= 0 || u >= 1) return 0;
  const fadeIn = u < inFrac ? easeOut(u / inFrac) : 1;
  const fadeOut = u > 1 - outFrac ? 1 - easeInOut((u - (1 - outFrac)) / outFrac) : 1;
  return fadeIn * fadeOut;
}

/** Smooth sinusoidal 0 -> 1 -> 0 arrival highlight pulse over [start, end]. */
export function pulse(t: number, start: number, end: number): number {
  const u = phase(t, start, end);
  if (u <= 0 || u >= 1) return 0;
  return Math.sin(u * Math.PI);
}

/** Exact point on a 2D cubic Bezier curve at u in [0, 1]. */
export function cubicBezier(
  u: number,
  p0: readonly [number, number],
  p1: readonly [number, number],
  p2: readonly [number, number],
  p3: readonly [number, number]
): [number, number] {
  const inv = 1 - u;
  const x =
    inv * inv * inv * p0[0] +
    3 * inv * inv * u * p1[0] +
    3 * inv * u * u * p2[0] +
    u * u * u * p3[0];
  const y =
    inv * inv * inv * p0[1] +
    3 * inv * inv * u * p1[1] +
    3 * inv * u * u * p2[1] +
    u * u * u * p3[1];
  return [x, y];
}

/** Borderless editorial figure container floating directly on the article canvas. */
export function FigureCanvas({
  ariaLabel,
  figRef,
  children,
}: {
  ariaLabel: string;
  figRef?: React.RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  return (
    <figure aria-label={ariaLabel} className="ed-fig not-prose" ref={figRef} role="group">
      {children}
    </figure>
  );
}
