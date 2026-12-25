import type { SiteLocale } from '@site/src/site-pages/shared';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { getSorbetDiagramsCopy } from './blog-diagrams-copy';

type DiagramVariant = 'excalidraw' | 'drawio';

/** Deterministic PRNG so SSR and hydration generate identical hand-drawn paths. */
function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function jitter(rng: () => number, amount: number) {
  return (rng() - 0.5) * 2 * amount;
}

function fmt(n: number) {
  return n.toFixed(1);
}

/** Excalidraw-authentic double-pass sketchy rectangle with organic pencil bow. */
function roughRect(
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
  seed: number,
  roughness = 1.25
) {
  const r = Math.min(radius, w / 2, h / 2);
  const trace = (s: number, amp: number) => {
    const rng = mulberry32(s);
    const j = (k = 1) => jitter(rng, amp * k);
    const x0 = x + j(0.4);
    const y0 = y + j(0.4);
    const x1 = x + w + j(0.4);
    const y1 = y + h + j(0.4);
    const mx = (x0 + x1) / 2;
    const my = (y0 + y1) / 2;
    return [
      `M ${fmt(x0 + r + j(0.3))} ${fmt(y0 + j(0.5))}`,
      `Q ${fmt(mx + j(1.1))} ${fmt(y0 + j(0.9))} ${fmt(x1 - r + j(0.3))} ${fmt(y0 + j(0.5))}`,
      `Q ${fmt(x1 + j(0.4))} ${fmt(y0 + j(0.4))} ${fmt(x1 + j(0.5))} ${fmt(y0 + r + j(0.3))}`,
      `Q ${fmt(x1 + j(0.9))} ${fmt(my + j(1.1))} ${fmt(x1 + j(0.5))} ${fmt(y1 - r + j(0.3))}`,
      `Q ${fmt(x1 + j(0.4))} ${fmt(y1 + j(0.4))} ${fmt(x1 - r + j(0.3))} ${fmt(y1 + j(0.5))}`,
      `Q ${fmt(mx + j(1.1))} ${fmt(y1 + j(0.9))} ${fmt(x0 + r + j(0.3))} ${fmt(y1 + j(0.5))}`,
      `Q ${fmt(x0 + j(0.4))} ${fmt(y1 + j(0.4))} ${fmt(x0 + j(0.5))} ${fmt(y1 - r + j(0.3))}`,
      `Q ${fmt(x0 + j(0.9))} ${fmt(my + j(1.1))} ${fmt(x0 + j(0.5))} ${fmt(y0 + r + j(0.3))}`,
      `Q ${fmt(x0 + j(0.4))} ${fmt(y0 + j(0.4))} ${fmt(x0 + r + j(0.3))} ${fmt(y0 + j(0.5))}`,
    ].join(' ');
  };
  const primary = trace(seed, roughness);
  const secondary = trace(seed + 193, roughness * 1.1);
  return { primary, secondary };
}

function roughCircle(cx: number, cy: number, r: number, seed: number) {
  const trace = (s: number, amp: number) => {
    const rng = mulberry32(s);
    const pts: Array<[number, number]> = [];
    const steps = 12;
    for (let i = 0; i < steps; i++) {
      const a = (i / steps) * Math.PI * 2;
      const rad = r + jitter(rng, amp);
      pts.push([cx + Math.cos(a) * rad, cy + Math.sin(a) * rad]);
    }
    const mid = (a: [number, number], b: [number, number]): [number, number] => [
      (a[0] + b[0]) / 2,
      (a[1] + b[1]) / 2,
    ];
    const start = mid(pts[steps - 1]!, pts[0]!);
    const segs = [`M ${fmt(start[0])} ${fmt(start[1])}`];
    for (let i = 0; i < steps; i++) {
      const curr = pts[i]!;
      const next = pts[(i + 1) % steps]!;
      const m = mid(curr, next);
      segs.push(`Q ${fmt(curr[0])} ${fmt(curr[1])} ${fmt(m[0])} ${fmt(m[1])}`);
    }
    return segs.join(' ');
  };
  return { primary: trace(seed, 1.15), secondary: trace(seed + 71, 1.35) };
}

function roughArrowTip(
  tipX: number,
  tipY: number,
  fromX: number,
  fromY: number,
  size = 7.5,
  seed = 1
) {
  const rng = mulberry32(seed);
  const a = Math.atan2(tipY - fromY, tipX - fromX);
  const spread = 0.5;
  const x1 = tipX - size * Math.cos(a - spread) + jitter(rng, 0.5);
  const y1 = tipY - size * Math.sin(a - spread) + jitter(rng, 0.5);
  const x2 = tipX - size * Math.cos(a + spread) + jitter(rng, 0.5);
  const y2 = tipY - size * Math.sin(a + spread) + jitter(rng, 0.5);
  return `M ${fmt(x1)} ${fmt(y1)} L ${fmt(tipX)} ${fmt(tipY)} L ${fmt(x2)} ${fmt(y2)}`;
}

type WashKind = 'neutral' | 'blue' | 'warm' | 'mint';

function WhiteboardDefs({ uid }: { uid: string }) {
  const washes: Array<{ key: WashKind; fill: string; line: string }> = [
    { key: 'neutral', fill: 'var(--sd-wash-neutral)', line: 'var(--sd-pencil-soft)' },
    { key: 'blue', fill: 'var(--sd-wash-blue)', line: 'var(--sd-accent-mid)' },
    { key: 'warm', fill: 'var(--sd-wash-warm)', line: 'var(--sd-pencil-soft)' },
    { key: 'mint', fill: 'var(--sd-wash-mint)', line: 'var(--sd-hit-border)' },
  ];
  return (
    <defs>
      {washes.map((w) => (
        <pattern
          key={w.key}
          id={`${uid}-wash-${w.key}`}
          width="11"
          height="11"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(36)"
        >
          <rect width="11" height="11" fill={w.fill} />
          <line
            x1="0"
            y1="0"
            x2="0"
            y2="11"
            stroke={w.line}
            strokeOpacity="0.32"
            strokeWidth="0.9"
          />
        </pattern>
      ))}
    </defs>
  );
}

