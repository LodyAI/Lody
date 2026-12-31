import { offerAddPhonePrompt } from '@/lib/e2ee-add-phone-prompt';
import {
  isLocalStorageFailure,
  isRequestUnavailable,
  localStorageFailureKey,
  requestFailureCode,
} from '../../lib/e2ee-actionable-failure';
import { isWasmUnavailableError } from '@/lib/e2ee-control-failure';
import { isElectronRenderer } from '@/lib/electron';
import { isWebAssemblyCryptoAvailable } from '@lody/e2ee-core/protocol';
import { isWebE2eeShell } from './e2ee-pairing-shared';
import { E2eeWasmUnavailableCard } from '../e2ee/e2ee-wasm-unavailable-card';
import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { useCloudQueryState, usePlatform } from '@lody/platform/react';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import type { E2eeMemberOffer, E2eeMemberReplies } from '@lody/cloud-api';
import { Button } from '@lody/ui/button';
import { Card } from '@lody/ui/card';
import { Spinner } from '@lody/ui/spinner';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Check } from 'lucide-react';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { useOptionalAuthenticatedConvex } from '@/hooks/use-authenticated-convex';
import { useStableSession } from '@/hooks/useStableSession';
import { E2eeMemberWaitingArt } from '../e2ee/e2ee-illustrations';
import { cloudOperations } from '@/lib/cloud-api-operations';
import {
  clearPendingJoinLinkSecret,
  desktopMemberJoinLink,
  parseMemberOffer,
  sameMemberOffer,
} from '@/lib/e2ee-member-offer';
import { memberOfferWithGenesis } from '@lody/e2ee-client/member';
import {
  attemptDesktopInviteHandoff,
  canAttemptDesktopInviteHandoff,
} from '@/lib/desktop-invite-deep-link';

const DESKTOP_DOWNLOAD_URL = 'https://lody.ai/download';

const styles = stylex.create({
  page: {
    boxSizing: 'border-box',
    minHeight: '100dvh',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'flex-start',
    paddingTop: 'clamp(24px, 14dvh, 160px)',
    paddingBottom: space[8],
    paddingInline: space[4],
    backgroundColor: colors.background,
  },
  card: { width: '100%', maxWidth: 460 },
  stack: { display: 'flex', flexDirection: 'column', gap: space[4] },
  actions: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space[2] },
  steps: {
    listStyle: 'none',
    margin: 0,
    paddingBlock: space[3],
    paddingInline: space[3],
    borderRadius: radius.medium,
    backgroundColor: colors.secondaryBackground,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    display: 'flex',
    flexDirection: 'column',
  },
  step: { display: 'grid', gridTemplateColumns: '20px minmax(0, 1fr)', columnGap: space[3] },
  rail: { display: 'flex', flexDirection: 'column', alignItems: 'center' },
  dot: {
    width: 20,
    height: 20,
    borderRadius: '50%',
    display: 'grid',
    placeItems: 'center',
    fontSize: text.captionSize,
    fontWeight: 600,
    fontVariantNumeric: 'tabular-nums',
    backgroundColor: colors.elevatedBackground,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    color: colors.tertiaryLabel,
  },
  dotDone: { backgroundColor: colors.success, borderColor: colors.success, color: '#ffffff' },
  dotCurrent: {
    backgroundColor: colors.label,
    borderColor: colors.label,
    color: colors.background,
  },
  line: { width: '1.5px', flexGrow: 1, minHeight: space[3], backgroundColor: colors.separator },
  lineDone: { backgroundColor: colors.success },
  stepText: {
    paddingBottom: space[3],
    fontSize: text.subheadlineSize,
    lineHeight: '20px',
    color: colors.tertiaryLabel,
  },
  stepTextLast: { paddingBottom: 0 },
  stepTextActive: { color: colors.label },
  stepTextCurrent: { fontWeight: 600 },
  signedInNote: {
    margin: 0,
    color: colors.tertiaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    overflowWrap: 'anywhere',
  },
  signedInNoteEmphasis: { color: colors.secondaryLabel },
  art: { marginBottom: space[2] },
  waitingPanel: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    padding: space[3],
    borderRadius: radius.medium,
    backgroundColor: colors.secondaryBackground,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
  },
  waitingTitle: {
    margin: 0,
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 600,
    color: colors.label,
  },
  muted: {
    margin: 0,
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
  },
  link: { color: colors.label, textDecoration: 'underline', textUnderlineOffset: '3px' },
  anchorInput: {
    width: '100%',
    paddingBlock: space[2],
    paddingInline: space[3],
    borderRadius: radius.medium,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.background,
    color: colors.label,
    fontSize: text.footnoteSize,
    fontFamily: 'monospace',
  },
});

