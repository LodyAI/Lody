import { rememberE2eeDeviceApproval } from '@/lib/e2ee-device-notes';
import { currentE2eeDeviceLabel } from '@/lib/e2ee-device-profile';
import { E2eeIdentityRecovery } from './pages/e2ee-identity-recovery';
import * as stylex from '@stylexjs/stylex';
import { Bot } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
// The product adapter mounts the window drag strip on the overlay, so the desktop
// window stays movable while the confirmation is open.
import { AlertDialog } from '@/ui/dialog';
import { localAgentStartAtom } from '@/atoms/local-agent-start';
import { classifyE2eeControlFailure } from '@/lib/e2ee-control-failure';
import { E2eeAgentStart } from './e2ee/e2ee-agent-start';
import { E2eeSetupRow } from './e2ee/e2ee-setup-row';

const styles = stylex.create({
  details: {
    display: 'grid',
    gridTemplateColumns: 'fit-content(35%) minmax(0, 1fr)',
    alignItems: 'baseline',
    columnGap: space[4],
    rowGap: space[2],
    marginTop: space[2],
    overflowWrap: 'anywhere',
    textWrap: 'pretty',
    lineHeight: text.subheadlineLeading,
    fontSize: text.subheadlineSize,
  },
  value: { color: colors.label, fontWeight: 500 },
  // The recovery region brings its own inset; here its text lines up with the row's.
  recovery: {
    display: { default: 'block', ':empty': 'none' },
    margin: `calc(-1 * ${space[4]})`,
  },
});

type Pairing = Awaited<ReturnType<NonNullable<E2eeWorkspaceRuntime['prepareLocalAgent']>>>;
type Stall = 'notYet' | 'pending' | 'failed';
/** A click, a bounded check while waiting, or the page asking on the user's behalf. */
type Trigger = 'click' | 'recheck' | 'ask';
type Runtime = Pick<
  E2eeWorkspaceRuntime,
  'prepareLocalAgent' | 'admitLocalAgent' | 'status' | 'resetLocalAgent' | 'resetIdentity'
>;

/** The longest this view shows one preparation or admission as in progress. Main keeps
 * working past it; the view moves to waiting, and an exact retry rejoins that work. */
export const LOCAL_AGENT_STEP_DEADLINE_MS = 45_000;
/** While waiting, check again after these delays; then wait for the user to retry. */
export const LOCAL_AGENT_RECHECK_DELAYS_MS: readonly number[] = [
  3_000, 6_000, 12_000, 24_000, 30_000, 30_000,
];
const PENDING = 'e2ee_local_agent_pending';
/** Clears by itself, unlike a damaged or locked identity that the person has to act on. */
const isPassing = (error: unknown) =>
  ['network', 'server', 'identity-busy'].includes(classifyE2eeControlFailure(error).kind);
const withinDeadline = <T,>(work: Promise<T>) =>
  new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(PENDING)), LOCAL_AGENT_STEP_DEADLINE_MS);
    work.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        window.clearTimeout(timer);
        reject(error);
      }
    );
  });

type ApprovalProps = {
  workspaceId: string;
  workspaceName: string;
  runtime: Runtime | undefined;
  /** `null` until it is known whether this computer runs agents at all. */
  enabled: boolean | null;
  localAgentRunning: boolean | null;
  /** Opens the confirmation without a click. Consent itself stays with the user. */
  askNow?: boolean;
  /** Places the offer, an `E2eeSetupRow`: `undefined` until it is known whether there is
   * one, `null` while there is none. The question itself opens wherever that is. `on` is the
   * same line without an offer, once the agents are on. */
  children: (row: ReactNode, on?: ReactNode) => ReactNode;
};

/** Each new local pairing session requires consent, including an already admitted machine.
 * The offer is shown only while the local agent does not already run this workspace:
 * component state is per mount, so the running workspace is the durable answer. */
