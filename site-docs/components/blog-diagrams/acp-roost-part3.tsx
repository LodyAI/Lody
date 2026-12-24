'use client';

import { getDiagramCopy } from './acp-roost-copy';
import {
  cubicBezier,
  easeInOut,
  easeOut,
  envelope,
  FigureCanvas,
  phase,
  pulse,
  useTimelineLoop,
  type DiagramLocale,
} from './acp-roost-shell';

/* ============================================================================
 * 4b. Document CRDT whole-snapshot sync & hydration into mobile memory
 *     just to render the final tail page on screen
 * ============================================================================ */
const SNAPSHOT_SLICES = [
  { label: '#1', accent: false, arriveStart: 0.16, arriveEnd: 0.25 },
  { label: '#2,000', accent: false, arriveStart: 0.24, arriveEnd: 0.33 },
  { label: '#4,000', accent: false, arriveStart: 0.32, arriveEnd: 0.41 },
  { label: '#6,000', accent: false, arriveStart: 0.4, arriveEnd: 0.49 },
  { label: '#8,000', accent: false, arriveStart: 0.48, arriveEnd: 0.57 },
  { label: '#10,000', accent: true, arriveStart: 0.56, arriveEnd: 0.65 },
] as const;

const STREAM_CHUNKS = [
  { label: '#1–3k', start: 0.06, end: 0.28, isTail: false },
  { label: '#4–7k', start: 0.25, end: 0.47, isTail: false },
  { label: '#8–10k', start: 0.44, end: 0.66, isTail: true },
] as const;

