import { recordE2eeArrival } from '@/lib/e2ee-setup-state';
import {
  isRequestUnavailable,
  managementFailureKind,
  requestFailureCode,
} from '../../lib/e2ee-actionable-failure';
import { isElectronRenderer } from '@/lib/electron';
import { hasBlockingOverlay } from '@/lib/blocking-overlay';
import { hasFailureCode } from '@/lib/has-failure-code';
import { memberInvitationUrl } from '@/lib/member-invitation-url';
import { memberJoinFailureKey } from '@/lib/member-join-failure-key';
import { isAndroidRuntimeEnvironment } from '@/lib/native-platform';
import { parseRecoveryAnchor } from '@/lib/parse-recovery-anchor';
import { toast } from '@/lib/toast';
import {
  memberJoinWithdrawalAtom,
  type MemberJoinWithdrawal,
} from '@/atoms/member-join-withdrawal';
import { lacksWasmCrypto } from '@/lib/lacks-wasm-crypto';
import { isWebE2eeShell } from './e2ee-pairing-shared';
import { CopyCodeButton } from '../e2ee/e2ee-copy-code-button';
import { E2eeBrowserConsent } from '../e2ee/e2ee-browser-consent';
import { E2eeCodeToCompare } from '../e2ee/e2ee-code-to-compare';
import { E2eeCopyMessage } from '../e2ee/e2ee-copy-message';
import { E2eeDownloadLink } from '../e2ee/e2ee-download-link';
import { E2eeNamedButton } from '../e2ee/e2ee-named-button';
import { E2eeOpenInvitation } from '../e2ee/e2ee-open-invitation';
import { E2eeSignedInAs } from '../e2ee/e2ee-signed-in-as';
import { E2eeStep } from '../e2ee/e2ee-step';
import { E2eePairingPage } from '../e2ee/e2ee-pairing-page';
import { E2eeWaitingLine } from '../e2ee/e2ee-waiting-line';
import { E2eeWasmUnavailableCard } from '../e2ee/e2ee-wasm-unavailable-card';
import {
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import { useAtom } from 'jotai';
import * as stylex from '@stylexjs/stylex';
import { useCloudQueryState, usePlatform } from '@lody/platform/react';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import type { E2eeMemberOffer, E2eeMemberReplies } from '@lody/cloud-api';
import { Accordion } from '@lody/ui/accordion';
import { Button } from '@lody/ui/button';
import { disclosure } from '@lody/ui/disclosure/disclosure.tokens.stylex';
import { Input } from '@lody/ui/input';
import { Spinner } from '@lody/ui/spinner';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { useOptionalAuthenticatedConvex } from '@/hooks/use-authenticated-convex';
import { useDelayedFlag } from '@/hooks/use-delayed-flag';
import { cancelToastId, useMemberJoinLogin } from '@/hooks/use-member-join-login';
import { useLatestRef } from '@/hooks/use-latest-ref';
import { StableSessionSupervisorContext, useStableSession } from '@/hooks/useStableSession';
import { cloudOperations } from '@/lib/cloud-api-operations';
import {
  chooseBrowserForJoin,
  clearPendingJoinLinkSecret,
  desktopMemberJoinLink,
  isBrowserChosenForJoin,
  sameMemberOffer,
} from '@/lib/e2ee-member-offer';
import { memberOfferWithGenesis } from '@lody/e2ee-client/member';

const styles = stylex.create({
  problem: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.warning,
    overflowWrap: 'anywhere',
  },
  loading: { display: 'grid', justifyItems: 'start', gap: space[4] },
  waiting: { display: 'grid', gap: space[4], [disclosure.separator]: 'transparent' },
  field: { display: 'flex', flexDirection: 'column', gap: space[2], overflowWrap: 'anywhere' },
  label: { fontSize: text.subheadlineSize, lineHeight: text.subheadlineLeading, fontWeight: 500 },
  arrival: { display: 'grid', marginBlock: 'auto', paddingBlockEnd: space[8], gap: space[4] },
  welcome: { display: 'block', textAlign: 'center' },
});

/** What this page asks for, one thing at a time. */
type Step =
  | 'loading'
  | 'failed'
  | 'upgrade'
  | 'anchor'
  | 'newLink'
  | 'incomplete'
  | 'member'
  | 'app'
  | 'android'
  | 'consent'
  | 'elsewhere'
  | 'signIn'
  | 'verify'
  | 'inbox'
  | 'previous'
  | 'wrongEmail'
  | 'ask'
  | 'waiting'
  | 'cancelled'
  | 'key'
  | 'ready';

/** Failures that only a new link gets past. */
const DEAD_LINK = new Set<string | null>([
  'e2ee.team.inviteExpired',
  'e2ee.team.inviteRevoked',
  'e2ee.memberJoin.linkSpent',
]);

type Runtime = Pick<
  E2eeWorkspaceRuntime,
  'prepareMemberJoin' | 'pendingMemberJoin' | 'claimMemberJoin'
> &
  Partial<Pick<E2eeWorkspaceRuntime, 'cancelPendingMemberJoin'>>;
type PendingJoin = NonNullable<
  Awaited<ReturnType<NonNullable<E2eeWorkspaceRuntime['pendingMemberJoin']>>>
>;
type Props = {
  offer: E2eeMemberOffer;
  linkSecret?: string;
  runtime?: Runtime;
  watchClaim?: boolean;
  initialUpgradeRequired?: boolean;
  accountId: string | null;
  email?: string;
  emailVerified?: boolean;
  loading?: boolean;
  preview?: E2eeMemberReplies['preview'];
  previewError?: unknown;
  alreadyMember?: boolean;
  alreadyMemberSlug?: string | null;
  alreadyMemberName?: string;
  workspacesLoading?: boolean;
  onRetryPreview?: () => void;
  onSignInRequested: () => void;
  onEmailVerificationRequested: () => void;
  onSendEmailVerification?: () => Promise<void> | void;
  /** Reads again whether the address is confirmed; rejects when that could not be read. */
  onCheckEmailVerified?: () => Promise<unknown>;
  onSwitchAccountRequested?: () => void;
  onWorkspaceRequested: (workspaceSlug: string | null, workspaceId?: string) => void;
  onHomeRequested: () => void;
};
/** After this long the invitation still loads, and the page offers the way out. */
const LOADING_STALLED_MS = 8_000;
const CLAIM_FAST_WINDOW_MS = 30_000;
const CLAIM_MEDIUM_WINDOW_MS = 90_000;
const claimPollDelayMs = (elapsedMs: number): number =>
  elapsedMs < CLAIM_FAST_WINDOW_MS ? 1_500 : elapsedMs < CLAIM_MEDIUM_WINDOW_MS ? 3_000 : 5_000;