export function E2eeLocalAgentApproval(props: ApprovalProps) {
  // No pairing, approval or phase crosses to another workspace.
  return <LocalAgentApproval key={props.workspaceId} {...props} />;
}

function LocalAgentApproval({
  workspaceId,
  workspaceName,
  runtime,
  enabled,
  localAgentRunning,
  askNow = false,
  children,
}: ApprovalProps) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<
    'idle' | 'preparing' | 'confirm' | 'admitting' | 'waiting' | 'error' | 'ready'
  >('idle');
  const [recoveryError, setRecoveryError] = useState('');
  const [recoveryMachine, setRecoveryMachine] = useState(true);
  // `notYet` and `notStarted` follow only a confirmed admission: access is approved, and the
  // agents still have to start. A timeout proves neither outcome.
  const [stalled, setStalled] = useState<Stall | 'stillNot' | 'notStarted' | null>(null);
  const retried = useRef(false);
  // This attempt is the user's own check, after the automatic ones found nothing.
  const lastCheck = useRef(false);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const approved = useRef(false);
  const [available, setAvailable] = useState<boolean | null>(null);
  useEffect(() => {
    let current = true;
    setAvailable(null);
    if (enabled && runtime)
      void runtime.status(workspaceId).then(
        (status) => {
          if (current) setAvailable(status.hasDeviceCredential === true);
        },
        (error) => {
          if (current) {
            setRecoveryMachine(false);
            setRecoveryError(error instanceof Error ? error.message : '');
            setPhase('error');
          }
        }
      );
    return () => {
      current = false;
    };
  }, [enabled, runtime, workspaceId]);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  // Each attempt owns the phase only until a newer one starts; a result that arrives
  // after its deadline or after a newer attempt changes nothing.
  const attempt = useRef(0);
  const current = (owner: number) => active.current && attempt.current === owner;
  const [recheck, setRecheck] = useState(0);
  const prepareRef = useRef<(trigger: Trigger) => Promise<void>>(async () => {});
  const asked = useRef(false);
  useEffect(() => {
    if (!askNow || asked.current || localAgentRunning !== false || available !== true) return;
    asked.current = true;
    void prepareRef.current('ask');
  }, [askNow, localAgentRunning, available]);
  // A running workspace answers an idle offer or a pending activation. An attempt the
  // user is in the middle of (confirming, admitting, recovering) keeps its own phase.
  const runningHere = localAgentRunning === true && (phase === 'idle' || phase === 'waiting');
  // While waiting, reconcile on a bounded backoff so a slow start completes without a
  // click. A hidden window waits until it is visible again; any other phase cancels.
  useEffect(() => {
    if (phase !== 'waiting' || runningHere || recheck >= LOCAL_AGENT_RECHECK_DELAYS_MS.length)
      return undefined;
    let visibilityWait: (() => void) | undefined;
    const run = () => void prepareRef.current('recheck');
    const timer = window.setTimeout(() => {
      if (document.visibilityState !== 'hidden') return run();
      const visible = () => {
        if (document.visibilityState === 'hidden') return;
        document.removeEventListener('visibilitychange', visible);
        visibilityWait = undefined;
        run();
      };
      document.addEventListener('visibilitychange', visible);
      visibilityWait = () => document.removeEventListener('visibilitychange', visible);
    }, LOCAL_AGENT_RECHECK_DELAYS_MS[recheck]);
    return () => {
      window.clearTimeout(timer);
      visibilityWait?.();
    };
  }, [phase, recheck, runningHere]);
  const checksUsedUp = recheck >= LOCAL_AGENT_RECHECK_DELAYS_MS.length;
  const waitsForStart = phase === 'ready' || stalled === 'notYet' || stalled === 'notStarted';
  const start =
    !enabled || localAgentRunning || !waitsForStart
      ? null
      : phase !== 'ready' && (checksUsedUp || stalled === 'notStarted')
        ? 'late'
        : 'starting';
  // The composer names the same state as this row, for as long as the row is here.
  const setStart = useSetAtom(localAgentStartAtom);
  useEffect(() => {
    if (!start) return undefined;
    const own = { workspaceId, state: start } as const;
    setStart(own);
    return () => setStart((shown) => (shown === own ? null : shown));
  }, [setStart, start, workspaceId]);
  const busy = phase === 'preparing' || phase === 'admitting';
  const reset = () => {
    setStalled(null);
    setPhase('idle');
  };
  const stall = (reason: Stall) => {
    if (reason === 'notYet') {
      retried.current = false;
      setStalled(lastCheck.current ? 'notStarted' : reason);
    } else setStalled(retried.current ? 'stillNot' : reason);
  };
  const fail = (owner: number, error: unknown, deviceRead: boolean) => {
    if (!current(owner)) return;
    const pending = error instanceof Error && error.message.includes(PENDING);
    if (deviceRead) stall(pending ? 'pending' : 'failed');
    else setStalled(null);
    if (error instanceof Error) {
      setRecoveryError(error.message);
      setRecoveryMachine(/\be2ee_machine_/.test(error.message));
    }
    setPhase(pending ? 'waiting' : 'error');
  };
  const admit = async (material: Pairing, owner = ++attempt.current) => {
    if (!runtime?.admitLocalAgent) return;
    approved.current = true;
    setPhase('admitting');
    // Same computer, so this host's own name and system describe the agent too. A machine
    // admitted earlier keeps whatever was recorded then.
    if (!material.admitted)
      rememberE2eeDeviceApproval(
        [{ workspaceId, deviceId: material.deviceId }],
        currentE2eeDeviceLabel()
      );
    try {
      const result = await withinDeadline(
        runtime.admitLocalAgent(workspaceId, material.pairingSessionId)
      );
      if (!current(owner)) return;
      if (!result.ready) stall('notYet');
      setPhase(result.ready ? 'ready' : 'waiting');
    } catch (error) {
      fail(owner, error, true);
    }
  };
  const prepare = async (trigger: Trigger) => {
    if (busy || !runtime?.prepareLocalAgent) return;
    if (trigger === 'click') {
      retried.current = stalled !== null;
      lastCheck.current = checksUsedUp && (stalled === 'notYet' || stalled === 'notStarted');
    }
    // A click starts a fresh round of automatic checks, except for the one check it asks for
    // once they are used up; an automatic check uses one.
    if (trigger === 'recheck') setRecheck((count) => count + 1);
    else if (!lastCheck.current) setRecheck(0);
    const owner = ++attempt.current;
    setPhase('preparing');
    let deviceRead = false;
    try {
      const status = await withinDeadline(runtime.status(workspaceId));
      if (!current(owner)) return;
      deviceRead = true;
      setAvailable(status.hasDeviceCredential === true);
      if (!status.hasDeviceCredential) {
        reset();
        return;
      }
      const material = await withinDeadline(runtime.prepareLocalAgent(workspaceId));
      if (!current(owner)) return;
      setPairing(material);
      // Only the session the user already approved, or the same already-admitted machine
      // after main rotated the settled session while activation was still finishing,
      // continues without asking again. A lost CLI identity (`admitted: false`) asks again.
      if (
        approved.current &&
        (pairing?.pairingSessionId === material.pairingSessionId || material.admitted)
      )
        await admit(material, owner);
      // An admitted machine that is still starting needs no question of its own accord.
      else if (trigger === 'ask' && material.admitted) reset();
      else {
        approved.current = false;
        setStalled(null);
        setPhase('confirm');
      }
    } catch (error) {
      // An automatic check that never got an answer learned nothing: go on waiting.
      if (trigger === 'recheck' && !deviceRead && isPassing(error)) {
        if (current(owner)) setPhase('waiting');
      } else fail(owner, error, deviceRead);
    }
  };
  useLayoutEffect(() => {
    prepareRef.current = prepare;
  });
  if (
    enabled === false ||
    runningHere ||
    available === false ||
    !runtime?.prepareLocalAgent ||
    !runtime.admitLocalAgent ||
    phase === 'ready'
  )
    return (
      <>
        {children(
          null,
          // An activated agent still has to open the workspace. Only its own report ticks it.
          enabled && (localAgentRunning || phase === 'ready') && (
            <E2eeSetupRow
              icon={Bot}
              title={t(localAgentRunning ? 'e2ee.localAgent.on' : 'e2ee.localAgent.title')}
              done={localAgentRunning === true}
              action={<E2eeAgentStart />}
            />
          )
        )}
      </>
    );
  if (enabled === null || localAgentRunning === null || (available === null && phase !== 'error'))
    return <>{children(undefined)}</>;
  const feedback =
    stalled ?? (phase === 'waiting' ? 'pending' : phase === 'error' ? 'checkFailed' : null);
  return (
    <>
      {children(
        <E2eeSetupRow
          icon={Bot}
          title={t('e2ee.localAgent.title')}
          text={
            stalled !== 'notYet' &&
            feedback &&
            t(`e2ee.localAgent.${feedback}`, { workspace: workspaceName })
          }
          textRole={phase === 'error' ? 'alert' : 'status'}
          action={
            stalled === 'notYet' ? (
              <E2eeAgentStart
                onCheck={checksUsedUp && !busy ? () => void prepare('click') : undefined}
              />
            ) : (
              <Button
                size="small"
                variant="secondary"
                disabled={busy}
                onClick={() => void prepare('click')}
              >
                {t(
                  busy
                    ? 'e2ee.localAgent.working'
                    : stalled === 'notStarted'
                      ? 'e2ee.action.check'
                      : feedback
                        ? 'e2ee.lostAccess.retry'
                        : 'e2ee.localAgent.enable'
                )}
              </Button>
            )
          }
        >
          {phase === 'error' && (
            <div {...stylex.props(styles.recovery)}>
              <E2eeIdentityRecovery
                layout="region"
                error={recoveryError}
                runtime={runtime}
                workspaceId={workspaceId}
                machine={recoveryMachine}
                onReset={() => {
                  approved.current = false;
                  setPairing(null);
                  setRecoveryError('');
                  reset();
                }}
              />
            </div>
          )}
        </E2eeSetupRow>
      )}
      <AlertDialog.Root
        open={phase === 'confirm'}
        onOpenChange={(open) => {
          if (!open && phase === 'confirm' && !approved.current) {
            setPairing(null);
            reset();
          }
        }}
      >
        <AlertDialog.Content width={400}>
          <AlertDialog.Header>
            <AlertDialog.Title>{t('e2ee.localAgent.confirm')}</AlertDialog.Title>
            <AlertDialog.Description xstyle={styles.details}>
              <span>{t('e2ee.localAgent.access')}</span>
              <span {...stylex.props(styles.value)}>
                {t('e2ee.localAgent.confirmHelp', { workspace: workspaceName })}
              </span>
              {pairing && (
                <>
                  <span>{t('e2ee.localAgent.keyStorage')}</span>
                  <span {...stylex.props(styles.value)}>
                    {t(
                      pairing.protection === 'file'
                        ? 'e2ee.localAgent.keysInFile'
                        : 'e2ee.localAgent.keysInSystem'
                    )}
                  </span>
                </>
              )}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Close render={<Button variant="secondary" />}>
              {t('common.cancel')}
            </AlertDialog.Close>
            <Button
              variant="primary"
              onClick={() => {
                if (!pairing) return;
                // A new approval gets its own round of automatic checks.
                retried.current = lastCheck.current = false;
                setRecheck(0);
                void admit(pairing);
              }}
            >
              {t('e2ee.localAgent.allow')}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
    </>
  );
}
