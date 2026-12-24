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
 * 0. What ACP is: One client <-- ACP --> multiple coding agents (zero unrelated noise)
 * ============================================================================ */
export function AcpProtocolDiagram({ locale = 'zh' }: { locale?: DiagramLocale }) {
  const copy = getDiagramCopy(locale).d0;
  const { ref, t } = useTimelineLoop(7800, 0.44);

  // Beat 1: Prompt goes Client -> ACP -> Claude Code, Diff streams back Claude Code -> ACP -> Client
  // Beat 2: Same ACP protocol routes a Prompt to Codex
  const p1Left = phase(t, 0.03, 0.17);
  const p1Right = phase(t, 0.16, 0.3);
  const pDiffRight = phase(t, 0.37, 0.51);
  const pDiffLeft = phase(t, 0.5, 0.64);
  const p2Left = phase(t, 0.69, 0.82);
  const p2Right = phase(t, 0.81, 0.94);

  const e1Left = envelope(p1Left, 0.2, 0.24);
  const e1Right = envelope(p1Right, 0.2, 0.24);
  const eDiffRight = envelope(pDiffRight, 0.2, 0.24);
  const eDiffLeft = envelope(pDiffLeft, 0.2, 0.24);
  const e2Left = envelope(p2Left, 0.2, 0.24);
  const e2Right = envelope(p2Right, 0.2, 0.24);

  // Strictly outside box bounds: left wire x=176..296, right wires x=384..496
  const x1Left = 202 + (270 - 202) * easeInOut(p1Left);
  const x1Right = 408 + (472 - 408) * easeInOut(p1Right);
  const xDiffRight = 472 - (472 - 408) * easeInOut(pDiffRight);
  const xDiffLeft = 270 - (270 - 202) * easeInOut(pDiffLeft);
  const x2Left = 202 + (270 - 202) * easeInOut(p2Left);
  const x2Right = 408 + (472 - 408) * easeInOut(p2Right);

  const claudeGlow = pulse(t, 0.26, 0.4);
  const clientGlow = pulse(t, 0.6, 0.73);
  const codexGlow = pulse(t, 0.89, 0.99);
  const acpGlow = Math.max(pulse(t, 0.12, 0.24), pulse(t, 0.46, 0.57), pulse(t, 0.77, 0.88));

  return (
    <FigureCanvas ariaLabel={copy.aria} figRef={ref}>
      <svg className="ed-svg" viewBox="0 0 680 158">
        {/* Left <-> ACP wire (x=176..296, y=79) */}
        <line stroke="var(--ed-line)" strokeWidth={1.25} x1={176} x2={296} y1={79} y2={79} />
        <line
          opacity={Math.max(e1Left, eDiffLeft, e2Left)}
          stroke="var(--ed-accent-line)"
          strokeWidth={1.55}
          x1={176}
          x2={296}
          y1={79}
          y2={79}
        />

        {/* ACP <-> Coding Agents wires (x=384..496, y=39/79/119) */}
        {[39, 79, 119].map((y) => (
          <line
            key={y}
            stroke="var(--ed-line)"
            strokeWidth={1.25}
            x1={384}
            x2={496}
            y1={y}
            y2={y}
          />
        ))}
        <line
          opacity={Math.max(e1Right, eDiffRight)}
          stroke="var(--ed-accent-line)"
          strokeWidth={1.55}
          x1={384}
          x2={496}
          y1={39}
          y2={39}
        />
        <line
          opacity={e2Right}
          stroke="var(--ed-accent-line)"
          strokeWidth={1.55}
          x1={384}
          x2={496}
          y1={79}
          y2={79}
        />

        {/* Left: Client */}
        <rect
          fill="var(--ed-fill)"
          height={60}
          rx={10}
          stroke="var(--ed-line-strong)"
          strokeWidth={1.25}
          width={156}
          x={20}
          y={49}
        />
        <rect
          fill="var(--ed-accent-soft)"
          height={60}
          opacity={clientGlow}
          rx={10}
          stroke="var(--ed-accent-line)"
          strokeWidth={1.35}
          width={156}
          x={20}
          y={49}
        />
        <text
          fill="var(--ed-ink)"
          fontSize={13.5}
          fontWeight={560}
          textAnchor="middle"
          x={98}
          y={76}
        >
          {copy.clientTitle}
        </text>
        <text fill="var(--ed-muted)" fontSize={10.5} textAnchor="middle" x={98} y={95}>
          {copy.clientSub}
        </text>

        {/* Center: Unified ACP Protocol Bar */}
        <rect
          fill="var(--ed-accent-soft)"
          height={112}
          rx={10}
          stroke="var(--ed-accent-line)"
          strokeWidth={1.25}
          width={88}
          x={296}
          y={23}
        />
        <rect
          fill="var(--ed-accent-soft)"
          height={112}
          opacity={acpGlow * 0.85}
          rx={10}
          stroke="var(--ed-accent)"
          strokeWidth={1.45}
          width={88}
          x={296}
          y={23}
        />
        <text
          className="ed-mono"
          fill="var(--ed-accent)"
          fontSize={13.5}
          fontWeight={640}
          textAnchor="middle"
          x={340}
          y={84}
        >
          ACP
        </text>

        {/* Right: 3 Coding Agents */}
        {[
          { name: 'Claude Code', y: 23, glow: claudeGlow },
          { name: 'Codex', y: 63, glow: codexGlow },
          { name: 'Antigravity', y: 103, glow: 0 },
        ].map((agent) => (
          <g key={agent.name}>
            <rect
              fill="var(--ed-fill)"
              height={32}
              rx={8}
              stroke="var(--ed-line-strong)"
              strokeWidth={1.15}
              width={164}
              x={496}
              y={agent.y}
            />
            {agent.glow > 0.005 ? (
              <rect
                fill="var(--ed-accent-soft)"
                height={32}
                opacity={agent.glow}
                rx={8}
                stroke="var(--ed-accent-line)"
                strokeWidth={1.3}
                width={164}
                x={496}
                y={agent.y}
              />
            ) : null}
            <text
              className="ed-mono"
              fill="var(--ed-ink)"
              fontSize={12}
              fontWeight={520}
              textAnchor="middle"
              x={578}
              y={agent.y + 20}
            >
              {agent.name}
            </text>
          </g>
        ))}

        {/* Beat 1: Prompt Client -> ACP -> Claude Code */}
        {e1Left > 0.005 ? (
          <g opacity={e1Left} transform={`translate(${x1Left}, 79) scale(${0.86 + 0.14 * e1Left})`}>
            <rect
              fill="hsl(var(--landing-bg))"
              height={20}
              rx={10}
              stroke="var(--ed-accent)"
              strokeWidth={1.25}
              width={44}
              x={-22}
              y={-10}
            />
            <text
              fill="var(--ed-accent)"
              fontSize={10}
              fontWeight={600}
              textAnchor="middle"
              y={3.5}
            >
              {copy.promptSignal}
            </text>
          </g>
        ) : null}
        {e1Right > 0.005 ? (
          <g
            opacity={e1Right}
            transform={`translate(${x1Right}, 39) scale(${0.86 + 0.14 * e1Right})`}
          >
            <rect
              fill="hsl(var(--landing-bg))"
              height={20}
              rx={10}
              stroke="var(--ed-accent)"
              strokeWidth={1.25}
              width={44}
              x={-22}
              y={-10}
            />
            <text
              fill="var(--ed-accent)"
              fontSize={10}
              fontWeight={600}
              textAnchor="middle"
              y={3.5}
            >
              {copy.promptSignal}
            </text>
          </g>
        ) : null}

        {/* Beat 1 Return: Diff Claude Code -> ACP -> Client */}
        {eDiffRight > 0.005 ? (
          <g
            opacity={eDiffRight}
            transform={`translate(${xDiffRight}, 39) scale(${0.86 + 0.14 * eDiffRight})`}
          >
            <rect
              fill="hsl(var(--landing-bg))"
              height={20}
              rx={10}
              stroke="var(--ed-accent)"
              strokeWidth={1.25}
              width={42}
              x={-21}
              y={-10}
            />
            <text
              className="ed-mono"
              fill="var(--ed-accent)"
              fontSize={10}
              fontWeight={600}
              textAnchor="middle"
              y={3.5}
            >
              {copy.diffSignal}
            </text>
          </g>
        ) : null}
        {eDiffLeft > 0.005 ? (
          <g
            opacity={eDiffLeft}
            transform={`translate(${xDiffLeft}, 79) scale(${0.86 + 0.14 * eDiffLeft})`}
          >
            <rect
              fill="hsl(var(--landing-bg))"
              height={20}
              rx={10}
              stroke="var(--ed-accent)"
              strokeWidth={1.25}
              width={42}
              x={-21}
              y={-10}
            />
            <text
              className="ed-mono"
              fill="var(--ed-accent)"
              fontSize={10}
              fontWeight={600}
              textAnchor="middle"
              y={3.5}
            >
              {copy.diffSignal}
            </text>
          </g>
        ) : null}

        {/* Beat 2: Same ACP protocol routes Prompt to Codex */}
        {e2Left > 0.005 ? (
          <g opacity={e2Left} transform={`translate(${x2Left}, 79) scale(${0.86 + 0.14 * e2Left})`}>
            <rect
              fill="hsl(var(--landing-bg))"
              height={20}
              rx={10}
              stroke="var(--ed-accent)"
              strokeWidth={1.25}
              width={44}
              x={-22}
              y={-10}
            />
            <text
              fill="var(--ed-accent)"
              fontSize={10}
              fontWeight={600}
              textAnchor="middle"
              y={3.5}
            >
              {copy.promptSignal}
            </text>
          </g>
        ) : null}
        {e2Right > 0.005 ? (
          <g
            opacity={e2Right}
            transform={`translate(${x2Right}, 79) scale(${0.86 + 0.14 * e2Right})`}
          >
            <rect
              fill="hsl(var(--landing-bg))"
              height={20}
              rx={10}
              stroke="var(--ed-accent)"
              strokeWidth={1.25}
              width={44}
              x={-22}
              y={-10}
            />
            <text
              fill="var(--ed-accent)"
              fontSize={10}
              fontWeight={600}
              textAnchor="middle"
              y={3.5}
            >
              {copy.promptSignal}
            </text>
          </g>
        ) : null}
      </svg>
    </FigureCanvas>
  );
}