export function CrdtFullHydrationDiagram({ locale = 'zh' }: { locale?: DiagramLocale }) {
  const copy = getDiagramCopy(locale).d4b;
  const { ref, t } = useTimelineLoop(7600, 0.78);

  const cycleFade = 1 - easeInOut(phase(t, 0.88, 0.98));

  const memFullMix = easeInOut(phase(t, 0.58, 0.7)) * cycleFade;
  const screenReady = easeOut(phase(t, 0.68, 0.78)) * cycleFade;
  const loadingActive =
    easeOut(phase(t, 0.08, 0.16)) * (1 - easeInOut(phase(t, 0.64, 0.72))) * cycleFade;
  const spinnerAngle = t * 1080;
  const phoneArriveGlow = pulse(t, 0.64, 0.82) * cycleFade;

  return (
    <FigureCanvas ariaLabel={copy.aria} figRef={ref}>
      <svg className="ed-svg" viewBox="0 0 680 202">
        {/* Horizontal transfer wire strictly between Document CRDT (228) and Phone (428) */}
        <line
          stroke="var(--ed-line-strong)"
          strokeWidth={1.2}
          x1={228}
          x2={428}
          y1={101}
          y2={101}
        />

        {/* Travelling snapshot chunks strictly inside open wire gap (235..421), never crossing box borders */}
        {STREAM_CHUNKS.map((chunk) => {
          const rawU = phase(t, chunk.start, chunk.end);
          const env = envelope(rawU, 0.24, 0.24) * cycleFade;
          if (env <= 0.005) return null;
          const cx = 264 + easeInOut(rawU) * 128;
          return (
            <g key={chunk.label} opacity={env} transform={`translate(${cx}, 101)`}>
              <rect
                fill="hsl(var(--landing-bg))"
                height={24}
                rx={12}
                stroke={chunk.isTail ? 'var(--ed-accent-line)' : 'var(--ed-line-strong)'}
                strokeWidth={1.2}
                width={58}
                x={-29}
                y={-12}
              />
              <text
                className="ed-mono"
                fill={chunk.isTail ? 'var(--ed-accent)' : 'var(--ed-muted)'}
                fontSize={9.5}
                fontWeight={chunk.isTail ? 580 : 500}
                textAnchor="middle"
                y={3.5}
              >
                {chunk.label}
              </text>
            </g>
          );
        })}

        {/* ================= LEFT: MONOLITHIC DOCUMENT CRDT SNAPSHOT ================= */}
        <g>
          <rect
            fill="var(--ed-fill)"
            height={162}
            rx={10}
            stroke="var(--ed-line-strong)"
            strokeWidth={1.2}
            width={204}
            x={24}
            y={20}
          />
          <line stroke="var(--ed-line)" strokeWidth={1} x1={24} x2={228} y1={48} y2={48} />
          <text fill="var(--ed-ink)" fontSize={12} fontWeight={560} x={36} y={38}>
            {copy.docTitle}
          </text>
          <text
            className="ed-mono"
            fill="var(--ed-muted)"
            fontSize={10.5}
            textAnchor="end"
            x={216}
            y={38}
          >
            48 MB
          </text>

          {/* Clean spine to the left of every slice bar — never intersects text */}
          <line
            stroke="var(--ed-line-strong)"
            strokeDasharray="2 3"
            strokeWidth={1}
            x1={35}
            x2={35}
            y1={65}
            y2={160}
          />

          {SNAPSHOT_SLICES.map((s, i) => {
            const ry = 58 + i * 19;
            const scanGlow = pulse(t, 0.06 + i * 0.075, 0.18 + i * 0.075) * cycleFade;
            return (
              <g key={s.label}>
                <circle
                  cx={35}
                  cy={ry + 7}
                  fill={s.accent ? 'var(--ed-accent)' : 'var(--ed-line-strong)'}
                  r={1.7}
                />
                <rect
                  fill={s.accent ? 'var(--ed-accent-soft)' : 'var(--ed-fill-mid)'}
                  height={14}
                  rx={4}
                  stroke={s.accent ? 'var(--ed-accent)' : 'var(--ed-line)'}
                  strokeWidth={s.accent ? 1.2 : 1}
                  width={174}
                  x={43}
                  y={ry}
                />
                {scanGlow > 0.005 ? (
                  <rect
                    fill="none"
                    height={14}
                    opacity={scanGlow * 0.9}
                    rx={4}
                    stroke={s.accent ? 'var(--ed-accent)' : 'var(--ed-line-strong)'}
                    strokeWidth={1.25}
                    width={174}
                    x={43}
                    y={ry}
                  />
                ) : null}
                <text
                  className="ed-mono"
                  fill={s.accent ? 'var(--ed-accent)' : 'var(--ed-muted)'}
                  fontSize={9.5}
                  fontWeight={s.accent ? 600 : 480}
                  x={51}
                  y={ry + 10}
                >
                  {s.label}
                </text>
                <rect
                  fill={s.accent ? 'var(--ed-accent-line)' : 'var(--ed-line-strong)'}
                  height={4}
                  opacity={s.accent ? 0.9 : 0.45}
                  rx={2}
                  width={s.accent ? 68 : 56 + (i % 3) * 14}
                  x={108}
                  y={ry + 5}
                />
              </g>
            );
          })}
        </g>

        {/* ================= RIGHT: PHONE (MEMORY PACKED FULL JUST TO RENDER TAIL) ================= */}
        <g>
          <rect
            fill="var(--ed-fill)"
            height={162}
            rx={10}
            stroke="var(--ed-line-strong)"
            strokeWidth={1.2}
            width={228}
            x={428}
            y={20}
          />
          <rect
            fill="var(--ed-accent-soft)"
            height={162}
            opacity={phoneArriveGlow * 0.45}
            rx={10}
            stroke="var(--ed-accent-line)"
            strokeWidth={1.3}
            width={228}
            x={428}
            y={20}
          />
          <line stroke="var(--ed-line)" strokeWidth={1} x1={428} x2={656} y1={48} y2={48} />
          <text fill="var(--ed-ink)" fontSize={12} fontWeight={560} x={440} y={38}>
            {copy.phone}
          </text>

          {/* Sub-column 1: Memory tank filling with all 6 slices */}
          <text fill="var(--ed-muted)" fontSize={10.5} x={440} y={66}>
            {copy.memory}
          </text>
          <text
            className="ed-mono"
            fill="var(--ed-warn)"
            fontSize={9.5}
            fontWeight={560}
            opacity={memFullMix}
            textAnchor="end"
            x={532}
            y={66}
          >
            100%
          </text>

          <rect
            fill="var(--ed-fill)"
            height={98}
            rx={6}
            stroke="var(--ed-line)"
            strokeWidth={1.1}
            width={92}
            x={440}
            y={73}
          />
          <rect
            fill="var(--ed-warn-soft)"
            height={98}
            opacity={memFullMix * 0.7}
            rx={6}
            stroke="var(--ed-warn-line)"
            strokeWidth={1.2}
            width={92}
            x={440}
            y={73}
          />

          {SNAPSHOT_SLICES.map((s, i) => {
            const fillU = easeOut(phase(t, s.arriveStart, s.arriveEnd)) * cycleFade;
            if (fillU <= 0.005) return null;
            const sy = 79 + i * 14.5;
            return (
              <g key={`mem-${s.label}`} opacity={fillU}>
                <rect
                  fill={s.accent ? 'var(--ed-accent-soft)' : 'var(--ed-fill-mid)'}
                  height={11.5}
                  rx={3}
                  stroke={s.accent ? 'var(--ed-accent)' : 'var(--ed-line-strong)'}
                  strokeWidth={0.9}
                  width={80}
                  x={446}
                  y={sy}
                />
                {!s.accent && memFullMix > 0.005 ? (
                  <rect
                    fill="var(--ed-warn-soft)"
                    height={11.5}
                    opacity={memFullMix * 0.85}
                    rx={3}
                    stroke="var(--ed-warn-line)"
                    strokeWidth={0.9}
                    width={80}
                    x={446}
                    y={sy}
                  />
                ) : null}
                <text
                  className="ed-mono"
                  fill={s.accent ? 'var(--ed-accent)' : 'var(--ed-muted)'}
                  fontSize={8.5}
                  textAnchor="middle"
                  x={486}
                  y={sy + 8.5}
                >
                  {s.label}
                </text>
              </g>
            );
          })}

          {/* Sub-column 2: Phone viewport waiting until full hydration finishes */}
          <text fill="var(--ed-muted)" fontSize={10.5} x={544} y={66}>
            {copy.screen}
          </text>
          <rect
            fill="var(--ed-fill)"
            height={98}
            rx={6}
            stroke="var(--ed-line)"
            strokeWidth={1.1}
            width={100}
            x={544}
            y={73}
          />
          <rect
            fill="none"
            height={98}
            opacity={screenReady}
            rx={6}
            stroke="var(--ed-accent-line)"
            strokeWidth={1.25}
            width={100}
            x={544}
            y={73}
          />

          {/* Calm rotating hairline spinner while waiting for full snapshot hydration */}
          {loadingActive > 0.005 ? (
            <g opacity={loadingActive} transform="translate(594, 122)">
              <circle cx={0} cy={0} fill="none" r={11} stroke="var(--ed-line)" strokeWidth={1.5} />
              <path
                d="M 0 -11 A 11 11 0 0 1 11 0"
                fill="none"
                stroke="var(--ed-muted)"
                strokeLinecap="round"
                strokeWidth={1.7}
                transform={`rotate(${spinnerAngle})`}
              />
            </g>
          ) : null}

          {/* Final 2 visible messages appear at bottom of screen ONLY after full memory hydration */}
          {screenReady > 0.005 ? (
            <g opacity={screenReady} transform={`translate(0, ${(1 - screenReady) * 5})`}>
              <rect
                fill="var(--ed-fill-mid)"
                height={18}
                rx={4}
                stroke="var(--ed-line)"
                strokeWidth={1}
                width={84}
                x={552}
                y={120}
              />
              <rect
                fill="var(--ed-line-strong)"
                height={4}
                opacity={0.65}
                rx={2}
                width={50}
                x={559}
                y={127}
              />

              <rect
                fill="var(--ed-accent-soft)"
                height={20}
                rx={4}
                stroke="var(--ed-accent)"
                strokeWidth={1.15}
                width={84}
                x={552}
                y={144}
              />
              <text
                className="ed-mono"
                fill="var(--ed-accent)"
                fontSize={9}
                fontWeight={600}
                x={559}
                y={157}
              >
                #10,000
              </text>
            </g>
          ) : null}
        </g>
      </svg>
    </FigureCanvas>
  );
}

