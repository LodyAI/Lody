import * as stylex from '@stylexjs/stylex';
import { CircleCheck } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  accountPairingErrorCode,
  type E2eeAccountPairingRequestState,
  type E2eeWorkspaceRuntime,
} from '@lody/platform';
import { Button } from '@lody/ui/button';
import { Checkbox } from '@lody/ui/checkbox';
import { Spinner } from '@lody/ui/spinner';
import { Textarea } from '@lody/ui/textarea';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { usePoll } from '@/hooks/use-poll';
import { requestFailureCode } from '@/lib/e2ee-actionable-failure';
import { Dialog } from '@/ui/dialog';
import { failureKey, localCodeError, pairingLookupId } from './e2ee-account-pairing';
import { useQrCamera } from './e2ee-ledger-verification';
import {
  clock,
  isWebE2eeShell,
  PrivatePairingSurface,
  useSecondsLeft,
} from './e2ee-pairing-shared';

export type ScanToJoinRuntime = Pick<
  E2eeWorkspaceRuntime,
  | 'requestAccountPairing'
  | 'accountPairingRequest'
  | 'subscribeAccountPairingRequest'
  | 'cancelAccountPairing'
  | 'cancelAutomaticPairing'
  | 'openBrowserRecovery'
  | 'requirePersonalComputer'
>;

export const canScanToJoin = (runtime: ScanToJoinRuntime | undefined) =>
  Boolean(
    runtime?.requestAccountPairing && runtime.accountPairingRequest && runtime.cancelAccountPairing
  );

type Phase =
  | { kind: 'scan' }
  | { kind: 'submitting' }
  /** The computer has the request, or approved it and this phone is installing access. */
  | { kind: 'waiting'; state: E2eeAccountPairingRequestState }
  | { kind: 'joined'; state: E2eeAccountPairingRequestState }
  | { kind: 'ended'; title: string; help: string; upgradeRequired?: boolean }
  /** The request may not have left this phone; `code` sends the same original again. */
  | { kind: 'failed'; help: string; code: string };

const POLL_MS = 3000;
/** Reads after the opened workspace joined before its siblings stop holding it back. */
const SIBLING_READS = 3;
/** Closing never waits longer than this for the withdrawal. */
const RELEASE_MS = 5000;

const installing = (state: E2eeAccountPairingRequestState) =>
  state.workspaces.some((item) => item.approval === 'approved' && item.state === 'pending');
/** Approved, but no longer being installed: expired, blocked, or this app is too old. */
const unfinished = (state: E2eeAccountPairingRequestState) =>
  state.workspaces.filter(
    (item) =>
      item.approval === 'approved' &&
      item.state !== 'joined' &&
      (state.status !== 'waiting' || item.state === 'blocked' || item.upgradeRequired)
  );
const joinedIds = (state: E2eeAccountPairingRequestState) =>
  state.workspaces.filter((item) => item.state === 'joined').map((item) => item.workspaceId);

/** Refusals worded for the phone that scanned; null keeps the same code retryable. */
function refusal(error: unknown): { title: string; help: string } | null {
  const raw = requestFailureCode(error);
  const code = accountPairingErrorCode(error) ?? accountPairingErrorCode({ code: raw });
  if (code === 'pairing-expired' || code === 'pairing-used')
    return { title: 'e2ee.scanJoin.expired.title', help: 'e2ee.scanJoin.expired.help' };
  if (raw === 'invalid-input' || raw === 'e2ee_invalid-input')
    return { title: 'e2ee.scanJoin.nothing.title', help: 'e2ee.scanJoin.nothing.help' };
  if (code) return { title: 'e2ee.scanJoin.failed.title', help: `e2ee.accountPair.error.${code}` };
  return null;
}

export interface E2eeScanToJoinDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  runtime: ScanToJoinRuntime;
  /** Encrypted workspaces whose own automatic request on this phone the scan replaces. */
  workspaceIds: readonly string[];
  /** The person already confirmed on the page that this browser is their own device. */
  consented?: boolean;
  /** The workspace the page waits for: once it joined, the page takes over. */
  primaryWorkspaceId?: string;
  onPrimaryJoined?: () => void;
  /** After closing, once an unanswered request was withdrawn (or that took too long). */
  onReleased?: () => void;
}

