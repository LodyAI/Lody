'use client';

import { getDiagramCopy } from './acp-roost-copy';
import {
  easeInOut,
  easeOut,
  FigureCanvas,
  phase,
  useTimelineLoop,
  type DiagramLocale,
} from './acp-roost-shell';

/* ============================================================================
 * 5. Top-vs-Bottom Contrast: General CRDT per-op metadata retained forever
 *    vs Roost single-writer Create -> Append -> Seal collapsing to read-only
 * ============================================================================ */
const CRDT_OPS = Array.from({ length: 10 }, (_, i) => ({
  id: `${i + 1}@A`,
  x: 34 + i * 62,
  start: 0.06 + i * 0.052,
  end: 0.13 + i * 0.052,
}));

export function RoostTurnLifecycleDiagram({ locale = 'zh' }: { locale?: DiagramLocale }) {
  const copy = getDiagramCopy(locale).d5;
  const { ref, t } = useTimelineLoop(7000, 0.78);

  const cycleFade = 1 - easeInOut(phase(t, 0.88, 0.98));

  const uSeq1 = easeOut(phase(t, 0.08, 0.25));
  const uSeq2 = easeOut(phase(t, 0.25, 0.42));
  const uSeq3 = easeOut(phase(t, 0.42, 0.59));
  const sealMix = easeInOut(phase(t, 0.62, 0.76)) * cycleFade;
  const appendMix = easeInOut(phase(t, 0.06, 0.14)) * (1 - easeInOut(phase(t, 0.62, 0.72)));

  return (
    <FigureCanvas ariaLabel={copy.aria} figRef={ref}>
      <svg className="ed-svg" viewBox="0 0 680 220">
        {/* ================= TOP: GENERAL CRDT (PER-OP METADATA NEVER COLLAPSES) ================= */}
        <text fill="var(--ed-muted)" fontSize={12} fontWeight={540} x={24} y={18}>
          {copy.crdtLabel}
        </text>

        <rect
          fill="var(--ed-fill)"
          height={54}
          rx={8}
          stroke="var(--ed-line)"
          strokeWidth={1.15}
          width={632}
          x={24}
          y={30}
        />
        <rect
          fill="var(--ed-warn-soft)"
          height={54}
          opacity={sealMix * 0.65}
          rx={8}
          stroke="var(--ed-warn-line)"
          strokeWidth={1.25}
          width={632}
          x={24}
          y={30}
        />

        {CRDT_OPS.map((op, i) => {
          const opU = easeOut(phase(t, op.start, op.end));
          const opAlpha = opU * cycleFade;
          if (opAlpha <= 0.005) return null;
          return (
            <g key={op.id} opacity={opAlpha} transform={`translate(0, ${(1 - opU) * 4})`}>
              {/* Causal dependency tick linking each operation to its predecessor */}
              {i > 0 ? (
                <>
                  <line
                    opacity={1 - sealMix}
                    stroke="var(--ed-line-strong)"
                    strokeWidth={1.1}
                    x1={op.x - 8}
                    x2={op.x}
                    y1={57}
                    y2={57}
                  />
                  <line
                    opacity={sealMix}
                    stroke="var(--ed-warn-line)"
                    strokeWidth={1.1}
                    x1={op.x - 8}
                    x2={op.x}
                    y1={57}
                    y2={57}
                  />
                </>
              ) : null}

              <rect
                fill="var(--ed-fill-mid)"
                height={38}
                rx={5}
                stroke="var(--ed-line-strong)"
                strokeWidth={1}
                width={54}
                x={op.x}
                y={38}
              />
              <rect
                fill="none"
                height={38}
                opacity={sealMix}
                rx={5}
                stroke="var(--ed-warn-line)"
                strokeWidth={1.1}
                width={54}
                x={op.x}
                y={38}
              />
              {/* Tiny text slice bar */}
              <rect
                fill="var(--ed-line-strong)"
                height={5}
                rx={2.5}
                width={34}
                x={op.x + 10}
                y={46}
              />
              {/* Persistent op-ID metadata that stays attached even after turn completion */}
              <text
                className="ed-mono"
                fill="var(--ed-muted)"
                fontSize={9}
                opacity={1 - sealMix}
                textAnchor="middle"
                x={op.x + 27}
                y={68}
              >
                {op.id}
              </text>
              <text
                className="ed-mono"
                fill="var(--ed-warn)"
                fontSize={9}
                opacity={sealMix}
                textAnchor="middle"
                x={op.x + 27}
                y={68}
              >
                {op.id}
              </text>
            </g>
          );
        })}

        {/* ================= QUIET DIVIDER ================= */}
        <line stroke="var(--ed-line)" strokeWidth={1} x1={24} x2={656} y1={104} y2={104} />

        {/* ================= BOTTOM: ROOST (STREAM SEQ -> COLLAPSE TO SEALED BLOCK) ================= */}
        <text fill="var(--ed-accent)" fontSize={12} fontWeight={580} x={24} y={126}>
          {copy.roostLabel}
        </text>

        {/* Turn outer hairline track + smooth sealed accent overlay */}
        <rect
          fill="var(--ed-fill)"
          height={42}
          rx={8}
          stroke="var(--ed-line-strong)"
          strokeWidth={1.15}
          width={488}
          x={24}
          y={138}
        />
        <rect
          fill="none"
          height={42}
          opacity={sealMix}
          rx={8}
          stroke="var(--ed-accent)"
          strokeWidth={1.5}
          width={488}
          x={24}
          y={138}
        />

        {/* Streaming chunks (seq 0..3) smoothly dissolve into a single unified read-only block at Seal */}
        <g opacity={1 - sealMix}>
          <rect
            fill="var(--ed-fill-mid)"
            height={26}
            rx={5}
            stroke="var(--ed-line-strong)"
            strokeWidth={1}
            width={58}
            x={32}
            y={146}
          />
          <text
            className="ed-mono"
            fill="var(--ed-ink)"
            fontSize={10.5}
            textAnchor="middle"
            x={61}
            y={163}
          >
            seq 0
          </text>

          {[
            { label: 'seq 1', x: 98, w: 126, u: uSeq1 },
            { label: 'seq 2', x: 232, w: 134, u: uSeq2 },
            { label: 'seq 3', x: 374, w: 130, u: uSeq3 },
          ].map((seg) => {
            const segOp = Math.min(1, seg.u * 1.4) * cycleFade;
            if (segOp <= 0.005) return null;
            const w = Math.max(10, seg.w * seg.u);
            const labelOp = easeOut(phase(seg.u, 0.35, 0.65));
            return (
              <g key={seg.label} opacity={segOp}>
                <rect
                  fill="var(--ed-accent-soft)"
                  height={26}
                  rx={5}
                  stroke="var(--ed-accent-line)"
                  strokeWidth={1}
                  width={w}
                  x={seg.x}
                  y={146}
                />
                {labelOp > 0.005 ? (
                  <text
                    className="ed-mono"
                    fill="var(--ed-accent)"
                    fontSize={10.5}
                    opacity={labelOp}
                    textAnchor="middle"
                    x={seg.x + seg.w / 2}
                    y={163}
                  >
                    {seg.label}
                  </text>
                ) : null}
              </g>
            );
          })}
        </g>

        {/* Single compact sealed read-only block replacing all streaming chunks */}
        {sealMix > 0.005 ? (
          <g opacity={sealMix}>
            <rect
              fill="var(--ed-fill-mid)"
              height={26}
              rx={5}
              stroke="var(--ed-line)"
              strokeWidth={1}
              width={472}
              x={32}
              y={146}
            />
            <rect
              fill="var(--ed-line-strong)"
              height={5}
              opacity={0.7}
              rx={2.5}
              width={216}
              x={160}
              y={156.5}
            />
          </g>
        ) : null}

        {/* Seal connector + immutable hash gliding out and gently dissolving at cycle end */}
        {sealMix > 0.005 ? (
          <g
            opacity={sealMix}
            transform={`translate(${(1 - easeOut(phase(t, 0.62, 0.76))) * -8}, 0)`}
          >
            <line
              stroke="var(--ed-accent-line)"
              strokeWidth={1.3}
              x1={512}
              x2={544}
              y1={159}
              y2={159}
            />
            <rect
              fill="var(--ed-accent-soft)"
              height={30}
              rx={7}
              stroke="var(--ed-accent)"
              strokeWidth={1.25}
              width={112}
              x={544}
              y={144}
            />
            <text
              className="ed-mono"
              fill="var(--ed-accent)"
              fontSize={11.5}
              fontWeight={600}
              textAnchor="middle"
              x={600}
              y={163}
            >
              #a7f2e9
            </text>
          </g>
        ) : null}

        {/* Quiet phase labels with smooth emphasis */}
        <text
          className="ed-mono"
          fill="var(--ed-ink)"
          fontSize={11}
          opacity={0.34 + 0.66 * (1 - appendMix) * (1 - sealMix)}
          textAnchor="middle"
          x={61}
          y={202}
        >
          {copy.create}
        </text>
        <text
          className="ed-mono"
          fill="var(--ed-faint)"
          fontSize={11}
          opacity={1 - appendMix}
          textAnchor="middle"
          x={300}
          y={202}
        >
          {copy.append}
        </text>
        <text
          className="ed-mono"
          fill="var(--ed-accent)"
          fontSize={11}
          opacity={appendMix}
          textAnchor="middle"
          x={300}
          y={202}
        >
          {copy.append}
        </text>
        <text
          className="ed-mono"
          fill="var(--ed-faint)"
          fontSize={11}
          opacity={1 - sealMix}
          textAnchor="middle"
          x={600}
          y={202}
        >
          {copy.seal}
        </text>
        <text
          className="ed-mono"
          fill="var(--ed-accent)"
          fontSize={11}
          opacity={sealMix}
          textAnchor="middle"
          x={600}
          y={202}
        >
          {copy.seal}
        </text>
      </svg>
    </FigureCanvas>
  );
}