function SketchCard({
  x,
  y,
  w,
  h,
  r = 10,
  seed,
  wash = 'neutral',
  accentStroke = false,
  uid,
  children,
}: {
  x: number;
  y: number;
  w: number;
  h: number;
  r?: number;
  seed: number;
  wash?: WashKind;
  accentStroke?: boolean;
  uid: string;
  children?: ReactNode;
}) {
  const { primary, secondary } = roughRect(x, y, w, h, r, seed);
  const strokeColor = accentStroke ? 'var(--sd-accent)' : 'var(--sd-pencil)';
  return (
    <g>
      <path d={primary} fill="var(--sd-surface)" />
      <path d={primary} fill={`url(#${uid}-wash-${wash})`} />
      <path
        d={secondary}
        fill="none"
        stroke={strokeColor}
        strokeOpacity="0.22"
        strokeWidth="1.05"
        strokeLinecap="round"
      />
      <path
        d={primary}
        fill="none"
        stroke={strokeColor}
        strokeOpacity={accentStroke ? '0.88' : '0.78'}
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {children}
    </g>
  );
}

function SketchNodeCircle({
  cx,
  cy,
  r,
  seed,
  wash = 'neutral',
  accentStroke = false,
  uid,
  children,
}: {
  cx: number;
  cy: number;
  r: number;
  seed: number;
  wash?: WashKind;
  accentStroke?: boolean;
  uid: string;
  children?: ReactNode;
}) {
  const { primary, secondary } = roughCircle(cx, cy, r, seed);
  const strokeColor = accentStroke ? 'var(--sd-accent)' : 'var(--sd-pencil)';
  return (
    <g>
      <path d={primary} fill="var(--sd-surface)" />
      <path d={primary} fill={`url(#${uid}-wash-${wash})`} />
      <path d={secondary} fill="none" stroke={strokeColor} strokeOpacity="0.2" strokeWidth="1" />
      <path
        d={primary}
        fill="none"
        stroke={strokeColor}
        strokeOpacity={accentStroke ? '0.9' : '0.78'}
        strokeWidth="1.4"
      />
      {children}
    </g>
  );
}

function CalmSignalWire({
  d,
  color = 'var(--sd-accent)',
  baseColor = 'var(--sd-border-strong)',
  speed = 'normal',
  delayClass = '',
  reverse = false,
  dashed = false,
}: {
  d: string;
  color?: string;
  baseColor?: string;
  speed?: 'fast' | 'normal' | 'slow';
  delayClass?: string;
  reverse?: boolean;
  dashed?: boolean;
}) {
  const speedClass = speed === 'fast' ? 'sd-signal-fast' : speed === 'slow' ? 'sd-signal-slow' : '';
  const dirClass = reverse ? 'sd-signal-reverse' : '';
  return (
    <g>
      <path
        d={d}
        fill="none"
        stroke={baseColor}
        strokeWidth="1.25"
        strokeDasharray={dashed ? '4 4' : undefined}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d={d}
        pathLength={100}
        stroke={color}
        strokeWidth="2.2"
        className={`sd-signal ${speedClass} ${dirClass} ${delayClass}`}
      />
    </g>
  );
}

function PauseIcon({ paused }: { paused: boolean }) {
  return paused ? (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <path d="M3 2.2v7.6L10 6 3 2.2Z" />
    </svg>
  ) : (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <rect x="2.6" y="2.2" width="2.2" height="7.6" rx="0.6" />
      <rect x="7.2" y="2.2" width="2.2" height="7.6" rx="0.6" />
    </svg>
  );
}

function DiagramCanvas({
  variant,
  caption,
  locale,
  paused,
  onTogglePause,
  controls,
  children,
}: {
  variant: DiagramVariant;
  caption: string;
  locale: SiteLocale;
  paused: boolean;
  onTogglePause: () => void;
  controls?: ReactNode;
  children: ReactNode;
}) {
  const copy = getSorbetDiagramsCopy(locale);
  return (
    <figure
      className={`sorbet-diagram sorbet-diagram--${variant} not-prose`}
      data-paused={paused ? 'true' : 'false'}
    >
      <div className="sorbet-diagram__canvas">
        <div className="sorbet-diagram__corner">
          <button
            type="button"
            className="sorbet-diagram__icon-btn"
            aria-label={paused ? copy.ui.playLabel : copy.ui.pauseLabel}
            title={paused ? copy.ui.playLabel : copy.ui.pauseLabel}
            aria-pressed={paused}
            onClick={onTogglePause}
          >
            <PauseIcon paused={paused} />
          </button>
        </div>
        <div className="sorbet-diagram__stage">{children}</div>
        {controls}
      </div>
      <figcaption className="sorbet-diagram__caption">{caption}</figcaption>
    </figure>
  );
}

function SchematicArrowDefs({ uid }: { uid: string }) {
  return (
    <defs>
      <marker
        id={`${uid}-arr-muted`}
        viewBox="0 0 10 10"
        refX="8.2"
        refY="5"
        markerWidth="5.5"
        markerHeight="5.5"
        orient="auto-start-reverse"
      >
        <path d="M 1.5 2 L 8.5 5 L 1.5 8 z" fill="var(--sd-ink-muted)" />
      </marker>
      <marker
        id={`${uid}-arr-accent`}
        viewBox="0 0 10 10"
        refX="8.2"
        refY="5"
        markerWidth="5.5"
        markerHeight="5.5"
        orient="auto-start-reverse"
      >
        <path d="M 1.5 2 L 8.5 5 L 1.5 8 z" fill="var(--sd-accent)" />
      </marker>
    </defs>
  );
}

/**
 * 1. Excalidraw Whiteboard Sketch — Sorbet Layered Architecture
 * Unified ink strokes, subtle marker washes, hand-drawn callout bracket.
 */
