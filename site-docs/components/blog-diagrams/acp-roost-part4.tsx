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
 * 1b. ACP on CRDT closed loop under flaky networks & concurrent inputs:
 *     Phone + Colleague -> CRDT Queue -> Dev Machine (Daemon -> Local ACP) -> Diff back
 * ============================================================================ */
export function AcpCrdtLoopDiagram({ locale = 'zh' }: { locale?: DiagramLocale }) {
  const copy = getDiagramCopy(locale).d1b;
  const { ref, t } = useTimelineLoop(8200, 0.46);

  const cycleFade = 1 - easeInOut(phase(t, 0.9, 0.98));

  // Brief flaky-network blink on phone wire before phone's prompt flushes cleanly
  const flakyMix = pulse(t, 0.04, 0.2);

  // Leg 1: Colleague sends approval (bottom-left -> CRDT) & Phone sends prompt after flaky pause
  const colToCrdt = phase(t, 0.08, 0.24);
  const phoneToCrdt = phase(t, 0.2, 0.36);

  // Queue slots light up inside CRDT inbox
  const slot1On = easeOut(phase(t, 0.21, 0.29)) * (1 - easeInOut(phase(t, 0.56, 0.66))) * cycleFade;
  const slot2On = easeOut(phase(t, 0.33, 0.41)) * (1 - easeInOut(phase(t, 0.64, 0.74))) * cycleFade;
  const crdtGlow = Math.max(pulse(t, 0.2, 0.34), pulse(t, 0.32, 0.46), pulse(t, 0.7, 0.84));

  // Leg 2: CRDT dispatches ordered command to Dev Machine Daemon -> Local ACP
  const crdtToDev = phase(t, 0.38, 0.54);
  const daemonGlow = pulse(t, 0.5, 0.68);
  const acpGlow = pulse(t, 0.56, 0.74);

  // Leg 3: Dev Machine writes Diff back to CRDT -> fans out to Phone & Colleague
  const devToCrdt = phase(t, 0.64, 0.78);
  const crdtToClients = phase(t, 0.76, 0.91);
  const clientArrive = pulse(t, 0.86, 0.97);

  // Smooth trimmed Bezier positions (0.2..0.8 so pills stay strictly inside open wire gaps)
  const [colX, colY] = cubicBezier(
    0.22 + easeInOut(colToCrdt) * 0.56,
    [156, 148],
    [192, 148],
    [200, 122],
    [238, 122]
  );
  const [phX, phY] = cubicBezier(
    0.22 + easeInOut(phoneToCrdt) * 0.56,
    [156, 56],
    [192, 56],
    [200, 82],
    [238, 82]
  );
  const [retPhX, retPhY] = cubicBezier(
    0.22 + easeInOut(crdtToClients) * 0.56,
    [238, 82],
    [200, 82],
    [192, 56],
    [156, 56]
  );
  const [retColX, retColY] = cubicBezier(
    0.22 + easeInOut(crdtToClients) * 0.56,
    [238, 122],
    [200, 122],
    [192, 148],
    [156, 148]
  );

  const colEnv = envelope(colToCrdt, 0.3, 0.3);
  const phEnv = envelope(phoneToCrdt, 0.3, 0.3);
  const dispatchEnv = envelope(crdtToDev, 0.28, 0.28);
  const diffBackEnv = envelope(devToCrdt, 0.28, 0.28);
  const fanoutEnv = envelope(crdtToClients, 0.3, 0.3);

  const dispatchX = 440 + easeInOut(crdtToDev) * 32;
  const diffBackX = 472 - easeInOut(devToCrdt) * 32;

  return (
    <FigureCanvas ariaLabel={copy.aria} figRef={ref}>
      <svg className="ed-svg" viewBox="0 0 680 202">
        {/* ================= WIRES ================= */}
        {/* Top-left wire (Phone <-> CRDT), flashes subtle warn dash during brief flaky network */}
        <path
          d="M 156 56 C 192 56, 200 82, 238 82"
          fill="none"
          opacity={1 - flakyMix}
          stroke="var(--ed-line-strong)"
          strokeWidth={1.25}
        />
        {flakyMix > 0.005 ? (
          <g opacity={flakyMix}>
            <path
              d="M 156 56 C 192 56, 200 82, 238 82"
              fill="none"
              stroke="var(--ed-warn-line)"
              strokeDasharray="4 4"
              strokeWidth={1.35}
            />
            <text
              fill="var(--ed-warn)"
              fontSize={10}
              fontWeight={540}
              textAnchor="middle"
              x={197}
              y={48}
            >
              {copy.flaky}
            </text>
          </g>
        ) : null}

        {/* Bottom-left wire (Colleague <-> CRDT) */}
        <path
          d="M 156 148 C 192 148, 200 122, 238 122"
          fill="none"
          stroke="var(--ed-line-strong)"
          strokeWidth={1.25}
        />

        {/* Right wire (CRDT <-> Dev Machine) */}
        <line
          stroke="var(--ed-line-strong)"
          strokeWidth={1.25}
          x1={414}
          x2={498}
          y1={102}
          y2={102}
        />

        {/* ================= LEFT COLUMN: PHONE & COLLEAGUE ================= */}
        <g>
          <rect
            fill="var(--ed-fill)"
            height={58}
            rx={10}
            stroke="var(--ed-line-strong)"
            strokeWidth={1.2}
            width={132}
            x={24}
            y={27}
          />
          <rect
            fill="var(--ed-accent-soft)"
            height={58}
            opacity={clientArrive * 0.65}
            rx={10}
            stroke="var(--ed-accent-line)"
            strokeWidth={1.3}
            width={132}
            x={24}
            y={27}
          />
          <text
            fill="var(--ed-ink)"
            fontSize={12}
            fontWeight={560}
            textAnchor="middle"
            x={90}
            y={60}
          >
            {copy.phone}
          </text>
        </g>

        <g>
          <rect
            fill="var(--ed-fill)"
            height={58}
            rx={10}
            stroke="var(--ed-line-strong)"
            strokeWidth={1.2}
            width={132}
            x={24}
            y={119}
          />
          <rect
            fill="var(--ed-accent-soft)"
            height={58}
            opacity={clientArrive * 0.65}
            rx={10}
            stroke="var(--ed-accent-line)"
            strokeWidth={1.3}
            width={132}
            x={24}
            y={119}
          />
          <text
            fill="var(--ed-ink)"
            fontSize={12}
            fontWeight={560}
            textAnchor="middle"
            x={90}
            y={152}
          >
            {copy.colleague}
          </text>
        </g>

        {/* ================= CENTER: CRDT SHARED STATE & DURABLE QUEUE ================= */}
        <g>
          <rect
            fill="var(--ed-fill)"
            height={146}
            rx={10}
            stroke="var(--ed-line-strong)"
            strokeWidth={1.2}
            width={176}
            x={238}
            y={29}
          />
          <rect
            fill="var(--ed-accent-soft)"
            height={146}
            opacity={crdtGlow * 0.45}
            rx={10}
            stroke="var(--ed-accent-line)"
            strokeWidth={1.3}
            width={176}
            x={238}
            y={29}
          />
          <line stroke="var(--ed-line)" strokeWidth={1} x1={238} x2={414} y1={57} y2={57} />
          <text
            fill="var(--ed-accent)"
            fontSize={12}
            fontWeight={580}
            textAnchor="middle"
            x={326}
            y={47}
          >
            {copy.crdtState}
          </text>

          {/* Queue slot #1 */}
          <rect
            fill="var(--ed-fill-mid)"
            height={36}
            rx={7}
            stroke="var(--ed-line)"
            strokeWidth={1}
            width={148}
            x={252}
            y={71}
          />
          <rect
            fill="var(--ed-accent-soft)"
            height={36}
            opacity={slot1On}
            rx={7}
            stroke="var(--ed-accent-line)"
            strokeWidth={1.15}
            width={148}
            x={252}
            y={71}
          />
          <text className="ed-mono" fill="var(--ed-faint)" fontSize={10} x={264} y={93}>
            #1
          </text>
          <text
            fill="var(--ed-ink)"
            fontSize={11}
            fontWeight={520}
            opacity={0.35 + 0.65 * slot1On}
            x={288}
            y={93}
          >
            {copy.approveSignal}
          </text>

          {/* Queue slot #2 */}
          <rect
            fill="var(--ed-fill-mid)"
            height={36}
            rx={7}
            stroke="var(--ed-line)"
            strokeWidth={1}
            width={148}
            x={252}
            y={121}
          />
          <rect
            fill="var(--ed-accent-soft)"
            height={36}
            opacity={slot2On}
            rx={7}
            stroke="var(--ed-accent-line)"
            strokeWidth={1.15}
            width={148}
            x={252}
            y={121}
          />
          <text className="ed-mono" fill="var(--ed-faint)" fontSize={10} x={264} y={143}>
            #2
          </text>
          <text
            fill="var(--ed-ink)"
            fontSize={11}
            fontWeight={520}
            opacity={0.35 + 0.65 * slot2On}
            x={288}
            y={143}
          >
            {copy.promptSignal}
          </text>
        </g>

        {/* ================= RIGHT: DEV MACHINE (DAEMON -> LOCAL ACP) ================= */}
        <g>
          <rect
            fill="var(--ed-fill)"
            height={154}
            rx={10}
            stroke="var(--ed-line-strong)"
            strokeWidth={1.2}
            width={158}
            x={498}
            y={25}
          />
          <line stroke="var(--ed-line)" strokeWidth={1} x1={498} x2={656} y1={53} y2={53} />
          <text
            fill="var(--ed-ink)"
            fontSize={12}
            fontWeight={560}
            textAnchor="middle"
            x={577}
            y={43}
          >
            {copy.devMachine}
          </text>

          {/* Daemon sub-box */}
          <rect
            fill="var(--ed-fill-mid)"
            height={38}
            rx={7}
            stroke="var(--ed-line-strong)"
            strokeWidth={1.1}
            width={130}
            x={512}
            y={66}
          />
          <rect
            fill="var(--ed-accent-soft)"
            height={38}
            opacity={daemonGlow * 0.8}
            rx={7}
            stroke="var(--ed-accent-line)"
            strokeWidth={1.25}
            width={130}
            x={512}
            y={66}
          />
          <text
            className="ed-mono"
            fill="var(--ed-ink)"
            fontSize={11.5}
            fontWeight={540}
            textAnchor="middle"
            x={577}
            y={89}
          >
            Daemon
          </text>

          {/* Local stdio connector between Daemon & ACP */}
          <line
            stroke="var(--ed-line-strong)"
            strokeWidth={1.2}
            x1={577}
            x2={577}
            y1={104}
            y2={126}
          />
          <line
            opacity={acpGlow}
            stroke="var(--ed-accent)"
            strokeWidth={1.5}
            x1={577}
            x2={577}
            y1={104}
            y2={126}
          />

          {/* Local Agent sub-box */}
          <rect
            fill="var(--ed-fill-mid)"
            height={38}
            rx={7}
            stroke="var(--ed-line-strong)"
            strokeWidth={1.1}
            width={130}
            x={512}
            y={126}
          />
          <rect
            fill="var(--ed-accent-soft)"
            height={38}
            opacity={acpGlow * 0.85}
            rx={7}
            stroke="var(--ed-accent)"
            strokeWidth={1.3}
            width={130}
            x={512}
            y={126}
          />
          <text
            fill="var(--ed-ink)"
            fontSize={11.5}
            fontWeight={560}
            textAnchor="middle"
            x={577}
            y={149}
          >
            {copy.localAgent}
          </text>
        </g>

        {/* ================= TRAVELLING SIGNAL CAPSULES (STRICTLY IN OPEN GAPS) ================= */}
        {colEnv > 0.005 ? (
          <g opacity={colEnv} transform={`translate(${colX}, ${colY})`}>
            <rect
              fill="hsl(var(--landing-bg))"
              height={22}
              rx={11}
              stroke="var(--ed-accent)"
              strokeWidth={1.15}
              width={48}
              x={-24}
              y={-11}
            />
            <text
              fill="var(--ed-accent)"
              fontSize={10}
              fontWeight={560}
              textAnchor="middle"
              y={3.5}
            >
              {copy.approveSignal}
            </text>
          </g>
        ) : null}

        {phEnv > 0.005 ? (
          <g opacity={phEnv} transform={`translate(${phX}, ${phY})`}>
            <rect
              fill="hsl(var(--landing-bg))"
              height={22}
              rx={11}
              stroke="var(--ed-accent)"
              strokeWidth={1.15}
              width={48}
              x={-24}
              y={-11}
            />
            <text
              fill="var(--ed-accent)"
              fontSize={10}
              fontWeight={560}
              textAnchor="middle"
              y={3.5}
            >
              {copy.promptSignal}
            </text>
          </g>
        ) : null}

        {dispatchEnv > 0.005 ? (
          <g opacity={dispatchEnv} transform={`translate(${dispatchX}, 102)`}>
            <rect
              fill="hsl(var(--landing-bg))"
              height={22}
              rx={11}
              stroke="var(--ed-accent)"
              strokeWidth={1.15}
              width={42}
              x={-21}
              y={-11}
            />
            <text
              fill="var(--ed-accent)"
              fontSize={10}
              fontWeight={560}
              textAnchor="middle"
              y={3.5}
            >
              {copy.promptSignal}
            </text>
          </g>
        ) : null}

        {diffBackEnv > 0.005 ? (
          <g opacity={diffBackEnv} transform={`translate(${diffBackX}, 102)`}>
            <rect
              fill="hsl(var(--landing-bg))"
              height={22}
              rx={11}
              stroke="var(--ed-accent)"
              strokeWidth={1.15}
              width={42}
              x={-21}
              y={-11}
            />
            <text
              className="ed-mono"
              fill="var(--ed-accent)"
              fontSize={10}
              fontWeight={580}
              textAnchor="middle"
              y={3.5}
            >
              {copy.diffSignal}
            </text>
          </g>
        ) : null}

        {fanoutEnv > 0.005 ? (
          <>
            <g opacity={fanoutEnv} transform={`translate(${retPhX}, ${retPhY})`}>
              <rect
                fill="hsl(var(--landing-bg))"
                height={22}
                rx={11}
                stroke="var(--ed-accent)"
                strokeWidth={1.15}
                width={44}
                x={-22}
                y={-11}
              />
              <text
                className="ed-mono"
                fill="var(--ed-accent)"
                fontSize={10}
                fontWeight={580}
                textAnchor="middle"
                y={3.5}
              >
                {copy.diffSignal}
              </text>
            </g>
            <g opacity={fanoutEnv} transform={`translate(${retColX}, ${retColY})`}>
              <rect
                fill="hsl(var(--landing-bg))"
                height={22}
                rx={11}
                stroke="var(--ed-accent)"
                strokeWidth={1.15}
                width={44}
                x={-22}
                y={-11}
              />
              <text
                className="ed-mono"
                fill="var(--ed-accent)"
                fontSize={10}
                fontWeight={580}
                textAnchor="middle"
                y={3.5}
              >
                {copy.diffSignal}
              </text>
            </g>
          </>
        ) : null}
      </svg>
    </FigureCanvas>
  );
}