/* ============================================================================
 * 1. Minimal ACP flow: smooth emerge, glide, dissolve into receiver + soft pulse
 * ============================================================================ */
const D1_TOP = [
  [188, 78],
  [308, 78],
  [372, 40],
  [492, 40],
] as const;

const D1_BOT = [
  [188, 78],
  [308, 78],
  [372, 116],
  [492, 116],
] as const;

export function AcpWorkspaceDiagram({ locale = 'zh' }: { locale?: DiagramLocale }) {
  const copy = getDiagramCopy(locale).d1;
  const { ref, t } = useTimelineLoop(7400, 0.45);

  const pDiff = phase(t, 0.03, 0.29);
  const pAsk = phase(t, 0.35, 0.6);
  const pOk = phase(t, 0.67, 0.92);

  const envDiff = envelope(pDiff, 0.16, 0.22);
  const envAsk = envelope(pAsk, 0.16, 0.22);
  const envOk = envelope(pOk, 0.16, 0.22);

  const diffPos = cubicBezier(easeInOut(pDiff), D1_TOP[0], D1_TOP[1], D1_TOP[2], D1_TOP[3]);
  const askPos = cubicBezier(easeInOut(pAsk), D1_BOT[0], D1_BOT[1], D1_BOT[2], D1_BOT[3]);
  const okPos = cubicBezier(easeInOut(pOk), D1_BOT[3], D1_BOT[2], D1_BOT[1], D1_BOT[0]);

  const colleagueGlow = pulse(t, 0.24, 0.39);
  const phoneGlow = pulse(t, 0.55, 0.7);
  const devGlow = pulse(t, 0.87, 0.99);

  return (
    <FigureCanvas ariaLabel={copy.aria} figRef={ref}>
      <svg className="ed-svg" viewBox="0 0 680 156">
        <path
          d="M 188 78 C 308 78, 372 40, 492 40"
          fill="none"
          stroke="var(--ed-line)"
          strokeWidth={1.25}
        />
        <path
          d="M 188 78 C 308 78, 372 116, 492 116"
          fill="none"
          stroke="var(--ed-line)"
          strokeWidth={1.25}
        />

        <path
          d="M 188 78 C 308 78, 372 40, 492 40"
          fill="none"
          opacity={envDiff}
          stroke="var(--ed-accent-line)"
          strokeWidth={1.55}
        />
        <path
          d="M 188 78 C 308 78, 372 116, 492 116"
          fill="none"
          opacity={Math.max(envAsk, envOk)}
          stroke="var(--ed-accent-line)"
          strokeWidth={1.55}
        />

        <circle cx={188} cy={78} fill="var(--ed-line-strong)" r={2.5} />
        <circle cx={492} cy={40} fill="var(--ed-line-strong)" r={2.5} />
        <circle cx={492} cy={116} fill="var(--ed-line-strong)" r={2.5} />

        {/* Left: Dev machine · ACP */}
        <rect
          fill="var(--ed-fill)"
          height={60}
          rx={10}
          stroke="var(--ed-line-strong)"
          strokeWidth={1.25}
          width={172}
          x={16}
          y={48}
        />
        <rect
          fill="var(--ed-accent-soft)"
          height={60}
          opacity={devGlow}
          rx={10}
          stroke="var(--ed-accent-line)"
          strokeWidth={1.35}
          width={172}
          x={16}
          y={48}
        />
        <text
          fill="var(--ed-ink)"
          fontSize={13.5}
          fontWeight={560}
          textAnchor="middle"
          x={102}
          y={75}
        >
          {copy.devMachine}
        </text>
        <text
          className="ed-mono"
          fill="var(--ed-muted)"
          fontSize={11}
          textAnchor="middle"
          x={102}
          y={94}
        >
          ACP
        </text>

        {/* Top right: Colleague */}
        <rect
          fill="var(--ed-fill)"
          height={48}
          rx={10}
          stroke="var(--ed-line)"
          strokeWidth={1.25}
          width={172}
          x={492}
          y={16}
        />
        <rect
          fill="var(--ed-accent-soft)"
          height={48}
          opacity={colleagueGlow}
          rx={10}
          stroke="var(--ed-accent-line)"
          strokeWidth={1.35}
          width={172}
          x={492}
          y={16}
        />
        <text
          fill="var(--ed-ink)"
          fontSize={13}
          fontWeight={520}
          textAnchor="middle"
          x={578}
          y={45}
        >
          {copy.colleague}
        </text>

        {/* Bottom right: Phone */}
        <rect
          fill="var(--ed-fill)"
          height={48}
          rx={10}
          stroke="var(--ed-line)"
          strokeWidth={1.25}
          width={172}
          x={492}
          y={92}
        />
        <rect
          fill="var(--ed-accent-soft)"
          height={48}
          opacity={phoneGlow}
          rx={10}
          stroke="var(--ed-accent-line)"
          strokeWidth={1.35}
          width={172}
          x={492}
          y={92}
        />
        <text
          fill="var(--ed-ink)"
          fontSize={13}
          fontWeight={520}
          textAnchor="middle"
          x={578}
          y={121}
        >
          {copy.phone}
        </text>

        {envDiff > 0.005 ? (
          <g
            opacity={envDiff}
            transform={`translate(${diffPos[0]}, ${diffPos[1]}) scale(${0.86 + 0.14 * envDiff})`}
          >
            <rect
              fill="hsl(var(--landing-bg))"
              height={22}
              rx={11}
              stroke="var(--ed-accent)"
              strokeWidth={1.3}
              width={44}
              x={-22}
              y={-11}
            />
            <text
              className="ed-mono"
              fill="var(--ed-accent)"
              fontSize={10.5}
              fontWeight={600}
              textAnchor="middle"
              y={3.5}
            >
              {copy.diffSignal}
            </text>
          </g>
        ) : null}

        {envAsk > 0.005 ? (
          <g
            opacity={envAsk}
            transform={`translate(${askPos[0]}, ${askPos[1]}) scale(${0.86 + 0.14 * envAsk})`}
          >
            <rect
              fill="hsl(var(--landing-bg))"
              height={22}
              rx={11}
              stroke="var(--ed-accent)"
              strokeWidth={1.3}
              width={56}
              x={-28}
              y={-11}
            />
            <text
              fill="var(--ed-accent)"
              fontSize={10.5}
              fontWeight={600}
              textAnchor="middle"
              y={3.5}
            >
              {copy.askSignal}
            </text>
          </g>
        ) : null}

        {envOk > 0.005 ? (
          <g
            opacity={envOk}
            transform={`translate(${okPos[0]}, ${okPos[1]}) scale(${0.82 + 0.18 * envOk})`}
          >
            <circle cx={0} cy={0} fill="var(--ed-accent)" r={10} />
            <path
              d="M -3.5 0.2 L -1 2.8 L 3.8 -2.5"
              fill="none"
              stroke="hsl(var(--landing-bg))"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.8}
            />
          </g>
        ) : null}
      </svg>
    </FigureCanvas>
  );
}