/* ============================================================================
 * 4c. Expected branching model (top, shared prefix with zero duplication)
 *     vs Linear Document CRDT (bottom, cloning entire prefix history on fork)
 * ============================================================================ */
export function LinearVsBranchTreeDiagram({ locale = 'zh' }: { locale?: DiagramLocale }) {
  const copy = getDiagramCopy(locale).d4c;
  const { ref, t } = useTimelineLoop(7000, 0.78);

  const cycleFade = 1 - easeInOut(phase(t, 0.88, 0.98));

  // Top lane: Expected branching model shares T1 & T2 in-place and branches T3' -> T4' off T2
  const branchCurveU = easeInOut(phase(t, 0.12, 0.36));
  const t3PrimeU = easeOut(phase(t, 0.32, 0.46)) * cycleFade;
  const edge4U = easeInOut(phase(t, 0.46, 0.6));
  const t4PrimeU = easeOut(phase(t, 0.56, 0.68)) * cycleFade;

  // Bottom lane: Forking a linear document requires cloning T1 & T2 into a second full copy
  const cloneReveal = easeOut(phase(t, 0.2, 0.4)) * cycleFade;
  const cloneSlide = (1 - easeOut(phase(t, 0.2, 0.4))) * -14;
  const dupWarnMix = easeInOut(phase(t, 0.36, 0.52)) * cycleFade;
  const botT3bU = easeOut(phase(t, 0.48, 0.62)) * cycleFade;

  const branchLen = 176;
  const edge4Len = 72;

  return (
    <FigureCanvas ariaLabel={copy.aria} figRef={ref}>
      <svg className="ed-svg" viewBox="0 0 680 276">
        {/* ================= TOP: EXPECTED BRANCHING MODEL (SHARES T1 -> T2, ZERO COPY) ================= */}
        <text fill="var(--ed-accent)" fontSize={12} fontWeight={580} x={24} y={18}>
          {copy.treeTitle}
        </text>

        {/* Mainline edges */}
        <line stroke="var(--ed-line-strong)" strokeWidth={1.3} x1={122} x2={194} y1={46} y2={46} />
        <line stroke="var(--ed-line-strong)" strokeWidth={1.3} x1={270} x2={342} y1={46} y2={46} />

        {/* Parallel branch curving cleanly out of shared T2 -> T3' -> T4' */}
        <g opacity={cycleFade}>
          <path
            d="M 232 62 C 232 102, 284 102, 342 102"
            fill="none"
            stroke="var(--ed-accent)"
            strokeDasharray={branchLen}
            strokeDashoffset={branchLen * (1 - branchCurveU)}
            strokeWidth={1.5}
          />
          <line
            stroke="var(--ed-accent)"
            strokeDasharray={edge4Len}
            strokeDashoffset={edge4Len * (1 - edge4U)}
            strokeWidth={1.5}
            x1={418}
            x2={490}
            y1={102}
            y2={102}
          />
        </g>

        {/* Shared prefix T1, T2 and healthy main branch T3 */}
        {[
          { id: 'T1', cx: 84 },
          { id: 'T2', cx: 232 },
          { id: 'T3', cx: 380 },
        ].map((n) => (
          <g key={`tree-${n.id}`} transform={`translate(${n.cx}, 46)`}>
            <rect
              fill="var(--ed-fill)"
              height={32}
              rx={16}
              stroke="var(--ed-line-strong)"
              strokeWidth={1.2}
              width={76}
              x={-38}
              y={-16}
            />
            {n.id === 'T2' && branchCurveU * cycleFade > 0.005 ? (
              <rect
                fill="none"
                height={32}
                opacity={branchCurveU * cycleFade * 0.85}
                rx={16}
                stroke="var(--ed-accent-line)"
                strokeWidth={1.35}
                width={76}
                x={-38}
                y={-16}
              />
            ) : null}
            <text
              className="ed-mono"
              fill="var(--ed-ink)"
              fontSize={12}
              fontWeight={560}
              textAnchor="middle"
              y={4}
            >
              {n.id}
            </text>
          </g>
        ))}

        {/* New parallel branch T3' and T4' */}
        <g opacity={t3PrimeU} transform={`translate(380, 102) scale(${0.92 + 0.08 * t3PrimeU})`}>
          <rect
            fill="var(--ed-accent-soft)"
            height={32}
            rx={16}
            stroke="var(--ed-accent)"
            strokeWidth={1.35}
            width={76}
            x={-38}
            y={-16}
          />
          <text
            className="ed-mono"
            fill="var(--ed-accent)"
            fontSize={12}
            fontWeight={600}
            textAnchor="middle"
            y={4}
          >
            T3&apos;
          </text>
        </g>

        <g opacity={t4PrimeU} transform={`translate(528, 102) scale(${0.92 + 0.08 * t4PrimeU})`}>
          <rect
            fill="var(--ed-accent-soft)"
            height={32}
            rx={16}
            stroke="var(--ed-accent)"
            strokeWidth={1.35}
            width={76}
            x={-38}
            y={-16}
          />
          <text
            className="ed-mono"
            fill="var(--ed-accent)"
            fontSize={12}
            fontWeight={600}
            textAnchor="middle"
            y={4}
          >
            T4&apos;
          </text>
        </g>

        {/* ================= QUIET DIVIDER ================= */}
        <line stroke="var(--ed-line)" strokeWidth={1} x1={24} x2={656} y1={134} y2={134} />

        {/* ================= BOTTOM: LINEAR DOCUMENT CRDT (FULL PREFIX CLONED ON FORK) ================= */}
        <text fill="var(--ed-muted)" fontSize={12} fontWeight={540} x={24} y={156}>
          {copy.linearTitle}
        </text>

        {/* Document copy 1: T1 — T2 — T3 */}
        <rect
          fill="var(--ed-fill)"
          height={44}
          rx={9}
          stroke="var(--ed-line)"
          strokeWidth={1.1}
          width={452}
          x={24}
          y={166}
        />
        <line
          stroke="var(--ed-line-strong)"
          strokeWidth={1.25}
          x1={122}
          x2={194}
          y1={188}
          y2={188}
        />
        <line
          stroke="var(--ed-line-strong)"
          strokeWidth={1.25}
          x1={270}
          x2={342}
          y1={188}
          y2={188}
        />

        {[
          { id: 'T1', cx: 84 },
          { id: 'T2', cx: 232 },
          { id: 'T3', cx: 380 },
        ].map((n) => (
          <g key={`doc1-${n.id}`} transform={`translate(${n.cx}, 188)`}>
            <rect
              fill="var(--ed-fill-mid)"
              height={28}
              rx={14}
              stroke="var(--ed-line-strong)"
              strokeWidth={1.1}
              width={76}
              x={-38}
              y={-14}
            />
            <text
              className="ed-mono"
              fill="var(--ed-ink)"
              fontSize={11.5}
              fontWeight={560}
              textAnchor="middle"
              y={4}
            >
              {n.id}
            </text>
          </g>
        ))}

        {/* Document copy 2: Cloned T1 — T2 (redundant prefix copy) + T3' */}
        {cloneReveal > 0.005 ? (
          <g opacity={cloneReveal} transform={`translate(0, ${cloneSlide})`}>
            <rect
              fill="var(--ed-fill)"
              height={44}
              rx={9}
              stroke="var(--ed-line)"
              strokeWidth={1.1}
              width={452}
              x={24}
              y={220}
            />
            <rect
              fill="var(--ed-warn-soft)"
              height={44}
              opacity={dupWarnMix * 0.55}
              rx={9}
              stroke="var(--ed-warn-line)"
              strokeDasharray="4 4"
              strokeWidth={1.15}
              width={260}
              x={24}
              y={220}
            />
            <line
              stroke="var(--ed-line-strong)"
              strokeWidth={1.2}
              x1={122}
              x2={194}
              y1={242}
              y2={242}
            />
            {dupWarnMix > 0.005 ? (
              <line
                opacity={dupWarnMix}
                stroke="var(--ed-warn-line)"
                strokeWidth={1.25}
                x1={122}
                x2={194}
                y1={242}
                y2={242}
              />
            ) : null}
            <line
              opacity={botT3bU}
              stroke="var(--ed-line-strong)"
              strokeWidth={1.25}
              x1={270}
              x2={342}
              y1={242}
              y2={242}
            />

            {[
              { id: 'T1', cx: 84 },
              { id: 'T2', cx: 232 },
            ].map((n) => (
              <g key={`doc2-${n.id}`} transform={`translate(${n.cx}, 242)`}>
                <rect
                  fill="var(--ed-fill-mid)"
                  height={28}
                  rx={14}
                  stroke="var(--ed-line-strong)"
                  strokeWidth={1.1}
                  width={76}
                  x={-38}
                  y={-14}
                />
                <rect
                  fill="var(--ed-warn-soft)"
                  height={28}
                  opacity={dupWarnMix * 0.9}
                  rx={14}
                  stroke="var(--ed-warn-line)"
                  strokeWidth={1.2}
                  width={76}
                  x={-38}
                  y={-14}
                />
                <text
                  className="ed-mono"
                  fill="var(--ed-ink)"
                  fontSize={11.5}
                  fontWeight={560}
                  opacity={1 - dupWarnMix * 0.85}
                  textAnchor="middle"
                  y={4}
                >
                  {n.id}
                </text>
                <text
                  className="ed-mono"
                  fill="var(--ed-warn)"
                  fontSize={11.5}
                  fontWeight={560}
                  opacity={dupWarnMix}
                  textAnchor="middle"
                  y={4}
                >
                  {n.id}
                </text>
              </g>
            ))}

            {botT3bU > 0.005 ? (
              <g opacity={botT3bU} transform="translate(380, 242)">
                <rect
                  fill="var(--ed-fill-mid)"
                  height={28}
                  rx={14}
                  stroke="var(--ed-line-strong)"
                  strokeWidth={1.15}
                  width={76}
                  x={-38}
                  y={-14}
                />
                <text
                  className="ed-mono"
                  fill="var(--ed-ink)"
                  fontSize={11.5}
                  fontWeight={560}
                  textAnchor="middle"
                  y={4}
                >
                  T3&apos;
                </text>
              </g>
            ) : null}

            {/* Clean duplicate indicator beside cloned document */}
            <text
              className="ed-mono"
              fill="var(--ed-warn)"
              fontSize={11}
              fontWeight={580}
              opacity={dupWarnMix}
              x={494}
              y={246}
            >
              {copy.duplicateTag}
            </text>
          </g>
        ) : null}
      </svg>
    </FigureCanvas>
  );
}