/* ============================================================================
 * 3b. Why E2EE needs CRDT:
 *     Top: Whole-blob encrypted PUT -> server cannot merge -> silent overwrite
 *     Bottom: Encrypted CRDT ops -> blind relay -> deterministic local [A, B]
 * ============================================================================ */
function LockSmall({ x, y, color }: { x: number; y: number; color: string }) {
  return (
    <g
      fill="none"
      stroke={color}
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth={1.2}
      transform={`translate(${x}, ${y})`}
    >
      <path d="M -2.3 -0.8 V -2.8 A 2.3 2.3 0 0 1 2.3 -2.8 V -0.8" />
      <rect height={4.8} rx={1} width={6.8} x={-3.4} y={-0.8} />
    </g>
  );
}

export function E2eeBlobVsCrdtDiagram({ locale = 'zh' }: { locale?: DiagramLocale }) {
  const copy = getDiagramCopy(locale).d3b;
  const { ref, t } = useTimelineLoop(7600, 0.78);

  const cycleFade = 1 - easeInOut(phase(t, 0.88, 0.98));

  // Top lane: Device A puts encrypted blob A -> Device B puts encrypted blob B -> strictly sequential overwrite
  const topPutA = phase(t, 0.06, 0.24);
  const topHasA = easeOut(phase(t, 0.21, 0.3)) * (1 - easeInOut(phase(t, 0.45, 0.51))) * cycleFade;
  const topPutB = phase(t, 0.28, 0.46);
  const topOverwrite = easeInOut(phase(t, 0.52, 0.61)) * cycleFade;

  const topPktAEnv = envelope(topPutA, 0.26, 0.26);
  const topPktBEnv = envelope(topPutB, 0.26, 0.26);
  const topPktAX = 186 + easeInOut(topPutA) * 52;
  const topPktBX = 494 - easeInOut(topPutB) * 52;

  // Bottom lane: Both devices send encrypted CRDT ops -> relay forwards both -> local [A, B]
  const botUpload = phase(t, 0.14, 0.34);
  const botRelayHold =
    easeInOut(phase(t, 0.3, 0.42)) * (1 - easeInOut(phase(t, 0.62, 0.72))) * cycleFade;
  const botRelayPulse = pulse(t, 0.32, 0.52);
  const botFanout = phase(t, 0.46, 0.66);
  const botMerged = easeInOut(phase(t, 0.64, 0.76)) * cycleFade;

  const botUpEnv = envelope(botUpload, 0.26, 0.26);
  const botDownEnv = envelope(botFanout, 0.26, 0.26);
  const botUpAX = 186 + easeInOut(botUpload) * 52;
  const botUpBX = 494 - easeInOut(botUpload) * 52;
  const botDownToAX = 238 - easeInOut(botFanout) * 52;
  const botDownToBX = 442 + easeInOut(botFanout) * 52;

  return (
    <FigureCanvas ariaLabel={copy.aria} figRef={ref}>
      <svg className="ed-svg" viewBox="0 0 680 236">
        {/* ================= TOP: WHOLE-BLOB ENCRYPTED PUT (OVERWRITE) ================= */}
        <text fill="var(--ed-muted)" fontSize={12} fontWeight={540} x={24} y={18}>
          {copy.blobTitle}
        </text>

        <line stroke="var(--ed-line-strong)" strokeWidth={1.2} x1={156} x2={264} y1={59} y2={59} />
        <line stroke="var(--ed-line-strong)" strokeWidth={1.2} x1={416} x2={524} y1={59} y2={59} />

        {/* Top Left: Device A */}
        <rect
          fill="var(--ed-fill)"
          height={56}
          rx={9}
          stroke="var(--ed-line-strong)"
          strokeWidth={1.15}
          width={132}
          x={24}
          y={31}
        />
        <text
          fill="var(--ed-ink)"
          fontSize={11.5}
          fontWeight={560}
          textAnchor="middle"
          x={90}
          y={53}
        >
          {copy.deviceA}
        </text>
        <text
          className="ed-mono"
          fill="var(--ed-muted)"
          fontSize={10.5}
          textAnchor="middle"
          x={90}
          y={73}
        >
          [A]
        </text>

        {/* Top Center: Server storing opaque blob (B overwrites A) */}
        <rect
          fill="var(--ed-fill)"
          height={56}
          rx={9}
          stroke="var(--ed-line-strong)"
          strokeWidth={1.15}
          width={152}
          x={264}
          y={31}
        />
        <rect
          fill="var(--ed-warn-soft)"
          height={56}
          opacity={topOverwrite * 0.85}
          rx={9}
          stroke="var(--ed-warn-line)"
          strokeWidth={1.3}
          width={152}
          x={264}
          y={31}
        />
        <text
          fill="var(--ed-ink)"
          fontSize={11.5}
          fontWeight={540}
          textAnchor="middle"
          x={340}
          y={51}
        >
          {copy.server}
        </text>

        {/* Blob A sitting in server before being overwritten */}
        {topHasA > 0.005 ? (
          <g opacity={topHasA} transform="translate(340, 71)">
            <LockSmall color="var(--ed-muted)" x={-16} y={0} />
            <text className="ed-mono" fill="var(--ed-muted)" fontSize={10.5} x={-6} y={3.5}>
              blob A
            </text>
          </g>
        ) : null}

        {/* Overwrite state: struck-through A replaced by B */}
        {topOverwrite > 0.005 ? (
          <g opacity={topOverwrite}>
            <text
              className="ed-mono"
              fill="var(--ed-warn)"
              fontSize={10}
              opacity={0.7}
              textAnchor="middle"
              x={312}
              y={74}
            >
              A
            </text>
            <line stroke="var(--ed-warn)" strokeWidth={1.3} x1={304} x2={320} y1={70} y2={70} />
            <text
              className="ed-mono"
              fill="var(--ed-warn)"
              fontSize={10.5}
              fontWeight={600}
              textAnchor="middle"
              x={354}
              y={74}
            >
              blob B
            </text>
          </g>
        ) : null}

        {/* Top Right: Device B */}
        <rect
          fill="var(--ed-fill)"
          height={56}
          rx={9}
          stroke="var(--ed-line-strong)"
          strokeWidth={1.15}
          width={132}
          x={524}
          y={31}
        />
        <text
          fill="var(--ed-ink)"
          fontSize={11.5}
          fontWeight={560}
          textAnchor="middle"
          x={590}
          y={53}
        >
          {copy.deviceB}
        </text>
        <text
          className="ed-mono"
          fill="var(--ed-muted)"
          fontSize={10.5}
          textAnchor="middle"
          x={590}
          y={73}
        >
          [B]
        </text>

        {/* Top travelling encrypted blobs strictly inside 156..264 and 416..524 */}
        {topPktAEnv > 0.005 ? (
          <g opacity={topPktAEnv} transform={`translate(${topPktAX}, 59)`}>
            <rect
              fill="hsl(var(--landing-bg))"
              height={22}
              rx={11}
              stroke="var(--ed-line-strong)"
              strokeWidth={1.15}
              width={48}
              x={-24}
              y={-11}
            />
            <LockSmall color="var(--ed-muted)" x={-10} y={0} />
            <text className="ed-mono" fill="var(--ed-muted)" fontSize={10} x={1} y={3.5}>
              A
            </text>
          </g>
        ) : null}

        {topPktBEnv > 0.005 ? (
          <g opacity={topPktBEnv} transform={`translate(${topPktBX}, 59)`}>
            <rect
              fill="hsl(var(--landing-bg))"
              height={22}
              rx={11}
              stroke="var(--ed-warn-line)"
              strokeWidth={1.15}
              width={48}
              x={-24}
              y={-11}
            />
            <LockSmall color="var(--ed-warn)" x={-10} y={0} />
            <text className="ed-mono" fill="var(--ed-warn)" fontSize={10} x={1} y={3.5}>
              B
            </text>
          </g>
        ) : null}

        {/* ================= QUIET DIVIDER ================= */}
        <line stroke="var(--ed-line)" strokeWidth={1} x1={24} x2={656} y1={108} y2={108} />

        {/* ================= BOTTOM: CRDT ENCRYPTED OPS (BLIND RELAY -> [A, B]) ================= */}
        <text fill="var(--ed-accent)" fontSize={12} fontWeight={580} x={24} y={130}>
          {copy.crdtTitle}
        </text>

        <line
          stroke="var(--ed-line-strong)"
          strokeWidth={1.2}
          x1={156}
          x2={264}
          y1={178}
          y2={178}
        />
        <line
          stroke="var(--ed-line-strong)"
          strokeWidth={1.2}
          x1={416}
          x2={524}
          y1={178}
          y2={178}
        />

        {/* Bottom Left: Device A -> merges into [A, B] */}
        <rect
          fill="var(--ed-fill)"
          height={64}
          rx={9}
          stroke="var(--ed-line-strong)"
          strokeWidth={1.15}
          width={132}
          x={24}
          y={146}
        />
        <rect
          fill="var(--ed-accent-soft)"
          height={64}
          opacity={botMerged * 0.8}
          rx={9}
          stroke="var(--ed-accent)"
          strokeWidth={1.3}
          width={132}
          x={24}
          y={146}
        />
        <text
          fill="var(--ed-ink)"
          fontSize={11.5}
          fontWeight={560}
          textAnchor="middle"
          x={90}
          y={170}
        >
          {copy.deviceA}
        </text>
        <text
          className="ed-mono"
          fill="var(--ed-muted)"
          fontSize={10.5}
          opacity={1 - botMerged}
          textAnchor="middle"
          x={90}
          y={192}
        >
          [A]
        </text>
        <text
          className="ed-mono"
          fill="var(--ed-accent)"
          fontSize={11}
          fontWeight={600}
          opacity={botMerged}
          textAnchor="middle"
          x={90}
          y={192}
        >
          [A, B]
        </text>

        {/* Bottom Center: Blind Cloud Relay forwarding both encrypted ops */}
        <rect
          fill="var(--ed-fill)"
          height={64}
          rx={9}
          stroke="var(--ed-line-strong)"
          strokeDasharray="4 4"
          strokeWidth={1.15}
          width={152}
          x={264}
          y={146}
        />
        <rect
          fill="var(--ed-accent-soft)"
          height={64}
          opacity={botRelayPulse * 0.6}
          rx={9}
          stroke="var(--ed-accent-line)"
          strokeDasharray="4 4"
          strokeWidth={1.25}
          width={152}
          x={264}
          y={146}
        />
        <text
          fill="var(--ed-muted)"
          fontSize={11.5}
          fontWeight={520}
          textAnchor="middle"
          x={340}
          y={168}
        >
          {copy.relay}
        </text>
        {botRelayHold > 0.005 ? (
          <g opacity={botRelayHold}>
            <LockSmall color="var(--ed-accent)" x={300} y={189} />
            <text className="ed-mono" fill="var(--ed-accent)" fontSize={9.5} x={309} y={192.5}>
              +A
            </text>
            <LockSmall color="var(--ed-accent)" x={352} y={189} />
            <text className="ed-mono" fill="var(--ed-accent)" fontSize={9.5} x={361} y={192.5}>
              +B
            </text>
          </g>
        ) : null}

        {/* Bottom Right: Device B -> merges symmetrically into [A, B] */}
        <rect
          fill="var(--ed-fill)"
          height={64}
          rx={9}
          stroke="var(--ed-line-strong)"
          strokeWidth={1.15}
          width={132}
          x={524}
          y={146}
        />
        <rect
          fill="var(--ed-accent-soft)"
          height={64}
          opacity={botMerged * 0.8}
          rx={9}
          stroke="var(--ed-accent)"
          strokeWidth={1.3}
          width={132}
          x={524}
          y={146}
        />
        <text
          fill="var(--ed-ink)"
          fontSize={11.5}
          fontWeight={560}
          textAnchor="middle"
          x={590}
          y={170}
        >
          {copy.deviceB}
        </text>
        <text
          className="ed-mono"
          fill="var(--ed-muted)"
          fontSize={10.5}
          opacity={1 - botMerged}
          textAnchor="middle"
          x={590}
          y={192}
        >
          [B]
        </text>
        <text
          className="ed-mono"
          fill="var(--ed-accent)"
          fontSize={11}
          fontWeight={600}
          opacity={botMerged}
          textAnchor="middle"
          x={590}
          y={192}
        >
          [A, B]
        </text>

        {/* Bottom travelling encrypted ops (upload & symmetric cross-delivery) */}
        {botUpEnv > 0.005 ? (
          <>
            <g opacity={botUpEnv} transform={`translate(${botUpAX}, 178)`}>
              <rect
                fill="hsl(var(--landing-bg))"
                height={22}
                rx={11}
                stroke="var(--ed-accent)"
                strokeWidth={1.15}
                width={52}
                x={-26}
                y={-11}
              />
              <LockSmall color="var(--ed-accent)" x={-12} y={0} />
              <text
                className="ed-mono"
                fill="var(--ed-accent)"
                fontSize={9.5}
                fontWeight={560}
                x={-2}
                y={3.5}
              >
                +A
              </text>
            </g>
            <g opacity={botUpEnv} transform={`translate(${botUpBX}, 178)`}>
              <rect
                fill="hsl(var(--landing-bg))"
                height={22}
                rx={11}
                stroke="var(--ed-accent)"
                strokeWidth={1.15}
                width={52}
                x={-26}
                y={-11}
              />
              <LockSmall color="var(--ed-accent)" x={-12} y={0} />
              <text
                className="ed-mono"
                fill="var(--ed-accent)"
                fontSize={9.5}
                fontWeight={560}
                x={-2}
                y={3.5}
              >
                +B
              </text>
            </g>
          </>
        ) : null}

        {botDownEnv > 0.005 ? (
          <>
            <g opacity={botDownEnv} transform={`translate(${botDownToAX}, 178)`}>
              <rect
                fill="hsl(var(--landing-bg))"
                height={22}
                rx={11}
                stroke="var(--ed-accent)"
                strokeWidth={1.15}
                width={52}
                x={-26}
                y={-11}
              />
              <LockSmall color="var(--ed-accent)" x={-12} y={0} />
              <text
                className="ed-mono"
                fill="var(--ed-accent)"
                fontSize={9.5}
                fontWeight={560}
                x={-2}
                y={3.5}
              >
                +B
              </text>
            </g>
            <g opacity={botDownEnv} transform={`translate(${botDownToBX}, 178)`}>
              <rect
                fill="hsl(var(--landing-bg))"
                height={22}
                rx={11}
                stroke="var(--ed-accent)"
                strokeWidth={1.15}
                width={52}
                x={-26}
                y={-11}
              />
              <LockSmall color="var(--ed-accent)" x={-12} y={0} />
              <text
                className="ed-mono"
                fill="var(--ed-accent)"
                fontSize={9.5}
                fontWeight={560}
                x={-2}
                y={3.5}
              >
                +A
              </text>
            </g>
          </>
        ) : null}
      </svg>
    </FigureCanvas>
  );
}