/**
 * New-phone side of "add a phone": scans the one-time code an approved computer shows
 * and submits this phone's request under it. The phone gains nothing until the person
 * allows it on that computer.
 */
export function E2eeScanToJoinDialog(props: E2eeScanToJoinDialogProps) {
  return (
    <Dialog.Root open={props.open} onOpenChange={(open) => props.onOpenChange(open)}>
      <ScanToJoinContent {...props} />
    </Dialog.Root>
  );
}

function useScanToJoin(props: E2eeScanToJoinDialogProps) {
  const { open, runtime } = props;
  const [phase, setPhase] = useState<Phase>({ kind: 'scan' });
  const [error, setError] = useState<string | null>(null);
  /** The current opening; a late reply to an earlier one changes nothing on screen. */
  const opening = useRef<{ live: boolean; submitted: boolean } | null>(null);
  const latest = useRef<E2eeAccountPairingRequestState | null>(null);
  const siblingReads = useRef(0);
  const released = useRef<string | null>(null);
  /** A send that failed leaves this phone's original behind for Retry; leaving ends it. */
  const unsent = useRef<string | null>(null);

  /** Withdraws the announcement of the phone's own code, once this scan replaced it. */
  const announced = useRef<(() => Promise<unknown>) | null>(null);
  const withdrawal = useRef<Promise<unknown>>(Promise.resolve());
  const withdrawAnnouncement = () => {
    const withdraw = announced.current;
    announced.current = null;
    if (withdraw) withdrawal.current = withdraw();
  };
  /** The submission still on its way, which withdraws itself if the dialog closed. */
  const inFlight = useRef<Promise<void>>(Promise.resolve());
  const cancel = ({ lookupId }: { lookupId?: string }) =>
    runtime.cancelAccountPairing!(lookupId ? { expectedLookupId: lookupId } : undefined).catch(
      () => {
        // Best effort: the request ends at its own deadline.
      }
    );
  const dropUnsent = () => {
    const lookupId = unsent.current;
    unsent.current = null;
    if (lookupId) inFlight.current = cancel({ lookupId });
  };
  const accept = (state: E2eeAccountPairingRequestState) => {
    latest.current = state;
    setError(null);
    const joined = joinedIds(state);
    if (joined.length > 0) {
      setPhase({ kind: 'joined', state });
      const settled = state.status !== 'waiting' || !installing(state);
      // Unticked workspaces would keep the request open until it expires.
      if (settled && state.status === 'waiting' && released.current !== (state.lookupId ?? '')) {
        released.current = state.lookupId ?? '';
        void cancel(state);
      }
      if (props.primaryWorkspaceId && joined.includes(props.primaryWorkspaceId)) {
        siblingReads.current += 1;
        if (settled || siblingReads.current >= SIBLING_READS) props.onPrimaryJoined?.();
      }
    } else if (state.status === 'declined')
      setPhase({
        kind: 'ended',
        title: 'e2ee.scanJoin.declined.title',
        help: 'e2ee.scanJoin.declined.help',
      });
    else if (state.status === 'expired')
      setPhase({
        kind: 'ended',
        title: 'e2ee.scanJoin.expired.title',
        help: 'e2ee.scanJoin.expired.help',
      });
    else if (state.status === 'upgrade-required')
      setPhase({
        kind: 'ended',
        title: isWebE2eeShell() ? 'e2ee.web.refreshTitle' : 'e2ee.team.updateClient',
        help: isWebE2eeShell() ? 'e2ee.accountPair.upgrade.web' : 'e2ee.scanJoin.upgrade.help',
        upgradeRequired: true,
      });
    else setPhase({ kind: 'waiting', state });
  };
  const scanAgain = () => {
    latest.current = null;
    setError(null);
    setPhase({ kind: 'scan' });
  };
  // Before paint: reopening never shows the previous outcome.
  useLayoutEffect(() => {
    if (!open) return undefined;
    const current = { live: true, submitted: false };
    opening.current = current;
    siblingReads.current = 0;
    released.current = null;
    scanAgain();
    // A scan whose dialog went away without being closed continues here.
    void runtime.accountPairingRequest!().then(
      (state) => {
        if (
          current.live &&
          !current.submitted &&
          state?.status === 'waiting' &&
          state.direction === 'approver-shows'
        )
          accept(state);
      },
      () => {
        // Nothing to continue; scanning reports its own failures.
      }
    );
    return () => {
      current.live = false;
      // Also when the page goes away: nothing on the computer waits for this phone.
      dropUnsent();
      withdrawAnnouncement();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, runtime]);

  const submit = (code: string) => (inFlight.current = send(code));
  const send = async (code: string) => {
    const current = opening.current;
    if (!current?.live) return;
    const local = localCodeError(code);
    if (local) return setError(local);
    current.submitted = true;
    unsent.current = null;
    setError(null);
    setPhase({ kind: 'submitting' });
    // The computer keeps its code open while this phone is announced, so the announcement
    // goes only once the request arrived or the person gave up, not while it can be retried.
    const ids = props.workspaceIds;
    announced.current = () =>
      Promise.allSettled(ids.map((id) => runtime.cancelAutomaticPairing?.(id)));
    try {
      const state = await runtime.requestAccountPairing!({ pairingString: code.trim() });
      if (current.live) {
        withdrawAnnouncement();
        accept(state);
      } else await cancel(state);
    } catch (failure) {
      const ended = refusal(failure);
      const lookupId = pairingLookupId(code);
      // A refused code is never sent again, and nobody can retry a closed dialog.
      if (!ended && current.live) unsent.current = lookupId;
      else if (lookupId) await cancel({ lookupId });
      if (!current.live) return;
      setPhase(
        ended
          ? { kind: 'ended', ...ended }
          : { kind: 'failed', help: failureKey(failure), code: code.trim() }
      );
    }
  };
  const polling =
    open &&
    (phase.kind === 'waiting' ||
      (phase.kind === 'joined' && phase.state.status === 'waiting' && installing(phase.state)));
  const lookupId = polling ? phase.state.lookupId : undefined;
  const subscribe = useMemo(
    () =>
      lookupId && runtime.subscribeAccountPairingRequest
        ? (changed: () => void) => runtime.subscribeAccountPairingRequest!(lookupId, changed)
        : undefined,
    [lookupId, runtime]
  );
  usePoll(
    polling,
    POLL_MS,
    async () => {
      const current = opening.current;
      const asked = latest.current;
      // Reopening already forgot the request the last render still waits for.
      if (!asked) return;
      const relevant = () => current?.live && latest.current?.lookupId === asked.lookupId;
      try {
        const state = await runtime.accountPairingRequest!();
        if (relevant() && state) accept(state);
      } catch (failure) {
        if (relevant()) setError(failureKey(failure));
      }
    },
    subscribe,
    true
  );
  /** Closing before an answer withdraws the request; an approved one is kept. */
  const leave = () => {
    const state = latest.current;
    if (opening.current) opening.current.live = false;
    const withdrawn =
      state?.status === 'waiting' && joinedIds(state).length === 0 && !installing(state)
        ? cancel(state)
        : inFlight.current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void Promise.race([
      Promise.all([withdrawn, withdrawal.current]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, RELEASE_MS);
      }),
    ]).finally(() => {
      clearTimeout(timer);
      props.onReleased?.();
    });
  };
  return { phase, error, setError, submit, scanAgain, leave };
}