const JOIN_STEPS = ['accept', 'approval', 'key', 'open'] as const;

/** One card, four steps: where the request is and whom it waits on. Display only. */
function JoinProgress(props: { current: number }) {
  const { t } = useTranslation();
  return (
    <ol aria-label={t('e2ee.team.progress')} {...stylex.props(styles.steps)}>
      {JOIN_STEPS.map((step, index) => {
        const done = index < props.current;
        const current = index === props.current;
        return (
          <li
            key={step}
            data-join-step={step}
            aria-current={current ? 'step' : undefined}
            {...stylex.props(styles.step)}
          >
            <span {...stylex.props(styles.rail)}>
              <span
                {...stylex.props(styles.dot, done && styles.dotDone, current && styles.dotCurrent)}
              >
                {done ? <Check size={12} aria-hidden="true" /> : index + 1}
              </span>
              {index < JOIN_STEPS.length - 1 && (
                <span {...stylex.props(styles.line, done && styles.lineDone)} />
              )}
            </span>
            <span
              {...stylex.props(
                styles.stepText,
                index === JOIN_STEPS.length - 1 && styles.stepTextLast,
                (done || current) && styles.stepTextActive,
                current && styles.stepTextCurrent
              )}
            >
              {t(`e2ee.team.steps.${step}`)}
            </span>
          </li>
        );
      })}
    </ol>
  );
}
type Runtime = Pick<
  E2eeWorkspaceRuntime,
  'prepareMemberJoin' | 'pendingMemberJoin' | 'claimMemberJoin'
> &
  Partial<Pick<E2eeWorkspaceRuntime, 'cancelPendingMemberJoin'>>;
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
  workspacesLoading?: boolean;
  onRetryPreview?: () => void;
  onSignInRequested: () => void;
  onEmailVerificationRequested: () => void;
  onSendEmailVerification?: () => Promise<void> | void;
  onSwitchAccountRequested?: () => void;
  onWorkspaceRequested: (workspaceSlug: string | null, workspaceId?: string) => void;
  onHomeRequested: () => void;
};
const CLAIM_FAST_WINDOW_MS = 30_000;
const CLAIM_MEDIUM_WINDOW_MS = 90_000;
const claimPollDelayMs = (elapsedMs: number): number =>
  elapsedMs < CLAIM_FAST_WINDOW_MS ? 1_500 : elapsedMs < CLAIM_MEDIUM_WINDOW_MS ? 3_000 : 5_000;