/* ============================================================================
 * 2a. How an offline conflict happens: two minimalist document editors with
 *     real moving typing cursors editing the same line (A online, B offline)
 * ============================================================================ */
const DOC_BASE = ['h', 'e', 'l', 'l', 'o'] as const;
const DOC_ADD_A = [' ', 'w', 'o', 'r', 'l', 'd'] as const;
const DOC_ADD_B = [' ', 't', 'e', 'a', 'm'] as const;
const DOC_STEP = 8.2;

export function OfflineConflictDiagram({ locale = 'zh' }: { locale?: DiagramLocale }) {
  const copy = getDiagramCopy(locale).d2a;
  const { ref, t } = useTimelineLoop(7800, 0.78);

  const cycleFade = 1 - easeInOut(phase(t, 0.88, 0.98));

  // Real character-by-character typing progress for Member A (online) and Member B (offline)
  const typeA = phase(t, 0.06, 0.3) * DOC_ADD_A.length;
  const typeB = phase(t, 0.1, 0.36) * DOC_ADD_B.length;
  // Advance cursor strictly ahead of each newly typed glyph (never intersecting a fading character)
  const cursorACols = DOC_BASE.length + Math.min(DOC_ADD_A.length, Math.ceil(typeA));
  const cursorBCols = DOC_BASE.length + Math.min(DOC_ADD_B.length, Math.ceil(typeB));
  const cursorCycle = easeInOut(phase(t, 0, 0.05)) * cycleFade;
  const blinkA = (0.55 + 0.45 * Math.sin(t * Math.PI * 16)) * cursorCycle;
  const blinkB = (0.55 + 0.45 * Math.sin((t + 0.15) * Math.PI * 16)) * cursorCycle;

  // Beat 2 (0.31..0.46): Member A pushes edit packet to server -> server line 2 updates to "hello world"
  const pushAP = phase(t, 0.31, 0.46);
  const pushAEnv = envelope(pushAP, 0.2, 0.24);
  const pushAX = 202 + (234 - 202) * easeInOut(pushAP);
  const serverHasA = easeInOut(phase(t, 0.43, 0.5)) * cycleFade;
  const serverSaveGlow = pulse(t, 0.42, 0.54);

  // Beat 3 (0.50..0.56): Member B reconnects; Beat 4 (0.56..0.70): pushes edit packet to server
  const reconnectMix = easeInOut(phase(t, 0.5, 0.56)) * cycleFade;
  const offlineLabelOp = easeInOut(phase(t, 0, 0.06)) * (1 - easeInOut(phase(t, 0.48, 0.54)));
  const pushBP = phase(t, 0.56, 0.7);
  const pushBEnv = envelope(pushBP, 0.2, 0.24);
  const pushBX = 478 - (478 - 446) * easeInOut(pushBP);

  // Beat 5 (0.72..0.88): Non-overlapping exit of "hello world" -> kinetic collision of "world" / "team"
  const hitActive = t >= 0.72;
  const hitU = phase(t, 0.72, 0.87);
  const recoil = hitActive ? Math.sin(hitU * Math.PI * 2.2) * Math.exp(-hitU * 4.2) * 5 : 0;
  const serverQuietExit = 1 - easeInOut(phase(t, 0.68, 0.72)) * cycleFade;
  const clashMix = easeOut(phase(t, 0.72, 0.78)) * cycleFade;
  const tilt = hitActive ? easeOut(phase(t, 0.72, 0.8)) * 3.8 : 0;
  const sparkEnv = envelope(phase(t, 0.71, 0.85), 0.14, 0.6);

  // Shared helper values for the 3 minimalist document panes
  const docY = 20;
  const docH = 122;
  const headerBottom = 50;
  const wireY = 92;

  return (
    <FigureCanvas ariaLabel={copy.aria} figRef={ref}>
      <svg className="ed-svg" viewBox="0 0 680 160">
        {/* Left wire (Member A <-> Server, always online) */}
        <line
          stroke="var(--ed-line-strong)"
          strokeWidth={1.25}
          x1={188}
          x2={248}
          y1={wireY}
          y2={wireY}
        />
        <line
          opacity={pushAEnv}
          stroke="var(--ed-accent-line)"
          strokeWidth={1.6}
          x1={188}
          x2={248}
          y1={wireY}
          y2={wireY}
        />

        {/* Right wire (Server <-> Member B: broken offline -> solid on reconnect) */}
        <g opacity={1 - reconnectMix} stroke="var(--ed-line-strong)" strokeWidth={1.2}>
          <line strokeDasharray="3 3.5" x1={432} x2={455} y1={wireY} y2={wireY} />
          <line strokeDasharray="3 3.5" x1={469} x2={492} y1={wireY} y2={wireY} />
          <line x1={458} x2={466} y1={wireY - 6} y2={wireY + 6} />
        </g>
        <line
          opacity={reconnectMix}
          stroke="var(--ed-line-strong)"
          strokeWidth={1.25}
          x1={432}
          x2={492}
          y1={wireY}
          y2={wireY}
        />
        <line
          opacity={pushBEnv}
          stroke="var(--ed-warn-line)"
          strokeWidth={1.6}
          x1={432}
          x2={492}
          y1={wireY}
          y2={wireY}
        />
        <text
          fill="var(--ed-muted)"
          fontSize={10.5}
          fontWeight={500}
          opacity={offlineLabelOp}
          textAnchor="middle"
          x={462}
          y={wireY - 16}
        >
          {copy.offline}
        </text>

        {/* ================= LEFT DOCUMENT: MEMBER A (ONLINE + LIVE CURSOR) ================= */}
        <g>
          <rect
            fill="var(--ed-fill)"
            height={docH}
            rx={10}
            stroke="var(--ed-line-strong)"
            strokeWidth={1.2}
            width={176}
            x={12}
            y={docY}
          />
          <line
            stroke="var(--ed-line)"
            strokeWidth={1}
            x1={12}
            x2={188}
            y1={headerBottom}
            y2={headerBottom}
          />
          <line
            stroke="var(--ed-line)"
            strokeWidth={1}
            x1={38}
            x2={38}
            y1={headerBottom}
            y2={docY + docH}
          />
          <text
            fill="var(--ed-ink)"
            fontSize={12}
            fontWeight={560}
            textAnchor="middle"
            x={100}
            y={39}
          >
            {copy.memberA}
          </text>

          {/* Line numbers 1, 2, 3 */}
          <text
            className="ed-mono"
            fill="var(--ed-faint)"
            fontSize={9.5}
            textAnchor="middle"
            x={25}
            y={73}
          >
            1
          </text>
          <text
            className="ed-mono"
            fill="var(--ed-accent)"
            fontSize={9.5}
            textAnchor="middle"
            x={25}
            y={99}
          >
            2
          </text>
          <text
            className="ed-mono"
            fill="var(--ed-faint)"
            fontSize={9.5}
            textAnchor="middle"
            x={25}
            y={125}
          >
            3
          </text>

          {/* Subtle context lines 1 & 3 */}
          <rect
            fill="var(--ed-line-strong)"
            height={5}
            opacity={0.42}
            rx={2.5}
            width={74}
            x={47}
            y={67}
          />
          <rect
            fill="var(--ed-line-strong)"
            height={5}
            opacity={0.32}
            rx={2.5}
            width={54}
            x={47}
            y={119}
          />

          {/* Active line 2 highlight */}
          <rect
            fill="var(--ed-accent-soft)"
            height={22}
            opacity={0.75}
            rx={4}
            width={136}
            x={43}
            y={84}
          />

          {/* Base "hello" + live typed " world" on exact monospace grid */}
          {DOC_BASE.map((ch, i) => (
            <text
              className="ed-mono"
              fill="var(--ed-ink)"
              fontSize={11.5}
              key={`a-b-${i}`}
              x={48 + i * DOC_STEP}
              y={99}
            >
              {ch}
            </text>
          ))}
          {DOC_ADD_A.map((ch, i) => {
            const charOp = easeOut(phase(typeA, i, i + 0.32)) * cycleFade;
            if (charOp <= 0.005) return null;
            return (
              <text
                className="ed-mono"
                fill="var(--ed-accent)"
                fontSize={11.5}
                fontWeight={580}
                key={`a-t-${i}`}
                opacity={charOp}
                x={48 + (DOC_BASE.length + i) * DOC_STEP}
                y={99}
              >
                {ch}
              </text>
            );
          })}

          {/* Real vertical typing cursor advancing behind each letter */}
          <g opacity={blinkA}>
            <line
              stroke="var(--ed-accent)"
              strokeWidth={1.7}
              x1={48 + cursorACols * DOC_STEP + 1}
              x2={48 + cursorACols * DOC_STEP + 1}
              y1={87}
              y2={103}
            />
            <circle cx={48 + cursorACols * DOC_STEP + 1} cy={86} fill="var(--ed-accent)" r={2} />
          </g>
        </g>

        {/* ================= CENTER DOCUMENT: SERVER ================= */}
        <g>
          <rect
            fill="var(--ed-fill)"
            height={docH}
            rx={10}
            stroke="var(--ed-line-strong)"
            strokeWidth={1.2}
            width={184}
            x={248}
            y={docY}
          />
          <rect
            fill="var(--ed-accent-soft)"
            height={docH}
            opacity={serverSaveGlow * 0.65}
            rx={10}
            stroke="var(--ed-accent-line)"
            strokeWidth={1.3}
            width={184}
            x={248}
            y={docY}
          />
          <rect
            fill="var(--ed-warn-soft)"
            height={docH}
            opacity={clashMix}
            rx={10}
            stroke="var(--ed-warn-line)"
            strokeWidth={1.35}
            width={184}
            x={248}
            y={docY}
          />
          <line
            stroke="var(--ed-line)"
            strokeWidth={1}
            x1={248}
            x2={432}
            y1={headerBottom}
            y2={headerBottom}
          />
          <line
            stroke="var(--ed-line)"
            strokeWidth={1}
            x1={274}
            x2={274}
            y1={headerBottom}
            y2={docY + docH}
          />
          <text
            fill="var(--ed-ink)"
            fontSize={12}
            fontWeight={560}
            textAnchor="middle"
            x={340}
            y={39}
          >
            {copy.server}
          </text>

          {/* Line numbers 1, 2, 3 */}
          <text
            className="ed-mono"
            fill="var(--ed-faint)"
            fontSize={9.5}
            textAnchor="middle"
            x={261}
            y={73}
          >
            1
          </text>
          <text
            className="ed-mono"
            fill={clashMix > 0.3 ? 'var(--ed-warn)' : 'var(--ed-faint)'}
            fontSize={9.5}
            textAnchor="middle"
            x={261}
            y={99}
          >
            2
          </text>
          <text
            className="ed-mono"
            fill="var(--ed-faint)"
            fontSize={9.5}
            textAnchor="middle"
            x={261}
            y={125}
          >
            3
          </text>

          {/* Subtle context lines 1 & 3 */}
          <rect
            fill="var(--ed-line-strong)"
            height={5}
            opacity={0.42}
            rx={2.5}
            width={78}
            x={283}
            y={67}
          />
          <rect
            fill="var(--ed-line-strong)"
            height={5}
            opacity={0.32}
            rx={2.5}
            width={58}
            x={283}
            y={119}
          />

          {/* Quiet server line 2: "hello" -> "hello world" */}
          <g opacity={serverQuietExit}>
            <rect
              fill="var(--ed-accent-soft)"
              height={22}
              opacity={serverHasA * 0.65}
              rx={4}
              width={142}
              x={279}
              y={84}
            />
            {DOC_BASE.map((ch, i) => (
              <text
                className="ed-mono"
                fill="var(--ed-ink)"
                fontSize={11.5}
                key={`s-b-${i}`}
                x={284 + i * DOC_STEP}
                y={99}
              >
                {ch}
              </text>
            ))}
            {DOC_ADD_A.map((ch, i) => (
              <text
                className="ed-mono"
                fill="var(--ed-accent)"
                fontSize={11.5}
                fontWeight={580}
                key={`s-a-${i}`}
                opacity={serverHasA}
                x={284 + (DOC_BASE.length + i) * DOC_STEP}
                y={99}
              >
                {ch}
              </text>
            ))}
          </g>

          {/* Server line 2 conflict: "world" and "team" jam head-on with sculptural fracture slash */}
          {clashMix > 0.005 ? (
            <g opacity={clashMix}>
              <g transform={`translate(${316 - recoil}, 95) rotate(${-tilt})`}>
                <rect
                  fill="hsl(var(--landing-bg))"
                  height={24}
                  rx={5}
                  stroke="var(--ed-warn-line)"
                  strokeWidth={1.2}
                  width={54}
                  x={-27}
                  y={-12}
                />
                <text
                  className="ed-mono"
                  fill="var(--ed-warn)"
                  fontSize={10.5}
                  fontWeight={600}
                  textAnchor="middle"
                  y={3.5}
                >
                  world
                </text>
              </g>
              <g transform={`translate(${384 + recoil}, 95) rotate(${tilt})`}>
                <rect
                  fill="hsl(var(--landing-bg))"
                  height={24}
                  rx={5}
                  stroke="var(--ed-warn-line)"
                  strokeWidth={1.2}
                  width={52}
                  x={-26}
                  y={-12}
                />
                <text
                  className="ed-mono"
                  fill="var(--ed-warn)"
                  fontSize={10.5}
                  fontWeight={600}
                  textAnchor="middle"
                  y={3.5}
                >
                  team
                </text>
              </g>
              <line
                stroke="var(--ed-warn)"
                strokeLinecap="round"
                strokeWidth={1.6}
                x1={353}
                x2={347}
                y1={81}
                y2={109}
              />
            </g>
          ) : null}
          {sparkEnv > 0.005 ? (
            <g opacity={sparkEnv} stroke="var(--ed-warn)" strokeLinecap="round" strokeWidth={1.25}>
              <line x1={346} x2={342} y1={78} y2={72} />
              <line x1={354} x2={358} y1={78} y2={72} />
              <line x1={346} x2={342} y1={112} y2={118} />
              <line x1={354} x2={358} y1={112} y2={118} />
            </g>
          ) : null}
        </g>

        {/* ================= RIGHT DOCUMENT: MEMBER B (OFFLINE + LIVE CURSOR) ================= */}
        <g>
          <rect
            fill="var(--ed-fill)"
            height={docH}
            opacity={1 - reconnectMix}
            rx={10}
            stroke="var(--ed-line-strong)"
            strokeDasharray="4 4"
            strokeWidth={1.2}
            width={176}
            x={492}
            y={docY}
          />
          <rect
            fill="var(--ed-fill)"
            height={docH}
            opacity={reconnectMix}
            rx={10}
            stroke="var(--ed-line-strong)"
            strokeWidth={1.2}
            width={176}
            x={492}
            y={docY}
          />
          <line
            stroke="var(--ed-line)"
            strokeWidth={1}
            x1={492}
            x2={668}
            y1={headerBottom}
            y2={headerBottom}
          />
          <line
            stroke="var(--ed-line)"
            strokeWidth={1}
            x1={518}
            x2={518}
            y1={headerBottom}
            y2={docY + docH}
          />
          <text
            fill="var(--ed-ink)"
            fontSize={12}
            fontWeight={560}
            textAnchor="middle"
            x={580}
            y={39}
          >
            {copy.memberB}
          </text>

          {/* Line numbers 1, 2, 3 */}
          <text
            className="ed-mono"
            fill="var(--ed-faint)"
            fontSize={9.5}
            textAnchor="middle"
            x={505}
            y={73}
          >
            1
          </text>
          <text
            className="ed-mono"
            fill="var(--ed-warn)"
            fontSize={9.5}
            textAnchor="middle"
            x={505}
            y={99}
          >
            2
          </text>
          <text
            className="ed-mono"
            fill="var(--ed-faint)"
            fontSize={9.5}
            textAnchor="middle"
            x={505}
            y={125}
          >
            3
          </text>

          {/* Subtle context lines 1 & 3 */}
          <rect
            fill="var(--ed-line-strong)"
            height={5}
            opacity={0.42}
            rx={2.5}
            width={74}
            x={527}
            y={67}
          />
          <rect
            fill="var(--ed-line-strong)"
            height={5}
            opacity={0.32}
            rx={2.5}
            width={54}
            x={527}
            y={119}
          />

          {/* Active line 2 highlight */}
          <rect
            fill="var(--ed-warn-soft)"
            height={22}
            opacity={0.75}
            rx={4}
            width={136}
            x={523}
            y={84}
          />

          {/* Base "hello" + live typed " team" on exact monospace grid */}
          {DOC_BASE.map((ch, i) => (
            <text
              className="ed-mono"
              fill="var(--ed-ink)"
              fontSize={11.5}
              key={`b-b-${i}`}
              x={528 + i * DOC_STEP}
              y={99}
            >
              {ch}
            </text>
          ))}
          {DOC_ADD_B.map((ch, i) => {
            const charOp = easeOut(phase(typeB, i, i + 0.32)) * cycleFade;
            if (charOp <= 0.005) return null;
            return (
              <text
                className="ed-mono"
                fill="var(--ed-warn)"
                fontSize={11.5}
                fontWeight={580}
                key={`b-t-${i}`}
                opacity={charOp}
                x={528 + (DOC_BASE.length + i) * DOC_STEP}
                y={99}
              >
                {ch}
              </text>
            );
          })}

          {/* Real vertical typing cursor advancing behind each letter while offline */}
          <g opacity={blinkB}>
            <line
              stroke="var(--ed-warn)"
              strokeWidth={1.7}
              x1={528 + cursorBCols * DOC_STEP + 1}
              x2={528 + cursorBCols * DOC_STEP + 1}
              y1={87}
              y2={103}
            />
            <circle cx={528 + cursorBCols * DOC_STEP + 1} cy={86} fill="var(--ed-warn)" r={2} />
          </g>
        </g>

        {/* Minimalist edit-patch capsules gliding across left & right wires */}
        {pushAEnv > 0.005 ? (
          <g
            opacity={pushAEnv}
            transform={`translate(${pushAX}, ${wireY}) scale(${0.86 + 0.14 * pushAEnv})`}
          >
            <rect
              fill="hsl(var(--landing-bg))"
              height={16}
              rx={8}
              stroke="var(--ed-accent)"
              strokeWidth={1.25}
              width={26}
              x={-13}
              y={-8}
            />
            <line
              stroke="var(--ed-accent)"
              strokeLinecap="round"
              strokeWidth={1.5}
              x1={-6}
              x2={6}
              y1={0}
              y2={0}
            />
          </g>
        ) : null}
        {pushBEnv > 0.005 ? (
          <g
            opacity={pushBEnv}
            transform={`translate(${pushBX}, ${wireY}) scale(${0.86 + 0.14 * pushBEnv})`}
          >
            <rect
              fill="hsl(var(--landing-bg))"
              height={16}
              rx={8}
              stroke="var(--ed-warn)"
              strokeWidth={1.25}
              width={26}
              x={-13}
              y={-8}
            />
            <line
              stroke="var(--ed-warn)"
              strokeLinecap="round"
              strokeWidth={1.5}
              x1={-6}
              x2={6}
              y1={0}
              y2={0}
            />
          </g>
        ) : null}
      </svg>
    </FigureCanvas>
  );
}