export function SorbetHarnessLayerDiagram({ locale = 'zh' }: { locale?: SiteLocale }) {
  const [paused, setPaused] = useState(false);
  const uid = useId().replace(/:/gu, '');
  const h = getSorbetDiagramsCopy(locale).harness;

  const blocks: Array<{ x: number; wash: WashKind; seed: number; delay: string }> = [
    { x: 34, wash: 'mint', seed: 13, delay: '' },
    { x: 226, wash: 'neutral', seed: 29, delay: 'sd-delay-1' },
    { x: 418, wash: 'neutral', seed: 47, delay: 'sd-delay-2' },
    { x: 610, wash: 'neutral', seed: 61, delay: 'sd-delay-3' },
  ];

  return (
    <DiagramCanvas
      variant="excalidraw"
      caption={h.caption}
      locale={locale}
      paused={paused}
      onTogglePause={() => setPaused((v) => !v)}
    >
      <svg
        className="sorbet-diagram__svg"
        viewBox="0 0 820 404"
        role="img"
        aria-label={h.ariaLabel}
      >
        <WhiteboardDefs uid={uid} />

        {/* Quiet hand-drawn top bracket & architect margin note */}
        <path
          d="M 42 50 Q 42 36 66 36 L 754 36 Q 778 36 778 50"
          fill="none"
          stroke="var(--sd-pencil-soft)"
          strokeWidth="1.25"
          strokeDasharray="4 4"
          strokeLinecap="round"
        />
        <rect x="206" y="23" width="408" height="22" rx="6" fill="var(--sd-canvas-paper)" />
        <text
          x="410"
          y="38"
          textAnchor="middle"
          fill="var(--sd-ink-secondary)"
          fontSize="12"
          fontWeight="500"
        >
          {h.calloutTop}
        </text>

        {/* Four decoupled standalone packages */}
        {blocks.map((b, idx) => {
          const item = h.blocks[idx]!;
          const w = 176;
          const cx = b.x + w / 2;
          const link = `M ${cx} 204 Q ${cx + (idx % 2 === 0 ? -5 : 5)} 180 ${cx} 156`;
          return (
            <g key={item.title}>
              <SketchCard x={b.x} y={60} w={w} h={90} r={11} seed={b.seed} wash={b.wash} uid={uid}>
                <text
                  x={cx}
                  y={96}
                  textAnchor="middle"
                  fill="var(--sd-ink)"
                  fontSize="14"
                  fontWeight="620"
                >
                  {item.title}
                </text>
                <text
                  x={cx}
                  y={122}
                  textAnchor="middle"
                  fill="var(--sd-ink-secondary)"
                  fontSize="11.4"
                >
                  {item.detail}
                </text>
              </SketchCard>

              <CalmSignalWire
                d={link}
                baseColor="var(--sd-pencil-soft)"
                color="var(--sd-accent)"
                delayClass={b.delay}
              />
              <path
                d={roughArrowTip(cx, 155, cx, 180, 6.5, b.seed + 5)}
                fill="none"
                stroke="var(--sd-pencil)"
                strokeOpacity="0.65"
                strokeWidth="1.35"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>
          );
        })}

        {/* Thin Sorbet Headless Kernel — highlighted subtly with Lody ice-blue wash */}
        <SketchCard
          x={34}
          y={208}
          w={752}
          h={82}
          r={12}
          seed={83}
          wash="blue"
          accentStroke
          uid={uid}
        >
          <text x="58" y="241" fill="var(--sd-ink)" fontSize="15.5" fontWeight="650">
            {h.kernelTitle}
          </text>
          <text
            x="58"
            y="266"
            fill="var(--sd-accent)"
            fontSize="12"
            fontWeight="540"
            className="sorbet-diagram__mono"
          >
            {h.kernelSub}
          </text>
          <line
            x1="448"
            y1="224"
            x2="448"
            y2="274"
            stroke="var(--sd-accent-mid)"
            strokeWidth="1"
            strokeDasharray="3 3"
          />
          <text x="472" y="253" fill="var(--sd-ink-secondary)" fontSize="12.5">
            {h.kernelNote}
          </text>
        </SketchCard>

        {/* Quiet rising connections from Pi Consensus Layer */}
        {[210, 410, 610].map((xPos, idx) => {
          const d = `M ${xPos} 330 L ${xPos} 294`;
          return (
            <g key={xPos}>
              <CalmSignalWire
                d={d}
                baseColor="var(--sd-pencil-soft)"
                color="var(--sd-pencil)"
                speed="slow"
                delayClass={`sd-delay-${idx + 1}`}
              />
              <path
                d={roughArrowTip(xPos, 293, xPos, 316, 6.5, 110 + idx)}
                fill="none"
                stroke="var(--sd-pencil)"
                strokeOpacity="0.6"
                strokeWidth="1.35"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>
          );
        })}

        {/* Pi Industry Consensus Foundation */}
        <SketchCard x={34} y={332} w={752} h={56} r={11} seed={127} wash="warm" uid={uid}>
          <text x="58" y="365" fill="var(--sd-ink)" fontSize="14.5" fontWeight="620">
            {h.piTitle}
          </text>
          <text x="762" y="365" textAnchor="end" fill="var(--sd-ink-secondary)" fontSize="12.5">
            {h.piSub}
          </text>
        </SketchCard>
      </svg>
    </DiagramCanvas>
  );
}

/**
 * 2. Interactive Engineering Schematic — Live Token Context Window
 * Auto-cycles (and clickable) across 3 phases proving how Frozen Prefix stays cached
 * while History folds and Named State emits tail-only Δ diffs.
 */
