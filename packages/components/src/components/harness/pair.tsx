/*
 * Pairing: how a machine joins the workspace. Used as the whole empty state
 * and, later, inside the "Pair a device" sheet from the device switcher.
 *
 * Each method resolves into the same success moment, so the user learns one
 * pattern: pick where the agent runs → do one thing → see the device arrive.
 *
 * What is real here: 'This computer' surfaces the desktop machine
 * (`localMachineIdAtom`); 'Remote machine' runs the E2EE pairing offer —
 * `beginRemoteMachinePairing` produces the command the user pastes, and
 * `inspectRemoteMachinePairing` polls until the CLI claims, at which point
 * `approveRemoteMachinePairing` admits it. 'Cloud sandbox' has no backend
 * yet: the panel is drawn, but its action is inert rather than fake.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import * as stylex from '@stylexjs/stylex';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { ArrowRight, Terminal } from 'lucide-react';
import { useAtomValue } from 'jotai';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import { usePlatform } from '@lody/platform/react';
import type { MachineId, MachineViewMeta } from '@lody/shared';
import type { RemoteMachineStatusV2 as RemoteMachineStatus } from '@lody/shared/e2ee-remote-pairing';

import { localMachineIdAtom } from '@/atoms/local-probe';
import { getMachineMetaMapAtom } from '@/atoms/machines';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';
import { useOptionalAuthenticatedConvex } from '@/hooks/use-authenticated-convex';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useMachineOnlineStatus } from '@/hooks/use-machine-online-status';

import { BRAND, PAIR_METHODS, type DeviceKind, type PairMethod } from './catalog';
import {
  Button,
  DeviceGlyph,
  DrawnCheck,
  NoticeBanner,
  Spinner,
  StatusDot,
  soft,
  spring,
  useCopy,
  CopyIcon,
} from './primitives';
import { parts } from './parts';
import { machineKind, machineToDevice } from './machines';
import { harness } from './store';
import { pairStyles as s } from './pair.styles';

type Phase = 'idle' | 'working' | 'done';

/** The port the remote flow needs; `runtime` carries the pairing methods,
 * not the `e2eeWorkspaces` port itself (they live on the runtime). */
type RemotePairingRuntime = Required<
  Pick<
    E2eeWorkspaceRuntime,
    | 'beginRemoteMachinePairing'
    | 'inspectRemoteMachinePairing'
    | 'approveRemoteMachinePairing'
    | 'cancelRemoteMachinePairing'
  >
>;
/** `inspect` replies add the human-readable summary the status lacks. */
type RemoteInspection = RemoteMachineStatus & { summary: string | null; macVerified?: boolean };

/**
 * The desktop machine's meta for the 'This computer' card — the same index
 * the device list reads, so the card and the row agree on the name.
 */
function useLocalMachine(): MachineViewMeta | null {
  const localMachineId = useAtomValue(localMachineIdAtom);
  const authed = useOptionalAuthenticatedConvex();
  if (!authed) {
    // eslint-disable-next-line react-hooks/rules-of-hooks -- one branch per mount
    const machines = useAtomValue(getMachineMetaMapAtom);
    return localMachineId ? (machines.get(localMachineId) ?? null) : null;
  }
  // eslint-disable-next-line react-hooks/rules-of-hooks -- the branch is stable
  const { machines } = useVisibleMachineMetas();
  return localMachineId ? (machines.get(localMachineId) ?? null) : null;
}

/**
 * Whether the remote flow can run: an E2EE workspace and the platform's
 * `e2eeWorkspaces.runtime` carrying all four pairing methods. Anything less
 * leaves the card unavailable rather than faking a command.
 */
function useE2eePairingPort(t: TFunction): {
  runtime: RemotePairingRuntime | null;
  workspaceId: string | null;
  reason: string | null;
} {
  const platform = usePlatform();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const runtime = platform.e2eeWorkspaces?.runtime ?? null;
  const hasMethods =
    !!runtime?.beginRemoteMachinePairing &&
    !!runtime?.inspectRemoteMachinePairing &&
    !!runtime?.approveRemoteMachinePairing &&
    !!runtime?.cancelRemoteMachinePairing;
  const ready = !!workspaceId && hasMethods;
  return {
    runtime: ready ? (runtime as RemotePairingRuntime) : null,
    workspaceId: ready ? workspaceId : null,
    reason: ready
      ? null
      : !workspaceId
        ? t('harness.pair.notInWorkspace', 'Not in a workspace')
        : t('harness.pair.e2eeOnly', 'E2EE workspaces only'),
  };
}