/* ============================================================================
 * 2. Top-vs-Bottom Contrast: Kinetic Git Collision vs CRDT Graceful Convergence
 * ============================================================================ */
export function GitVsCrdtDiagram({ locale = 'zh' }: { locale?: DiagramLocale }) {
  const copy = getDiagramCopy(locale).d2;
  const { ref, t } = useTimelineLoop(5800, 0.72);

  const cycleFade = 1 - easeInOut(phase(t, 0.87, 0.97));

  // Shared offline local edit phase (0.04..0.18)
  const localRaw = easeOut(phase(t, 0.04, 0.18));
  const localU = localRaw * cycleFade;

  // --- TOP: Kinetic head-on collision + damped recoil + crisp fracture ---
  const approachP = phase(t, 0.24, 0.44);
  const approachU = easeInOut(approachP);
  const hitU = phase(t, 0.44, 0.66);
  const hitActive = t >= 0.44;
  const recoil = hitActive ? Math.sin(hitU * Math.PI * 2.2) * Math.exp(-hitU * 4.2) * 8 : 0;
  const settleGap = hitActive ? easeOut(phase(t, 0.44, 0.56)) * 4 : 0;

  const gitTileFade = easeOut(phase(t, 0.24, 0.3)) * cycleFade;
  const gitBX = 204 + (313 - 204) * approachU - settleGap - recoil;
  const gitCX = 476 - (476 - 367) * approachU + settleGap + recoil;
  const tilt = hitActive ? easeOut(phase(t, 0.44, 0.54)) * 4.5 : 0;
  const fractureMix = easeOut(phase(t, 0.44, 0.54)) * cycleFade;
  const sparkEnv = envelope(phase(t, 0.43, 0.64), 0.14, 0.65);

  // --- BOTTOM: CRDT automatic convergence ---
  const linkMix = easeInOut(phase(t, 0.24, 0.32)) * cycleFade;
  const flyP = phase(t, 0.3, 0.62);
  const flyU = easeInOut(flyP);
  const flyEnv = envelope(flyP, 0.16, 0.22);
  const landedMix = easeOut(phase(t, 0.56, 0.68)) * cycleFade;

  const cSlot0 = 212;
  const cSlot1 = 248;
  const cSlot2 = 284;
  const rightCY = cSlot1 + (cSlot2 - cSlot1) * easeInOut(phase(t, 0.38, 0.6));

  const flyB = cubicBezier(flyU, [114, cSlot1], [268, 178], [412, 178], [566, cSlot1]);
  const flyC = cubicBezier(flyU, [566, cSlot1], [412, 314], [268, 314], [114, cSlot2]);

  // Strictly non-overlapping sequential label fades (zero double-vision text or pop-in!)
  const offlineLabelOp = easeInOut(phase(t, 0, 0.06)) * (1 - easeInOut(phase(t, 0.22, 0.27)));
  const syncLabelOp = easeInOut(phase(t, 0.29, 0.34)) * (1 - easeInOut(phase(t, 0.56, 0.61)));
  const sameLabelOp = easeInOut(phase(t, 0.63, 0.69)) * cycleFade;

  return (
    <FigureCanvas ariaLabel={copy.aria} figRef={ref}>
      <svg className="ed-svg" viewBox="0 0 680 326">
        {/* ================= TOP HALF: GIT COLLISION ================= */}
        <text fill="var(--ed-ink)" fontSize={12.5} fontWeight={600} x={24} y={18}>
          {copy.gitTitle}
        </text>

        {/* Left & Right Git peers */}
        {[24, 488].map((x) => (
          <rect
            fill="none"
            height={86}
            key={x}
            rx={10}
            stroke="var(--ed-line)"
            strokeWidth={1.2}
            width={168}
            x={x}
            y={32}
          />
        ))}

        {/* Lines pointing into shared merge slot */}
        <line stroke="var(--ed-line)" strokeWidth={1.15} x1={192} x2={256} y1={75} y2={75} />
        <line stroke="var(--ed-line)" strokeWidth={1.15} x1={424} x2={488} y1={75} y2={75} />

        {/* Git base A on both sides */}
        {[108, 572].map((cx) => (
          <g key={cx} transform={`translate(${cx}, 54)`}>
            <rect
              fill="var(--ed-fill)"
              height={24}
              rx={5}
              stroke="var(--ed-line)"
              strokeWidth={1}
              width={140}
              x={-70}
              y={-12}
            />
            <text
              className="ed-mono"
              fill="var(--ed-muted)"
              fontSize={11.5}
              textAnchor="middle"
              y={4}
            >
              A
            </text>
          </g>
        ))}

        {/* Git left B & right C */}
        <g opacity={localU} transform={`translate(108, ${90 + (1 - localRaw) * 6})`}>
          <rect
            fill="var(--ed-accent-soft)"
            height={24}
            rx={5}
            stroke="var(--ed-accent-line)"
            strokeWidth={1}
            width={140}
            x={-70}
            y={-12}
          />
          <text
            className="ed-mono"
            fill="var(--ed-accent)"
            fontSize={11.5}
            fontWeight={600}
            textAnchor="middle"
            y={4}
          >
            B
          </text>
        </g>
        <g opacity={localU} transform={`translate(572, ${90 + (1 - localRaw) * 6})`}>
          <rect
            fill="var(--ed-fill-mid)"
            height={24}
            rx={5}
            stroke="var(--ed-line-strong)"
            strokeWidth={1}
            width={140}
            x={-70}
            y={-12}
          />
          <text
            className="ed-mono"
            fill="var(--ed-ink)"
            fontSize={11.5}
            fontWeight={600}
            textAnchor="middle"
            y={4}
          >
            C
          </text>
        </g>

        {/* Center merge slot frame — fractures cleanly on impact */}
        <rect
          fill="var(--ed-fill)"
          height={54}
          rx={9}
          stroke="var(--ed-line)"
          strokeDasharray="3 3"
          strokeWidth={1.1}
          width={168}
          x={256}
          y={48}
        />
        <rect
          fill="var(--ed-warn-soft)"
          height={54}
          opacity={fractureMix}
          rx={9}
          stroke="var(--ed-warn-line)"
          strokeDasharray="5 4"
          strokeWidth={1.3}
          width={168}
          x={256}
          y={48}
        />

        {/* Head-on colliding tiles B and C — physically recoil & jam tilted */}
        {gitTileFade > 0.005 ? (
          <>
            <g opacity={gitTileFade} transform={`translate(${gitBX}, 75) rotate(${-tilt})`}>
              <rect
                fill="hsl(var(--landing-bg))"
                height={26}
                rx={6}
                stroke={hitActive ? 'var(--ed-warn-line)' : 'var(--ed-accent)'}
                strokeWidth={1.25}
                width={44}
                x={-22}
                y={-13}
              />
              <text
                className="ed-mono"
                fill={hitActive ? 'var(--ed-warn)' : 'var(--ed-accent)'}
                fontSize={11.5}
                fontWeight={620}
                textAnchor="middle"
                y={4}
              >
                B
              </text>
            </g>
            <g opacity={gitTileFade} transform={`translate(${gitCX}, 75) rotate(${tilt})`}>
              <rect
                fill="hsl(var(--landing-bg))"
                height={26}
                rx={6}
                stroke={hitActive ? 'var(--ed-warn-line)' : 'var(--ed-ink)'}
                strokeWidth={1.25}
                width={44}
                x={-22}
                y={-13}
              />
              <text
                className="ed-mono"
                fill={hitActive ? 'var(--ed-warn)' : 'var(--ed-ink)'}
                fontSize={11.5}
                fontWeight={620}
                textAnchor="middle"
                y={4}
              >
                C
              </text>
            </g>
          </>
        ) : null}

        {/* Minimal sculptural fracture slash + radiating impact spark ticks at x=340 */}
        {fractureMix > 0.005 ? (
          <g opacity={fractureMix} stroke="var(--ed-warn)" strokeLinecap="round">
            <line strokeWidth={1.65} x1={343.5} x2={336.5} y1={59} y2={91} />
          </g>
        ) : null}
        {sparkEnv > 0.005 ? (
          <g opacity={sparkEnv} stroke="var(--ed-warn)" strokeLinecap="round" strokeWidth={1.3}>
            <line x1={336} x2={331} y1={54} y2={46} />
            <line x1={345} x2={350} y1={54} y2={46} />
            <line x1={335} x2={330} y1={96} y2={104} />
            <line x1={344} x2={349} y1={96} y2={104} />
          </g>
        ) : null}

        {/* ================= QUIET DIVIDER ================= */}
        <line stroke="var(--ed-line)" strokeWidth={1} x1={24} x2={656} y1={142} y2={142} />

        {/* ================= BOTTOM HALF: CRDT CONVERGENCE ================= */}
        <text fill="var(--ed-accent)" fontSize={12.5} fontWeight={620} x={24} y={170}>
          {copy.crdtTitle}
        </text>

        {/* CRDT containers */}
        {[24, 476].map((x) => (
          <g key={x}>
            <rect
              fill="none"
              height={122}
              rx={10}
              stroke="var(--ed-line)"
              strokeWidth={1.2}
              width={180}
              x={x}
              y={188}
            />
            <rect
              fill="none"
              height={122}
              opacity={landedMix}
              rx={10}
              stroke="var(--ed-accent-line)"
              strokeWidth={1.3}
              width={180}
              x={x}
              y={188}
            />
          </g>
        ))}

        {/* Center status text */}
        <text
          fill="var(--ed-muted)"
          fontSize={11.5}
          fontWeight={500}
          opacity={offlineLabelOp}
          textAnchor="middle"
          x={340}
          y={232}
        >
          {copy.offline}
        </text>
        <text
          fill="var(--ed-muted)"
          fontSize={11.5}
          fontWeight={500}
          opacity={syncLabelOp}
          textAnchor="middle"
          x={340}
          y={232}
        >
          {copy.syncing}
        </text>
        <text
          fill="var(--ed-accent)"
          fontSize={11.5}
          fontWeight={540}
          opacity={sameLabelOp}
          textAnchor="middle"
          x={340}
          y={232}
        >
          {copy.same}
        </text>

        {/* Center link broken -> solid */}
        <g opacity={1 - linkMix} stroke="var(--ed-line-strong)" strokeWidth={1.2}>
          <line strokeDasharray="3 4" x1={218} x2={326} y1={248} y2={248} />
          <line strokeDasharray="3 4" x1={354} x2={462} y1={248} y2={248} />
          <line x1={335} x2={345} y1={242} y2={254} />
        </g>
        <line
          opacity={linkMix}
          stroke="var(--ed-line-strong)"
          strokeWidth={1.25}
          x1={218}
          x2={462}
          y1={248}
          y2={248}
        />
        <line
          opacity={landedMix}
          stroke="var(--ed-accent-line)"
          strokeWidth={1.45}
          x1={218}
          x2={462}
          y1={248}
          y2={248}
        />

        {/* CRDT base A */}
        {[114, 566].map((cx) => (
          <g key={cx} transform={`translate(${cx}, ${cSlot0})`}>
            <rect
              fill="var(--ed-fill)"
              height={26}
              rx={5}
              stroke="var(--ed-line)"
              strokeWidth={1}
              width={152}
              x={-76}
              y={-13}
            />
            <text
              className="ed-mono"
              fill="var(--ed-muted)"
              fontSize={11.5}
              textAnchor="middle"
              y={4}
            >
              A
            </text>
          </g>
        ))}

        {/* CRDT local B & C */}
        <g opacity={localU} transform={`translate(114, ${cSlot1 + (1 - localRaw) * 8})`}>
          <rect
            fill="var(--ed-accent-soft)"
            height={26}
            rx={5}
            stroke="var(--ed-accent-line)"
            strokeWidth={1.1}
            width={152}
            x={-76}
            y={-13}
          />
          <text
            className="ed-mono"
            fill="var(--ed-accent)"
            fontSize={11.5}
            fontWeight={600}
            textAnchor="middle"
            y={4}
          >
            B
          </text>
        </g>
        <g opacity={localU} transform={`translate(566, ${rightCY + (1 - localRaw) * 8})`}>
          <rect
            fill="var(--ed-fill-mid)"
            height={26}
            rx={5}
            stroke="var(--ed-line-strong)"
            strokeWidth={1.1}
            width={152}
            x={-76}
            y={-13}
          />
          <text
            className="ed-mono"
            fill="var(--ed-ink)"
            fontSize={11.5}
            fontWeight={600}
            textAnchor="middle"
            y={4}
          >
            C
          </text>
        </g>

        {/* CRDT landed remote B & C */}
        {landedMix > 0.005 ? (
          <>
            <g opacity={landedMix} transform={`translate(566, ${cSlot1})`}>
              <rect
                fill="var(--ed-accent-soft)"
                height={26}
                rx={5}
                stroke="var(--ed-accent-line)"
                strokeWidth={1.1}
                width={152}
                x={-76}
                y={-13}
              />
              <text
                className="ed-mono"
                fill="var(--ed-accent)"
                fontSize={11.5}
                fontWeight={600}
                textAnchor="middle"
                y={4}
              >
                B
              </text>
            </g>
            <g opacity={landedMix} transform={`translate(114, ${cSlot2})`}>
              <rect
                fill="var(--ed-fill-mid)"
                height={26}
                rx={5}
                stroke="var(--ed-line-strong)"
                strokeWidth={1.1}
                width={152}
                x={-76}
                y={-13}
              />
              <text
                className="ed-mono"
                fill="var(--ed-ink)"
                fontSize={11.5}
                fontWeight={600}
                textAnchor="middle"
                y={4}
              >
                C
              </text>
            </g>
          </>
        ) : null}

        {/* CRDT flying B & C with smooth fade envelopes */}
        {flyEnv > 0.005 ? (
          <>
            <g
              opacity={flyEnv}
              transform={`translate(${flyB[0]}, ${flyB[1]}) scale(${0.86 + 0.14 * flyEnv})`}
            >
              <rect
                fill="hsl(var(--landing-bg))"
                height={22}
                rx={5}
                stroke="var(--ed-accent)"
                strokeWidth={1.3}
                width={40}
                x={-20}
                y={-11}
              />
              <text
                className="ed-mono"
                fill="var(--ed-accent)"
                fontSize={11}
                fontWeight={650}
                textAnchor="middle"
                y={4}
              >
                B
              </text>
            </g>
            <g
              opacity={flyEnv}
              transform={`translate(${flyC[0]}, ${flyC[1]}) scale(${0.86 + 0.14 * flyEnv})`}
            >
              <rect
                fill="hsl(var(--landing-bg))"
                height={22}
                rx={5}
                stroke="var(--ed-ink)"
                strokeWidth={1.25}
                width={40}
                x={-20}
                y={-11}
              />
              <text
                className="ed-mono"
                fill="var(--ed-ink)"
                fontSize={11}
                fontWeight={650}
                textAnchor="middle"
                y={4}
              >
                C
              </text>
            </g>
          </>
        ) : null}
      </svg>
    </FigureCanvas>
  );
}