/* ============================================================================
 * 6. Roost Content-Addressed Hash Tree: two offline devices branching off
 *    the same parent hash (#b4e), then syncing and verifying along the chain
 * ============================================================================ */
export function RoostDagTreeDiagram({ locale = 'zh' }: { locale?: DiagramLocale }) {
  const copy = getDiagramCopy(locale).d6;
  const { ref, t } = useTimelineLoop(7200, 0.78);

  const cycleFade = 1 - easeInOut(phase(t, 0.88, 0.98));

  const topEdgeU = easeInOut(phase(t, 0.08, 0.28));
  const topNodeU = easeOut(phase(t, 0.24, 0.36)) * cycleFade;

  const botEdge1U = easeInOut(phase(t, 0.14, 0.34));
  const botNode1U = easeOut(phase(t, 0.3, 0.42)) * cycleFade;
  const botEdge2U = easeInOut(phase(t, 0.4, 0.54));
  const botNode2U = easeOut(phase(t, 0.5, 0.62)) * cycleFade;

  // Hash-chain verification sweep upon reconnect
  const verifyMix = easeInOut(phase(t, 0.64, 0.78)) * cycleFade;
  const verifyLen = 190;

  return (
    <FigureCanvas ariaLabel={copy.aria} figRef={ref}>
      <svg className="ed-svg" viewBox="0 0 680 184">
        {/* Shared trunk edge T1 (#a1c) <-> T2 (#b4e) */}
        <line stroke="var(--ed-line-strong)" strokeWidth={1.35} x1={132} x2={206} y1={92} y2={92} />
        {verifyMix > 0.005 ? (
          <line
            opacity={verifyMix}
            stroke="var(--ed-accent-line)"
            strokeWidth={1.55}
            x1={132}
            x2={206}
            y1={92}
            y2={92}
          />
        ) : null}

        {/* Upper branch: Device A offline -> synced onto #b4e */}
        <g opacity={cycleFade}>
          <path
            d="M 302 92 C 338 92, 344 48, 396 48"
            fill="none"
            opacity={topEdgeU * (1 - verifyMix)}
            stroke="var(--ed-line-strong)"
            strokeDasharray="4 4"
            strokeWidth={1.35}
          />
          {verifyMix > 0.005 ? (
            <path
              d="M 302 92 C 338 92, 344 48, 396 48"
              fill="none"
              opacity={verifyMix}
              stroke="var(--ed-accent-line)"
              strokeWidth={1.45}
            />
          ) : null}

          {/* Lower branch: Device B offline -> synced onto #b4e -> continues to T4' */}
          <path
            d="M 302 92 C 338 92, 344 136, 396 136"
            fill="none"
            stroke="var(--ed-accent)"
            strokeDasharray={verifyLen}
            strokeDashoffset={verifyLen * (1 - botEdge1U)}
            strokeWidth={1.5}
          />
          <line
            stroke="var(--ed-accent)"
            strokeDasharray={62}
            strokeDashoffset={62 * (1 - botEdge2U)}
            strokeWidth={1.5}
            x1={492}
            x2={554}
            y1={136}
            y2={136}
          />
        </g>

        {/* Shared parent nodes T1 (#a1c) and T2 (#b4e) */}
        {[
          { id: 'T1', hash: '#a1c', cx: 84 },
          { id: 'T2', hash: '#b4e', cx: 254 },
        ].map((n) => (
          <g key={n.id} transform={`translate(${n.cx}, 92)`}>
            <rect
              fill="var(--ed-fill)"
              height={40}
              rx={10}
              stroke="var(--ed-line-strong)"
              strokeWidth={1.25}
              width={96}
              x={-48}
              y={-20}
            />
            {verifyMix > 0.005 ? (
              <rect
                fill="none"
                height={40}
                opacity={verifyMix * (n.id === 'T2' ? 0.95 : 0.65)}
                rx={10}
                stroke="var(--ed-accent-line)"
                strokeWidth={1.4}
                width={96}
                x={-48}
                y={-20}
              />
            ) : null}
            <text
              className="ed-mono"
              fill="var(--ed-ink)"
              fontSize={11.5}
              fontWeight={600}
              textAnchor="middle"
              y={-1}
            >
              {n.id}
            </text>
            <text
              className="ed-mono"
              fill="var(--ed-muted)"
              fontSize={9.5}
              textAnchor="middle"
              y={13}
            >
              {n.hash}
            </text>
          </g>
        ))}

        {/* Upper branch node: Device A appends T3 (#c92) */}
        <g opacity={topNodeU} transform={`translate(444, 48) scale(${0.93 + 0.07 * topNodeU})`}>
          <text fill="var(--ed-muted)" fontSize={10.5} fontWeight={520} textAnchor="middle" y={-27}>
            {copy.deviceA}
          </text>
          <rect
            fill="var(--ed-fill-mid)"
            height={40}
            rx={10}
            stroke="var(--ed-line-strong)"
            strokeWidth={1.25}
            width={96}
            x={-48}
            y={-20}
          />
          <rect
            fill="none"
            height={40}
            opacity={verifyMix * 0.7}
            rx={10}
            stroke="var(--ed-accent-line)"
            strokeWidth={1.3}
            width={96}
            x={-48}
            y={-20}
          />
          <text
            className="ed-mono"
            fill="var(--ed-ink)"
            fontSize={11.5}
            fontWeight={600}
            textAnchor="middle"
            y={-1}
          >
            T3
          </text>
          <text
            className="ed-mono"
            fill="var(--ed-muted)"
            fontSize={9.5}
            textAnchor="middle"
            y={13}
          >
            #c92
          </text>
          {verifyMix > 0.005 ? (
            <text
              fill="var(--ed-accent)"
              fontSize={11.5}
              fontWeight={650}
              opacity={verifyMix}
              x={56}
              y={4}
            >
              ✓
            </text>
          ) : null}
        </g>

        {/* Lower branch nodes: Device B appends T3' (#d17) -> T4' (#f3a) */}
        <g opacity={botNode1U} transform={`translate(444, 136) scale(${0.93 + 0.07 * botNode1U})`}>
          <text fill="var(--ed-accent)" fontSize={10.5} fontWeight={540} textAnchor="middle" y={35}>
            {copy.deviceB}
          </text>
          <rect
            fill="var(--ed-accent-soft)"
            height={40}
            rx={10}
            stroke="var(--ed-accent)"
            strokeWidth={1.3}
            width={96}
            x={-48}
            y={-20}
          />
          <text
            className="ed-mono"
            fill="var(--ed-accent)"
            fontSize={11.5}
            fontWeight={600}
            textAnchor="middle"
            y={-1}
          >
            T3&apos;
          </text>
          <text
            className="ed-mono"
            fill="var(--ed-accent)"
            fontSize={9.5}
            opacity={0.82}
            textAnchor="middle"
            y={13}
          >
            #d17
          </text>
        </g>

        <g opacity={botNode2U} transform={`translate(602, 136) scale(${0.93 + 0.07 * botNode2U})`}>
          <rect
            fill="var(--ed-accent-soft)"
            height={40}
            rx={10}
            stroke="var(--ed-accent)"
            strokeWidth={1.3}
            width={96}
            x={-48}
            y={-20}
          />
          <text
            className="ed-mono"
            fill="var(--ed-accent)"
            fontSize={11.5}
            fontWeight={600}
            textAnchor="middle"
            y={-1}
          >
            T4&apos;
          </text>
          <text
            className="ed-mono"
            fill="var(--ed-accent)"
            fontSize={9.5}
            opacity={0.82}
            textAnchor="middle"
            y={13}
          >
            #f3a
          </text>
          {verifyMix > 0.005 ? (
            <text
              fill="var(--ed-accent)"
              fontSize={11.5}
              fontWeight={650}
              opacity={verifyMix}
              x={55}
              y={4}
            >
              ✓
            </text>
          ) : null}
        </g>
      </svg>
    </FigureCanvas>
  );
}