function localizePairMethod(
  id: PairMethod,
  t: TFunction
): { title: string; body: string; tag?: string } {
  if (id === 'local') {
    return {
      title: t('harness.pair.localTitle', 'This computer'),
      body: t(
        'harness.pair.localBody',
        "Run agents next to your editor. Uses the desktop app that's already open."
      ),
      tag: t('harness.pair.detected', 'Detected'),
    };
  }
  if (id === 'remote') {
    return {
      title: t('harness.pair.remoteTitle', 'Remote machine'),
      body: t(
        'harness.pair.remoteBody',
        'A workstation, homelab box or VM. Pair it with one terminal command.'
      ),
    };
  }
  return {
    title: t('harness.pair.cloudTitle', 'Cloud sandbox'),
    body: t(
      'harness.pair.cloudBody',
      'An isolated VM we host for you. Ready in about 20 seconds.'
    ),
  };
}

export function PairPanel({
  onPaired,
  onMethod,
  onPhase,
}: {
  /** Called with the real `MachineId` once the machine is admitted. */
  onPaired?: (machineId: MachineId) => void;
  onMethod?: (method: PairMethod | null) => void;
  onPhase?: (phase: Phase) => void;
}) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const [method, setMethod] = useState<PairMethod | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [pairedId, setPairedId] = useState<MachineId | null>(null);
  const localMachine = useLocalMachine();
  const e2ee = useE2eePairingPort(t);
  const localStatus = useMachineOnlineStatus(localMachine?.id);

  useEffect(() => onMethod?.(method), [method, onMethod]);
  useEffect(() => onPhase?.(phase), [phase, onPhase]);

  // The success moment: the id is already a real machine, so the sheet
  // selects it and reports it — nothing is minted into the store.
  const complete = (machineId: MachineId) => {
    setPairedId(machineId);
    setPhase('done');
    harness.select(machineId);
    window.setTimeout(() => onPaired?.(machineId), 400);
  };

  const localAvailable = !!localMachine;
  const availability = (option: PairMethod): string | null =>
    option === 'local' && !localAvailable
      ? t('harness.pair.desktopOnly', 'Desktop app only')
      : option === 'remote' && !e2ee.runtime
        ? (e2ee.reason ?? t('harness.pair.unavailable', 'Unavailable'))
        : option === 'cloud'
          ? t('harness.pair.notYetAvailable', 'Not yet available')
          : null;

  const pairedDevice =
    method === 'local' && localMachine
      ? {
          kind: machineKind(localMachine),
          name: localMachine.name || t('harness.pair.localTitle', 'This computer'),
          detail: t('harness.device.thisMachine', 'this machine'),
        }
      : {
          kind: 'server' as DeviceKind,
          name: pairedId ?? t('harness.pair.machineFallback', 'Machine'),
          detail: t('harness.pair.e2eeDetail', 'end-to-end encrypted'),
        };

  return (
    <div {...stylex.props(s.pair)}>
      <div
        {...stylex.props(s.methods)}
        role="radiogroup"
        aria-label={t('harness.pair.whereAria', 'Where should the agent run?')}
      >
        {PAIR_METHODS.filter((option) => !option.hidden).map((option, index) => {
          const active = method === option.id;
          const unavailable = availability(option.id);
          const disabled = (phase !== 'idle' && !active) || !!unavailable;
          const copy = localizePairMethod(option.id, t);
          return (
            <motion.button
              key={option.id}
              type="button"
              role="radio"
              aria-checked={active}
              title={unavailable ?? undefined}
              {...stylex.props(s.method, active && s.methodActive, disabled && s.methodDisabled)}
              disabled={disabled}
              onClick={() => phase === 'idle' && !unavailable && setMethod(option.id)}
              initial={reducedMotion ? false : { opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ ...soft, delay: 0.08 + index * 0.04 }}
            >
              <span {...stylex.props(s.methodGlyph)}>
                <DeviceGlyph kind={option.kind} size={26} />
              </span>
              <span {...stylex.props(s.methodTitle)}>
                {copy.title}
                {unavailable ? (
                  <span {...stylex.props(parts.tag)}>{unavailable}</span>
                ) : copy.tag ? (
                  <span {...stylex.props(parts.tag, parts.tagOk)}>
                    <StatusDot status="live" />
                    {copy.tag}
                  </span>
                ) : null}
              </span>
              <span {...stylex.props(s.methodBody)}>{copy.body}</span>
              <span
                {...stylex.props(s.methodRadio, active && s.methodRadioActive)}
                aria-hidden="true"
              />
            </motion.button>
          );
        })}
      </div>

      <AnimatePresence initial={false}>
        {method ? (
          <motion.div
            key={method}
            {...stylex.props(s.detail)}
            initial={reducedMotion ? false : { opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={reducedMotion ? undefined : { opacity: 0, y: 4 }}
            transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
          >
            <div {...stylex.props(s.inner)}>
              {phase === 'done' ? (
                <Paired
                  kind={pairedDevice.kind}
                  name={pairedDevice.name}
                  detail={pairedDevice.detail}
                />
              ) : method === 'local' ? (
                <LocalPair
                  phase={phase}
                  machine={localMachine}
                  status={localStatus}
                  onStart={() => setPhase('working')}
                  onDone={complete}
                />
              ) : method === 'remote' ? (
                e2ee.runtime && e2ee.workspaceId ? (
                  <RemotePair
                    workspaceId={e2ee.workspaceId}
                    runtime={e2ee.runtime}
                    onStart={() => setPhase('working')}
                    onDone={complete}
                  />
                ) : null
              ) : (
                <CloudPair />
              )}
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

function Paired({ kind, name, detail }: { kind: DeviceKind; name: string; detail: string }) {
  const { t } = useTranslation();
  return (
    <motion.div
      {...stylex.props(s.paired)}
      initial={{ opacity: 0, scale: 0.98 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={spring}
    >
      <span {...stylex.props(s.pairedGlyph)}>
        <DeviceGlyph kind={kind} size={22} />
        <span {...stylex.props(s.pairedBadge)}>
          <DrawnCheck size={10} />
        </span>
      </span>
      <span>
        <strong {...stylex.props(s.pairedTitle)}>
          {t('harness.pair.connectedTitle', '{{name}} is connected', { name })}
        </strong>
        <small {...stylex.props(s.pairedMeta)}>
          {t('harness.pair.connectedMeta', '{{detail}} · setting up the harness…', { detail })}
        </small>
      </span>
    </motion.div>
  );
}

function LocalPair({
  phase,
  machine,
  status,
  onStart,
  onDone,
}: {
  phase: Phase;
  machine: MachineViewMeta | null;
  status: 'online' | 'offline' | 'unknown';
  onStart: () => void;
  onDone: (machineId: MachineId) => void;
}) {
  const { t } = useTranslation();
  // The machine is already paired in reality — the card just selects it, so
  // the "working" beat is only long enough to let the check draw in.
  useEffect(() => {
    if (phase !== 'working' || !machine) return;
    const timer = window.setTimeout(() => onDone(machine.id), 450);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, machine?.id]);

  if (!machine) {
    return (
      <p {...stylex.props(s.lede)}>
        {t(
          'harness.pair.localDesktopOnlyHint',
          'This device can only run agents inside the {{brand}} desktop app.',
          { brand: BRAND }
        )}
      </p>
    );
  }

  const device = machineToDevice(machine, status);
  return (
    <div {...stylex.props(s.split)}>
      <div {...stylex.props(s.facts)}>
        <Fact label={t('harness.devices.deviceLabel', 'Device')} value={device.name} />
        <Fact label={t('harness.devices.system', 'System')} value={device.os || '—'} />
        <Fact
          label={t('harness.devices.runtime', 'Runtime')}
          value={device.version ? `${BRAND} ${device.version}` : BRAND}
        />
      </div>
      <Button variant="primary" size="lg" onClick={onStart} disabled={phase === 'working'}>
        {phase === 'working' ? (
          <>
            <Spinner /> {t('harness.pair.pairing', 'Pairing')}
          </>
        ) : (
          <>
            {t('harness.pair.useThisComputer', 'Use this computer')} <ArrowRight size={14} />
          </>
        )}
      </Button>
    </div>
  );
}

const POLL_MS = 2000;
const TERMINAL = new Set<RemoteMachineStatus['status']>(['expired', 'conflict', 'cancelled']);

/**
 * The remote offer: begin → the real command → inspect until the remote CLI
 * claims → approve → admitted. Every label the listen line shows is a literal
 * wire status; the TTL ring reads the offer's own `expiresAt`.
 */
function RemotePair({
  workspaceId,
  runtime,
  onStart,
  onDone,
}: {
  workspaceId: string;
  runtime: RemotePairingRuntime;
  onStart: () => void;
  onDone: (machineId: MachineId) => void;
}) {
  const { t } = useTranslation();
  const [offer, setOffer] = useState<{
    pairingSessionId: string;
    command: string;
    offeredAt: number;
  } | null>(null);
  const [beginError, setBeginError] = useState<Error | null>(null);
  const [status, setStatus] = useState<RemoteInspection | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const { copied, copy } = useCopy();
  const active = useRef(true);
  const approving = useRef(false);
  const doneRef = useRef(false);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  // There is nothing to show before the command exists, so begin fires on
  // mount; the reply already carries the first status.
  useEffect(() => {
    let cancelled = false;
    runtime.beginRemoteMachinePairing!(workspaceId)
      .then((result) => {
        if (cancelled || !active.current) return;
        setOffer({
          pairingSessionId: result.pairingSessionId,
          command: result.command,
          offeredAt: Date.now(),
        });
        setStatus({ ...result, summary: null });
      })
      .catch((error) => {
        if (!cancelled && active.current) {
          setBeginError(error instanceof Error ? error : new Error(String(error)));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [runtime, workspaceId]);

  // Claimed → approve once, only after the out-of-band pairing command MAC verifies.
  useEffect(() => {
    if (
      !offer ||
      !status ||
      status.status !== 'claimed' ||
      !status.summary ||
      status.macVerified !== true
    )
      return;
    if (approving.current) return;
    approving.current = true;
    onStart();
    void (async () => {
      try {
        await runtime.approveRemoteMachinePairing!(
          workspaceId,
          offer.pairingSessionId,
          status.summary!
        );
      } catch {
        // The next inspect answers with the wire truth; nothing is faked.
      } finally {
        approving.current = false;
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    offer?.pairingSessionId,
    status?.status,
    status?.summary,
    status?.macVerified,
    runtime,
    workspaceId,
    onStart,
  ]);

  // Poll inspect on a fixed interval until a terminal status or unmount.
  useEffect(() => {
    if (!offer) return;
    let cancelled = false;
    let timer: number | null = null;
    const tick = async () => {
      try {
        const next = await runtime.inspectRemoteMachinePairing!(
          workspaceId,
          offer.pairingSessionId
        );
        if (cancelled || !active.current || doneRef.current) return;
        setStatus(next);
        if (!TERMINAL.has(next.status) && !(next.status === 'claimed' && next.macVerified !== true))
          timer = window.setTimeout(tick, POLL_MS);
      } catch {
        if (!cancelled && !doneRef.current) timer = window.setTimeout(tick, POLL_MS);
      }
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offer?.pairingSessionId, runtime, workspaceId]);

  const machineId = status?.material?.machineId ?? null;

  // admitted/ready: the machine is real — select it and let the list show it.
  useEffect(() => {
    if (doneRef.current || !machineId || !status) return;
    if (status.status !== 'admitted' && status.status !== 'ready') return;
    doneRef.current = true;
    onDone(machineId as MachineId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status?.status, machineId]);

  // A pending offer must not outlive the sheet that created it.
  useEffect(
    () => () => {
      if (offer && !doneRef.current) {
        runtime.cancelRemoteMachinePairing!(workspaceId, offer.pairingSessionId).catch(() => {});
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [offer?.pairingSessionId, runtime, workspaceId]
  );

  // The TTL ring reads the offer's real expiry, ticking once a second.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const expiresAt = status?.expiresAt ?? null;
  const leftSeconds = expiresAt ? Math.max(0, Math.ceil((expiresAt - now) / 1000)) : null;
  const ttlTotal =
    offer && expiresAt ? Math.max(1, Math.ceil((expiresAt - offer.offeredAt) / 1000)) : 600;
  const mm = leftSeconds === null ? '--' : String(Math.floor(leftSeconds / 60)).padStart(2, '0');
  const ss = leftSeconds === null ? '--' : String(leftSeconds % 60).padStart(2, '0');

  const claimed = !!status && ['claimed', 'admitting', 'admitted', 'ready'].includes(status.status);
  const machineLabel =
    status?.material?.machineId ??
    (status?.summary ? t('harness.pair.claimedMachine', 'The claimed machine') : null);
  const locationText =
    [status?.location?.city, status?.location?.country].filter(Boolean).join(', ') || null;

  if (beginError) {
    return (
      <div {...stylex.props(s.remote)}>
        <NoticeBanner tone="danger" role="alert">
          {t('harness.pair.offerFailed', 'Could not create a pairing offer: {{message}}', {
            message: beginError.message,
          })}
        </NoticeBanner>
      </div>
    );
  }

  return (
    <div {...stylex.props(s.remote)}>
      <div {...stylex.props(s.remoteHead)}>
        <span {...stylex.props(s.lede)}>{t('harness.pair.oneCommand', 'One command')}</span>
        <span {...stylex.props(s.ttl)} title={t('harness.pair.offerExpires', 'The offer expires')}>
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <circle
              cx="8"
              cy="8"
              r="6"
              fill="none"
              stroke="currentColor"
              strokeOpacity="0.2"
              strokeWidth="2"
            />
            <circle
              cx="8"
              cy="8"
              r="6"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeDasharray={`${((leftSeconds ?? 0) / Math.max(1, ttlTotal)) * 37.7} 37.7`}
              transform="rotate(-90 8 8)"
              strokeLinecap="round"
            />
          </svg>
          {mm}:{ss}
        </span>
      </div>

      <p {...stylex.props(s.lede)}>
        {t(
          'harness.pair.commandHint',
          'Run this on the machine you want to add. It installs the runtime and claims this offer.'
        )}
      </p>
      <div {...stylex.props(s.cmd)}>
        <Terminal size={14} {...stylex.props(s.cmdIcon)} />
        <code {...stylex.props(s.cmdCode)}>
          {offer?.command ??
            t('harness.pair.preparingCommand', 'Preparing the pairing command…')}
        </code>
        <button
          type="button"
          {...stylex.props(parts.iconBtn, s.cmdAction)}
          aria-label={t('harness.pair.copyCommand', 'Copy command')}
          disabled={!offer}
          onClick={() => offer && copy(offer.command)}
        >
          <CopyIcon copied={copied} />
        </button>
      </div>

      <div {...stylex.props(s.listen)}>
        <span {...stylex.props(s.radar)} aria-hidden="true">
          <i {...stylex.props(s.radarRing, claimed && s.radarRingHeard)} />
          <i {...stylex.props(s.radarRing, s.radarRingSecond, claimed && s.radarRingHeard)} />
          <StatusDot status="live" />
        </span>
        <AnimatePresence mode="wait" initial={false}>
          <motion.span
            key={status?.status ?? 'waiting'}
            {...stylex.props(s.listenText)}
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.18 }}
          >
            {status?.status === 'expired' ? (
              t(
                'harness.pair.statusExpired',
                'This offer expired — close and reopen to get a new command.'
              )
            ) : status?.status === 'conflict' ? (
              t(
                'harness.pair.statusConflict',
                'Another admission is in progress — finish it first.'
              )
            ) : status?.status === 'cancelled' ? (
              t('harness.pair.statusCancelled', 'Offer cancelled.')
            ) : status?.status === 'claimed' && status.macVerified !== true ? (
              t(
                'harness.pair.statusMacFailed',
                'Could not verify the pairing command — close and reopen to generate a new command.'
              )
            ) : claimed ? (
              <>
                <b {...stylex.props(s.listenStrong)}>
                  {machineLabel ?? t('harness.pair.machineFallback', 'Machine')}
                </b>{' '}
                {status?.status === 'ready'
                  ? t('harness.pair.statusReady', 'is admitted')
                  : status?.status === 'admitted'
                    ? t('harness.pair.statusAdmitted', 'admitted · finishing…')
                    : t('harness.pair.statusClaimed', 'claimed this offer · admitting…')}
                {locationText ? ` · ${locationText}` : ''}
              </>
            ) : (
              t('harness.pair.statusListening', 'Listening for a machine to claim this offer')
            )}
          </motion.span>
        </AnimatePresence>
      </div>
    </div>
  );
}

/**
 * There is no cloud-VM RPC to call yet, so the drawn panel is honest about
 * it: the fields stay as drawn, but the action is disabled instead of faking
 * a boot sequence.
 */
function CloudPair() {
  const { t } = useTranslation();
  return (
    <div {...stylex.props(s.cloud)}>
      <p {...stylex.props(s.lede)}>
        {t(
          'harness.pair.cloudUnavailableHint',
          'Cloud sandboxes are not available yet — this build cannot create one.'
        )}
      </p>
    </div>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div {...stylex.props(s.fact)}>
      <span {...stylex.props(s.factLabel)}>{label}</span>
      <b {...stylex.props(s.factValue)}>{value}</b>
    </div>
  );
}

export type { Phase as PairPhase };