/* ============================================================================
 * 3. Top-vs-Bottom Contrast: Plaintext Central Server vs E2EE Blind Cloud Relay
 * ============================================================================ */
export function TeamScenariosDiagram({ locale = 'zh' }: { locale?: DiagramLocale }) {
  const copy = getDiagramCopy(locale).d3;
  const { ref, t } = useTimelineLoop(7200, 0.46);

  const p = phase(t, 0.04, 0.88);
  const u = easeInOut(p);
  const px = 188 + (492 - 188) * u;
  const env = envelope(p, 0.12, 0.16);

  // Strictly non-overlapping plaintext <-> locked ciphertext transitions across the relay
  const plainOp = Math.min(1, 1 - easeInOut(phase(px, 206, 226)) + easeInOut(phase(px, 454, 474)));
  const cipherOp = easeInOut(phase(px, 228, 248)) * (1 - easeInOut(phase(px, 432, 452)));
  const cipherMix = easeInOut(phase(px, 214, 242)) * (1 - easeInOut(phase(px, 438, 466)));

  // Arrival glow fires symmetrically on BOTH top and bottom Device B right as packet lands
  const receiveGlow = pulse(t, 0.74, 0.94);
  const serverReadGlow = pulse(t, 0.34, 0.6);
  const encryptPulseA = pulse(t, 0.18, 0.34);

  return (
    <FigureCanvas ariaLabel={copy.aria} figRef={ref}>
      <svg className="ed-svg" viewBox="0 0 680 218">
        {/* ================= TOP: CONVENTIONAL PLAINTEXT SERVER ================= */}
        <text fill="var(--ed-muted)" fontSize={11.5} fontWeight={520} x={16} y={16}>
          {copy.tradTitle}
        </text>

        <line stroke="var(--ed-line)" strokeWidth={1.2} x1={148} x2={256} y1={68} y2={68} />
        <line stroke="var(--ed-line)" strokeWidth={1.2} x1={424} x2={532} y1={68} y2={68} />

        {/* Top Device A */}
        <rect
          fill="var(--ed-fill)"
          height={60}
          rx={10}
          stroke="var(--ed-line)"
          strokeWidth={1.2}
          width={132}
          x={16}
          y={28}
        />
        <text
          fill="var(--ed-ink)"
          fontSize={12.5}
          fontWeight={520}
          textAnchor="middle"
          x={82}
          y={62}
        >
          {copy.localA}
        </text>

        {/* Top Central Server (illuminates warm when reading exposed plaintext) */}
        <rect
          fill="var(--ed-fill)"
          height={60}
          rx={10}
          stroke="var(--ed-line-strong)"
          strokeWidth={1.2}
          width={168}
          x={256}
          y={28}
        />
        <rect
          fill="var(--ed-warn-soft)"
          height={60}
          opacity={serverReadGlow}
          rx={10}
          stroke="var(--ed-warn-line)"
          strokeWidth={1.3}
          width={168}
          x={256}
          y={28}
        />
        <text
          fill="var(--ed-ink)"
          fontSize={12}
          fontWeight={520}
          textAnchor="middle"
          x={340}
          y={47}
        >
          {copy.tradServer}
        </text>

        {/* Top Device B (now illuminates symmetrically on packet arrival) */}
        <rect
          fill="var(--ed-fill)"
          height={60}
          rx={10}
          stroke="var(--ed-line)"
          strokeWidth={1.2}
          width={132}
          x={532}
          y={28}
        />
        <rect
          fill="var(--ed-warn-soft)"
          height={60}
          opacity={receiveGlow}
          rx={10}
          stroke="var(--ed-warn-line)"
          strokeWidth={1.35}
          width={132}
          x={532}
          y={28}
        />
        <text
          fill="var(--ed-ink)"
          fontSize={12.5}
          fontWeight={520}
          textAnchor="middle"
          x={598}
          y={62}
        >
          {copy.localB}
        </text>

        {/* Plaintext packet passing exposed through the server */}
        {env > 0.005 ? (
          <g opacity={env} transform={`translate(${px}, 68) scale(${0.88 + 0.12 * env})`}>
            <rect
              fill="hsl(var(--landing-bg))"
              height={22}
              rx={6}
              stroke="var(--ed-warn-line)"
              strokeWidth={1.2}
              width={74}
              x={-37}
              y={-11}
            />
            <text
              className="ed-mono"
              fill="var(--ed-warn)"
              fontSize={10.5}
              fontWeight={560}
              textAnchor="middle"
              y={3.5}
            >
              auth.ts
            </text>
          </g>
        ) : null}

        {/* ================= DIVIDER ================= */}
        <line stroke="var(--ed-line)" strokeWidth={1} x1={16} x2={664} y1={110} y2={110} />

        {/* ================= BOTTOM: CRDT + E2EE BLIND RELAY ================= */}
        <text fill="var(--ed-accent)" fontSize={11.5} fontWeight={560} x={16} y={134}>
          {copy.crdtTitle}
        </text>

        <line stroke="var(--ed-line)" strokeWidth={1.2} x1={148} x2={256} y1={186} y2={186} />
        <line stroke="var(--ed-line)" strokeWidth={1.2} x1={424} x2={532} y1={186} y2={186} />

        {/* Bottom Device A (holds end-device key glyph) */}
        <rect
          fill="var(--ed-fill)"
          height={60}
          rx={10}
          stroke="var(--ed-line-strong)"
          strokeWidth={1.2}
          width={132}
          x={16}
          y={146}
        />
        <rect
          fill="var(--ed-accent-soft)"
          height={60}
          opacity={encryptPulseA * 0.6}
          rx={10}
          stroke="var(--ed-accent-line)"
          strokeWidth={1.25}
          width={132}
          x={16}
          y={146}
        />
        <text
          fill="var(--ed-ink)"
          fontSize={12.5}
          fontWeight={520}
          textAnchor="middle"
          x={82}
          y={178}
        >
          {copy.localA}
        </text>
        {/* Minimal key icon showing encryption key lives strictly on end devices */}
        <g
          opacity={0.55 + 0.45 * encryptPulseA}
          stroke="var(--ed-accent)"
          strokeLinecap="round"
          strokeWidth={1.2}
          transform="translate(77, 193)"
        >
          <circle cx={0} cy={0} fill="none" r={2.4} />
          <path d="M 2.4 0 H 8.8 M 6.4 0 V 2.2 M 8.4 0 V 1.6" fill="none" />
        </g>

        {/* Dashed blind cloud relay (never holds key, never glows) */}
        <rect
          fill="none"
          height={60}
          rx={10}
          stroke="var(--ed-line-strong)"
          strokeDasharray="4 4"
          strokeWidth={1.2}
          width={168}
          x={256}
          y={146}
        />
        <text
          fill="var(--ed-muted)"
          fontSize={12}
          fontWeight={500}
          textAnchor="middle"
          x={340}
          y={165}
        >
          {copy.relay}
        </text>

        {/* Bottom Device B (holds matching end-device key glyph + illuminates on arrival) */}
        <rect
          fill="var(--ed-fill)"
          height={60}
          rx={10}
          stroke="var(--ed-line-strong)"
          strokeWidth={1.2}
          width={132}
          x={532}
          y={146}
        />
        <rect
          fill="var(--ed-accent-soft)"
          height={60}
          opacity={receiveGlow}
          rx={10}
          stroke="var(--ed-accent-line)"
          strokeWidth={1.35}
          width={132}
          x={532}
          y={146}
        />
        <text
          fill="var(--ed-ink)"
          fontSize={12.5}
          fontWeight={520}
          textAnchor="middle"
          x={598}
          y={178}
        >
          {copy.localB}
        </text>
        <g
          opacity={0.55 + 0.45 * receiveGlow}
          stroke="var(--ed-accent)"
          strokeLinecap="round"
          strokeWidth={1.2}
          transform="translate(593, 193)"
        >
          <circle cx={0} cy={0} fill="none" r={2.4} />
          <path d="M 2.4 0 H 8.8 M 6.4 0 V 2.2 M 8.4 0 V 1.6" fill="none" />
        </g>

        {/* Packet morphing smoothly: plaintext auth.ts -> sealed 🔒 8f2c·91a4 -> plaintext auth.ts */}
        {env > 0.005 ? (
          <g opacity={env} transform={`translate(${px}, 186) scale(${0.88 + 0.12 * env})`}>
            <rect
              fill="hsl(var(--landing-bg))"
              height={22}
              rx={6}
              stroke="var(--ed-accent)"
              strokeOpacity={1 - cipherMix}
              strokeWidth={1.25}
              width={78 + 14 * cipherMix}
              x={-(39 + 7 * cipherMix)}
              y={-11}
            />
            <rect
              fill="var(--ed-fill-mid)"
              height={22}
              opacity={cipherMix}
              rx={6}
              stroke="var(--ed-line-strong)"
              strokeWidth={1.25}
              width={78 + 14 * cipherMix}
              x={-(39 + 7 * cipherMix)}
              y={-11}
            />
            <text
              className="ed-mono"
              fill="var(--ed-accent)"
              fontSize={10.5}
              fontWeight={580}
              opacity={plainOp}
              textAnchor="middle"
              y={3.5}
            >
              auth.ts
            </text>
            {/* Sealed lock glyph + opaque ciphertext inside relay */}
            <g opacity={cipherOp}>
              <g
                fill="none"
                stroke="var(--ed-muted)"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={1.15}
                transform="translate(-31, 0)"
              >
                <path d="M -2.2 -1 V -3 A 2.2 2.2 0 0 1 2.2 -3 V -1" />
                <rect height={5.2} rx={1.1} width={7} x={-3.5} y={-1} />
              </g>
              <text
                className="ed-mono"
                fill="var(--ed-muted)"
                fontSize={10.2}
                fontWeight={560}
                textAnchor="middle"
                x={8}
                y={3.5}
              >
                8f2c·91a4
              </text>
            </g>
          </g>
        ) : null}
      </svg>
    </FigureCanvas>
  );
}