/** While the request is committed and the key not yet installed. */
const KEY_WAIT_INTERVALS_MS = [500, 1000, 2000, 3000];
/** Upper bound of the faster cadence, after which claims return to 10 s. */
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
  const sessionLoading = session.isPending || session.isRetrying || session.isOptimistic;
  const accountId = session.data?.user?.id ?? null;
  const [haltState, setHaltState] = useState<'checking' | 'clear' | 'halted' | 'failed'>(
    runtime?.pendingMemberJoin ? 'checking' : 'clear'
  );
  const [haltError, setHaltError] = useState<unknown>(null);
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
          if (isUpgradeRequired(cause)) {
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
  }, [runtime, props.offer.workspaceId, sessionLoading, accountId]);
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
      />
    );
  }
  return <MemberJoinPreviewRoute {...shared} watchClaim />;
}
function isSnapshotBudgetExceeded(cause: unknown): boolean {
  const code = requestFailureCode(cause);
  if (code === 'snapshot-budget-exceeded' || code === 'e2ee_snapshot-budget-exceeded') return true;
  if (cause && typeof cause === 'object' && 'code' in cause) {
    if ((cause as { code?: unknown }).code === 'snapshot-budget-exceeded') return true;
  }
  return cause instanceof Error && cause.message.includes('snapshot-budget-exceeded');
}
function isUpgradeRequired(cause: unknown): boolean {
  const code = requestFailureCode(cause);
  if (code === 'upgrade-required' || code === 'e2ee_upgrade-required') return true;
  if (cause && typeof cause === 'object' && 'code' in cause) {
    if ((cause as { code?: unknown }).code === 'upgrade-required') return true;
  }
  return cause instanceof Error && cause.message.includes('upgrade-required');
}
function parseRecoveryAnchor(
  raw: string,
  expected: { workspaceId: string; genesisHash: string }
): { checkpointPosition: number; checkpointHash: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 20_480) return null;
  const pair = /^(\d+):([0-9a-f]{64})$/i.exec(trimmed);
  if (pair) {
    const position = Number(pair[1]);
    const checkpointHash = pair[2]!.toLowerCase();
    if (Number.isSafeInteger(position) && position >= 0) {
      if (position === 0 && checkpointHash !== expected.genesisHash) return null;
      return { checkpointPosition: position, checkpointHash };
    }
    return null;
  }
  let candidateJson = trimmed;
  const e2eeIndex = trimmed.lastIndexOf('e2ee=');
  if (e2eeIndex >= 0) {
    const extracted = new URLSearchParams(trimmed.slice(e2eeIndex)).get('e2ee');
    if (extracted) candidateJson = extracted;
  } else if (trimmed.includes('memberOffer=')) {
    const queryIndex = trimmed.indexOf('?');
    if (queryIndex >= 0) {
      const extracted = new URLSearchParams(trimmed.slice(queryIndex + 1)).get('memberOffer');
      if (extracted) candidateJson = extracted;
    }
  }
  const offer = parseMemberOffer(candidateJson);
  if (offer) {
    if (offer.workspaceId !== expected.workspaceId || offer.genesisHash !== expected.genesisHash)
      return null;
    return {
      checkpointPosition: offer.checkpointPosition,
      checkpointHash: offer.checkpointHash,
    };
  }
  try {
    const parsed = JSON.parse(candidateJson) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      Number.isSafeInteger(parsed.checkpointPosition) &&
      (parsed.checkpointPosition as number) >= 0 &&
      typeof parsed.checkpointHash === 'string' &&
      /^[0-9a-f]{64}$/.test(parsed.checkpointHash)
    ) {
      if (parsed.workspaceId !== undefined && parsed.workspaceId !== expected.workspaceId)
        return null;
      if (parsed.genesisHash !== undefined && parsed.genesisHash !== expected.genesisHash)
        return null;
      if (parsed.checkpointPosition === 0 && parsed.checkpointHash !== expected.genesisHash)
        return null;
      return {
        checkpointPosition: parsed.checkpointPosition as number,
        checkpointHash: parsed.checkpointHash,
      };
    }
  } catch {
    return null;
  }
  return null;
}
function errorMessage(cause: unknown) {
  return cause instanceof Error ? cause.message : undefined;
}
function memberJoinFailureKey(cause: unknown) {
  if (isWasmUnavailableError(cause)) return 'e2ee.failure.wasmUnavailable.body';
  if (isLocalStorageFailure(cause)) return localStorageFailureKey('team');
  if (isSnapshotBudgetExceeded(cause)) return 'e2ee.team.snapshotBudgetExceeded';
  const code = requestFailureCode(cause) ?? errorMessage(cause) ?? '';
  if (code === 'already_member') return 'e2ee.team.alreadyMember';
  if (
    /^(?:e2ee_)?(?:(?:invite|invitation|member[-_]invitation|member[-_]join)[-_])?revoked$/.test(
      code
    )
  )
    return 'e2ee.team.inviteRevoked';
  if (
    /^(?:e2ee_)?(?:(?:invite|invitation|member[-_]invitation|member[-_]join|member[-_]management)[-_])?unauthorized$/.test(
      code
    )
  )
    return 'e2ee.team.error.unauthorized';
  if (
    /^(?:e2ee_)?(?:invite|invitation|member[-_]invitation|member[-_]join)[-_](?:expired|invalid|not[-_]found|unavailable|rejected|used|mismatch)$/.test(
      code
    )
  )
    return 'e2ee.team.inviteExpired';
  if (isRequestUnavailable(cause)) return 'e2ee.team.error.network';
  return 'e2ee.team.retryOriginal';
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
  workspacesLoading,
  onRetryPreview,
  loading,
  onSignInRequested,
  onEmailVerificationRequested,
  onSendEmailVerification,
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
  const [verifyState, setVerifyState] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle');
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
  // The fast claim window ended while committed: say why the member is still waiting.
  const [slowWait, setSlowWait] = useState(false);
  const live = useRef(true);
  const owner = useRef(runtime);
  owner.current = runtime;
  const working = useRef(false);
  const current = () => live.current && owner.current === runtime;
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    let disposed = false;
    if (!accountId || !runtime?.pendingMemberJoin) {
      setRecovering(false);
      return undefined;
    }
    setRecovering(true);
    void runtime
      .pendingMemberJoin(offer.workspaceId)
      .then((pending) => {
        if (disposed) return;
        if (pending?.upgradeRequired) {
          setUpgradeRequired(true);
          return;
        }
        if (pending?.requestId && sameMemberOffer(pending.offer, offer)) {
          if (pending.joined || pending.submitted !== false) {
            setUnsubmitted(null);
            setRequest({
              requestId: pending.requestId,
              state: pending.joined ? 'committed' : 'pending',
            });
            if (pending.joined) {
              setReady(true);
              setUnconfirmed(true);
            }
          } else {
            setUnsubmitted({ requestId: pending.requestId, offer: pending.offer });
          }
        } else if (pending?.requestId && !pending.joined) {
          setOtherPending({ requestId: pending.requestId });
        }
      })
      .catch((cause: unknown) => {
        if (!disposed) {
          if (isUpgradeRequired(cause)) {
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
  }, [runtime, accountId, offer]);
  const confirmed = ready && !unconfirmed;
  useEffect(() => {
    if (confirmed && accountId) offerAddPhonePrompt(localStorage, accountId, offer.workspaceId);
  }, [confirmed, accountId, offer.workspaceId]);
  const requestId = request?.requestId;
  const requestTerminal = request ? ['rejected', 'cancelled'].includes(request.state) : false;
  const claimActive = Boolean(
    requestId &&
    runtime?.claimMemberJoin &&
    (!ready || unconfirmed) &&
    !requestTerminal &&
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
        if (disposed) return;
        setRequest((previous) =>
          previous?.requestId === requestId ? { ...previous, state: result.state } : previous
        );
        setReady(result.ready);
        setUnconfirmed(false);
        setBudgetExceeded(false);
        setError(null);
        if (result.ready || ['rejected', 'cancelled'].includes(result.state)) return;
        if (result.state === 'committed') {
          committedSince ??= Date.now();
          const elapsed = Date.now() - committedSince;
          if (elapsed >= KEY_WAIT_SLOW_UI_MS) setSlowWait(true);
          else armSlowWait();
          if (elapsed < KEY_WAIT_FAST_MS) {
            delay = KEY_WAIT_INTERVALS_MS[keyWaitAttempt]!;
            keyWaitAttempt = Math.min(keyWaitAttempt + 1, KEY_WAIT_INTERVALS_MS.length - 1);
          }
        }
      } catch (cause) {
        if (!disposed) {
          if (isUpgradeRequired(cause)) {
            setUpgradeRequired(true);
            setError(memberJoinFailureKey(cause));
            return;
          }
          if (isSnapshotBudgetExceeded(cause)) {
            setRecoveryAnchor(null);
            setBudgetExceeded(true);
            setError(memberJoinFailureKey(cause));
            return;
          }
          if (recoveryAnchor && !isRequestUnavailable(cause)) {
            setRecoveryAnchor(null);
            setBudgetExceeded(true);
            setError(memberJoinFailureKey(cause));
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
  }, [runtime, offer.workspaceId, requestId, claimActive, recoveryAnchor]);
  const accept = async () => {
    if (working.current || !runtime?.prepareMemberJoin) return;
    working.current = true;
    setBusy(true);
    setError(null);
    if (available && pinMatches) setSubmittedPreview(available);
    try {
      const result = await runtime.prepareMemberJoin(
        memberOfferWithGenesis(
          offer,
          available?.genesisRecordHex ??
            submittedPreview?.genesisRecordHex ??
            unsubmitted?.offer.genesisRecordHex
        ),
        linkSecret ? { linkSecret } : undefined
      );
      clearPendingJoinLinkSecret(offer.token);
      if (current()) {
        setUnsubmitted(null);
        setOtherPending(null);
        setRequest({ requestId: result.requestId, state: result.state });
      }
    } catch (cause) {
      if (current()) setError(memberJoinFailureKey(cause));
      try {
        const pending = await runtime.pendingMemberJoin?.(offer.workspaceId);
        if (current() && pending?.requestId) {
          if (sameMemberOffer(pending.offer, offer)) {
            if (pending.joined || pending.submitted !== false) {
              setUnsubmitted(null);
              setRequest({
                requestId: pending.requestId,
                state: pending.joined ? 'committed' : 'pending',
              });
            } else {
              setUnsubmitted({ requestId: pending.requestId, offer: pending.offer });
            }
          } else if (!pending.joined) setOtherPending({ requestId: pending.requestId });
        }
      } catch {
        /* Keep saved originals and the first failure. */
      }
    } finally {
      working.current = false;
      if (current()) setBusy(false);
    }
  };
  /** Cancel this device's earlier, never-admitted request, then submit this invitation.
   * An earlier request that is already being admitted is resumed instead. */
  const cancelPreviousAndAccept = async () => {
    if (working.current || !runtime?.cancelPendingMemberJoin || !otherPending) return;
    working.current = true;
    setBusy(true);
    setError(null);
    if (available && pinMatches) setSubmittedPreview(available);
    let proceed = false;
    try {
      const result = await runtime.cancelPendingMemberJoin(
        offer.workspaceId,
        otherPending.requestId
      );
      if (!current()) return;
      if (result.state === 'cancelled') proceed = true;
      else setRequest({ requestId: otherPending.requestId, state: result.state });
      setOtherPending(null);
    } catch (cause) {
      if (current()) setError(memberJoinFailureKey(cause));
    } finally {
      working.current = false;
      if (current()) setBusy(false);
    }
    if (proceed) await accept();
  };
  // The relay or a fresh membership check can report membership after submission.
  const memberAlready = alreadyMember || error === 'e2ee.team.alreadyMember';
  const available = preview?.status === 'available' ? preview : null;
  const displayPreview = available ?? (busy || request || ready ? submittedPreview : null);
  const pinMatches = Boolean(available && sameMemberOffer(available.offer, offer));
  const hasSavedUnsubmitted = Boolean(unsubmitted);
  const native = Boolean(
    runtime?.prepareMemberJoin && runtime.pendingMemberJoin && runtime.claimMemberJoin
  );
  const terminal = requestTerminal;
  const previewFailed = Boolean(previewError) && preview === undefined && !request && !busy;
  const previewFailure = previewFailed ? memberJoinFailureKey(previewError) : null;
  const canOpenDesktop = canAttemptDesktopInviteHandoff();
  const webDesktopOnly = !native && !runtime;
  const offerReadyForDesktop = Boolean(available && pinMatches);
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
  const waitingWorkspaceMembership = Boolean(
    workspacesLoading &&
    preview?.status === 'unavailable' &&
    !request &&
    !hasSavedUnsubmitted &&
    !ready &&
    !busy
  );
  let message = 'e2ee.team.joinHelp';
  if (
    loading ||
    recovering ||
    waitingWorkspaceMembership ||
    (preview === undefined && !previewFailed && !request && !busy)
  )
    message = 'e2ee.team.loading';
  else if (previewFailure)
    message =
      previewFailure === 'e2ee.team.error.network' ? 'invite.error.network' : previewFailure;
  else if (ready) message = 'e2ee.team.ready';
  else if (busy) message = 'e2ee.team.joinHelp';
  else if (alreadyMember && !request && !hasSavedUnsubmitted) message = 'e2ee.team.alreadyMember';
  else if (!request && !hasSavedUnsubmitted && !available) message = 'e2ee.team.inviteExpired';
  else if (!request && !hasSavedUnsubmitted && !pinMatches) message = 'e2ee.team.pinMismatch';
  else if (webDesktopOnly && !accountId && offerReadyForDesktop)
    message = 'e2ee.team.desktopRequired';
  else if (!accountId) message = 'e2ee.team.signInHelp';
  else if (!emailVerified) message = 'e2ee.team.verifyHelp';
  else if (!native) message = runtime ? 'e2ee.team.joinUpgrade' : 'e2ee.team.desktopRequired';
  else if (otherPending && !request) message = 'e2ee.team.previousJoinPending';
  else if (terminal) message = 'e2ee.team.rejected';
  else if (request?.state === 'committed') message = 'e2ee.team.waitingKey';
  else if (request) message = 'e2ee.team.waitingApproval';
  else if (available?.matchesRecipient === false) message = 'e2ee.team.wrongEmail';
  const inviteInvalid =
    message === 'e2ee.team.inviteExpired' || message === 'e2ee.team.pinMismatch';
  const terminalPreviewFailure =
    previewFailure === 'e2ee.team.unavailable' ||
    previewFailure === 'e2ee.team.inviteExpired' ||
    previewFailure === 'e2ee.team.inviteRevoked' ||
    previewFailure === 'e2ee.team.alreadyMember';
  const wasmUnavailable =
    (!isElectronRenderer() && !isWebAssemblyCryptoAvailable()) ||
    error === 'e2ee.failure.wasmUnavailable.body';
  const showDesktopHandoff =
    !loading &&
    !previewError &&
    canOpenDesktop &&
    offerReadyForDesktop &&
    !request &&
    (!accountId || (webDesktopOnly && emailVerified));
  const descriptionText =
    message === 'e2ee.team.wrongEmail' && available?.recipientEmailMasked
      ? t('e2ee.team.wrongEmailFor', { invited: available.recipientEmailMasked })
      : message === 'e2ee.team.desktopRequired' && !canOpenDesktop
        ? t('e2ee.team.mobileBrowserUnsupported')
        : t(message);
  return (
    <main data-testid="e2ee-invitation" {...stylex.props(styles.page)}>
      {watchClaim && accountId && requestId && claimActive && (
        <MemberClaimHint
          key={requestId}
          workspaceId={offer.workspaceId}
          requestId={requestId}
          wake={wake}
        />
      )}
      <div {...stylex.props(styles.card)}>
        <Card.Root>
          <Card.Header>
            {request && !ready && !terminal && (
              <div {...stylex.props(styles.art)}>
                <E2eeMemberWaitingArt />
              </div>
            )}
            <Card.Title as="h1">
              {displayPreview?.workspaceName
                ? t('e2ee.team.joinTitle', { workspace: displayPreview.workspaceName })
                : t('e2ee.team.join')}
            </Card.Title>
            {message !== 'e2ee.team.waitingKey' &&
              !(message === 'e2ee.team.loading' && (upgradeRequired || wasmUnavailable)) && (
                <Card.Description>{descriptionText}</Card.Description>
              )}
          </Card.Header>
          <div {...stylex.props(styles.stack)}>
            {!loading &&
              accountId &&
              emailVerified &&
              native &&
              (pinMatches || request || busy) &&
              !terminal && (
                <JoinProgress
                  current={ready ? 4 : request?.state === 'committed' ? 2 : request ? 1 : 0}
                />
              )}
            {!accountId &&
              !loading &&
              !previewError &&
              webDesktopOnly &&
              !showDesktopHandoff &&
              offerReadyForDesktop && (
                <p {...stylex.props(styles.muted)}>
                  {t('e2ee.team.desktopHint')}{' '}
                  <a
                    href={DESKTOP_DOWNLOAD_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    {...stylex.props(styles.link)}
                  >
                    {t('e2ee.team.downloadDesktop')}
                  </a>
                </p>
              )}
            {verifyState === 'sent' && email && (
              <p role="status" {...stylex.props(styles.muted)}>
                {t('e2ee.team.verifySent', { email })}
              </p>
            )}
            {verifyState === 'failed' && (
              <p role="status" {...stylex.props(styles.muted)}>
                {t('e2ee.team.verifyFailed')}
              </p>
            )}
            {wasmUnavailable ? (
              <E2eeWasmUnavailableCard />
            ) : upgradeRequired ? (
              <div data-testid="e2ee-upgrade-required-panel" {...stylex.props(styles.waitingPanel)}>
                <p role="status" {...stylex.props(styles.muted)}>
                  {t(isWebE2eeShell() ? 'e2ee.web.joinUpgrade' : 'e2ee.team.joinUpgrade')}
                </p>
                <div {...stylex.props(styles.actions)}>
                  {isWebE2eeShell() ? (
                    <Button onClick={() => window.location.reload()}>{t('common.refresh')}</Button>
                  ) : (
                    <Button
                      render={
                        <a href={DESKTOP_DOWNLOAD_URL} target="_blank" rel="noopener noreferrer" />
                      }
                    >
                      {t('e2ee.team.updateClient', 'Update Lody')}
                    </Button>
                  )}
                </div>
              </div>
            ) : budgetExceeded && requestId ? (
              <div data-testid="e2ee-recovery-anchor-panel" {...stylex.props(styles.waitingPanel)}>
                {error && (
                  <p id="e2ee-recovery-anchor-error" role="status" {...stylex.props(styles.muted)}>
                    {t(error)}
                  </p>
                )}
                <label htmlFor="e2ee-recovery-anchor-input" {...stylex.props(styles.muted)}>
                  {t('e2ee.team.recoveryAnchorLabel')}
                </label>
                <input
                  id="e2ee-recovery-anchor-input"
                  data-testid="e2ee-recovery-anchor-input"
                  type="text"
                  value={anchorInput}
                  onChange={(event) => setAnchorInput(event.target.value)}
                  placeholder={t('e2ee.team.recoveryAnchorPlaceholder')}
                  aria-invalid={error === 'e2ee.team.recoveryAnchorInvalid' || undefined}
                  aria-describedby={error ? 'e2ee-recovery-anchor-error' : undefined}
                  {...stylex.props(styles.anchorInput)}
                />
                <div {...stylex.props(styles.actions)}>
                  <Button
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
                </div>
              </div>
            ) : message === 'e2ee.team.waitingKey' ? (
              <div {...stylex.props(styles.waitingPanel)}>
                <h2 {...stylex.props(styles.waitingTitle)}>
                  <Spinner size="small" />
                  <span>{t(message)}</span>
                </h2>
                <p {...stylex.props(styles.muted)}>{t('e2ee.team.waitingKeyGuide')}</p>
                {error ? (
                  <p role="status" {...stylex.props(styles.muted)}>
                    {t(error)}
                  </p>
                ) : (
                  slowWait && (
                    <p role="status" {...stylex.props(styles.muted)}>
                      {t('e2ee.team.waitingKeySlow')}
                    </p>
                  )
                )}
                <div {...stylex.props(styles.actions)}>
                  <Button disabled={checkingKey} onClick={() => wake.current?.(true, true)}>
                    {checkingKey && <Spinner size="small" />}
                    {t('e2ee.team.checkKeyAgain')}
                  </Button>
                </div>
              </div>
            ) : (
              error && (
                <p role="status" {...stylex.props(styles.muted)}>
                  {t(error)}
                </p>
              )
            )}
            <div {...stylex.props(styles.actions)}>
              {previewFailed && !terminalPreviewFailure && onRetryPreview && (
                <Button onClick={onRetryPreview}>{t('common.retry')}</Button>
              )}
              {showDesktopHandoff && (
                <>
                  <Button
                    onClick={() =>
                      attemptDesktopInviteHandoff(desktopMemberJoinLink(offer, linkSecret))
                    }
                  >
                    {t('e2ee.team.openDesktop')}
                  </Button>
                  <Button
                    variant="secondary"
                    render={
                      <a href={DESKTOP_DOWNLOAD_URL} target="_blank" rel="noopener noreferrer" />
                    }
                  >
                    {t('e2ee.team.downloadDesktop')}
                  </Button>
                </>
              )}
              {!accountId && !loading && !previewError && !inviteInvalid && (
                <Button
                  variant={showDesktopHandoff ? 'secondary' : 'primary'}
                  onClick={onSignInRequested}
                >
                  {t('e2ee.team.signIn')}
                </Button>
              )}
              {!loading && accountId && !emailVerified && !inviteInvalid && (
                <Button
                  disabled={verifyState === 'sending'}
                  onClick={() => void startEmailVerification()}
                >
                  {verifyState === 'sending' && <Spinner size="small" />}
                  {t('e2ee.team.verify')}
                </Button>
              )}
              {!loading &&
                !wasmUnavailable &&
                accountId &&
                emailVerified &&
                native &&
                !recovering &&
                !ready &&
                !memberAlready &&
                !terminal &&
                pinMatches &&
                available?.matchesRecipient !== false &&
                !request &&
                otherPending &&
                runtime?.cancelPendingMemberJoin && (
                  <Button
                    data-testid="e2ee-invitation-cancel-previous"
                    disabled={busy}
                    onClick={() => void cancelPreviousAndAccept()}
                  >
                    {t('e2ee.team.cancelPreviousJoin')}
                  </Button>
                )}
              {!loading &&
                !wasmUnavailable &&
                accountId &&
                emailVerified &&
                native &&
                !recovering &&
                !ready &&
                (!memberAlready ||
                  busy ||
                  (hasSavedUnsubmitted && error !== 'e2ee.team.alreadyMember')) &&
                !terminal &&
                (pinMatches || hasSavedUnsubmitted || busy) &&
                available?.matchesRecipient !== false &&
                !request &&
                !(otherPending && runtime?.cancelPendingMemberJoin) && (
                  <Button
                    data-testid="e2ee-invitation-submit"
                    disabled={busy}
                    onClick={() => void accept()}
                  >
                    {t(offer.mode === 'email' ? 'e2ee.team.accept' : 'e2ee.team.submit')}
                  </Button>
                )}
              {!loading && request && request.state !== 'committed' && !ready && !terminal && (
                <Button
                  variant="secondary"
                  disabled={checkingKey}
                  onClick={() => {
                    wake.current?.(true, true);
                  }}
                >
                  {checkingKey && <Spinner size="small" />}
                  {t('e2ee.team.checkStatus')}
                </Button>
              )}
              {!loading &&
                (ready || (memberAlready && !request && !hasSavedUnsubmitted && !busy)) && (
                  <Button
                    onClick={() =>
                      onWorkspaceRequested(
                        alreadyMemberSlug ?? displayPreview?.workspaceSlug ?? null,
                        offer.workspaceId
                      )
                    }
                  >
                    {t('e2ee.team.openWorkspace')}
                  </Button>
                )}
              {!loading &&
                !recovering &&
                accountId &&
                emailVerified &&
                available?.matchesRecipient === false &&
                !request && (
                  <Button
                    variant="secondary"
                    onClick={onSwitchAccountRequested ?? onEmailVerificationRequested}
                  >
                    {t('e2ee.team.switchAccount')}
                  </Button>
                )}
              <Button variant="secondary" onClick={onHomeRequested}>
                {t('e2ee.team.home')}
              </Button>
            </div>
            {email && (
              <p
                data-testid="e2ee-invitation-account"
                {...stylex.props(
                  styles.signedInNote,
                  message === 'e2ee.team.wrongEmail' && styles.signedInNoteEmphasis
                )}
              >
                {t('e2ee.team.signedInAs', { email })}
              </p>
            )}
          </div>
        </Card.Root>
      </div>
    </main>
  );
}
