import { useEffect, useRef } from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { evaluateTrack, progress, type Keyframe } from '@/lib/motion';
import { prefersReducedMotion } from './tiles';

const DELAY_MS = 140;
const DURATION_MS = 810;
const PIVOT_X = 14;
const PIVOT_Y = 20.2;
const ARC_RIGHT = {
  d: 'M22.4 2.5 A7.6 7.6 0 0 1 25.0 7.0',
  len: 5.5,
  t0: 0.22,
  t1: 0.48,
  op: 0.75,
};
const ARC_LEFT = { d: 'M3.2 3.2 A7.8 7.8 0 0 0 1.0 7.8', len: 5.4, t0: 0.46, t1: 0.72, op: 0.62 };

const smooth = (u: number) => u * u * (3 - 2 * u);
const round = (n: number) => Math.round(n * 100) / 100;
const bell = (t: number, center: number, width: number) =>
  Math.exp(-(((t - center) / width) ** 2) * 2.5);

const SWAY_TRACK: readonly Keyframe[] = (
  [
    [0, 0],
    [0.1, -4.5],
    [0.3, 11.5],
    [0.56, -8.5],
    [0.78, 4.5],
    [0.91, -1.2],
    [1, 0],
  ] as const
).map(([time, value]) => ({ time, value, easing: smooth }));

const FINGERS = [
  // [cx, baseRightY, baseLeftY, topY, start1, start2, r1, r2, echo, curl, tuck, lag, splay]
  [8, 10.5, 14, 6, 0.1, 0.44, 0.3, 0.22, 0.45, 1.95, 0.4, 1, -0.85],
  [12, 10, 10.5, 4, 0.17, 0.5, 0.3, 0.22, 0.45, 2.35, 0, 1.15, 0],
  [16, 11, 10, 6, 0.24, 0.56, 0.28, 0.2, 0.42, 2.15, -0.2, 1.1, 0.75],
] as const;

const styles = stylex.create({
  hand: {
    flexShrink: 0,
    width: '14px',
    height: '14px',
    overflow: 'visible',
    color: colors.warning,
  },
});

function springDip(t: number, start: number, span: number, rebound: number): number {
  const u = (t - start) / span;
  if (u <= 0 || u >= 1.85) return 0;
  const dip = Math.sin(progress(u, 0, 1) * Math.PI);
  const lift = u > 0.55 ? -rebound * Math.sin(progress(u, 0.55, 1.5) * Math.PI) : 0;
  const tail = u > 1.25 ? 0.08 * Math.sin(progress(u, 1.25, 1.85) * Math.PI) : 0;
  return (dip > 0 ? dip ** 0.85 : 0) + lift + tail;
}

/* Each finger stays rooted to its knuckle crease so out-of-phase ripples never leave stubs,
   while resting on the exact Lucide `Hand` silhouette. */
function fingerPath(
  cx: number,
  baseRightY: number,
  baseLeftY: number,
  topY: number,
  bendX: number,
  curlY: number
): string {
  const tx = cx + bendX;
  const ty = topY + curlY;
  const ang = Math.atan2(bendX, Math.max(2.2, Math.min(baseRightY, baseLeftY) - ty)) * 0.55;
  const dx = 2 * Math.cos(ang);
  const dy = 2 * Math.sin(ang);
  const rsy = ty + dy;
  const lsy = ty - dy;
  return (
    `M${round(cx + 2)} ${round(baseRightY)}` +
    ` Q${round(cx + 2 + bendX * 0.22)} ${round(baseRightY + (rsy - baseRightY) * 0.55)} ${round(tx + dx)} ${round(rsy)}` +
    ` A2 2 0 0 0 ${round(tx - dx)} ${round(lsy)}` +
    ` Q${round(cx - 2 + bendX * 0.22)} ${round(lsy + (baseLeftY - lsy) * 0.45)} ${round(cx - 2)} ${round(baseLeftY)}`
  );
}