/** While the request is committed and the key not yet installed. */
const KEY_WAIT_INTERVALS_MS = [500, 1000, 2000, 3000];
/** Upper bound of the faster cadence, after which `claimPollDelayMs` sets the pace again. */
const KEY_WAIT_FAST_MS = 120_000;
/** Surface the explanatory slow-wait hint after 20 s while keeping the 120 s fast cadence. */
const KEY_WAIT_SLOW_UI_MS = 20_000;
const LOADING_WORKSPACES = { status: 'loading' as const };
const NOOP_SUBSCRIBE = () => () => {};

function MemberJoinPreviewRoute(props: Omit<Props, 'preview' | 'previewError' | 'onRetryPreview'>) {
  const {
    data: preview,
    error: previewError,
    retry: retryPreview,
  } = useCloudQueryState(cloudOperations.e2eeMembers.preview, { token: props.offer.token });
  return (
    <E2eeMemberJoin
      {...props}
      preview={preview}
      previewError={previewError}
      onRetryPreview={retryPreview}
    />
  );
}
export function E2eeMemberJoinSurface(
  props: Pick<
    Props,
    | 'offer'
    | 'linkSecret'
    | 'onSignInRequested'
    | 'onEmailVerificationRequested'
    | 'onSendEmailVerification'
    | 'onSwitchAccountRequested'
    | 'onWorkspaceRequested'
    | 'onHomeRequested'
  >
) {
  const platform = usePlatform();
  const hasAuthenticatedConvex = useOptionalAuthenticatedConvex() !== null;
  const runtime = platform.e2eeWorkspaces?.runtime;
  const workspacesStore = platform.workspaces?.state;
  const workspaces = useSyncExternalStore(
    workspacesStore ? (listener) => workspacesStore.subscribe(listener) : NOOP_SUBSCRIBE,
    () => workspacesStore?.get() ?? LOADING_WORKSPACES,
    () => LOADING_WORKSPACES
  );
  const session = useStableSession();
  const sessionSupervisor = useContext(StableSessionSupervisorContext);
  // A failed refresh keeps the user it had, and the page goes on with them.
  const sessionLoading =
    session.isPending || session.isOptimistic || (session.isRetrying && !session.hasRawUser);
  const accountId = session.data?.user?.id ?? null;
  const [haltState, setHaltState] = useState<'checking' | 'clear' | 'halted' | 'failed'>(
    runtime?.pendingMemberJoin ? 'checking' : 'clear'
  );
  const [haltError, setHaltError] = useState<unknown>(null);
  const [haltCheck, setHaltCheck] = useState(0);
  useEffect(() => {
    let disposed = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    if (!runtime?.pendingMemberJoin) {
      setHaltState('clear');
      return undefined;
    }
    if (sessionLoading) {
      setHaltState('checking');
      return undefined;
    }
    if (!accountId) {
      setHaltState('clear');
      return undefined;
    }
    setHaltState('checking');
    setHaltError(null);
    const checkHalt = () => {
      void runtime.pendingMemberJoin!(props.offer.workspaceId)
        .then((pending) => {
          if (!disposed) setHaltState(pending?.upgradeRequired ? 'halted' : 'clear');
        })
        .catch((cause: unknown) => {
          if (disposed) return;
          if (hasFailureCode(cause, 'upgrade-required')) {
            setHaltState('halted');
            return;
          }
          const code = requestFailureCode(cause);
          const transientIdentity =
            code === 'account_unavailable' ||
            code === 'e2ee_account_unavailable' ||
            code === 'account_mismatch' ||
            code === 'e2ee_account_mismatch' ||
            (cause instanceof Error &&
              (cause.message.includes('account_unavailable') ||
                cause.message.includes('account_mismatch')));
          if (transientIdentity) {
            retryTimer = setTimeout(() => {
              if (!disposed) checkHalt();
            }, 300);
            return;
          }
          setHaltError(cause);
          setHaltState('failed');
        });
    };
    checkHalt();
    return () => {
      disposed = true;
      clearTimeout(retryTimer);
    };
  }, [runtime, props.offer.workspaceId, sessionLoading, accountId, haltCheck]);
  const existingWorkspace =
    workspaces.status === 'ready'
      ? workspaces.workspaces.find((workspace) => workspace.id === props.offer.workspaceId)
      : undefined;
  const shared = {
    ...props,
    runtime,
    accountId,
    email: session.data?.user?.email,
    emailVerified: session.isOptimistic ? undefined : session.data?.user?.emailVerified,
    loading: sessionLoading || haltState === 'checking',
    alreadyMember: Boolean(existingWorkspace),
    alreadyMemberSlug: existingWorkspace?.slug ?? null,
    alreadyMemberName: existingWorkspace?.name,
    onCheckEmailVerified: async () => {
      await session.refetch({ query: { disableCookieCache: true } });
      // A refetch never rejects: its failure shows only in the session.
      const read = sessionSupervisor?.getSnapshot();
      if (read?.isRetrying || read?.error) throw new Error('session_unavailable');
    },
    workspacesLoading: Boolean(
      workspacesStore &&
      accountId &&
      (platform.kind !== 'cloud' || hasAuthenticatedConvex) &&
      workspaces.status === 'loading'
    ),
  };
  if (haltState !== 'clear') {
    return (
      <E2eeMemberJoin
        {...shared}
        watchClaim={false}
        initialUpgradeRequired={haltState === 'halted'}
        preview={undefined}
        previewError={haltState === 'failed' ? haltError : null}
        onRetryPreview={() => setHaltCheck((check) => check + 1)}
      />
    );
  }
  return <MemberJoinPreviewRoute {...shared} watchClaim />;
}
const isOver = (state: string) => state === 'rejected' || state === 'cancelled';
/** What became of a request that this device made with another invitation. Where nobody can
 * say, it counts as waiting, and so does one that never left: asking about it would send it. */