/* ============================================================================
 * 7. Tail-first Partial Loading with seamless exhale & label crossfade
 * ============================================================================ */
export function RoostPartialLoadDiagram({ locale = 'zh' }: { locale?: DiagramLocale }) {
  const copy = getDiagramCopy(locale).d7;
  const { ref, t } = useTimelineLoop(7000, 0.72);

  const cycleFade = 1 - easeInOut(phase(t, 0.87, 0.97));
  const fullAppear = easeOut(phase(t, 0.02, 0.1));
  const fullW = 530 * easeInOut(phase(t, 0.04, 0.84));

  const page2U = easeOut(phase(t, 0.34, 0.52)) * cycleFade;
  const page3U = easeOut(phase(t, 0.56, 0.72)) * cycleFade;
  const extraW = 34 * page2U + 34 * page3U;
  const roostW = 34 + extraW;
  const roostX = 656 - roostW;

  return (
    <FigureCanvas ariaLabel={copy.aria} figRef={ref}>
      <svg className="ed-svg" viewBox="0 0 680 116">
        <text className="ed-mono" fill="var(--ed-faint)" fontSize={10.5} x={126} y={20}>
          #1
        </text>
        <text
          className="ed-mono"
          fill="var(--ed-faint)"
          fontSize={10.5}
          textAnchor="end"
          x={656}
          y={20}
        >
          #10,000
        </text>

        {/* Top rail: Full snapshot dragging from #1 with smooth fade at reset */}
        <text fill="var(--ed-muted)" fontSize={12.5} x={16} y={50}>
          {copy.fullLabel}
        </text>
        <rect fill="var(--ed-fill-mid)" height={10} rx={5} width={530} x={126} y={40} />
        <rect
          fill="var(--ed-faint)"
          height={10}
          opacity={fullAppear * cycleFade}
          rx={5}
          width={Math.max(6, fullW)}
          x={126}
          y={40}
        />

        {/* Bottom rail: Roost tail-first paging */}
        <text fill="var(--ed-ink)" fontSize={12.5} fontWeight={580} x={16} y={100}>
          {copy.roostLabel}
        </text>
        <rect
          fill="var(--ed-fill)"
          height={10}
          rx={5}
          stroke="var(--ed-line)"
          strokeWidth={1}
          width={530}
          x={126}
          y={90}
        />

        {/* Active loaded window: rightmost tail stays steady, older pages expand & recede smoothly */}
        <rect fill="var(--ed-accent)" height={10} rx={5} width={roostW} x={roostX} y={90} />

        <line
          opacity={page2U}
          stroke="hsl(var(--landing-bg))"
          strokeWidth={1.5}
          x1={622}
          x2={622}
          y1={90}
          y2={100}
        />
        <line
          opacity={page3U}
          stroke="hsl(var(--landing-bg))"
          strokeWidth={1.5}
          x1={588}
          x2={588}
          y1={90}
          y2={100}
        />
      </svg>
    </FigureCanvas>
  );
}

