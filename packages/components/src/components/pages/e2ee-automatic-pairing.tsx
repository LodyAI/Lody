import { useAtomValue } from 'jotai';
import { KeyRound } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  E2eeAutomaticPairingState,
  E2eeAccountPairingRequestState,
  E2eeWorkspaceRuntime,
} from '@lody/platform';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { browserOnlineAtom } from '@/atoms/control-connection';
import type { RecoveryRestoreResult } from '@/components/settings/e2ee/recovery-port';
import { useBrowserRecovery } from '@/hooks/use-browser-recovery';
import { useIsHandheldScanner } from '@/hooks/use-mobile';
import { usePoll } from '@/hooks/use-poll';
import { useStableCallback } from '@/hooks/use-stable-callback';
import { useStepTrail } from '@/hooks/use-step-trail';
import { currentE2eeDeviceLabel } from '@/lib/e2ee-device-profile';
import { pairingFailureKey } from '@/lib/e2ee-pairing-failure-key';
import { refusalOf } from '@/lib/e2ee-pairing-refusal';
import { isNativeAppShell } from '@/lib/native-platform';
import { E2eeBrowserConsent } from '../e2ee/e2ee-browser-consent';
import { useRequestedDeviceName } from '../e2ee/e2ee-device-note';
import { E2eeFindQuestionStep } from '../e2ee/e2ee-find-question-step';
import { E2eeKeysOnTheWayStep } from '../e2ee/e2ee-keys-on-the-way-step';
import { E2eeLeftOutStep } from '../e2ee/e2ee-left-out-step';
import { E2eeNotLetInStep } from '../e2ee/e2ee-not-let-in-step';
import { E2eeOfflineStep } from '../e2ee/e2ee-offline-step';
import { E2eeOpenHereStep } from '../e2ee/e2ee-open-here-step';
import { E2eeOtherWays, type E2eeOtherWay } from '../e2ee/e2ee-other-ways';
import { E2eePairingCode } from '../e2ee/e2ee-pairing-code';
import { E2eePairingPage } from '../e2ee/e2ee-pairing-page';
import { E2eePasteInBrowserStep } from '../e2ee/e2ee-paste-in-browser-step';
import { E2eePressAllowStep } from '../e2ee/e2ee-press-allow-step';
import { E2eePreviousRequestStep } from '../e2ee/e2ee-previous-request-step';
import { E2eeProblemLine } from '../e2ee/e2ee-problem-line';
import { E2eeScanCodeStep } from '../e2ee/e2ee-scan-code-step';
import { E2eeStep } from '../e2ee/e2ee-step';
import { E2eeTypeOtherCodeStep } from '../e2ee/e2ee-type-other-code-step';
import { E2eeUpdateLodyStep } from '../e2ee/e2ee-update-lody-step';
import { E2eeLostAccess, type E2eeLostAccessProps } from './e2ee-lost-access';
import { passkeyMayOpen, type E2eeDeviceRecovery } from './e2ee-device-recovery';
import { opensHere } from './e2ee-opens-here';
import { restoreFromBackup, type RestoreOutcome } from './e2ee-restore-from-backup';
import { DEAD_CODE, isInstalling, RENEW_MS, useScanToJoin } from './e2ee-scan-to-join';

const POLL_MS = 2000;
/** The announced request speaks only for this workspace; what else it opened is read apart. */
const SIBLINGS_MS = 5000;
/** Once the first code ran out unanswered, nobody waits for this page to react within
 * seconds. A push hint still does that. */
const LATE_POLL_MS = 10_000;
const LATE_SIBLINGS_MS = 60_000;
/** After this long without a key the page says that it takes longer, and offers a retry. */
const KEYS_SLOW_MS = 15_000;
/** Only an outage retries quietly. */
const failureKey = (cause: unknown) => pairingFailureKey(cause, 'e2ee.auto.connectionRetry');
/** The request that is in this one's way, where the host can end exactly that one. */
const replaceable = (request: E2eeAccountPairingRequestState | null | undefined) =>
  request?.status === 'waiting' && /^[0-9a-f]{32}$/.test(request.lookupId ?? '') ? request : null;
/** Nobody can answer this request any more, or hardly in time. */
const outlived = ({ phase, expiresAt }: E2eeAutomaticPairingState) =>
  phase === 'expired' ||
  phase === 'cancelled' ||
  (phase === 'waiting' && expiresAt - Date.now() <= RENEW_MS);