/* ============================================================================
 * 7a. Roost Storage Decoupled from Transport (Encrypt -> Cloud / LAN -> Verify)
 * ============================================================================ */
function KeyMiniGlyph({ x, y, color }: { x: number; y: number; color: string }) {
  return (
    <g
      fill="none"
      stroke={color}
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth={1.25}
      transform={`translate(${x}, ${y})`}
    >
      <circle cx={-3.5} cy={0} r={2.8} />
      <path d="M -0.7 0 L 6.2 0 M 3.6 0 L 3.6 2.5 M 5.8 0 L 5.8 2" />
    </g>
  );
}

function LockMiniGlyph({ x, y, color }: { x: number; y: number; color: string }) {
  return (
    <g
      fill="none"
      stroke={color}
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth={1.25}
      transform={`translate(${x}, ${y})`}
    >
      <path d="M -2.5 -1 V -3 A 2.5 2.5 0 0 1 2.5 -3 V -1" />
      <rect height={5.2} rx={1.1} width={7.2} x={-3.6} y={-1} />
    </g>
  );
}

export function RoostStorageTransportDiagram({ locale = 'zh' }: { locale?: DiagramLocale }) {
  const copy = getDiagramCopy(locale).d7a;
  const { ref, t } = useTimelineLoop(7800, 0.34);

  // Half 1 (t 0.04..0.46): Packet travels via top Cloud Relay lane
  const enc1Glow = pulse(t, 0.04, 0.16);
  const leg1A = phase(t, 0.12, 0.25);
  const leg1B = phase(t, 0.27, 0.4);
  const relayPulse = pulse(t, 0.21, 0.32);
  const arrive1Glow = pulse(t, 0.37, 0.49);

  // Half 2 (t 0.52..0.94): Packet travels via bottom LAN P2P lane
  const enc2Glow = pulse(t, 0.52, 0.64);
  const leg2A = phase(t, 0.6, 0.73);
  const leg2B = phase(t, 0.75, 0.88);
  const lanPulse = pulse(t, 0.69, 0.8);
  const arrive2Glow = pulse(t, 0.85, 0.97);

  const encGlow = Math.max(enc1Glow, enc2Glow);
  const arriveGlow = Math.max(arrive1Glow, arrive2Glow);
  const half2Mix = easeInOut(phase(t, 0.48, 0.53)) * (1 - easeInOut(phase(t, 0.96, 1)));
  const half1Mix = 1 - half2Mix;

  // Bezier coordinates trimmed cleanly inside open lane gaps so ciphertext pill never clips box walls
  const [p1Ax, p1Ay] = cubicBezier(
    0.22 + easeInOut(leg1A) * 0.56,
    [202, 95],
    [234, 95],
    [242, 54],
    [276, 54]
  );
  const [p1Bx, p1By] = cubicBezier(
    0.22 + easeInOut(leg1B) * 0.56,
    [404, 54],
    [438, 54],
    [446, 95],
    [478, 95]
  );
  const [p2Ax, p2Ay] = cubicBezier(
    0.22 + easeInOut(leg2A) * 0.56,
    [202, 95],
    [234, 95],
    [242, 136],
    [276, 136]
  );
  const [p2Bx, p2By] = cubicBezier(
    0.22 + easeInOut(leg2B) * 0.56,
    [404, 136],
    [438, 136],
    [446, 95],
    [478, 95]
  );

  const p1AEnv = envelope(leg1A, 0.34, 0.34);
  const p1BEnv = envelope(leg1B, 0.34, 0.34);
  const p2AEnv = envelope(leg2A, 0.34, 0.34);
  const p2BEnv = envelope(leg2B, 0.34, 0.34);

  const topLaneActive = Math.max(p1AEnv, p1BEnv, relayPulse);
  const bottomLaneActive = Math.max(p2AEnv, p2BEnv, lanPulse);

  return (
    <FigureCanvas ariaLabel={copy.aria} figRef={ref}>
      <svg className="ed-svg" viewBox="0 0 680 190">
        {/* ================= INTERCHANGEABLE TRANSPORT LANES ================= */}
        {/* Top route: Cloud Relay */}
        <path
          d="M 202 95 C 234 95, 242 54, 276 54"
          fill="none"
          stroke="var(--ed-line-strong)"
          strokeDasharray="4 4"
          strokeWidth={1.25}
        />
        <path
          d="M 404 54 C 438 54, 446 95, 478 95"
          fill="none"
          stroke="var(--ed-line-strong)"
          strokeDasharray="4 4"
          strokeWidth={1.25}
        />
        {topLaneActive > 0.005 ? (
          <g opacity={topLaneActive}>
            <path
              d="M 202 95 C 234 95, 242 54, 276 54"
              fill="none"
              stroke="var(--ed-accent-line)"
              strokeDasharray="4 4"
              strokeWidth={1.35}
            />
            <path
              d="M 404 54 C 438 54, 446 95, 478 95"
              fill="none"
              stroke="var(--ed-accent-line)"
              strokeDasharray="4 4"
              strokeWidth={1.35}
            />
          </g>
        ) : null}
        <rect
          fill="var(--ed-fill)"
          height={36}
          rx={8}
          stroke="var(--ed-line-strong)"
          strokeDasharray="4 4"
          strokeWidth={1.15}
          width={128}
          x={276}
          y={36}
        />
        <rect
          fill="var(--ed-accent-soft)"
          height={36}
          opacity={relayPulse * 0.75}
          rx={8}
          stroke="var(--ed-accent-line)"
          strokeDasharray="4 4"
          strokeWidth={1.25}
          width={128}
          x={276}
          y={36}
        />
        <text
          fill="var(--ed-muted)"
          fontSize={11.5}
          fontWeight={520}
          opacity={1 - relayPulse}
          textAnchor="middle"
          x={340}
          y={58}
        >
          {copy.relay}
        </text>
        <text
          fill="var(--ed-accent)"
          fontSize={11.5}
          fontWeight={520}
          opacity={relayPulse}
          textAnchor="middle"
          x={340}
          y={58}
        >
          {copy.relay}
        </text>

        {/* Bottom route: LAN P2P */}
        <path
          d="M 202 95 C 234 95, 242 136, 276 136"
          fill="none"
          stroke="var(--ed-line-strong)"
          strokeDasharray="4 4"
          strokeWidth={1.25}
        />
        <path
          d="M 404 136 C 438 136, 446 95, 478 95"
          fill="none"
          stroke="var(--ed-line-strong)"
          strokeDasharray="4 4"
          strokeWidth={1.25}
        />
        {bottomLaneActive > 0.005 ? (
          <g opacity={bottomLaneActive}>
            <path
              d="M 202 95 C 234 95, 242 136, 276 136"
              fill="none"
              stroke="var(--ed-accent-line)"
              strokeDasharray="4 4"
              strokeWidth={1.35}
            />
            <path
              d="M 404 136 C 438 136, 446 95, 478 95"
              fill="none"
              stroke="var(--ed-accent-line)"
              strokeDasharray="4 4"
              strokeWidth={1.35}
            />
          </g>
        ) : null}
        <rect
          fill="var(--ed-fill)"
          height={36}
          rx={8}
          stroke="var(--ed-line-strong)"
          strokeDasharray="4 4"
          strokeWidth={1.15}
          width={128}
          x={276}
          y={118}
        />
        <rect
          fill="var(--ed-accent-soft)"
          height={36}
          opacity={lanPulse * 0.75}
          rx={8}
          stroke="var(--ed-accent-line)"
          strokeDasharray="4 4"
          strokeWidth={1.25}
          width={128}
          x={276}
          y={118}
        />
        <text
          fill="var(--ed-muted)"
          fontSize={11.5}
          fontWeight={520}
          opacity={1 - lanPulse}
          textAnchor="middle"
          x={340}
          y={140}
        >
          {copy.lan}
        </text>
        <text
          fill="var(--ed-accent)"
          fontSize={11.5}
          fontWeight={520}
          opacity={lanPulse}
          textAnchor="middle"
          x={340}
          y={140}
        >
          {copy.lan}
        </text>

        {/* ================= LEFT: DEVICE A (LOCAL TREE -> ENCRYPT) ================= */}
        <g>
          <rect
            fill="var(--ed-fill)"
            height={146}
            rx={10}
            stroke="var(--ed-line-strong)"
            strokeWidth={1.2}
            width={178}
            x={24}
            y={22}
          />
          <rect
            fill="var(--ed-accent-soft)"
            height={146}
            opacity={encGlow * 0.45}
            rx={10}
            stroke="var(--ed-accent-line)"
            strokeWidth={1.3}
            width={178}
            x={24}
            y={22}
          />
          <line stroke="var(--ed-line)" strokeWidth={1} x1={24} x2={202} y1={50} y2={50} />
          <text
            fill="var(--ed-ink)"
            fontSize={12}
            fontWeight={560}
            textAnchor="middle"
            x={113}
            y={40}
          >
            {copy.deviceA}
          </text>

          {/* Local hash tree row */}
          <g transform="translate(0, 0)">
            <line
              stroke="var(--ed-line-strong)"
              strokeWidth={1.2}
              x1={52}
              x2={82}
              y1={80}
              y2={80}
            />
            <line
              stroke="var(--ed-line-strong)"
              strokeWidth={1.2}
              x1={82}
              x2={112}
              y1={80}
              y2={80}
            />
            <circle
              cx={52}
              cy={80}
              fill="var(--ed-fill-mid)"
              r={4.5}
              stroke="var(--ed-line-strong)"
              strokeWidth={1.15}
            />
            <circle
              cx={82}
              cy={80}
              fill="var(--ed-fill-mid)"
              r={4.5}
              stroke="var(--ed-line-strong)"
              strokeWidth={1.15}
            />
            <circle
              cx={112}
              cy={80}
              fill={encGlow > 0.2 ? 'var(--ed-accent-soft)' : 'var(--ed-fill-mid)'}
              r={5}
              stroke={encGlow > 0.2 ? 'var(--ed-accent)' : 'var(--ed-line-strong)'}
              strokeWidth={1.25}
            />
            <text
              className="ed-mono"
              fill="var(--ed-accent)"
              fontSize={10.5}
              fontWeight={560}
              opacity={half1Mix}
              x={126}
              y={84}
            >
              #a7f2
            </text>
            <text
              className="ed-mono"
              fill="var(--ed-accent)"
              fontSize={10.5}
              fontWeight={560}
              opacity={half2Mix}
              x={126}
              y={84}
            >
              #c319
            </text>
          </g>

          {/* Encrypt step pill */}
          <rect
            fill="var(--ed-fill-mid)"
            height={30}
            rx={7}
            stroke={encGlow > 0.2 ? 'var(--ed-accent-line)' : 'var(--ed-line)'}
            strokeWidth={1.1}
            width={142}
            x={42}
            y={114}
          />
          <KeyMiniGlyph
            color={encGlow > 0.2 ? 'var(--ed-accent)' : 'var(--ed-muted)'}
            x={82}
            y={129}
          />
          <text
            fill={encGlow > 0.2 ? 'var(--ed-accent)' : 'var(--ed-muted)'}
            fontSize={11.5}
            fontWeight={540}
            x={97}
            y={133}
          >
            {copy.encrypt}
          </text>
        </g>

        {/* ================= RIGHT: DEVICE B (DECRYPT & VERIFY -> LOCAL TREE) ================= */}
        <g>
          <rect
            fill="var(--ed-fill)"
            height={146}
            rx={10}
            stroke="var(--ed-line-strong)"
            strokeWidth={1.2}
            width={178}
            x={478}
            y={22}
          />
          <rect
            fill="var(--ed-accent-soft)"
            height={146}
            opacity={arriveGlow * 0.65}
            rx={10}
            stroke="var(--ed-accent-line)"
            strokeWidth={1.35}
            width={178}
            x={478}
            y={22}
          />
          <line stroke="var(--ed-line)" strokeWidth={1} x1={478} x2={656} y1={50} y2={50} />
          <text
            fill="var(--ed-ink)"
            fontSize={12}
            fontWeight={560}
            textAnchor="middle"
            x={567}
            y={40}
          >
            {copy.deviceB}
          </text>

          {/* Decrypt + Hash verify row */}
          <rect
            fill="var(--ed-fill-mid)"
            height={30}
            rx={7}
            stroke={arriveGlow > 0.2 ? 'var(--ed-accent-line)' : 'var(--ed-line)'}
            strokeWidth={1.1}
            width={146}
            x={494}
            y={66}
          />
          <text
            fill="var(--ed-muted)"
            fontSize={11}
            fontWeight={540}
            opacity={1 - arriveGlow}
            textAnchor="middle"
            x={563}
            y={85}
          >
            {copy.verify}
          </text>
          <text
            fill="var(--ed-accent)"
            fontSize={11}
            fontWeight={540}
            opacity={arriveGlow}
            textAnchor="middle"
            x={563}
            y={85}
          >
            {copy.verify}
          </text>
          <text
            fill="var(--ed-accent)"
            fontSize={11.5}
            fontWeight={650}
            opacity={arriveGlow}
            x={621}
            y={85}
          >
            ✓
          </text>

          {/* Local hash tree receiving verified turn */}
          <g transform="translate(0, 0)">
            <line
              stroke="var(--ed-line-strong)"
              strokeWidth={1.2}
              x1={506}
              x2={536}
              y1={129}
              y2={129}
            />
            <line
              stroke="var(--ed-line-strong)"
              strokeWidth={1.25}
              x1={536}
              x2={566}
              y1={129}
              y2={129}
            />
            <line
              opacity={arriveGlow}
              stroke="var(--ed-accent)"
              strokeWidth={1.35}
              x1={536}
              x2={566}
              y1={129}
              y2={129}
            />
            <circle
              cx={506}
              cy={129}
              fill="var(--ed-fill-mid)"
              r={4.5}
              stroke="var(--ed-line-strong)"
              strokeWidth={1.15}
            />
            <circle
              cx={536}
              cy={129}
              fill="var(--ed-fill-mid)"
              r={4.5}
              stroke="var(--ed-line-strong)"
              strokeWidth={1.15}
            />
            <circle
              cx={566}
              cy={129}
              fill="var(--ed-fill-mid)"
              r={5}
              stroke="var(--ed-line-strong)"
              strokeWidth={1.25}
            />
            <circle
              cx={566}
              cy={129}
              fill="var(--ed-accent-soft)"
              opacity={arriveGlow}
              r={5}
              stroke="var(--ed-accent)"
              strokeWidth={1.35}
            />
            <text
              className="ed-mono"
              fill="var(--ed-muted)"
              fontSize={10.5}
              fontWeight={560}
              opacity={half1Mix * (1 - arriveGlow)}
              x={580}
              y={133}
            >
              #a7f2
            </text>
            <text
              className="ed-mono"
              fill="var(--ed-accent)"
              fontSize={10.5}
              fontWeight={560}
              opacity={half1Mix * arriveGlow}
              x={580}
              y={133}
            >
              #a7f2
            </text>
            <text
              className="ed-mono"
              fill="var(--ed-muted)"
              fontSize={10.5}
              fontWeight={560}
              opacity={half2Mix * (1 - arriveGlow)}
              x={580}
              y={133}
            >
              #c319
            </text>
            <text
              className="ed-mono"
              fill="var(--ed-accent)"
              fontSize={10.5}
              fontWeight={560}
              opacity={half2Mix * arriveGlow}
              x={580}
              y={133}
            >
              #c319
            </text>
          </g>
        </g>

        {/* ================= TRAVELLING ENCRYPTED CAPSULES (SMOOTH BEZIER) ================= */}
        {[
          { x: p1Ax, y: p1Ay, op: p1AEnv, code: '8f2c' },
          { x: p1Bx, y: p1By, op: p1BEnv, code: '8f2c' },
          { x: p2Ax, y: p2Ay, op: p2AEnv, code: '4d9e' },
          { x: p2Bx, y: p2By, op: p2BEnv, code: '4d9e' },
        ].map((pkt, i) =>
          pkt.op > 0.005 ? (
            <g key={`pkt-${i}`} opacity={pkt.op} transform={`translate(${pkt.x}, ${pkt.y})`}>
              <rect
                fill="hsl(var(--landing-bg))"
                height={22}
                rx={11}
                stroke="var(--ed-accent)"
                strokeWidth={1.2}
                width={58}
                x={-29}
                y={-11}
              />
              <LockMiniGlyph color="var(--ed-accent)" x={-16} y={0.5} />
              <text
                className="ed-mono"
                fill="var(--ed-accent)"
                fontSize={10}
                fontWeight={580}
                x={-7}
                y={3.5}
              >
                {pkt.code}
              </text>
            </g>
          ) : null
        )}
      </svg>
    </FigureCanvas>
  );
}