export function SorbetPromptCacheDiagram({ locale = 'zh' }: { locale?: SiteLocale }) {
  const [paused, setPaused] = useState(false);
  const [phase, setPhase] = useState<0 | 1 | 2>(0);
  const uid = useId().replace(/:/gu, '');
  const p = getSorbetDiagramsCopy(locale).promptCache;

  useEffect(() => {
    if (paused) return;
    const id = window.setInterval(() => {
      setPhase((prev) => ((prev + 1) % 3) as 0 | 1 | 2);
    }, 3600);
    return () => window.clearInterval(id);
  }, [paused]);

  // Dynamic token buffer geometry (x=36..784, total width=748)
  const prefixW = 248; // Always immutable!
  const historyW = phase === 0 ? 316 : 162; // Folds cleanly in phases 1 & 2!
  const historyX = 36 + prefixW + 8;
  const deltaX = historyX + historyW + 8;
  const deltaW = phase === 2 ? 196 : 168;

  const wireJournal = `M 210 250 L 210 218 L ${historyX + historyW / 2} 218 L ${historyX + historyW / 2} 174`;
  const wireState = `M 610 250 L 610 218 L ${deltaX + deltaW / 2} 218 L ${deltaX + deltaW / 2} 174`;

  return (
    <DiagramCanvas
      variant="drawio"
      caption={p.caption}
      locale={locale}
      paused={paused}
      onTogglePause={() => setPaused((v) => !v)}
      controls={
        <div className="sorbet-diagram__controls" role="group" aria-label={p.windowLabel}>
          {p.phases.map((label, idx) => {
            const active = phase === idx;
            return (
              <button
                key={label}
                type="button"
                className="sorbet-diagram__phase-btn"
                aria-pressed={active}
                onClick={() => {
                  setPhase(idx as 0 | 1 | 2);
                  setPaused(true);
                }}
              >
                <span className="sorbet-diagram__phase-num">0{idx + 1}</span>
                {label}
              </button>
            );
          })}
        </div>
      }
    >
      <svg
        className="sorbet-diagram__svg"
        viewBox="0 0 820 356"
        role="img"
        aria-label={p.ariaLabel}
      >
        <SchematicArrowDefs uid={uid} />

        {/* Top header strip inside schematic */}
        <text
          x="36"
          y="36"
          fill="var(--sd-ink-muted)"
          fontSize="10.5"
          fontWeight="600"
          letterSpacing="0.08em"
          className="sorbet-diagram__mono"
        >
          {p.windowLabel}
        </text>
        <text
          x="784"
          y="36"
          textAnchor="end"
          fill="var(--sd-hit)"
          fontSize="10.5"
          fontWeight="600"
          letterSpacing="0.04em"
          className="sorbet-diagram__mono"
        >
          {p.hashLabel}
        </text>

        {/* Outer buffer rail */}
        <rect
          x="26"
          y="50"
          width="768"
          height="132"
          rx="12"
          fill="var(--sd-surface)"
          stroke="var(--sd-border-strong)"
          strokeWidth="1.2"
        />

        {/* Segment 1: Frozen Prefix — ALWAYS locked at exact same x & width */}
        <g>
          <rect
            x="36"
            y="62"
            width={prefixW}
            height="108"
            rx="8"
            fill="var(--sd-hit-soft)"
            stroke="var(--sd-hit-border)"
            strokeWidth="1.35"
          />
          <rect x="36" y="62" width="4" height="108" rx="2" fill="var(--sd-hit)" />
          <text x="52" y="90" fill="var(--sd-ink)" fontSize="13.5" fontWeight="640">
            {p.prefixLabel}
          </text>
          <text
            x="52"
            y="112"
            fill="var(--sd-ink-secondary)"
            fontSize="11"
            className="sorbet-diagram__mono"
          >
            {p.prefixSub}
          </text>
          <rect
            x="52"
            y="128"
            width="102"
            height="24"
            rx="6"
            fill="var(--sd-surface)"
            stroke="var(--sd-hit-border)"
            strokeWidth="1"
          />
          <circle cx="64" cy="140" r="3" fill="var(--sd-hit)" className="sd-shimmer" />
          <text
            x="74"
            y="144"
            fill="var(--sd-hit)"
            fontSize="10"
            fontWeight="650"
            className="sorbet-diagram__mono"
          >
            {p.cacheHitTag}
          </text>
        </g>

        {/* Segment 2: Compactable History — smoothly folds between phase 0 and phases 1/2 */}
        <g>
          <rect
            className="sd-token-bar"
            x={historyX}
            y="62"
            width={historyW}
            height="108"
            rx="8"
            fill="var(--sd-surface-2)"
            stroke={phase === 1 ? 'var(--sd-accent-border)' : 'var(--sd-border-strong)'}
            strokeWidth={phase === 1 ? '1.5' : '1.2'}
          />
          <text x={historyX + 14} y="90" fill="var(--sd-ink)" fontSize="13" fontWeight="600">
            {phase === 0 ? p.historyRawLabel : p.historyCompactLabel}
          </text>

          {/* Visual turn blocks inside history */}
          {(phase === 0
            ? [
                { offset: 14, w: 40, accent: false },
                { offset: 60, w: 40, accent: false },
                { offset: 106, w: 40, accent: false },
                { offset: 152, w: 40, accent: false },
                { offset: 198, w: 40, accent: false },
                { offset: 244, w: 40, accent: false },
              ]
            : [
                { offset: 14, w: 66, accent: true },
                { offset: 86, w: 28, accent: false },
                { offset: 120, w: 28, accent: false },
              ]
          ).map((bar, slot) => (
            <rect
              key={slot}
              x={historyX + bar.offset}
              y="108"
              width={bar.w}
              height="18"
              rx="4"
              fill={bar.accent ? 'var(--sd-accent-mid)' : 'var(--sd-surface-elevated)'}
              stroke="var(--sd-border)"
              strokeWidth="1"
            />
          ))}
          <text
            x={historyX + 14}
            y="151"
            fill="var(--sd-ink-muted)"
            fontSize="10.5"
            className="sorbet-diagram__mono"
          >
            {phase === 0 ? 'T1 · T2 · … · T12' : 'Folded · T13 · T14'}
          </text>
        </g>

        {/* Segment 3: Named State Tail (Δ only) — slides smoothly to tail, updates live */}
        <g>
          <rect
            className="sd-token-bar"
            x={deltaX}
            y="62"
            width={deltaW}
            height="108"
            rx="8"
            fill="var(--sd-accent-soft)"
            stroke="var(--sd-accent-border)"
            strokeWidth={phase === 2 ? '1.6' : '1.25'}
          />
          <text x={deltaX + 14} y="90" fill="var(--sd-accent)" fontSize="13" fontWeight="640">
            {p.deltaLabel}
          </text>
          <rect
            className="sd-token-bar"
            x={deltaX + 12}
            y="106"
            width={deltaW - 24}
            height="28"
            rx="6"
            fill="var(--sd-surface)"
            stroke="var(--sd-accent-border)"
            strokeOpacity="0.65"
            strokeWidth="1"
          />
          <text
            x={deltaX + deltaW / 2}
            y="124"
            textAnchor="middle"
            fill="var(--sd-ink)"
            fontSize="10.8"
            className="sorbet-diagram__mono"
          >
            {p.deltaStates[phase]}
          </text>
          <text
            x={deltaX + 14}
            y="153"
            fill="var(--sd-ink-muted)"
            fontSize="10.5"
            className="sorbet-diagram__mono"
          >
            tail-only · Δ
          </text>
        </g>

        {/* Free headroom indicator when history compacted */}
        {phase !== 0 ? (
          <g>
            <rect
              x={deltaX + deltaW + 10}
              y="62"
              width={784 - (deltaX + deltaW + 10)}
              height="108"
              rx="8"
              fill="none"
              stroke="var(--sd-border)"
              strokeDasharray="4 4"
              strokeWidth="1"
            />
            <text
              x={deltaX + deltaW + 10 + (784 - (deltaX + deltaW + 10)) / 2}
              y="120"
              textAnchor="middle"
              fill="var(--sd-ink-muted)"
              fontSize="11"
              className="sorbet-diagram__mono"
            >
              free budget
            </text>
          </g>
        ) : null}

        {/* Orthogonal feed lines from Journal & Named State sources below */}
        <CalmSignalWire d={wireJournal} color="var(--sd-ink-secondary)" />
        <path
          d={wireJournal}
          fill="none"
          stroke="transparent"
          markerEnd={`url(#${uid}-arr-muted)`}
        />

        <CalmSignalWire
          d={wireState}
          color="var(--sd-accent)"
          speed="fast"
          delayClass="sd-delay-1"
        />
        <path
          d={wireState}
          fill="none"
          stroke="transparent"
          markerEnd={`url(#${uid}-arr-accent)`}
        />

        {/* Bottom Source 1: Append-only Journal */}
        <g>
          <rect
            x="36"
            y="250"
            width="348"
            height="62"
            rx="10"
            fill="var(--sd-surface)"
            stroke="var(--sd-border-strong)"
            strokeWidth="1.2"
          />
          <text
            x="56"
            y="277"
            fill="var(--sd-ink)"
            fontSize="13"
            fontWeight="620"
            className="sorbet-diagram__mono"
          >
            {p.journalTitle}
          </text>
          <text x="56" y="298" fill="var(--sd-ink-secondary)" fontSize="11.5">
            {p.journalSub}
          </text>
        </g>

        {/* Bottom Source 2: Named State */}
        <g>
          <rect
            x="436"
            y="250"
            width="348"
            height="62"
            rx="10"
            fill="var(--sd-surface)"
            stroke="var(--sd-accent-border)"
            strokeWidth="1.2"
          />
          <text x="456" y="277" fill="var(--sd-accent)" fontSize="13" fontWeight="620">
            {p.stateTitle}
          </text>
          <text x="456" y="298" fill="var(--sd-ink-secondary)" fontSize="11.5">
            {p.stateSub}
          </text>
        </g>

        {/* Live explanatory one-liner for current phase */}
        <text x="410" y="339" textAnchor="middle" fill="var(--sd-ink-secondary)" fontSize="12">
          {p.phaseNotes[phase]}
        </text>
      </svg>
    </DiagramCanvas>
  );
}