/* ============================================================================
 * 7b. Minimalist 2-color scaling curves: Loro (muted grey) vs Roost (accent blue)
 *     Source: 2026-12-24 paired dispatch/measure runs (Apple M4, SQLite WAL+FULL)
 * ============================================================================ */
const BENCH_SCALES = ['100', '1,000', '10,000'] as const;
const BENCH_OPEN_LORO = [40, 175, 2466] as const;
const BENCH_OPEN_ROOST = [146, 93, 372] as const;
const BENCH_MEM_LORO = [37, 183, 1355] as const;
const BENCH_MEM_ROOST = [61, 62, 73] as const;

function plotY(value: number, maxVal: number, top: number, bottom: number): number {
  return bottom - (value / maxVal) * (bottom - top);
}

function polylinePoints(xs: readonly number[], ys: readonly number[]): string {
  return xs.map((x, i) => `${x},${ys[i].toFixed(1)}`).join(' ');
}

export function RoostBenchmarkDiagram({ locale = 'zh' }: { locale?: DiagramLocale }) {
  const copy = getDiagramCopy(locale).d7b;
  const top = 44;
  const bottom = 184;

  const openXs = [64, 152, 240] as const;
  const memXs = [412, 498, 584] as const;

  const openMax = 2600;
  const memMax = 1450;

  const openLoroYs = BENCH_OPEN_LORO.map((v) => plotY(v, openMax, top, bottom));
  const openRoostYs = BENCH_OPEN_ROOST.map((v) => plotY(v, openMax, top, bottom));
  const memLoroYs = BENCH_MEM_LORO.map((v) => plotY(v, memMax, top, bottom));
  const memRoostYs = BENCH_MEM_ROOST.map((v) => plotY(v, memMax, top, bottom));

  const openGrid = [
    { val: 0, label: '0' },
    { val: 1000, label: '1,000' },
    { val: 2000, label: '2,000' },
  ];
  const memGrid = [
    { val: 0, label: '0' },
    { val: 500, label: '500' },
    { val: 1000, label: '1,000' },
  ];

  return (
    <FigureCanvas ariaLabel={copy.aria}>
      <svg className="ed-svg" viewBox="0 0 680 218">
        {/* Panel titles */}
        <text fill="var(--ed-ink)" fontSize={12.5} fontWeight={580} x={16} y={18}>
          {copy.openTitle}
        </text>
        <text fill="var(--ed-ink)" fontSize={12.5} fontWeight={580} x={360} y={18}>
          {copy.memTitle}
        </text>

        {/* Strict 2-color legend matching both curves 1:1 */}
        <g transform="translate(556, 14)">
          <line stroke="var(--ed-muted)" strokeWidth={2} x1={0} x2={14} y1={0} y2={0} />
          <circle cx={7} cy={0} fill="var(--ed-muted)" r={2.5} />
          <text className="ed-mono" fill="var(--ed-muted)" fontSize={10.5} x={19} y={3.5}>
            {copy.loro}
          </text>

          <line stroke="var(--ed-accent)" strokeWidth={2} x1={58} x2={72} y1={0} y2={0} />
          <circle cx={65} cy={0} fill="var(--ed-accent)" r={2.5} />
          <text className="ed-mono" fill="var(--ed-accent)" fontSize={10.5} x={77} y={3.5}>
            {copy.roost}
          </text>
        </g>

        {/* Quiet center divider */}
        <line stroke="var(--ed-line)" strokeWidth={1} x1={336} x2={336} y1={34} y2={204} />

        {/* ================= LEFT PANEL: LOCAL OPEN TIME (ms) ================= */}
        {openGrid.map((g) => {
          const gy = plotY(g.val, openMax, top, bottom);
          return (
            <g key={g.val}>
              <line
                stroke="var(--ed-line)"
                strokeDasharray={g.val === 0 ? undefined : '2 3'}
                strokeWidth={1}
                x1={56}
                x2={248}
                y1={gy}
                y2={gy}
              />
              <text
                className="ed-mono"
                fill="var(--ed-faint)"
                fontSize={9.5}
                textAnchor="end"
                x={49}
                y={gy + 3.5}
              >
                {g.label}
              </text>
            </g>
          );
        })}

        {/* Subtle area wash under Roost curve */}
        <polygon
          fill="var(--ed-accent-soft)"
          opacity={0.45}
          points={`${openXs[0]},${bottom} ${polylinePoints(openXs, openRoostYs)} ${openXs[2]},${bottom}`}
        />

        {/* Loro open curve (muted grey) */}
        <polyline
          fill="none"
          points={polylinePoints(openXs, openLoroYs)}
          stroke="var(--ed-muted)"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={1.9}
        />
        {openXs.map((x, i) => (
          <circle cx={x} cy={openLoroYs[i]} fill="var(--ed-muted)" key={`ol-${i}`} r={3} />
        ))}
        <text
          className="ed-mono"
          fill="var(--ed-muted)"
          fontSize={10.5}
          fontWeight={560}
          x={250}
          y={openLoroYs[2] + 3.5}
        >
          2,466 ms
        </text>

        {/* Roost open curve (accent blue) */}
        <polyline
          fill="none"
          points={polylinePoints(openXs, openRoostYs)}
          stroke="var(--ed-accent)"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={2.2}
        />
        {openXs.map((x, i) => (
          <circle cx={x} cy={openRoostYs[i]} fill="var(--ed-accent)" key={`or-${i}`} r={3.2} />
        ))}
        <text
          className="ed-mono"
          fill="var(--ed-accent)"
          fontSize={10.5}
          fontWeight={600}
          x={250}
          y={openRoostYs[2] + 3.5}
        >
          372 ms
        </text>

        {/* Left X-axis scale ticks */}
        {BENCH_SCALES.map((label, i) => (
          <text
            className="ed-mono"
            fill="var(--ed-muted)"
            fontSize={10}
            key={`ox-${label}`}
            textAnchor="middle"
            x={openXs[i]}
            y={202}
          >
            {label}
          </text>
        ))}

        {/* ================= RIGHT PANEL: OPEN MEMORY GROWTH (MiB) ================= */}
        {memGrid.map((g) => {
          const gy = plotY(g.val, memMax, top, bottom);
          return (
            <g key={g.val}>
              <line
                stroke="var(--ed-line)"
                strokeDasharray={g.val === 0 ? undefined : '2 3'}
                strokeWidth={1}
                x1={404}
                x2={592}
                y1={gy}
                y2={gy}
              />
              <text
                className="ed-mono"
                fill="var(--ed-faint)"
                fontSize={9.5}
                textAnchor="end"
                x={397}
                y={gy + 3.5}
              >
                {g.label}
              </text>
            </g>
          );
        })}

        {/* Subtle area wash under Roost memory curve */}
        <polygon
          fill="var(--ed-accent-soft)"
          opacity={0.45}
          points={`${memXs[0]},${bottom} ${polylinePoints(memXs, memRoostYs)} ${memXs[2]},${bottom}`}
        />

        {/* Loro memory curve (muted grey) */}
        <polyline
          fill="none"
          points={polylinePoints(memXs, memLoroYs)}
          stroke="var(--ed-muted)"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={1.9}
        />
        {memXs.map((x, i) => (
          <circle cx={x} cy={memLoroYs[i]} fill="var(--ed-muted)" key={`ml-${i}`} r={3} />
        ))}
        <text
          className="ed-mono"
          fill="var(--ed-muted)"
          fontSize={10.5}
          fontWeight={560}
          x={594}
          y={memLoroYs[2] + 3.5}
        >
          +1,355 MiB
        </text>

        {/* Roost memory curve (accent blue) */}
        <polyline
          fill="none"
          points={polylinePoints(memXs, memRoostYs)}
          stroke="var(--ed-accent)"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={2.2}
        />
        {memXs.map((x, i) => (
          <circle cx={x} cy={memRoostYs[i]} fill="var(--ed-accent)" key={`mr-${i}`} r={3.2} />
        ))}
        <text
          className="ed-mono"
          fill="var(--ed-accent)"
          fontSize={10.5}
          fontWeight={600}
          x={594}
          y={memRoostYs[2] + 3.5}
        >
          +73 MiB
        </text>

        {/* Right X-axis scale ticks */}
        {BENCH_SCALES.map((label, i) => (
          <text
            className="ed-mono"
            fill="var(--ed-muted)"
            fontSize={10}
            key={`mx-${label}`}
            textAnchor="middle"
            x={memXs[i]}
            y={202}
          >
            {label}
          </text>
        ))}
      </svg>
    </FigureCanvas>
  );
}