async function previousState(
  runtime: Runtime,
  workspaceId: string,
  requestId: string,
  submitted = true
): Promise<string> {
  if (!submitted) return 'pending';
  try {
    return (await runtime.claimMemberJoin?.(workspaceId, requestId))?.state ?? 'pending';
  } catch {
    return 'pending';
  }
}
function MemberClaimHint({
  workspaceId,
  requestId,
  wake,
}: {
  workspaceId: string;
  requestId: string;
  wake: RefObject<((reset?: boolean) => void) | undefined>;
}) {
  const { data } = useCloudQueryState(cloudOperations.e2eeMembers.claim, {
    workspaceId,
    requestId,
  });
  const state = data?.state;
  const lastState = useRef<typeof state>(undefined);
  useEffect(() => {
    if (!state || lastState.current === state) return;
    lastState.current = state;
    // Relay status only wakes the host. The original claim still verifies admission and keys.
    if (state !== 'pending') wake.current?.();
  }, [state, wake]);
  return null;
}

export function E2eeMemberJoin(props: Props) {
  return <JoinSession key={`${props.accountId}:${props.offer.token}`} {...props} />;
}
function JoinSession({
  offer,
  linkSecret,
  runtime,
  watchClaim,
  initialUpgradeRequired,
  accountId,
  email,
  emailVerified,
  preview,
  previewError,
  alreadyMember,
  alreadyMemberSlug,
  alreadyMemberName,
  workspacesLoading,
  onRetryPreview,
  loading,
  onSignInRequested,
  onEmailVerificationRequested,
  onSendEmailVerification,
  onCheckEmailVerified,
  onSwitchAccountRequested,
  onWorkspaceRequested,
  onHomeRequested,
}: Props) {
  const { t } = useTranslation();
  const [request, setRequest] = useState<{ requestId: string; state: string } | null>(null);
  // Persisted locally before initial submit ACK: stays resumable even if preview is later unavailable.
  const [unsubmitted, setUnsubmitted] = useState<{
    requestId: string;
    offer: E2eeMemberOffer;
  } | null>(null);
  const [verifyState, setVerifyState] = useState<
    'idle' | 'sending' | 'failed' | 'sent' | 'checking' | 'unconfirmed' | 'unchecked'
  >('idle');
  /** Where a browser visitor wants the workspace. The answer survives signing in. */
  const [browser, setBrowser] = useState<'undecided' | 'asking' | 'chosen'>(() =>
    isBrowserChosenForJoin(offer.token) ? 'chosen' : 'undecided'
  );
  const sameLogin = useMemberJoinLogin();
  const [withdrawals, setWithdrawals] = useAtom(memberJoinWithdrawalAtom);
  /** Of the request the host retained, to read out to an approver who calls. */
  const [safetyNumber, setSafetyNumber] = useState<string>();
  // This device's un-admitted request from another invitation for the same workspace.
  const [otherPending, setOtherPending] = useState<{ requestId: string } | null>(null);
  const [ready, setReady] = useState(false);
  // A resumed join the host reports as already joined shows as joined at once; one claim
  // still runs to confirm it, and its answer replaces the hint.
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [submittedPreview, setSubmittedPreview] = useState<Extract<
    E2eeMemberReplies['preview'],
    { status: 'available' }
  > | null>(null);
  const [recovering, setRecovering] = useState(Boolean(accountId && runtime?.pendingMemberJoin));
  const [error, setError] = useState<
    ReturnType<typeof memberJoinFailureKey> | 'e2ee.team.recoveryAnchorInvalid' | null
  >(null);
  const [checkingKey, setCheckingKey] = useState(false);
  const [budgetExceeded, setBudgetExceeded] = useState(false);
  const [upgradeRequiredState, setUpgradeRequired] = useState(Boolean(initialUpgradeRequired));
  const upgradeRequired = upgradeRequiredState || Boolean(initialUpgradeRequired);
  const [recoveryAnchor, setRecoveryAnchor] = useState<{
    checkpointPosition: number;
    checkpointHash: string;
  } | null>(null);
  const [anchorInput, setAnchorInput] = useState('');
  /** Rechecks now; `manual` marks a click, the only check that shows progress. */
  const wake = useRef<((reset?: boolean, manual?: boolean) => void) | undefined>(undefined);
  /** Whether the join completes on this page. Someone who comes back later decides again. */
  const opensItself = useRef(true);
  // The fast claim window ended while committed: say why the member is still waiting.
  const [slowWait, setSlowWait] = useState(false);
  const live = useRef(true);
  const owner = useLatestRef(runtime);
  const working = useRef(false);
  const current = () => live.current && owner.current === runtime && sameLogin();
  /** The new request takes the place of one that is over, and one that was allowed goes on.
   * Only one that still waits is worth a question. */
  const meetPrevious = (requestId: string, state: string) => {
    if (state === 'pending') setOtherPending({ requestId });
    else if (!isOver(state)) setRequest({ requestId, state });
  };
  /** Goes on with the request that this device retained for this invitation. Returns whether
   * it was sent; one that never left can be sent again. */
  const adopt = (requestId: string, pending: PendingJoin) => {
    setSafetyNumber(pending.safetyNumber);
    const sent = Boolean(pending.joined) || pending.submitted !== false;
    setUnsubmitted(sent ? null : { requestId, offer: pending.offer });
    if (sent) setRequest({ requestId, state: pending.joined ? 'committed' : 'pending' });
    return sent;
  };
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    let disposed = false;
    if (!accountId || !runtime?.pendingMemberJoin || !sameLogin()) {
      setRecovering(false);
      return undefined;
    }
    setRecovering(true);
    void runtime
      .pendingMemberJoin(offer.workspaceId)
      .then(async (pending) => {
        if (disposed || !sameLogin()) return;
        if (pending?.upgradeRequired) {
          setUpgradeRequired(true);
          return;
        }
        if (pending?.requestId && sameMemberOffer(pending.offer, offer)) {
          adopt(pending.requestId, pending);
          if (pending.joined) {
            opensItself.current = false;
            setReady(true);
            setUnconfirmed(true);
          }
        } else if (pending?.requestId && !pending.joined) {
          const { requestId, submitted } = pending;
          const state = await previousState(runtime, offer.workspaceId, requestId, submitted);
          if (!disposed && sameLogin()) meetPrevious(requestId, state);
        }
      })
      .catch((cause: unknown) => {
        if (!disposed && sameLogin()) {
          if (hasFailureCode(cause, 'upgrade-required')) {
            setUpgradeRequired(true);
            return;
          }
          setError(memberJoinFailureKey(cause));
        }
      })
      .finally(() => {
        if (!disposed) setRecovering(false);
      });
    return () => {
      disposed = true;
    };
  }, [runtime, accountId, offer, sameLogin]);
  const confirmed = ready && !unconfirmed;
  useEffect(() => {
    if (confirmed && accountId)
      recordE2eeArrival(localStorage, accountId, offer.workspaceId, 'joined');
  }, [confirmed, accountId, offer.workspaceId]);
  const requestId = request?.requestId;
  /** What became of the person's own cancel, also one from an earlier visit of this page. */
  const withdrawal = requestId === undefined ? undefined : withdrawals.get(requestId);
  const requestTerminal = request ? isOver(request.state) : false;
  const claimActive = Boolean(
    requestId &&
    runtime?.claimMemberJoin &&
    (!ready || unconfirmed) &&
    !requestTerminal &&
    withdrawal !== 'sent' &&
    !budgetExceeded &&
    !upgradeRequired
  );
  useEffect(() => {
    if (!requestId || !runtime?.claimMemberJoin || !claimActive) return undefined;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let slowTimer: ReturnType<typeof setTimeout> | undefined;
    let checking = false;
    let wakePending = false;
    // Only a check the person asked for shows progress; background polls stay silent so
    // the buttons do not flash a spinner every few seconds.
    let manualPending = false;
    let committedSince: number | undefined;
    let waitingSince = Date.now();
    let keyWaitAttempt = 0;
    setSlowWait(false);
    const armSlowWait = () => {
      if (slowTimer !== undefined) return;
      slowTimer = setTimeout(() => {
        if (!disposed) setSlowWait(true);
      }, KEY_WAIT_SLOW_UI_MS);
    };
    const claim = async () => {
      if (!sameLogin()) return;
      let delay = claimPollDelayMs(Date.now() - waitingSince);
      checking = true;
      const manual = manualPending;
      manualPending = false;
      try {
        const result = await runtime.claimMemberJoin!(
          offer.workspaceId,
          requestId,
          recoveryAnchor ?? undefined
        );
        if (disposed || !sameLogin()) return;
        setRequest((previous) =>
          previous?.requestId === requestId ? { ...previous, state: result.state } : previous
        );
        if (!result.ready) opensItself.current = true;
        setReady(result.ready);
        setUnconfirmed(false);
        setBudgetExceeded(false);
        setError(null);
        // An admission that did not go through after all: the request can be cancelled again.
        if (result.state === 'pending')
          setWithdrawals((all) =>
            all.get(requestId) === 'late' ? new Map(all).set(requestId, 'failed') : all
          );
        if (isOver(result.state)) {
          // Only the reply to the cancel was lost, or nothing is left to cancel.
          toast.dismiss(cancelToastId(requestId));
          return;
        }
        if (result.ready) return;
        if (result.state === 'committed') {
          committedSince ??= Date.now();
          const elapsed = Date.now() - committedSince;
          armSlowWait();
          if (elapsed < KEY_WAIT_FAST_MS) {
            delay = KEY_WAIT_INTERVALS_MS[keyWaitAttempt]!;
            keyWaitAttempt = Math.min(keyWaitAttempt + 1, KEY_WAIT_INTERVALS_MS.length - 1);
          }
        }
      } catch (cause) {
        if (!sameLogin()) return;
        if (!disposed) {
          if (hasFailureCode(cause, 'upgrade-required')) {
            setUpgradeRequired(true);
            setError(memberJoinFailureKey(cause));
            return;
          }
          if (hasFailureCode(cause, 'snapshot-budget-exceeded')) {
            setRecoveryAnchor(null);
            setBudgetExceeded(true);
            // The link that was pasted is too old as well.
            setError(
              recoveryAnchor ? 'e2ee.team.recoveryAnchorInvalid' : memberJoinFailureKey(cause)
            );
            return;
          }
          if (recoveryAnchor && !isRequestUnavailable(cause)) {
            setRecoveryAnchor(null);
            setBudgetExceeded(true);
            setError('e2ee.team.recoveryAnchorInvalid');
            return;
          }
          setError(memberJoinFailureKey(cause));
        }
      } finally {
        checking = false;
        if (manual && !disposed && !manualPending) setCheckingKey(false);
      }
      if (disposed) return;
      if (wakePending) {
        wakePending = false;
        void claim();
      } else {
        timer = setTimeout(() => void claim(), delay);
      }
    };
    const recheck = (reset = false) => {
      clearTimeout(timer);
      if (reset) {
        clearTimeout(slowTimer);
        slowTimer = undefined;
        committedSince = undefined;
        waitingSince = Date.now();
        keyWaitAttempt = 0;
        setSlowWait(false);
      }
      if (checking) wakePending = true;
      else void claim();
    };
    const reconnect = () => recheck(true);
    wake.current = (reset, manual) => {
      if (manual) {
        manualPending = true;
        setCheckingKey(true);
      }
      recheck(reset);
    };
    window.addEventListener('online', reconnect);
    void claim();
    return () => {
      disposed = true;
      wake.current = undefined;
      clearTimeout(timer);
      clearTimeout(slowTimer);
      window.removeEventListener('online', reconnect);
      setCheckingKey(false);
    };
  }, [
    runtime,
    offer.workspaceId,
    requestId,
    claimActive,
    recoveryAnchor,
    setWithdrawals,
    sameLogin,
  ]);
  const accept = async () => {
    if (working.current || !runtime?.prepareMemberJoin || !current()) return;
    if (otherPending && offer.expiresAt <= Date.now()) {
      setError('e2ee.team.inviteExpired');
      return;
    }
    working.current = true;
    setBusy(true);
    setError(null);
    if (available && pinMatches) setSubmittedPreview(available);
    try {
      // Validate the replacement before withdrawing a request that still works.
      const target = memberOfferWithGenesis(
        offer,
        available?.genesisRecordHex ??
          submittedPreview?.genesisRecordHex ??
          unsubmitted?.offer.genesisRecordHex
      );
      if (otherPending && runtime.cancelPendingMemberJoin) {
        const { state } = await runtime.cancelPendingMemberJoin(
          offer.workspaceId,
          otherPending.requestId
        );
        if (!current()) return;
        toast.dismiss(cancelToastId(otherPending.requestId));
        setOtherPending(null);
        if (state !== 'cancelled') {
          setRequest({ requestId: otherPending.requestId, state });
          return;
        }
      }
      const result = await runtime.prepareMemberJoin(
        target,
        linkSecret ? { linkSecret } : undefined
      );
      if (!sameLogin()) return;
      clearPendingJoinLinkSecret(offer.token);
      // Read back from what this device retained before switching to the waiting step:
      // the reply could name another device, and batching avoids a jump when the code arrives.
      const retained = await runtime.pendingMemberJoin?.(offer.workspaceId).catch(() => null);
      if (current()) {
        if (retained?.requestId === result.requestId) setSafetyNumber(retained.safetyNumber);
        setUnsubmitted(null);
        setOtherPending(null);
        setRequest({ requestId: result.requestId, state: result.state });
      }
    } catch (cause) {
      if (!current()) return;
      setError(memberJoinFailureKey(cause));
      try {
        const pending = await runtime.pendingMemberJoin?.(offer.workspaceId);
        if (!current()) return;
        if (pending?.requestId && !sameMemberOffer(pending.offer, offer)) {
          const { requestId, submitted, joined } = pending;
          if (joined) return;
          const state = await previousState(runtime, offer.workspaceId, requestId, submitted);
          if (current()) meetPrevious(requestId, state);
          return;
        }
        if (pending?.requestId && adopt(pending.requestId, pending)) return;
        // This link already carried a request of this account, and takes no second one.
        if (managementFailureKind(cause) === 'conflict') setError('e2ee.memberJoin.linkSpent');
      } catch {
        /* Keep saved originals and the first failure. */
      }
    } finally {
      working.current = false;
      if (current()) setBusy(false);
    }
  };
  /** Takes the request back. An admission that came first stands, and is followed as usual.
   * The person may have left by the time either comes to light, so a toast tells them. */
  const cancelRequest = async () => {
    if (!requestId || !runtime?.cancelPendingMemberJoin || !sameLogin()) return;
    const id = cancelToastId(requestId);
    const mark = (state: MemberJoinWithdrawal) =>
      setWithdrawals((all) => new Map(all).set(requestId, state));
    toast.dismiss(id);
    mark('sent');
    try {
      const { state } = await runtime.cancelPendingMemberJoin(offer.workspaceId, requestId);
      if (!sameLogin() || isOver(state)) return;
      mark('late');
      if (current()) setRequest({ requestId, state });
      else toast(t('e2ee.memberJoin.cancelLate', { workspace }), { id, duration: 0 });
    } catch {
      if (!sameLogin()) return;
      mark('failed');
      if (current()) return;
      toast.error(t('e2ee.memberJoin.cancelFailed', { workspace }), {
        id,
        description: t('e2ee.memberJoin.cancelFailedHelp'),
        duration: 0,
        action: { label: t('e2ee.team.checkStatus'), onClick: () => void cancelRequest() },
      });
    }
  };
  const available = preview?.status === 'available' ? preview : null;
  const displayPreview = available ?? (busy || request || ready ? submittedPreview : null);
  const pinMatches = Boolean(available && sameMemberOffer(available.offer, offer));
  // A public preview does not yet establish who an email invitation is for.
  const eligibleRecipient = available?.matchesRecipient ?? offer.mode === 'link';
  const hasSavedUnsubmitted = Boolean(unsubmitted);
  const native = Boolean(
    runtime?.prepareMemberJoin && runtime.pendingMemberJoin && runtime.claimMemberJoin
  );
  const previewFailed = Boolean(previewError) && preview === undefined && !request && !busy;
  const previewFailure = previewFailed ? memberJoinFailureKey(previewError) : null;
  const workspaceSlug = alreadyMemberSlug ?? displayPreview?.workspaceSlug ?? null;
  const openWorkspace = () => onWorkspaceRequested(workspaceSlug, offer.workspaceId);
  const openRef = useLatestRef(openWorkspace);
  useEffect(() => {
    // The route of a workspace that the directory does not list yet leads elsewhere.
    if (!confirmed || !alreadyMemberSlug || withdrawal || !opensItself.current || !sameLogin())
      return;
    opensItself.current = false;
    if (!hasBlockingOverlay(document)) openRef.current();
  }, [confirmed, alreadyMemberSlug, withdrawal, sameLogin, openRef]);
  const startEmailVerification = async () => {
    if (!onSendEmailVerification) {
      onEmailVerificationRequested();
      return;
    }
    if (verifyState === 'sending') return;
    setVerifyState('sending');
    try {
      await onSendEmailVerification();
      if (current()) setVerifyState('sent');
    } catch {
      if (current()) setVerifyState('failed');
    }
  };
  const checkEmailVerified = async () => {
    setVerifyState('checking');
    try {
      await onCheckEmailVerified?.();
      // A confirmed address has left this step by now.
      if (current()) setVerifyState('unconfirmed');
    } catch {
      if (current()) setVerifyState('unchecked');
    }
  };
  const waitingWorkspaceMembership = Boolean(
    workspacesLoading &&
    preview?.status === 'unavailable' &&
    !request &&
    !hasSavedUnsubmitted &&
    !ready &&
    !busy
  );
  const continueInBrowser = () => {
    chooseBrowserForJoin(offer.token);
    setBrowser('chosen');
  };
  const inBrowser = isWebE2eeShell();
  const onAndroid = isAndroidRuntimeEnvironment();
  const wasmUnavailable =
    lacksWasmCrypto() || [error, previewFailure].includes('e2ee.failure.wasmUnavailable.body');
  // A visitor may get this browser's runtime only by signing in, so a missing one says
  // nothing before that.
  const joinsHere = !wasmUnavailable && (native || (!accountId && !runtime));
  /** Where this device cannot join: every browser but Android's can hand the link to the app. */
  const otherHost = inBrowser && !onAndroid ? 'app' : 'elsewhere';

  const currentStep = (): Step => {
    // This device already asked, or is asking.
    const started = Boolean(request || unsubmitted || otherPending || busy);
    if (wasmUnavailable && (started || previewFailed)) return otherHost;
    if (upgradeRequired) return 'upgrade';
    if (budgetExceeded && requestId) return 'anchor';
    if (
      loading ||
      recovering ||
      waitingWorkspaceMembership ||
      (preview === undefined && !previewFailed && !request && !busy)
    )
      return 'loading';
    if (ready) return 'ready';
    if (request) {
      if (
        withdrawal === 'sent' ||
        request.state === 'cancelled' ||
        // The person ended it, whatever the relay calls it: never put it down to the inviter.
        (withdrawal && requestTerminal)
      )
        return 'cancelled';
      if (requestTerminal || DEAD_LINK.has(error)) return 'newLink';
      return request.state === 'committed' || withdrawal === 'late' ? 'key' : 'waiting';
    }
    // The relay or a fresh membership check can report membership after submission.
    if (
      previewFailure === 'e2ee.team.alreadyMember' ||
      error === 'e2ee.team.alreadyMember' ||
      (alreadyMember && !hasSavedUnsubmitted && !busy)
    )
      return 'member';
    if (DEAD_LINK.has(previewFailure) || DEAD_LINK.has(error)) return 'newLink';
    if (previewFailed) return 'failed';
    if (!busy && (!hasSavedUnsubmitted || otherPending)) {
      if (!pinMatches) return 'newLink';
      // Asking without the link's secret would read as an attack on the owner's device.
      if (offer.mode === 'link' && !linkSecret) return 'incomplete';
    }
    if (!started) {
      if (!joinsHere) return isElectronRenderer() && !wasmUnavailable ? 'upgrade' : otherHost;
      if (inBrowser && browser !== 'chosen')
        return browser === 'asking' ? 'consent' : onAndroid ? 'android' : 'app';
    }
    if (!accountId) return 'signIn';
    if (!emailVerified)
      return ['sent', 'checking', 'unconfirmed', 'unchecked'].includes(verifyState)
        ? 'inbox'
        : 'verify';
    if (available?.matchesRecipient === false) return 'wrongEmail';
    if (otherPending && !eligibleRecipient) return 'failed';
    return otherPending ? 'previous' : 'ask';
  };
  const step = currentStep();
  // Without a connection some of these reads never answer.
  const stalled = useDelayedFlag(step === 'loading', LOADING_STALLED_MS);
  const cancelFailed = withdrawal === 'failed';
  useEffect(() => {
    // On return, the request itself offers the retry instead of the toast.
    if (requestId && cancelFailed && step === 'waiting' && sameLogin())
      toast.dismiss(cancelToastId(requestId));
  }, [requestId, cancelFailed, step, sameLogin]);

  const knownName = displayPreview?.workspaceName || alreadyMemberName;
  const workspace = knownName || t('e2ee.join.unnamed');
  /** Where the name begins the sentence. */
  const workspaceFirst = knownName || t('e2ee.join.unnamedFirst');
  const quiet = (label: string, onClick: () => void) => (
    <Button variant="ghost" size="small" onClick={onClick}>
      {t(label)}
    </Button>
  );
  const notNow = quiet('e2ee.recoverySetup.notNow', onHomeRequested);
  const backHome = quiet('e2ee.team.home', onHomeRequested);
  const problem = (message: string | null) =>
    message && (
      <p role="status" {...stylex.props(styles.problem)}>
        {t(message, { workspace })}
      </p>
    );
  const switchAccount = onSwitchAccountRequested ?? onEmailVerificationRequested;
  const signedInAs = email && <E2eeSignedInAs email={email} onSwitch={switchAccount} />;
  const homeAction = (
    <Button size="large" onClick={onHomeRequested}>
      {t('e2ee.team.home')}
    </Button>
  );
  const askForLink = (message: string) => (
    <Accordion.Root>
      <Accordion.Item>
        <Accordion.Trigger>{t('e2ee.memberJoin.askForLink')}</Accordion.Trigger>
        <Accordion.Panel keepMounted>
          <E2eeCopyMessage message={message} />
        </Accordion.Panel>
      </Accordion.Item>
    </Accordion.Root>
  );
  /** A check that failed runs again by itself; this only spares the wait. */
  const checkAgain = error && (
    <Button size="large" disabled={checkingKey} onClick={() => wake.current?.(true, true)}>
      {checkingKey && <Spinner size="small" label={null} />}
      {t('e2ee.team.checkStatus')}
    </Button>
  );
  const late = withdrawal === 'late' ? 'e2ee.memberJoin.cancelLate' : null;

  const view = (): ComponentProps<typeof E2eeStep> => {
    switch (step) {
      case 'failed':
        return {
          title: t('e2ee.memberJoin.failedTitle'),
          text: t(
            previewFailure === 'e2ee.team.retryOriginal'
              ? 'e2ee.team.error.network'
              : (previewFailure ?? 'e2ee.team.retryOriginal'),
            { workspace }
          ),
          actions: onRetryPreview && (
            <Button size="large" onClick={onRetryPreview}>
              {t('common.retry')}
            </Button>
          ),
          links: notNow,
        };
      case 'upgrade':
        return {
          testId: 'e2ee-upgrade-required-panel',
          title: t('e2ee.memberJoin.upgradeTitle', { workspace }),
          text: t(inBrowser ? 'e2ee.web.joinUpgrade' : 'e2ee.team.joinUpgrade'),
          actions: inBrowser ? (
            <Button size="large" onClick={() => window.location.reload()}>
              {t('common.refresh')}
            </Button>
          ) : (
            <Button size="large" render={<E2eeDownloadLink />}>
              {t('e2ee.team.updateClient')}
            </Button>
          ),
          links: notNow,
        };
      case 'anchor':
        return {
          testId: 'e2ee-recovery-anchor-panel',
          title: t('e2ee.memberJoin.anchorTitle'),
          text: t('e2ee.team.snapshotBudgetExceeded', { workspace }),
          children: (
            <>
              <div {...stylex.props(styles.field)}>
                <label htmlFor="e2ee-recovery-anchor-input" {...stylex.props(styles.label)}>
                  {t('e2ee.team.recoveryAnchorLabel')}
                </label>
                <Input
                  id="e2ee-recovery-anchor-input"
                  data-testid="e2ee-recovery-anchor-input"
                  value={anchorInput}
                  onChange={(event) => setAnchorInput(event.target.value)}
                  placeholder={t('e2ee.team.recoveryAnchorPlaceholder')}
                  aria-invalid={error === 'e2ee.team.recoveryAnchorInvalid' || undefined}
                />
                {error !== 'e2ee.team.snapshotBudgetExceeded' && problem(error)}
              </div>
              {askForLink(t('e2ee.memberJoin.anchorMessage', { workspace }))}
            </>
          ),
          actions: (
            <Button
              size="large"
              data-testid="e2ee-recovery-anchor-submit"
              disabled={checkingKey}
              onClick={() => {
                const parsed = parseRecoveryAnchor(anchorInput, {
                  workspaceId: offer.workspaceId,
                  genesisHash: offer.genesisHash,
                });
                if (!parsed) {
                  setError('e2ee.team.recoveryAnchorInvalid');
                  return;
                }
                setError(null);
                setRecoveryAnchor(parsed);
                setBudgetExceeded(false);
              }}
            >
              {t('e2ee.team.retry')}
            </Button>
          ),
          links: backHome,
        };
      case 'newLink':
        return {
          title: t('e2ee.memberJoin.newLink'),
          text: t(
            requestTerminal
              ? 'e2ee.team.rejected'
              : DEAD_LINK.has(error)
                ? error!
                : (previewFailure ??
                  (available ? 'e2ee.team.pinMismatch' : 'e2ee.team.inviteExpired')),
            { workspace }
          ),
          children: (
            <div {...stylex.props(styles.field)}>
              <E2eeCopyMessage
                variant="primary"
                message={t('e2ee.memberJoin.newLinkMessage', { workspace })}
              />
              {notNow}
            </div>
          ),
        };
      case 'incomplete':
        return {
          title: t('e2ee.memberJoin.incomplete'),
          text: t('e2ee.memberJoin.incompleteHelp'),
          links: notNow,
        };
      case 'app':
        return {
          title: t('e2ee.team.joinTitle', { workspace }),
          text: t('e2ee.team.desktopRequired', { workspace: workspaceFirst }),
          children: wasmUnavailable && <E2eeWasmUnavailableCard />,
          note: t('e2ee.memberJoin.appNote'),
          actions: (
            <>
              <Button size="large" render={<E2eeDownloadLink />}>
                {t('e2ee.team.downloadDesktop')}
              </Button>
              <Button
                size="large"
                variant="secondary"
                onClick={() => window.location.assign(desktopMemberJoinLink(offer, linkSecret))}
              >
                {t('e2ee.team.openDesktop')}
              </Button>
            </>
          ),
          links: joinsHere && quiet('e2ee.memberJoin.useBrowser', () => setBrowser('asking')),
        };
      case 'android':
        return {
          title: t('e2ee.team.joinTitle', { workspace }),
          text: t('e2ee.memberJoin.android'),
          note: t('e2ee.memberJoin.androidNote', { workspace }),
          actions: (
            <Button size="large" data-testid="e2ee-invitation-browser" onClick={continueInBrowser}>
              {t('e2ee.memberJoin.continueInBrowser')}
            </Button>
          ),
          links: notNow,
        };
      case 'elsewhere':
        return {
          title: t('e2ee.team.joinTitle', { workspace }),
          text: t('e2ee.team.mobileBrowserUnsupported', { workspace }),
          children: (
            <>
              {wasmUnavailable && <E2eeWasmUnavailableCard />}
              <div>
                <CopyCodeButton
                  variant="primary"
                  value={memberInvitationUrl(offer, linkSecret)}
                  label={t('e2ee.team.copyLink')}
                />
              </div>
            </>
          ),
          links: notNow,
        };
      case 'signIn':
        return {
          title: t('e2ee.memberJoin.signInTitle', { workspace }),
          text: t('e2ee.team.signInHelp'),
          note:
            available?.recipientEmailMasked &&
            t('e2ee.memberJoin.signInFor', { invited: available.recipientEmailMasked }),
          actions: (
            <Button size="large" onClick={onSignInRequested}>
              {t('e2ee.team.signIn')}
            </Button>
          ),
          links: notNow,
        };
      case 'verify':
        return {
          title: t('e2ee.memberJoin.verifyTitle'),
          text: t('e2ee.team.verifyHelp', { email }),
          children: verifyState === 'failed' && problem('e2ee.team.verifyFailed'),
          actions: (
            <Button
              size="large"
              disabled={verifyState === 'sending'}
              onClick={() => void startEmailVerification()}
            >
              {verifyState === 'sending' && <Spinner size="small" label={null} />}
              {t('e2ee.team.verify')}
            </Button>
          ),
          links: (
            <>
              {quiet('e2ee.team.switchAccount', switchAccount)}
              {notNow}
            </>
          ),
        };
      case 'inbox':
        return {
          title: t('e2ee.memberJoin.inboxTitle'),
          text: t('e2ee.team.verifySent', { email }),
          children:
            verifyState === 'unconfirmed'
              ? problem('e2ee.memberJoin.notVerifiedYet')
              : verifyState === 'unchecked' && problem('e2ee.team.error.network'),
          actions: onCheckEmailVerified && (
            <Button
              size="large"
              disabled={verifyState === 'checking'}
              onClick={() => void checkEmailVerified()}
            >
              {verifyState === 'checking' && <Spinner size="small" label={null} />}
              {t('e2ee.memberJoin.openedEmail')}
            </Button>
          ),
          links: (
            <>
              {quiet('e2ee.memberJoin.sendAgain', () => void startEmailVerification())}
              {quiet('e2ee.team.switchAccount', switchAccount)}
              {notNow}
            </>
          ),
        };
      case 'previous':
        return {
          title: t('e2ee.team.previousJoinPending', { workspace }),
          text: t('e2ee.memberJoin.previousHelp'),
          children: problem(error),
          actions: (
            <Button
              size="large"
              data-testid="e2ee-invitation-cancel-previous"
              disabled={busy}
              onClick={() => void accept()}
            >
              {busy && <Spinner size="small" label={null} />}
              {t('e2ee.team.cancelPreviousJoin')}
            </Button>
          ),
          links: notNow,
          footer: signedInAs,
        };
      case 'wrongEmail':
        return {
          title: t('e2ee.memberJoin.wrongEmailTitle'),
          text: available?.recipientEmailMasked
            ? t('e2ee.team.wrongEmailFor', { invited: available.recipientEmailMasked, workspace })
            : t('e2ee.team.wrongEmail', { workspace }),
          actions: (
            <Button size="large" onClick={switchAccount}>
              {t('e2ee.team.switchAccount')}
            </Button>
          ),
          links: notNow,
          footer: email && <E2eeSignedInAs email={email} />,
        };
      case 'waiting':
        // Someone trying to withdraw must not be prompted to ask for approval instead.
        if (cancelFailed)
          return {
            title: t('e2ee.memberJoin.cancelFailed', { workspace }),
            text: t('e2ee.memberJoin.cancelFailedHelp'),
            actions: runtime?.cancelPendingMemberJoin && (
              <Button size="large" onClick={() => void cancelRequest()}>
                {t('e2ee.team.checkStatus')}
              </Button>
            ),
            links: backHome,
          };
        return {
          title: t('e2ee.team.waitingApproval'),
          text: t('e2ee.memberJoin.waitingReturn', { workspace }),
          children: (
            <div {...stylex.props(styles.waiting)}>
              {problem(error)}
              <Accordion.Root>
                <Accordion.Item>
                  <Accordion.Trigger>{t('e2ee.memberJoin.remind')}</Accordion.Trigger>
                  <Accordion.Panel>
                    <E2eeCopyMessage
                      message={t('e2ee.memberJoin.waitingMessage', { workspace, email })}
                    />
                  </Accordion.Panel>
                </Accordion.Item>
                {safetyNumber && (
                  <Accordion.Item>
                    <Accordion.Trigger>{t('e2ee.memberJoin.callCode')}</Accordion.Trigger>
                    <Accordion.Panel keepMounted>
                      <div {...stylex.props(styles.field)}>
                        {t('e2ee.memberJoin.readOutCode', { workspace })}
                        <E2eeCodeToCompare code={safetyNumber} />
                      </div>
                    </Accordion.Panel>
                  </Accordion.Item>
                )}
              </Accordion.Root>
            </div>
          ),
          actions: checkAgain || homeAction,
          links: (
            <>
              {error && backHome}
              {runtime?.cancelPendingMemberJoin &&
                quiet('e2ee.memberJoin.cancel', () => void cancelRequest())}
            </>
          ),
        };
      case 'cancelled':
        return {
          title: t('e2ee.memberJoin.cancelled'),
          text: t('e2ee.memberJoin.cancelledHelp'),
          children: askForLink(t('e2ee.memberJoin.cancelledMessage', { workspace })),
          actions: homeAction,
        };
      case 'key':
        return {
          title: t('e2ee.team.waitingKey', { workspace }),
          children: (
            <>
              {problem(late)}
              {error ? (
                problem(error)
              ) : (
                <E2eeWaitingLine>{t('e2ee.memberJoin.waitingForKey')}</E2eeWaitingLine>
              )}
              {slowWait && !error && (
                <>
                  <div role="status" {...stylex.props(styles.field)}>
                    {t('e2ee.team.waitingKeySlow', { workspace })}
                  </div>
                  <E2eeCopyMessage
                    variant="primary"
                    message={t('e2ee.memberJoin.keyMessage', { workspace })}
                  />
                </>
              )}
            </>
          ),
          actions: checkAgain,
          links: backHome,
        };
      case 'member':
        return {
          title: t('e2ee.team.alreadyMember', { workspace }),
          children: problem(late),
          actions: (
            <E2eeNamedButton size="large" onClick={openWorkspace}>
              {t('e2ee.team.openWorkspace', { workspace })}
            </E2eeNamedButton>
          ),
          links: backHome,
        };
      default:
        return {
          title: t('e2ee.team.joinTitle', { workspace }),
          text: t('e2ee.team.joinHelp', { workspace: workspaceFirst }),
          children: (
            <>
              {signedInAs}
              {problem(error)}
            </>
          ),
          actions: (
            <Button
              size="large"
              data-testid="e2ee-invitation-submit"
              disabled={busy}
              onClick={() => void accept()}
            >
              {busy && <Spinner size="small" label={null} />}
              {t('e2ee.team.submit')}
            </Button>
          ),
          links: notNow,
        };
    }
  };
  return (
    <>
      {watchClaim && accountId && requestId && claimActive && (
        <MemberClaimHint
          key={requestId}
          workspaceId={offer.workspaceId}
          requestId={requestId}
          wake={wake}
        />
      )}
      <E2eePairingPage step={step} stepTestId="e2ee-invitation" private={false}>
        {step === 'loading' ? (
          <div {...stylex.props(styles.loading)}>
            <E2eeWaitingLine>{t('e2ee.team.loading')}</E2eeWaitingLine>
            {stalled && backHome}
          </div>
        ) : step === 'consent' ? (
          <E2eeBrowserConsent
            workspaceName={workspace}
            onConfirm={continueInBrowser}
            onGetApp={() => setBrowser('undecided')}
          />
        ) : step === 'ready' ? (
          <div {...stylex.props(styles.arrival)}>
            <E2eeOpenInvitation />
            <E2eeStep
              title={
                <span {...stylex.props(styles.welcome)}>
                  {t('e2ee.memberJoin.welcome', { workspace })}
                </span>
              }
              actions={
                <Button
                  size="large"
                  aria-label={t('e2ee.team.openWorkspace', { workspace })}
                  onClick={openWorkspace}
                >
                  {t('common.open')}
                </Button>
              }
              links={backHome}
            >
              {problem(late)}
            </E2eeStep>
          </div>
        ) : (
          <E2eeStep {...view()} />
        )}
      </E2eePairingPage>
    </>
  );
}