/**
 * 3. Excalidraw Whiteboard Sheet — 4 Drawn Graph Topologies
 * Actual illustrated graph topologies on a quiet 2×2 whiteboard sheet (not text-filled cards!).
 */
export function SorbetTopologyDiagram({ locale = 'zh' }: { locale?: SiteLocale }) {
  const [paused, setPaused] = useState(false);
  const uid = useId().replace(/:/gu, '');
  const t = getSorbetDiagramsCopy(locale).topology;

  return (
    <DiagramCanvas
      variant="excalidraw"
      caption={t.caption}
      locale={locale}
      paused={paused}
      onTogglePause={() => setPaused((v) => !v)}
    >
      <svg
        className="sorbet-diagram__svg"
        viewBox="0 0 820 424"
        role="img"
        aria-label={t.ariaLabel}
      >
        <WhiteboardDefs uid={uid} />

        {/* Subtle hand-drawn cross dividers on the whiteboard sheet */}
        <line
          x1="410"
          y1="20"
          x2="410"
          y2="348"
          stroke="var(--sd-border)"
          strokeWidth="1.1"
          strokeDasharray="4 5"
        />
        <line
          x1="28"
          y1="184"
          x2="792"
          y2="184"
          stroke="var(--sd-border)"
          strokeWidth="1.1"
          strokeDasharray="4 5"
        />

        {/* Quadrant 1: Local Single Session */}
        <g>
          <text x="38" y="38" fill="var(--sd-ink)" fontSize="13.5" fontWeight="640">
            {t.items[0].title}
          </text>
          <text x="38" y="57" fill="var(--sd-ink-muted)" fontSize="11.5">
            {t.items[0].sub}
          </text>

          <SketchCard x={56} y={84} w={104} h={58} r={9} seed={311} wash="neutral" uid={uid}>
            <text
              x="108"
              y="118"
              textAnchor="middle"
              fill="var(--sd-ink)"
              fontSize="12.5"
              fontWeight="600"
            >
              {t.items[0].nodeA}
            </text>
          </SketchCard>

          <CalmSignalWire
            d="M 164 106 L 234 106"
            baseColor="var(--sd-pencil-soft)"
            color="var(--sd-accent)"
          />
          <CalmSignalWire
            d="M 234 122 L 164 122"
            baseColor="var(--sd-pencil-soft)"
            color="var(--sd-pencil)"
            delayClass="sd-delay-2"
          />
          <path
            d={roughArrowTip(235, 106, 200, 106, 6, 312)}
            fill="none"
            stroke="var(--sd-pencil)"
            strokeWidth="1.3"
          />
          <path
            d={roughArrowTip(163, 122, 200, 122, 6, 313)}
            fill="none"
            stroke="var(--sd-pencil)"
            strokeWidth="1.3"
          />

          <SketchNodeCircle cx={274} cy={113} r={34} seed={317} wash="blue" accentStroke uid={uid}>
            <text
              x="274"
              y="117"
              textAnchor="middle"
              fill="var(--sd-ink)"
              fontSize="12.5"
              fontWeight="640"
            >
              {t.items[0].nodeB}
            </text>
          </SketchNodeCircle>

          {/* Little durable Journal disk beside Unit */}
          <path
            d="M 310 113 L 330 113"
            stroke="var(--sd-pencil-soft)"
            strokeDasharray="3 3"
            strokeWidth="1.2"
          />
          <ellipse
            cx="352"
            cy="99"
            rx="20"
            ry="6.5"
            fill="var(--sd-surface)"
            stroke="var(--sd-pencil)"
            strokeWidth="1.25"
          />
          <path
            d="M 332 99 L 332 125 A 20 6.5 0 0 0 372 125 L 372 99"
            fill="var(--sd-surface)"
            stroke="var(--sd-pencil)"
            strokeWidth="1.25"
          />
          <text
            x="352"
            y="118"
            textAnchor="middle"
            fill="var(--sd-ink-muted)"
            fontSize="9.5"
            className="sorbet-diagram__mono"
          >
            log
          </text>
        </g>

        {/* Quadrant 2: Sub-agent Tree & Team Channel */}
        <g>
          <text x="440" y="38" fill="var(--sd-ink)" fontSize="13.5" fontWeight="640">
            {t.items[1].title}
          </text>
          <text
            x="440"
            y="57"
            fill="var(--sd-ink-muted)"
            fontSize="11.5"
            className="sorbet-diagram__mono"
          >
            {t.items[1].sub}
          </text>

          {/* Fan-out wires from Parent to 3 Sub-agents */}
          <CalmSignalWire
            d="M 596 92 Q 540 100 500 120"
            baseColor="var(--sd-pencil-soft)"
            color="var(--sd-accent)"
          />
          <CalmSignalWire
            d="M 610 96 L 610 118"
            baseColor="var(--sd-pencil-soft)"
            color="var(--sd-accent)"
            delayClass="sd-delay-1"
          />
          <CalmSignalWire
            d="M 624 92 Q 680 100 720 120"
            baseColor="var(--sd-pencil-soft)"
            color="var(--sd-accent)"
            delayClass="sd-delay-2"
          />

          <SketchCard
            x={560}
            y={66}
            w={100}
            h={32}
            r={16}
            seed={331}
            wash="blue"
            accentStroke
            uid={uid}
          >
            <text
              x="610"
              y="86"
              textAnchor="middle"
              fill="var(--sd-ink)"
              fontSize="12"
              fontWeight="640"
            >
              {t.items[1].root}
            </text>
          </SketchCard>

          {[
            { cx: 494, label: 'Sub A', seed: 337 },
            { cx: 610, label: 'Sub B', seed: 347 },
            { cx: 726, label: 'Sub C', seed: 353 },
          ].map((sub) => (
            <SketchCard
              key={sub.label}
              x={sub.cx - 38}
              y={118}
              w={76}
              h={30}
              r={8}
              seed={sub.seed}
              wash="neutral"
              uid={uid}
            >
              <text
                x={sub.cx}
                y="137"
                textAnchor="middle"
                fill="var(--sd-ink-secondary)"
                fontSize="11"
                fontWeight="550"
              >
                {sub.label}
              </text>
            </SketchCard>
          ))}

          {/* Shared Team Channel horizontal bus */}
          <CalmSignalWire
            d="M 480 164 L 740 164"
            baseColor="var(--sd-accent-mid)"
            color="var(--sd-accent)"
            dashed
            speed="slow"
          />
          <rect x="556" y="154" width="108" height="19" rx="9.5" fill="var(--sd-canvas-paper)" />
          <text
            x="610"
            y="167"
            textAnchor="middle"
            fill="var(--sd-accent)"
            fontSize="10.5"
            className="sorbet-diagram__mono"
          >
            {t.items[1].channel}
          </text>
        </g>

        {/* Quadrant 3: Cross-Machine Pipeline */}
        <g>
          <text x="38" y="214" fill="var(--sd-ink)" fontSize="13.5" fontWeight="640">
            {t.items[2].title}
          </text>
          <text x="38" y="233" fill="var(--sd-ink-muted)" fontSize="11.5">
            {t.items[2].sub}
          </text>

          <SketchCard
            x={44}
            y={258}
            w={116}
            h={62}
            r={10}
            seed={367}
            wash="blue"
            accentStroke
            uid={uid}
          >
            <text
              x="102"
              y="293"
              textAnchor="middle"
              fill="var(--sd-ink)"
              fontSize="12.5"
              fontWeight="620"
            >
              {t.items[2].left}
            </text>
          </SketchCard>

          {/* Machine boundary dashed vertical line */}
          <line
            x1="205"
            y1="250"
            x2="205"
            y2="332"
            stroke="var(--sd-pencil-soft)"
            strokeWidth="1.2"
            strokeDasharray="3 4"
          />

          <CalmSignalWire
            d="M 164 282 L 246 282"
            baseColor="var(--sd-pencil-soft)"
            color="var(--sd-accent)"
            speed="fast"
          />
          <CalmSignalWire
            d="M 246 298 L 164 298"
            baseColor="var(--sd-pencil-soft)"
            color="var(--sd-pencil)"
            speed="slow"
            delayClass="sd-delay-1"
          />
          <path
            d={roughArrowTip(247, 282, 210, 282, 6, 370)}
            fill="none"
            stroke="var(--sd-accent)"
            strokeWidth="1.35"
          />
          <path
            d={roughArrowTip(163, 298, 210, 298, 6, 371)}
            fill="none"
            stroke="var(--sd-pencil)"
            strokeWidth="1.3"
          />
          <text x="205" y="272" textAnchor="middle" fill="var(--sd-ink-muted)" fontSize="10">
            {t.items[2].link}
          </text>

          <SketchCard x={252} y={258} w={128} h={62} r={10} seed={373} wash="warm" uid={uid}>
            <text
              x="316"
              y="293"
              textAnchor="middle"
              fill="var(--sd-ink)"
              fontSize="12.5"
              fontWeight="620"
            >
              {t.items[2].right}
            </text>
          </SketchCard>
        </g>

        {/* Quadrant 4: Multi-Device Lody Handoff */}
        <g>
          <text x="440" y="214" fill="var(--sd-ink)" fontSize="13.5" fontWeight="640">
            {t.items[3].title}
          </text>
          <text x="440" y="233" fill="var(--sd-ink-muted)" fontSize="11.5">
            {t.items[3].sub}
          </text>

          {/* 4 devices syncing into shared Live Unit center */}
          {[
            {
              x: 486,
              y: 266,
              path: 'M 520 268 L 574 286',
              label: t.items[3].devices[0],
              delay: '',
            },
            {
              x: 734,
              y: 266,
              path: 'M 700 268 L 646 286',
              label: t.items[3].devices[1],
              delay: 'sd-delay-1',
            },
            {
              x: 486,
              y: 318,
              path: 'M 520 314 L 574 296',
              label: t.items[3].devices[2],
              delay: 'sd-delay-2',
            },
            {
              x: 734,
              y: 318,
              path: 'M 700 314 L 646 296',
              label: t.items[3].devices[3],
              delay: 'sd-delay-3',
            },
          ].map((dev, i) => (
            <g key={dev.label}>
              <CalmSignalWire
                d={dev.path}
                baseColor="var(--sd-pencil-soft)"
                color="var(--sd-accent)"
                delayClass={dev.delay}
              />
              <SketchCard
                x={dev.x - 36}
                y={dev.y - 14}
                w={72}
                h={28}
                r={14}
                seed={383 + i * 7}
                wash="neutral"
                uid={uid}
              >
                <text
                  x={dev.x}
                  y={dev.y + 4}
                  textAnchor="middle"
                  fill="var(--sd-ink-secondary)"
                  fontSize="11.2"
                  fontWeight="550"
                >
                  {dev.label}
                </text>
              </SketchCard>
            </g>
          ))}

          <SketchNodeCircle cx={610} cy={291} r={34} seed={409} wash="mint" accentStroke uid={uid}>
            <text
              x="610"
              y="295"
              textAnchor="middle"
              fill="var(--sd-ink)"
              fontSize="11.5"
              fontWeight="650"
            >
              {t.items[3].center}
            </text>
          </SketchNodeCircle>
        </g>

        {/* Bottom shared foundation strip */}
        <line x1="28" y1="364" x2="792" y2="364" stroke="var(--sd-border-strong)" strokeWidth="1" />
        <text
          x="410"
          y="395"
          textAnchor="middle"
          fill="var(--sd-ink-secondary)"
          fontSize="12.5"
          fontWeight="540"
        >
          {t.fabricLabel}
        </text>
      </svg>
    </DiagramCanvas>
  );
}