/* ============================================================================
 * 4. Bare typographic contrast with smooth tombstone & seamless Turn reset
 * ============================================================================ */
const CHARS = ['f', 'i', 'x', 's', 'b', 'u', 'g'] as const;

export function DocVsChatDiagram({ locale = 'zh' }: { locale?: DiagramLocale }) {
  const copy = getDiagramCopy(locale).d4;
  const { ref, t } = useTimelineLoop(6600, 0.55);

  const caretA =
    t < 0.5
      ? 75 + (189 - 75) * easeInOut(phase(t, 0.05, 0.45))
      : 189 - (189 - 75) * easeInOut(phase(t, 0.55, 0.95));
  const caretB =
    t < 0.5
      ? 265 - (265 - 151) * easeInOut(phase(t, 0.1, 0.48))
      : 151 + (265 - 151) * easeInOut(phase(t, 0.52, 0.92));

  const tombAlpha = easeInOut(phase(t, 0.26, 0.34)) * (1 - easeInOut(phase(t, 0.82, 0.92)));

  const growU = easeOut(phase(t, 0.05, 0.66));
  const sealMix = easeInOut(phase(t, 0.66, 0.78));
  const barResetFade = 1 - easeInOut(phase(t, 0.88, 0.98));
  const barAppear = easeOut(phase(t, 0.02, 0.1));
  const barOpacity = barAppear * barResetFade;
  const bottomWidth = 24 + 222 * growU;

  return (
    <FigureCanvas ariaLabel={copy.aria} figRef={ref}>
      <svg className="ed-svg" viewBox="0 0 680 142">
        <line stroke="var(--ed-line)" strokeWidth={1} x1={340} x2={340} y1={10} y2={132} />

        {/* Left: Document CRDT */}
        <text fill="var(--ed-ink)" fontSize={13} fontWeight={580} x={24} y={24}>
          {copy.docTitle}
        </text>

        {CHARS.map((ch, i) => {
          const x = 56 + i * 38;
          const isTomb = ch === 's';
          return (
            <g key={ch + i}>
              <text
                className="ed-mono"
                fill="var(--ed-ink)"
                fontSize={19}
                fontWeight={520}
                opacity={isTomb ? 1 - 0.68 * tombAlpha : 1}
                textAnchor="middle"
                x={x}
                y={84}
              >
                {ch}
              </text>
              {isTomb && tombAlpha > 0.005 ? (
                <line
                  opacity={tombAlpha}
                  stroke="var(--ed-muted)"
                  strokeWidth={1.5}
                  x1={x - 9}
                  x2={x + 9}
                  y1={78}
                  y2={78}
                />
              ) : null}
              <line stroke="var(--ed-line)" strokeWidth={1} x1={x} x2={x} y1={94} y2={101} />
              <text
                className="ed-mono"
                fill="var(--ed-faint)"
                fontSize={9.5}
                textAnchor="middle"
                x={x}
                y={114}
              >
                {i + 1}
              </text>
            </g>
          );
        })}

        <line stroke="var(--ed-accent)" strokeWidth={1.8} x1={caretA} x2={caretA} y1={56} y2={92} />
        <circle cx={caretA} cy={54} fill="var(--ed-accent)" r={2.5} />

        <line stroke="var(--ed-ink)" strokeWidth={1.5} x1={caretB} x2={caretB} y1={56} y2={92} />
        <circle cx={caretB} cy={54} fill="var(--ed-ink)" r={2.5} />

        {/* Right: Append-only AI Turns */}
        <text fill="var(--ed-ink)" fontSize={13} fontWeight={580} x={372} y={24}>
          {copy.chatTitle}
        </text>

        {[
          { label: 'T1', y: 44, w: 196 },
          { label: 'T2', y: 68, w: 236 },
          { label: 'T3', y: 92, w: 174 },
        ].map((row) => (
          <g key={row.label}>
            <text className="ed-mono" fill="var(--ed-faint)" fontSize={10.5} x={372} y={row.y + 11}>
              {row.label}
            </text>
            <rect
              fill="var(--ed-fill-mid)"
              height={14}
              rx={4}
              stroke="var(--ed-line)"
              strokeWidth={1}
              width={row.w}
              x={400}
              y={row.y}
            />
          </g>
        ))}

        <g opacity={barOpacity}>
          <text
            className="ed-mono"
            fill="var(--ed-accent)"
            fontSize={10.5}
            opacity={1 - sealMix}
            x={372}
            y={127}
          >
            T4
          </text>
          <text
            className="ed-mono"
            fill="var(--ed-faint)"
            fontSize={10.5}
            opacity={sealMix}
            x={372}
            y={127}
          >
            T4
          </text>
          <rect
            fill="var(--ed-accent-soft)"
            height={14}
            opacity={1 - sealMix}
            rx={4}
            stroke="var(--ed-accent)"
            strokeWidth={1.1}
            width={bottomWidth}
            x={400}
            y={116}
          />
          <rect
            fill="var(--ed-fill-mid)"
            height={14}
            opacity={sealMix}
            rx={4}
            stroke="var(--ed-line)"
            strokeWidth={1}
            width={bottomWidth}
            x={400}
            y={116}
          />
        </g>
      </svg>
    </FigureCanvas>
  );
}