function ScanToJoinContent(props: E2eeScanToJoinDialogProps) {
  const { t } = useTranslation();
  const { phase, error, setError, submit, scanAgain, leave } = useScanToJoin(props);
  const needsConsent =
    !props.consented &&
    Boolean(props.runtime.requirePersonalComputer || props.runtime.openBrowserRecovery);
  const [personal, setPersonal] = useState(false);
  const [typing, setTyping] = useState(false);
  const [input, setInput] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  const { open } = props;
  useEffect(() => {
    if (open) return;
    setTyping(false);
    setInput('');
    setPersonal(false);
  }, [open]);
  const ready = !needsConsent || personal;
  const { video, state: camera } = useQrCamera(
    open && phase.kind === 'scan' && ready && !typing && !error,
    (scanned) => {
      if (localCodeError(scanned)) setError('e2ee.scanJoin.unreadable');
      else void submit(scanned);
    }
  );
  const cameraBlocked = camera === 'denied' || camera === 'unavailable';
  const approved = phase.kind === 'waiting' && installing(phase.state);
  const secondsLeft = useSecondsLeft(
    phase.kind === 'waiting' && !approved ? phase.state.expiresAt : undefined
  );
  const stopped = phase.kind === 'joined' ? unfinished(phase.state) : [];
  const close = () => props.onOpenChange(false);
  const closeRef = useRef(leave);
  closeRef.current = leave;
  const wasOpen = useRef(false);
  useEffect(() => {
    // Back gesture, backdrop and close button all arrive as `open` turning false.
    if (wasOpen.current && !open) closeRef.current();
    wasOpen.current = open;
  }, [open]);
  const [title, help] =
    phase.kind === 'scan'
      ? ['e2ee.scanJoin.title', 'e2ee.scanJoin.help']
      : phase.kind === 'submitting'
        ? ['e2ee.scanJoin.submitting.title', 'e2ee.scanJoin.submitting.help']
        : phase.kind === 'waiting'
          ? approved
            ? ['e2ee.scanJoin.joining.title', 'e2ee.scanJoin.joining.help']
            : ['e2ee.scanJoin.waiting.title', 'e2ee.scanJoin.waiting.help']
          : phase.kind === 'joined'
            ? ['e2ee.scanJoin.joined.title', 'e2ee.scanJoin.joined.help']
            : phase.kind === 'failed'
              ? ['e2ee.scanJoin.failed.title', phase.help]
              : [phase.title, phase.help];
  return (
    <Dialog.Content
      ref={panel}
      initialFocus={panel}
      tabIndex={-1}
      width={420}
      closeLabel={t('common.close')}
      data-testid="e2ee-scan-join-dialog"
      data-phase={phase.kind}
      data-e2ee-pairing-surface=""
    >
      <PrivatePairingSurface>
        <Dialog.Header>
          <Dialog.Title>{t(title!)}</Dialog.Title>
          <Dialog.Description aria-live="polite">{t(help!)}</Dialog.Description>
        </Dialog.Header>
        {phase.kind === 'scan' && needsConsent && (
          <div {...stylex.props(styles.stack)}>
            <label {...stylex.props(styles.row)}>
              <Checkbox
                checked={personal}
                aria-label={t('e2ee.browserUnlock.personal')}
                onCheckedChange={(checked) => setPersonal(checked === true)}
              />
              {t('e2ee.browserUnlock.personal')}
            </label>
            {!personal && <p {...stylex.props(styles.note)}>{t('e2ee.browserUnlock.risk')}</p>}
          </div>
        )}
        {phase.kind === 'scan' && ready && !typing && (
          <div {...stylex.props(styles.stack)}>
            {error ? (
              <>
                <p role="alert" {...stylex.props(styles.alert)}>
                  {t(error)}
                </p>
                <Button data-testid="e2ee-scan-join-again" onClick={scanAgain}>
                  {t('e2ee.scanJoin.again')}
                </Button>
              </>
            ) : cameraBlocked ? (
              <p role="alert" {...stylex.props(styles.alert)}>
                {t(
                  camera === 'denied'
                    ? 'e2ee.pairing.cameraDenied'
                    : 'e2ee.scanJoin.cameraUnavailable'
                )}
              </p>
            ) : (
              <video ref={video} muted playsInline {...stylex.props(styles.video)} />
            )}
            <Button
              variant={cameraBlocked ? 'primary' : 'ghost'}
              data-testid="e2ee-scan-join-type"
              onClick={() => {
                setError(null);
                setTyping(true);
              }}
            >
              {t('e2ee.scanJoin.type')}
            </Button>
          </div>
        )}
        {phase.kind === 'scan' && ready && typing && (
          <form
            {...stylex.props(styles.stack)}
            onSubmit={(event) => {
              event.preventDefault();
              void submit(input);
            }}
          >
            <p {...stylex.props(styles.note)}>{t('e2ee.scanJoin.typeHelp')}</p>
            <Textarea
              aria-label={t('e2ee.accountPair.code.label')}
              placeholder={t('e2ee.accountPair.code.placeholder')}
              value={input}
              maxLength={200}
              autoCapitalize="characters"
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setInput(event.target.value);
                setError(null);
              }}
            />
            {error && (
              <p role="alert" {...stylex.props(styles.alert)}>
                {t(error)}
              </p>
            )}
            <Button type="submit" data-testid="e2ee-scan-join-submit" disabled={!input.trim()}>
              {t('e2ee.accountPair.request.useCode')}
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                setError(null);
                setTyping(false);
              }}
            >
              {t('e2ee.scanJoin.useCamera')}
            </Button>
          </form>
        )}
        {(phase.kind === 'submitting' || phase.kind === 'waiting') && (
          <div {...stylex.props(styles.waiting)}>
            <Spinner />
            {phase.kind === 'waiting' && !approved && (
              <>
                <p {...stylex.props(styles.note)}>{t('e2ee.scanJoin.waiting.check')}</p>
                {secondsLeft !== null && (
                  <p {...stylex.props(styles.note)}>
                    {t('e2ee.auto.expiresIn', { time: clock(secondsLeft) })}
                  </p>
                )}
              </>
            )}
            {error && (
              <p role="alert" {...stylex.props(styles.alert)}>
                {t(error)}
              </p>
            )}
          </div>
        )}
        {phase.kind === 'joined' && (
          <ul {...stylex.props(styles.list)}>
            {phase.state.workspaces
              .filter((item) => item.state === 'joined' || item.approval === 'approved')
              .map((item) => (
                <li key={item.workspaceId} data-state={item.state} {...stylex.props(styles.row)}>
                  {stopped.includes(item) ? null : item.state === 'joined' ? (
                    <CircleCheck size={16} aria-hidden="true" {...stylex.props(styles.success)} />
                  ) : (
                    <Spinner size="small" />
                  )}
                  <span {...stylex.props(styles.name)}>
                    {stopped.includes(item)
                      ? t('e2ee.scanJoin.unfinished', { name: item.name })
                      : item.name}
                  </span>
                </li>
              ))}
          </ul>
        )}
        {stopped.length > 0 && (
          <p role="status" data-testid="e2ee-scan-join-unfinished" {...stylex.props(styles.note)}>
            {t(
              stopped.some((item) => item.upgradeRequired)
                ? isWebE2eeShell()
                  ? 'e2ee.accountPair.upgrade.web'
                  : 'e2ee.scanJoin.upgrade.help'
                : 'e2ee.scanJoin.unfinished.help'
            )}
          </p>
        )}
        {phase.kind !== 'scan' && (
          <Dialog.Footer>
            {(phase.kind === 'submitting' || (phase.kind === 'waiting' && !approved)) && (
              <Button variant="secondary" data-testid="e2ee-scan-join-cancel" onClick={close}>
                {t('e2ee.auto.cancel')}
              </Button>
            )}
            {approved && (
              <Button variant="secondary" data-testid="e2ee-scan-join-close" onClick={close}>
                {t('common.close')}
              </Button>
            )}
            {phase.kind === 'failed' && (
              <Button data-testid="e2ee-scan-join-retry" onClick={() => void submit(phase.code)}>
                {t('common.retry')}
              </Button>
            )}
            {phase.kind === 'ended' &&
              (phase.upgradeRequired && isWebE2eeShell() ? (
                <Button onClick={() => window.location.reload()}>{t('common.refresh')}</Button>
              ) : (
                <Button data-testid="e2ee-scan-join-again" onClick={scanAgain}>
                  {t('e2ee.scanJoin.again')}
                </Button>
              ))}
            {phase.kind === 'joined' && (
              <Button data-testid="e2ee-scan-join-finish" onClick={close}>
                {t('common.done')}
              </Button>
            )}
          </Dialog.Footer>
        )}
      </PrivatePairingSurface>
    </Dialog.Content>
  );
}

const styles = stylex.create({
  stack: { display: 'flex', flexDirection: 'column', gap: space[3] },
  video: {
    width: '100%',
    aspectRatio: '1',
    objectFit: 'cover',
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.secondaryBackground,
  },
  note: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
  },
  alert: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.label,
  },
  waiting: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: space[3],
    paddingBlock: space[4],
    textAlign: 'center',
  },
  list: {
    margin: 0,
    padding: 0,
    listStyle: 'none',
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    maxHeight: '40dvh',
    overflowY: 'auto',
  },
  row: { display: 'flex', alignItems: 'center', gap: space[2], color: colors.label },
  name: { minWidth: 0, overflowWrap: 'anywhere' },
  success: { flexShrink: 0, color: colors.success },
});