/**
 * 4. diagrams.net Architectural Schematic — Unified Extension Boundary & Protected Core Loop
 * Features a true orbital Core Main Loop shielded by a clean boundary membrane.
 */
export function SorbetPluginBoundaryDiagram({ locale = 'zh' }: { locale?: SiteLocale }) {
  const [paused, setPaused] = useState(false);
  const uid = useId().replace(/:/gu, '');
  const p = getSorbetDiagramsCopy(locale).pluginBoundary;

  const sources = [
    { x: 34, cx: 128, delay: '' },
    { x: 242, cx: 336, delay: 'sd-delay-1' },
    { x: 450, cx: 544, delay: 'sd-delay-2' },
  ];

  return (
    <DiagramCanvas
      variant="drawio"
      caption={p.caption}
      locale={locale}
      paused={paused}
      onTogglePause={() => setPaused((v) => !v)}
    >
      <svg
        className="sorbet-diagram__svg"
        viewBox="0 0 820 388"
        role="img"
        aria-label={p.ariaLabel}
      >
        <SchematicArrowDefs uid={uid} />

        {/* Top 3 Extension Sources (clean monochrome elevation) */}
        {sources.map((s, i) => {
          const item = p.sources[i]!;
          const wire = `M ${s.cx} 102 L ${s.cx} 152`;
          const isPi = i === 2;
          return (
            <g key={item.title}>
              <rect
                x={s.x}
                y="28"
                width="188"
                height="74"
                rx="10"
                fill="var(--sd-surface)"
                stroke={isPi ? 'var(--sd-accent-border)' : 'var(--sd-border-strong)'}
                strokeWidth="1.25"
              />
              <text
                x={s.cx}
                y="60"
                textAnchor="middle"
                fill="var(--sd-ink)"
                fontSize="13.5"
                fontWeight="630"
              >
                {item.title}
              </text>
              <text
                x={s.cx}
                y="82"
                textAnchor="middle"
                fill={isPi ? 'var(--sd-accent)' : 'var(--sd-ink-secondary)'}
                fontSize="11"
                className={isPi ? 'sorbet-diagram__mono' : undefined}
              >
                {item.sub}
              </text>

              <CalmSignalWire
                d={wire}
                color={isPi ? 'var(--sd-accent)' : 'var(--sd-ink-secondary)'}
                delayClass={s.delay}
              />
              <path
                d={wire}
                fill="none"
                stroke="transparent"
                markerEnd={`url(#${uid}-arr-${isPi ? 'accent' : 'muted'})`}
              />
            </g>
          );
        })}

        {/* Middle Unified Boundary Membrane */}
        <g>
          <rect
            x="34"
            y="154"
            width="604"
            height="82"
            rx="11"
            fill="var(--sd-surface-2)"
            stroke="var(--sd-accent-border)"
            strokeWidth="1.25"
            strokeDasharray="5 4"
          />
          <text
            x="50"
            y="176"
            fill="var(--sd-accent)"
            fontSize="10"
            fontWeight="650"
            letterSpacing="0.08em"
            className="sorbet-diagram__mono"
          >
            {p.boundaryTitle}
          </text>

          {p.gates.map((gate, idx) => {
            const gx = 48 + idx * 146;
            return (
              <g key={gate}>
                <rect
                  x={gx}
                  y="188"
                  width="136"
                  height="34"
                  rx="7"
                  fill="var(--sd-surface)"
                  stroke="var(--sd-border-strong)"
                  strokeWidth="1"
                />
                <text
                  x={gx + 68}
                  y="209"
                  textAnchor="middle"
                  fill="var(--sd-ink)"
                  fontSize="11.5"
                  fontWeight="520"
                >
                  {gate}
                </text>
              </g>
            );
          })}
        </g>

        {/* Clean funnel wires into Protected Core Loop */}
        {[186, 336, 486].map((xPos, i) => {
          const wire = `M ${xPos} 236 L ${xPos} 274`;
          return (
            <g key={xPos}>
              <CalmSignalWire
                d={wire}
                color="var(--sd-accent)"
                speed="fast"
                delayClass={`sd-delay-${i + 1}`}
              />
              <path
                d={wire}
                fill="none"
                stroke="transparent"
                markerEnd={`url(#${uid}-arr-accent)`}
              />
            </g>
          );
        })}

        {/* Bottom Protected Core Main Loop — rendered as a live orbital execution track */}
        <g>
          <rect
            x="74"
            y="276"
            width="524"
            height="86"
            rx="43"
            fill="var(--sd-surface)"
            stroke="var(--sd-border-strong)"
            strokeWidth="1.4"
          />
          {/* Live orbital loop pulse gliding around the rounded Core Main Loop perimeter */}
          <rect
            x="74"
            y="276"
            width="524"
            height="86"
            rx="43"
            pathLength={100}
            stroke="var(--sd-accent)"
            strokeWidth="2"
            className="sd-orbit"
          />

          <text
            x="336"
            y="306"
            textAnchor="middle"
            fill="var(--sd-ink)"
            fontSize="13.5"
            fontWeight="650"
            className="sorbet-diagram__mono"
          >
            {p.loopTitle}
          </text>

          {/* 4 inline loop stage chips */}
          {p.loopSteps.map((step, idx) => {
            const sx = 114 + idx * 114;
            return (
              <g key={step}>
                <rect
                  x={sx}
                  y="320"
                  width="96"
                  height="26"
                  rx="13"
                  fill="var(--sd-surface-2)"
                  stroke="var(--sd-border)"
                  strokeWidth="1"
                />
                <text
                  x={sx + 48}
                  y="337"
                  textAnchor="middle"
                  fill="var(--sd-ink-secondary)"
                  fontSize="11"
                  fontWeight="520"
                >
                  {step}
                </text>
                {idx < 3 ? (
                  <text
                    x={sx + 105}
                    y="337"
                    textAnchor="middle"
                    fill="var(--sd-ink-muted)"
                    fontSize="11"
                  >
                    →
                  </text>
                ) : null}
              </g>
            );
          })}
        </g>

        {/* Dedicated Right Lane: Direct Core-Loop Hijack Blocked */}
        <g>
          <path
            d="M 638 65 L 728 65 L 728 319 L 622 319"
            fill="none"
            stroke="var(--sd-block)"
            strokeOpacity="0.55"
            strokeWidth="1.35"
            className="sd-dash-drift"
          />
          {/* Perpendicular shield stop-bar */}
          <line
            x1="620"
            y1="301"
            x2="620"
            y2="337"
            stroke="var(--sd-block)"
            strokeWidth="2.6"
            strokeLinecap="round"
            className="sd-block-tick"
          />
          <rect
            x="668"
            y="170"
            width="124"
            height="54"
            rx="9"
            fill="var(--sd-surface)"
            stroke="var(--sd-block-border)"
            strokeWidth="1.2"
          />
          <text
            x="730"
            y="193"
            textAnchor="middle"
            fill="var(--sd-block)"
            fontSize="11.5"
            fontWeight="650"
          >
            ✕ {p.blockedLabel}
          </text>
          <text x="730" y="212" textAnchor="middle" fill="var(--sd-ink-muted)" fontSize="10.5">
            {p.blockedSub}
          </text>
        </g>
      </svg>
    </DiagramCanvas>
  );
}