function palmPath(bendX: number, curlY: number, thumbDeg: number, breathe: number): string {
  const pTopX = 20 + bendX;
  const pTopY = 8 + curlY;
  const ang = Math.atan2(bendX, Math.max(2.2, 11 - pTopY)) * 0.52;
  const dx = 2 * Math.cos(ang);
  const dy = 2 * Math.sin(ang);
  const ply = pTopY - dy;
  const pry = pTopY + dy;

  const rad = (thumbDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const rotThumb = (x: number, y: number, cos = c, sin = s) =>
    `${round(6.2 + (x - 6.2) * cos - (y - 18.2) * sin)} ${round(18.2 + (x - 6.2) * sin + (y - 18.2) * cos)}`;
  const webRad = rad * 0.42;

  return (
    `M18 11` +
    ` Q${round(18 + bendX * 0.2)} ${round(11 + (ply - 11) * 0.52)} ${round(pTopX - dx)} ${round(ply)}` +
    ` A2 2 0 1 1 ${round(pTopX + dx)} ${round(pry)}` +
    ` Q${round(22 + bendX * 0.26 + breathe * 0.25)} ${round(pry + (14 - pry) * 0.52)} 22 14` +
    ` A8 8 0 0 1 14 22 H12 C9.2 22 7.5 21.14 6.01 19.66` +
    ` L${rotThumb(2.41, 16.06)} A2 2 0 0 1 ${rotThumb(5.24, 13.24)}` +
    ` L${rotThumb(7, 15, Math.cos(webRad), Math.sin(webRad))}`
  );
}

const REST_PATHS = [
  ...FINGERS.map(([cx, ry, ly, topY]) => fingerPath(cx, ry, ly, topY, 0, 0)),
  palmPath(0, 0, 0, 0),
] as const;

function hideArc(el: SVGPathElement | null) {
  if (!el) return;
  el.setAttribute('opacity', '0');
  el.removeAttribute('stroke-dasharray');
  el.removeAttribute('stroke-dashoffset');
}

function updateArc(
  el: SVGPathElement | null,
  arc: typeof ARC_RIGHT,
  t: number,
  wasVisible: boolean
): boolean {
  if (!el || t <= arc.t0 || t >= arc.t1) {
    if (wasVisible) hideArc(el);
    return false;
  }
  const u = (t - arc.t0) / (arc.t1 - arc.t0);
  const start = smooth(progress(u, 0.3, 1));
  const end = smooth(progress(u, 0, 0.56));
  const opacity = arc.op * Math.sin(u * Math.PI);
  if (opacity <= 0.01 || end - start <= 0.01) {
    if (wasVisible) hideArc(el);
    return false;
  }
  el.setAttribute('opacity', String(round(opacity)));
  el.setAttribute('stroke-dasharray', `${round((end - start) * arc.len)} ${round(arc.len + 6)}`);
  el.setAttribute('stroke-dashoffset', String(round(-start * arc.len)));
  return true;
}

/**
 * The "Needs you" summary hand: identical to Lucide `Hand` at rest, and on arrival with
 * attention items (`active && animate`) plays one welcoming sway with a liquid finger ripple
 * and brief trim-path motion arcs. Mutates SVG DOM nodes directly to avoid React re-renders.
 */
export function AttentionHand({ active, animate = true }: { active: boolean; animate?: boolean }) {
  const groupRef = useRef<SVGGElement>(null);
  const arcRRef = useRef<SVGPathElement>(null);
  const arcLRef = useRef<SVGPathElement>(null);
  const shouldWave = active && animate;

  useEffect(() => {
    if (!shouldWave || prefersReducedMotion()) return undefined;
    const group = groupRef.current;
    if (!group) return undefined;
    const paths = group.children;

    let start: number | null = null;
    let frame = 0;
    let dirty = false;
    let arcRVisible = false;
    let arcLVisible = false;

    const reset = () => {
      if (!dirty) return;
      group.removeAttribute('transform');
      REST_PATHS.forEach((d, i) => paths[i]?.setAttribute('d', d));
      if (arcRVisible) hideArc(arcRRef.current);
      if (arcLVisible) hideArc(arcLRef.current);
      arcRVisible = false;
      arcLVisible = false;
      dirty = false;
    };

    const tick = (now: number) => {
      if (start === null) start = now;
      const elapsed = now - start - DELAY_MS;
      if (elapsed < 0) {
        frame = requestAnimationFrame(tick);
        return;
      }
      const t = Math.min(1, elapsed / DURATION_MS);
      if (t >= 1) {
        reset();
        return;
      }
      dirty = true;
      const rot = evaluateTrack(SWAY_TRACK, t);
      const lift = bell(t, 0.38, 0.32);
      const sx = 1 + lift * 0.032;
      const lag = -Math.sin(progress(t, 0.08, 0.8) * Math.PI * 2) * 0.55;

      group.setAttribute(
        'transform',
        `translate(${round(PIVOT_X + rot * 0.025)} ${round(PIVOT_Y - lift * 1.25)}) ` +
          `rotate(${round(rot)}) scale(${round(sx)} ${round(1 + lift * 0.022)}) ` +
          `translate(${-PIVOT_X} ${-PIVOT_Y})`
      );
      FINGERS.forEach(([cx, ry, ly, topY, s1, s2, r1, r2, echo, curl, tuck, lagMul, splay], i) => {
        const f = springDip(t, s1, 0.32, r1) + springDip(t, s2, 0.28, r2) * echo;
        paths[i]?.setAttribute(
          'd',
          fingerPath(cx, ry, ly, topY, f * tuck + lag * lagMul + Math.max(0, -f) * splay, f * curl)
        );
      });
      const f4 = springDip(t, 0.31, 0.32, 0.26) + springDip(t, 0.62, 0.28, 0.18) * 0.4;
      const thumb = -bell(t, 0.24, 0.22) * 15 - bell(t, 0.58, 0.18) * 6;
      paths[3]?.setAttribute(
        'd',
        palmPath(-f4 * 0.45 + lag * 0.95 + Math.max(0, -f4) * 0.95, f4 * 1.75, thumb, sx - 1)
      );
      arcRVisible = updateArc(arcRRef.current, ARC_RIGHT, t, arcRVisible);
      arcLVisible = updateArc(arcLRef.current, ARC_LEFT, t, arcLVisible);
      frame = requestAnimationFrame(tick);
    };

    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      reset();
    };
  }, [shouldWave]);

  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...stylex.props(styles.hand)}
    >
      <g ref={groupRef}>
        {REST_PATHS.map((d, index) => (
          <path key={index} d={d} />
        ))}
      </g>
      <path ref={arcRRef} d={ARC_RIGHT.d} strokeWidth={1.65} opacity={0} />
      <path ref={arcLRef} d={ARC_LEFT.d} strokeWidth={1.65} opacity={0} />
    </svg>
  );
}