/* ============================================================================
 * 8. Clean static typographic architecture (zero glass, zero badges)
 * ============================================================================ */
export function LodyLayeredArchDiagram({ locale = 'zh' }: { locale?: DiagramLocale }) {
  const copy = getDiagramCopy(locale).d8;

  return (
    <FigureCanvas ariaLabel={copy.aria}>
      <div className="ed-arch">
        <div className="ed-arch__band">{copy.clients}</div>
        <div aria-hidden="true" className="ed-arch__stems ed-arch__stems--three">
          <div className="ed-arch__stem" />
          <div className="ed-arch__stem" />
          <div className="ed-arch__stem ed-arch__stem--accent" />
        </div>

        <div className="ed-arch__split ed-arch__split--three">
          <div className="ed-arch__box">
            <div className="ed-arch__title">{copy.flockTitle}</div>
            <div className="ed-arch__desc">{copy.flockDesc}</div>
          </div>
          <div className="ed-arch__box">
            <div className="ed-arch__title">{copy.loroTitle}</div>
            <div className="ed-arch__desc">{copy.loroDesc}</div>
          </div>
          <div className="ed-arch__box ed-arch__box--accent">
            <div className="ed-arch__title">{copy.roostTitle}</div>
            <div className="ed-arch__desc">{copy.roostDesc}</div>
          </div>
        </div>

        <div aria-hidden="true" className="ed-arch__stems ed-arch__stems--three">
          <div className="ed-arch__stem" />
          <div className="ed-arch__stem" />
          <div className="ed-arch__stem ed-arch__stem--accent" />
        </div>
        <div className="ed-arch__band ed-arch__band--dashed">{copy.syncLine}</div>
        <div aria-hidden="true" className="ed-arch__stems">
          <div className="ed-arch__stem" />
          <div className="ed-arch__stem" />
        </div>

        <div className="ed-arch__split">
          <div className="ed-arch__host">
            <span className="ed-mono">{copy.hostA}</span>
            <span className="ed-arch__host-tag">{copy.localAgent}</span>
          </div>
          <div className="ed-arch__host">
            <span className="ed-mono">{copy.hostB}</span>
            <span className="ed-arch__host-tag">{copy.localAgent}</span>
          </div>
        </div>
      </div>
    </FigureCanvas>
  );
}