/**
 * 5. diagrams.net Architectural Stack — One Kernel, Three Ready-to-Use Modes
 * Quiet monochrome surfaces, hairline dividers, crisp monospace commands, single accent bus.
 */
export function SorbetThreeModesDiagram({ locale = 'zh' }: { locale?: SiteLocale }) {
  const [paused, setPaused] = useState(false);
  const uid = useId().replace(/:/gu, '');
  const m = getSorbetDiagramsCopy(locale).threeModes;

  const cards = [
    { x: 26, cx: 148, delay: '' },
    { x: 288, cx: 410, delay: 'sd-delay-1' },
    { x: 550, cx: 672, delay: 'sd-delay-2' },
  ];

  return (
    <DiagramCanvas
      variant="drawio"
      caption={m.caption}
      locale={locale}
      paused={paused}
      onTogglePause={() => setPaused((v) => !v)}
    >
      <svg
        className="sorbet-diagram__svg"
        viewBox="0 0 820 342"
        role="img"
        aria-label={m.ariaLabel}
      >
        <SchematicArrowDefs uid={uid} />

        {/* Three clean top mode cards */}
        {cards.map((c, idx) => {
          const item = m.modes[idx]!;
          const bus = `M 410 250 L 410 218 L ${c.cx} 218 L ${c.cx} 182`;
          return (
            <g key={item.index}>
              <CalmSignalWire d={bus} color="var(--sd-accent)" delayClass={c.delay} />
              <path
                d={bus}
                fill="none"
                stroke="transparent"
                markerEnd={`url(#${uid}-arr-accent)`}
              />

              <rect
                x={c.x}
                y="26"
                width="244"
                height="152"
                rx="11"
                fill="var(--sd-surface)"
                stroke="var(--sd-border-strong)"
                strokeWidth="1.2"
              />
              {/* Subtle top hairline accent only on first card or clean uniform index */}
              <text
                x={c.x + 16}
                y="51"
                fill="var(--sd-accent)"
                fontSize="11"
                fontWeight="650"
                className="sorbet-diagram__mono"
              >
                {item.index}
              </text>
              <text x={c.x + 42} y="51" fill="var(--sd-ink)" fontSize="14.5" fontWeight="650">
                {item.title}
              </text>

              {/* Monospace spec bar */}
              <rect
                x={c.x + 14}
                y="68"
                width="216"
                height="32"
                rx="7"
                fill="var(--sd-surface-2)"
                stroke="var(--sd-border)"
                strokeWidth="1"
              />
              <text
                x={c.cx}
                y="88"
                textAnchor="middle"
                fill="var(--sd-ink)"
                fontSize={idx === 0 ? '9.8' : '11'}
                fontWeight="550"
                className="sorbet-diagram__mono"
              >
                {item.spec}
              </text>

              <text x={c.x + 15} y="126" fill="var(--sd-ink)" fontSize="11.2" fontWeight="500">
                {item.lines[0]}
              </text>
              <text x={c.x + 15} y="146" fill="var(--sd-ink-secondary)" fontSize="10.5">
                {item.lines[1]}
              </text>
            </g>
          );
        })}

        {/* Quiet junction node */}
        <circle cx="410" cy="218" r="3.5" fill="var(--sd-accent)" />

        {/* Bottom Shared Sorbet Harness Base */}
        <g>
          <rect
            x="26"
            y="250"
            width="768"
            height="68"
            rx="12"
            fill="var(--sd-surface)"
            stroke="var(--sd-accent-border)"
            strokeWidth="1.4"
          />
          <rect x="26" y="250" width="768" height="68" rx="12" fill="var(--sd-accent-soft)" />
          <text x="50" y="280" fill="var(--sd-ink)" fontSize="15" fontWeight="660">
            {m.kernelTitle}
          </text>
          <text
            x="50"
            y="302"
            fill="var(--sd-ink-secondary)"
            fontSize="11.5"
            className="sorbet-diagram__mono"
          >
            {m.kernelSub}
          </text>
        </g>
      </svg>
    </DiagramCanvas>
  );
}