/** Where the person is while this device asks. What the request came to takes precedence. */
type Step = 'start' | 'guide' | 'browser' | 'scan' | 'type' | 'away';

/**
 * What a signed-in device shows until another of the person's devices let it into the
 * workspace: one step per screen. It opens one request, announces it to those devices and
 * moves on by itself. A phone can also answer the code another device shows; that request
 * replaces the announced one.
 */
export function E2eeAutomaticPairingPage({
  runtime,
  workspaceId,
  onJoined,
  onBack,
  keyFailure,
  onRetryKeys,
  lostAccess,
  startInRecovery,
  onSwitchAccount,
}: {
  runtime: E2eeWorkspaceRuntime;
  workspaceId: string;
  onJoined: (restored?: 'chat' | 'devices') => void;
  /** Leaves for the other workspaces; the request keeps waiting. Absent where no other one
   * opens here. */
  onBack?: () => void;
  keyFailure?: boolean;
  onRetryKeys?: () => void;
  /** The way out when no other device can approve: restore, ask for help, or remove. */
  lostAccess?: Omit<E2eeLostAccessProps, 'workspaceId'>;
  startInRecovery?: boolean;
  onSwitchAccount?: () => void;
}) {
  const { t } = useTranslation();
  const form = useIsHandheldScanner() ? 'phone' : 'computer';
  const offline = !useAtomValue(browserOnlineAtom);
  const requestedName = useRequestedDeviceName();
  const trail = useStepTrail<Step>('start', startInRecovery && lostAccess ? 'away' : undefined);
  const [asText, setAsText] = useState(false);
  const [approvalChoice, setApprovalChoice] = useState<{
    runtime: E2eeWorkspaceRuntime;
    workspaceId: string;
  } | null>(null);
  const needsChoice = Boolean(runtime.requirePersonalComputer || runtime.openBrowserRecovery);
  const canStart =
    !needsChoice ||
    (approvalChoice?.runtime === runtime && approvalChoice.workspaceId === workspaceId);
  const [state, setState] = useState<E2eeAutomaticPairingState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [generation, setGeneration] = useState(0);
  /** The first code ran out unanswered. */
  const [late, setLate] = useState(false);
  const [blocked, setBlocked] = useState<E2eeAccountPairingRequestState | null>(null);
  /** `blocked` as of now, for a read that finds the same request again. */
  const blockedRef = useRef(blocked);
  const block = useCallback((request: E2eeAccountPairingRequestState | null) => {
    blockedRef.current = request;
    setBlocked(request);
  }, []);
  const reportJoined = useStableCallback(onJoined);
  /** Another request than the announced one let this device in. */
  const [joined, setJoined] = useState(false);
  const joinOtherwise = useStableCallback(() => {
    if (joined) return;
    setJoined(true);
    onJoined();
  });
  /** The person's own recovery opened the workspace. */
  const [recovered, setRecovered] = useState(false);
  const openBrowserRecovery = useBrowserRecovery(runtime, workspaceId, () => {
    setRecovered(true);
    onJoined('chat');
  });
  // The request under a code from another screen replaces this page's own, so the page
  // neither reads nor starts one until that is over.
  const scan = useScanToJoin({
    runtime,
    workspaceId,
    onJoined: joinOtherwise,
  });
  /** “Can’t find the request?” was pressed for the request that waits right now. */
  const [nothingToPress, setNothingToPress] = useState(false);
  /** The announced request with everything it asks for, as last read. */
  const [answers, setAnswers] = useState<{
    generation: number;
    request: E2eeAccountPairingRequestState | null;
  } | null>(null);
  const [unlocking, setUnlocking] = useState(false);
  /** What a recovery that this page knows of came to so far. */
  const [restored, setRestored] = useState<RestoreOutcome>();
  const onRefused = useStableCallback(() => {
    // Don't interrupt recovery or send a same-phone transfer back to the scanner.
    if (trail.step !== 'away' && trail.step !== 'browser') trail.reset();
    // Announced, a new request would make the device that just refused ask again by itself.
    // Unannounced, its code still works there.
    if (form === 'computer' && runtime.requestAccountPairing) void scan.showCode();
  });
  // This device's exact access loss here ends any earlier approval: it is never shown as
  // authorized again.
  const lost = state?.phase === 'revoked' || state?.phase === 'removed';
  const receiving =
    !lost &&
    (joined ||
      state?.phase === 'syncing' ||
      state?.phase === 'joined' ||
      scan.phase.kind === 'joined' ||
      (scan.phase.kind === 'waiting' && isInstalling(scan.phase.state)) ||
      // Allowed before this page was opened again.
      (blocked !== null && isInstalling(blocked)));
  const [slow, setSlow] = useState(false);
  const [keysAttempt, setKeysAttempt] = useState(0);
  /** The person left the wait for the keys to recover another way. An approval that arrives
   * later still takes the page back to that wait. */
  const [pastKeys, setPastKeys] = useState(false);
  useEffect(() => {
    if (!receiving || keyFailure) return undefined;
    const timer = setTimeout(() => setSlow(true), KEYS_SLOW_MS);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [receiving, keyFailure, keysAttempt]);
  // Another request is this device's way in, or it needs none any more.
  const paused =
    !canStart || scan.holding || joined || recovered || opensHere(restored, workspaceId);
  useEffect(() => {
    if (paused) return undefined;
    let alive = true,
      running = false,
      queued = false,
      refused = false,
      renewed = false,
      admitted = false,
      completed = false,
      /** The interval waits until then. As a time, so that sleep never prolongs it. */
      nextPoll = 0;
    setBusy(false);
    setError(null);
    setLate(false);
    block(null);
    const accept = (next: E2eeAutomaticPairingState | null) => {
      if (!alive || !next || next.workspaceId !== workspaceId) return;
      setState(next);
      setError(null);
      // The earlier request is over, and its code with it.
      block(null);
      if (next.phase === 'upgrade-required') {
        completed = true;
      } else if (next.phase === 'joined') {
        if (!completed) {
          completed = true;
          admitted = true;
          reportJoined();
        }
      } else if (next.phase === 'syncing' && !admitted) {
        admitted = true;
        reportJoined();
      } else if (next.phase === 'declined' && !refused) {
        refused = true;
        onRefused();
      }
    };
    const tick = async () => {
      if (!alive || completed) return;
      if (running) {
        queued = true;
        return;
      }
      running = true;
      try {
        do {
          queued = false;
          let retained = await runtime.automaticPairingState!(workspaceId);
          if (!alive) return;
          // Out of sight nobody reads the code, and every new one is a request to the service.
          const renew =
            retained && outlived(retained) && document.visibilityState !== 'hidden'
              ? retained
              : null;
          if (renew) {
            renewed = true;
            setLate(true);
            // The old code comes off the screen before it stops working.
            accept({ ...renew, pairingString: null, phase: 'preparing' });
            if (renew.phase === 'waiting') await runtime.cancelAutomaticPairing!(workspaceId);
            retained = null;
          }
          accept(
            retained ??
              (completed || admitted ? null : await runtime.startAutomaticPairing!(workspaceId))
          );
        } while (queued && alive && !completed);
      } catch (cause) {
        if (alive) {
          if (refusalOf(cause) !== 'pairing-elsewhere') setError(failureKey(cause));
          else
            try {
              const retained = await runtime.accountPairingRequest?.();
              if (!alive) return;
              const own = retained?.workspaces.find((item) => item.workspaceId === workspaceId);
              if (own?.state === 'joined') {
                // That request names this workspace, too, and was answered.
                joinOtherwise();
                return;
              }
              const previous = runtime.restartAutomaticPairing ? replaceable(retained) : null;
              if (previous) {
                if (blockedRef.current?.lookupId !== previous.lookupId) setError(null);
                block(previous);
              } else setError('e2ee.accountPair.error.pairing-update-required');
            } catch {
              // A failed inspection authorizes no cancellation.
              setError(failureKey(cause));
            }
        }
      } finally {
        running = false;
        nextPoll = renewed && !admitted ? Date.now() + LATE_POLL_MS : 0;
      }
    };
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = runtime.subscribeAutomaticPairing?.(() => void tick());
    } catch {
      /* Live discovery is optional; scoped polling still verifies the same originals. */
    }
    void tick();
    const timer = setInterval(() => {
      if (Date.now() >= nextPoll) void tick();
    }, POLL_MS);
    const wake = () => void tick();
    window.addEventListener('online', wake);
    // A code that ran out while nobody looked is replaced before anyone uses it.
    document.addEventListener('visibilitychange', wake);
    return () => {
      alive = false;
      unsubscribe?.();
      clearInterval(timer);
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [runtime, workspaceId, generation, paused, block, joinOtherwise, onRefused, reportJoined]);
  /** Another object once the host or the workspace changed, or the page is gone. */
  const ownerRef = useRef({});
  const sameOwner = (owner: object) => ownerRef.current === owner;
  useLayoutEffect(
    () => () => {
      ownerRef.current = {};
    },
    [runtime, workspaceId]
  );
  const restartPrevious = async (confirmed: E2eeAccountPairingRequestState) => {
    const owner = ownerRef.current;
    const expectedLookupId = confirmed.lookupId;
    if (busy || !expectedLookupId || !runtime.restartAutomaticPairing) return;
    setBusy(true);
    try {
      const next = await runtime.restartAutomaticPairing(workspaceId, { expectedLookupId });
      if (sameOwner(owner)) {
        block(null);
        setState(next);
        setError(null);
        setGeneration((g) => g + 1);
      }
    } catch (cause) {
      if (!sameOwner(owner)) return;
      setError(failureKey(cause));
      try {
        const previous = replaceable(await runtime.accountPairingRequest?.());
        if (!sameOwner(owner)) return;
        block(previous);
        // The page shows the request that took its place instead of the refusal.
        if (previous && refusalOf(cause) === 'pairing-elsewhere') setError(null);
      } catch {
        // The captured original remains visible; retry still uses only its exact ID.
      }
    } finally {
      if (sameOwner(owner)) setBusy(false);
    }
  };
  const restart = async (replace = false) => {
    const owner = ownerRef.current;
    if (busy) return;
    setBusy(true);
    try {
      if (replace) await runtime.cancelAutomaticPairing!(workspaceId);
      const next = await runtime.startAutomaticPairing!(workspaceId);
      if (sameOwner(owner)) {
        setState(next);
        setError(null);
        setGeneration((g) => g + 1);
      }
    } catch (cause) {
      if (sameOwner(owner)) setError(failureKey(cause));
    } finally {
      if (sameOwner(owner)) setBusy(false);
    }
  };

  usePoll(
    (receiving || (!paused && state?.phase === 'waiting')) &&
      Boolean(runtime.accountPairingRequest),
    late && !receiving ? LATE_SIBLINGS_MS : SIBLINGS_MS,
    async () => {
      if (document.visibilityState === 'hidden') return;
      try {
        setAnswers({ generation, request: await runtime.accountPairingRequest!() });
      } catch {
        // The announced request reports its own failures.
      }
    },
    undefined,
    true
  );
  const request =
    scan.phase.kind === 'waiting' || scan.phase.kind === 'joined'
      ? scan.phase.state
      : !scan.holding && answers?.generation === generation
        ? answers.request
        : null;
  const others = request?.workspaces.filter((item) => item.workspaceId !== workspaceId) ?? [];
  const opened = others.filter((item) => item.state === 'joined');
  const omitted = request?.workspaces.some(
    (item) => item.workspaceId === workspaceId && item.approval === 'omitted'
  );

  const listedName = lostAccess?.workspaceName || state?.workspaceName;
  const workspace = listedName || t('e2ee.join.unnamed');
  const email = lostAccess?.me?.email;
  const account = email || t('e2ee.letIn.sameAccount');
  const ownRecovery = lostAccess?.recovery;
  const recovery: E2eeDeviceRecovery | undefined = ownRecovery && {
    ...ownRecovery,
    restore: async (method, options, onResult) => {
      const owner = ownerRef.current;
      let isIn = false;
      // The other devices go on asking about this one until its request is withdrawn.
      const settle = (row: RecoveryRestoreResult) => {
        const soFar = { results: [row] };
        if (isIn || !opensHere(soFar, workspaceId)) return;
        isIn = true;
        void runtime.cancelAutomaticPairing?.(workspaceId).catch(() => undefined);
        if (!sameOwner(owner)) return;
        // Also for whoever went back meanwhile, to a code that no longer works.
        setRestored(soFar);
        trail.go('away');
      };
      const outcome = await ownRecovery.restore(method, options, (row) => {
        settle(row);
        onResult?.(row);
      });
      if (outcome.outcome === 'restored') outcome.results.forEach(settle);
      return outcome;
    },
  };
  const openWithPasskey = async () => {
    if (!recovery || unlocking) return;
    const owner = ownerRef.current;
    setUnlocking(true);
    let shown = false;
    const outcome = await restoreFromBackup(recovery.restore, 'passkey', undefined, (soFar) => {
      if (!sameOwner(owner)) return;
      setRestored(soFar);
      // Once: whoever goes back meanwhile stays there until all is done.
      if (!shown) trail.go('away');
      shown = true;
    });
    if (!sameOwner(owner)) return;
    setUnlocking(false);
    // Whoever dismissed the system prompt stays where they were.
    if (!outcome.results && outcome.error === null) return;
    setRestored(outcome);
    trail.go('away');
  };

  /** The camera or the typed code, without what an earlier code came to. */
  const enter = (step: 'scan' | 'type') => {
    void scan.leave();
    scan.begin();
    setNothingToPress(false);
    trail.go(step);
  };
  const entering = trail.step === 'scan' || trail.step === 'type';
  const asked = entering && scan.phase.kind === 'waiting';
  const back = trail.back
    ? () => {
        if (entering) {
          void scan.leave();
          if (trail.has(trail.step === 'scan' ? 'type' : 'scan')) scan.begin();
        }
        trail.back?.();
      }
    : undefined;
  const submit = (entered: string) => void scan.submit(entered);
  // Only its answer did not arrive, so the same code may still be right.
  const unsent = scan.phase.kind === 'failed' ? scan.phase.code : undefined;
  const resend = unsent === undefined ? undefined : () => submit(unsent);
  /** From the first step, with a request the other devices hear of. */
  const startOver = () => {
    trail.reset();
    if (!scan.holding) return void restart(state?.phase === 'waiting');
    // Once this one is withdrawn, the page asks by itself again. Until then nothing that is
    // read is about the new request.
    setState(null);
    void scan.leave();
  };

  // This device's earlier request names this workspace, too, so its code opens it as well.
  const earlier = blocked?.workspaces.some((item) => item.workspaceId === workspaceId)
    ? blocked.pairingString
    : null;
  const shown = busy
    ? null
    : scan.phase.kind === 'waiting'
      ? scan.phase.state.pairingString
      : scan.holding
        ? null
        : (earlier ?? state?.pairingString ?? null);
  const code = (carried: boolean) => (
    <E2eePairingCode
      testId="e2ee-auto-pair"
      code={shown}
      qr={!carried && !asText}
      onSwitch={carried ? undefined : () => setAsText(!asText)}
      copy
      onNewCode={() => {
        if (scan.holding) scan.renew();
        else if (blocked) void restartPrevious(blocked);
        else void restart(true);
      }}
      busy={busy || scan.phase.kind === 'submitting'}
    />
  );

  const failure = scan.holding ? scan.error : error;
  const problem = failure && <E2eeProblemLine>{t(failure)}</E2eeProblemLine>;
  const wayOut = (label: string): E2eeOtherWay[] =>
    lostAccess
      ? [
          {
            label,
            testId: 'e2ee-lost-access-entry',
            onPress: () => {
              setPastKeys(receiving || Boolean(keyFailure));
              setRestored(undefined);
              trail.go('away');
            },
          },
        ]
      : [];
  const withoutDevice = wayOut(t('e2ee.openHere.away'));
  const otherWays = <E2eeOtherWays ways={withoutDevice} />;
  /** For a step that speaks of no other device. */
  const anotherWay = <E2eeOtherWays ways={wayOut(t('e2ee.openHere.anotherWay', { workspace }))} />;
  /** Without `goBack`, Back leaves for the other workspaces. */
  const show = (
    step: string,
    content: ReactNode,
    goBack?: () => void,
    leave = onBack,
    backLabel = goBack ? undefined : t('e2ee.control.back')
  ) => (
    <E2eePairingPage
      step={step}
      onBack={goBack ?? leave}
      backLabel={backLabel}
      onLater={step === 'declined' && goBack ? lostAccess?.onBackToWorkspaces : undefined}
    >
      {content}
    </E2eePairingPage>
  );

  if (!canStart)
    return show(
      'consent',
      <E2eeBrowserConsent
        workspaceName={workspace}
        onConfirm={() => setApprovalChoice({ runtime, workspaceId })}
      />
    );
  if (state?.phase === 'removed')
    return show(
      'removed',
      <E2eeStep
        title={t('e2ee.openHere.removed.title', { workspace })}
        text={t('e2ee.openHere.removed.text', { workspace })}
      />,
      undefined,
      // Nothing is left to do here, so there is always a way out.
      lostAccess?.onRemoved
    );
  if (omitted && opened.length > 0)
    return show(
      'left-out',
      <E2eeLeftOutStep
        workspaceName={workspace}
        opened={opened}
        onOpen={lostAccess?.onOpenWorkspace}
        onAgain={startOver}
      />
    );
  // The camera, the fields and a restore answer a blip themselves.
  const inPlace = (entering && !asked) || trail.step === 'away';
  const recovering = pastKeys && trail.step === 'away' && lostAccess !== undefined;
  if (offline && ((receiving && !recovering) || !inPlace))
    return show('offline', <E2eeOfflineStep form={form} />);
  if ((receiving || keyFailure) && !recovering) {
    // The request ended before this workspace's key came through it.
    const ended = !joined && scan.phase.kind === 'joined' && scan.phase.state.status !== 'waiting';
    return show(
      'keys',
      <E2eeKeysOnTheWayStep
        opened={opened}
        waiting={[
          ...(omitted ? [] : [{ workspaceId, name: workspace, failed: keyFailure }]),
          ...others.filter((item) => item.state === 'pending' && item.approval === 'approved'),
        ]}
        slow={slow}
        otherWays={(slow || keyFailure) && lostAccess ? anotherWay : undefined}
        onOpen={lostAccess?.onOpenWorkspace}
        onAgain={
          keyFailure
            ? onRetryKeys
            : ended
              ? startOver
              : slow && onRetryKeys
                ? () => {
                    setKeysAttempt((attempt) => attempt + 1);
                    onRetryKeys();
                  }
                : undefined
        }
      />
    );
  }
  if (lostAccess && trail.step === 'away')
    return (
      <E2eeLostAccess
        {...lostAccess}
        workspaceId={workspaceId}
        workspaceName={listedName}
        recovery={recovery}
        onBrowserRecovery={openBrowserRecovery}
        onBack={() => trail.back?.()}
        restored={restored}
        // The request behind the code was answered already.
        code={!recovering && code(true)}
      />
    );
  if (state?.phase === 'upgrade-required' || scan.phase.kind === 'upgrade')
    return show('update', <E2eeUpdateLodyStep workspaceName={workspace} otherWays={anotherWay} />);
  const browserDeclined = trail.step === 'browser' && state?.phase === 'declined';
  if (browserDeclined || scan.phase.kind === 'interrupted')
    return show(
      browserDeclined ? 'declined' : 'interrupted',
      <E2eeStep
        title={t(`e2ee.openHere.declined.title.${form}`)}
        text={browserDeclined && t('e2ee.openHere.declined.browser')}
        actions={
          <Button
            size="large"
            data-testid="e2ee-start-again"
            aria-disabled={busy}
            onClick={browserDeclined ? () => void restart() : entering ? scan.withdraw : scan.renew}
          >
            {t('e2ee.openHere.startAgain')}
          </Button>
        }
        links={anotherWay}
      >
        {problem}
      </E2eeStep>,
      back
    );
  if (state?.phase === 'revoked')
    return show(
      'revoked',
      <E2eeStep
        title={t(`e2ee.openHere.revoked.title.${form}`, { workspace })}
        text={t('e2ee.approvalGuide.revoked', { workspace })}
        actions={
          <Button
            size="large"
            data-testid="e2ee-auto-pair-again"
            disabled={busy}
            onClick={() => void restart()}
          >
            {t('e2ee.openHere.revoked.again')}
          </Button>
        }
        links={otherWays}
      >
        {problem}
      </E2eeStep>
    );
  if (asked)
    return nothingToPress
      ? show(
          'question',
          <E2eeFindQuestionStep
            deviceName={requestedName(currentE2eeDeviceLabel() ?? '')}
            email={account}
            onStartAgain={startOver}
            onSwitchAccount={onSwitchAccount}
          />,
          () => setNothingToPress(false)
        )
      : show(
          'allow',
          <E2eePressAllowStep
            onlyWorkspace={
              others.length === 0 ? listedName || t('e2ee.join.unnamedFirst') : undefined
            }
            problem={problem}
            onNothing={() => setNothingToPress(true)}
          />,
          () => scan.withdraw(),
          undefined,
          t('e2ee.openHere.allow.cancel')
        );
  const notLetIn = (
    <E2eeNotLetInStep
      form={form}
      code={form === 'computer' && code(false)}
      status={problem}
      onScan={() => enter('scan')}
      onStartAgain={startOver}
      onStuck={() => trail.go('guide')}
    />
  );
  const enterAgain = () => enter(trail.step === 'type' ? 'type' : 'scan');
  if (scan.phase.kind === 'declined') return show('declined', notLetIn, enterAgain);
  if (scan.phase.kind === 'expired')
    return show(
      'expired',
      <E2eeStep
        testId="e2ee-request-expired"
        title={t('e2ee.openHere.expired.title')}
        // Someone may have pressed it, and only the keys never came.
        text={!isInstalling(scan.phase.state) && t('e2ee.openHere.expired.text')}
        actions={
          <Button size="large" data-testid="e2ee-start-again" onClick={startOver}>
            {t('e2ee.openHere.startAgain')}
          </Button>
        }
      />,
      enterAgain
    );
  // A phone reads another screen's code, so only its own code needs the earlier request over.
  if (blocked && !earlier && !busy && (form === 'computer' || trail.step === 'browser'))
    return show(
      'previous',
      <E2eePreviousRequestStep
        key={blocked.lookupId}
        request={blocked}
        workspaceName={workspace}
        problem={problem}
        otherWays={anotherWay}
        onEnd={() => void restartPrevious(blocked)}
      />,
      back
    );
  const computerCode = form === 'computer' && (shown || !problem) && code(false);
  // The app and the browser on one phone: there is no second screen to scan.
  const inBrowser = form === 'phone' && isNativeAppShell() ? () => trail.go('browser') : undefined;
  const phoneWays: E2eeOtherWay[] =
    inBrowser && trail.step !== 'guide'
      ? [
          {
            label: t('e2ee.openHere.inBrowser'),
            testId: 'e2ee-opens-in-browser',
            onPress: inBrowser,
          },
        ]
      : [];
  switch (trail.step) {
    case 'scan':
      return show(
        'scan',
        <E2eeScanCodeStep
          busy={scan.phase.kind === 'submitting'}
          error={failure ? t(failure, { workspace }) : undefined}
          onCode={submit}
          onAgain={resend}
          onType={() => enter('type')}
          onStuck={() => {
            void scan.leave();
            // As from the first step, which is where Back leads then.
            trail.reset();
            trail.go('guide');
          }}
        />,
        back
      );
    case 'type':
      return show(
        'type',
        <E2eeTypeOtherCodeStep
          busy={scan.phase.kind === 'submitting'}
          error={
            failure
              ? t(failure === DEAD_CODE ? 'e2ee.openHere.code.deadType' : failure, { workspace })
              : undefined
          }
          onCode={submit}
          onEdit={scan.clearError}
          onAgain={resend}
          onScan={() => enter('scan')}
        />,
        back
      );
    case 'browser':
      return show(
        'browser',
        <E2eePasteInBrowserStep
          workspaceName={workspace}
          code={(shown || !problem) && code(true)}
          ready={Boolean(shown)}
          status={problem}
          otherWays={anotherWay}
        />,
        back
      );
    default: {
      const guiding = trail.step === 'guide';
      if (!guiding && state?.phase === 'declined')
        return show('declined', notLetIn, undefined, onBack ?? lostAccess?.onBackToWorkspaces);
      return show(
        trail.step,
        <E2eeOpenHereStep
          form={form}
          workspaceName={listedName}
          guideFor={guiding ? account : undefined}
          code={computerCode}
          asText={asText}
          status={problem}
          passkey={
            !guiding &&
            recovery?.plan?.hasVault &&
            passkeyMayOpen(recovery) && (
              <Button
                size="large"
                variant="secondary"
                data-testid="e2ee-open-with-passkey"
                disabled={unlocking}
                onClick={() => void openWithPasskey()}
              >
                {unlocking ? (
                  <Spinner size="small" label={null} />
                ) : (
                  <KeyRound size={16} aria-hidden="true" />
                )}
                {t('e2ee.openHere.withPasskey')}
              </Button>
            )
          }
          onScan={() => enter('scan')}
          onType={() => enter('type')}
          onStuck={() => trail.go('guide')}
          onInBrowser={guiding ? inBrowser : undefined}
          ways={[
            ...phoneWays,
            ...withoutDevice,
            // The wrong account is why a device finds nothing there.
            ...(guiding && onSwitchAccount
              ? [{ label: t('e2ee.team.switchAccount'), onPress: onSwitchAccount }]
              : []),
          ]}
        />,
        guiding ? back : undefined
      );
    }
  }
}
