import * as stylex from '@stylexjs/stylex';
import { CircleCheck, Smartphone } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  accountPairingErrorCode,
  type E2eeAccountPairingApproval,
  type E2eeAccountPairingPreview,
  type E2eeWorkspaceRuntime,
} from '@lody/platform';
import { Button } from '@lody/ui/button';
import { Checkbox } from '@lody/ui/checkbox';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { usePoll } from '@/hooks/use-poll';
import { requestFailureCode } from '@/lib/e2ee-actionable-failure';
import { rememberE2eeDeviceApproval } from '@/lib/e2ee-device-notes';
import { Dialog } from '@/ui/dialog';
import { E2eeRequestedAt, useRequestedDeviceName } from '../e2ee/e2ee-device-note';
import { CopyCodeButton, failureKey, qrPayload } from './e2ee-account-pairing';
import { LedgerQrCode } from './e2ee-ledger-verification';
import { clock, PrivatePairingSurface, useSecondsLeft } from './e2ee-pairing-shared';

export type AddPhoneRuntime = Pick<
  E2eeWorkspaceRuntime,
  | 'accountPairingCode'
  | 'subscribeAccountPairingApproval'
  | 'inspectAccountPairing'
  | 'approveAccountPairing'
  | 'declineAccountPairing'
>;

/** Whether this host can show a code, verify the request under it, and sign or refuse. */
export const canAddPhone = (runtime: AddPhoneRuntime | undefined) =>
  Boolean(
    runtime?.accountPairingCode &&
    runtime.inspectAccountPairing &&
    runtime.approveAccountPairing &&
    runtime.declineAccountPairing
  );

type Offer = Awaited<ReturnType<NonNullable<AddPhoneRuntime['accountPairingCode']>>>;
type Phase =
  | { kind: 'creating' }
  | { kind: 'showing'; offer: Offer }
  | { kind: 'confirm'; offer: Offer; preview: E2eeAccountPairingPreview }
  | {
      kind: 'done';
      offer: Offer;
      preview: E2eeAccountPairingPreview;
      result: E2eeAccountPairingApproval;
    }
  | { kind: 'declined' }
  /** The code can no longer be used; only a new one continues. */
  | { kind: 'ended'; reason: string };

/** One shown code. It lives only here: once retired, nothing can approve under it. */
type Session = {
  live: boolean;
  offer?: Offer;
  preview?: E2eeAccountPairingPreview;
  /** An approval is in flight, or it or a refusal already answered the request. */
  answered: boolean;
};

const POLL_MS = 3000;
/** Escape an unanswered offer-creation spinner so the user can retry. */
const CREATING_TIMEOUT_MS = 15_000;
/** A phone withdraws its own request just before the one under this code arrives. */
const UNEXPECTED_MS = 30_000;

/** Refusals after which this code is dead, worded for the computer that shows it. */
function endedReason(error: unknown): string | null {
  const code =
    accountPairingErrorCode(error) ?? accountPairingErrorCode({ code: requestFailureCode(error) });
  if (code === 'pairing-expired' || code === 'pairing-used') return 'e2ee.addPhone.ended.expired';
  if (code === 'pairing-tampered') return 'e2ee.addPhone.ended.tampered';
  if (code === 'pairing-unavailable') return 'e2ee.accountPair.error.pairing-unavailable';
  return null;
}

function useAddPhone({
  runtime,
  open,
  onOpenChange,
  onAdded,
  expected = true,
}: Parameters<typeof E2eeAddPhoneDialog>[0]) {
  const unexpectedSince = useRef<number | null>(null);
  useEffect(() => {
    unexpectedSince.current = open && !expected ? Date.now() : null;
  }, [open, expected]);
  const [phase, setPhase] = useState<Phase>({ kind: 'creating' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  /** Refuse was chosen but may not have reached the phone: only refusing again remains. */
  const [refused, setRefused] = useState(false);
  const current = useRef<Session | null>(null);

  /** Forgets the code. A phone that already answered it is refused, so it stops waiting. */
  const retire = () => {
    const session = current.current;
    current.current = null;
    if (!session) return;
    session.live = false;
    const { offer, preview } = session;
    if (!offer || session.answered) return;
    void (async () => {
      const found = preview ?? (await runtime.inspectAccountPairing!(offer.pairingString));
      if (found)
        await runtime.declineAccountPairing!({
          pairingString: offer.pairingString,
          requestId: found.requestId,
        });
    })().catch(() => {
      // Best effort: without this code the request can only expire.
    });
  };
  const begin = () => {
    retire();
    const session: Session = { live: true, answered: false };
    current.current = session;
    setPhase({ kind: 'creating' });
    setBusy(false);
    setError(null);
    setExcluded(new Set());
    setRefused(false);
    void runtime.accountPairingCode!().then(
      (offer) => {
        if (!session.live) return;
        session.offer = offer;
        setPhase({ kind: 'showing', offer });
      },
      (failure: unknown) => {
        if (session.live)
          setPhase({ kind: 'ended', reason: endedReason(failure) ?? failureKey(failure) });
      }
    );
  };
  const end = (reason: string) => {
    retire();
    setBusy(false);
    setError(null);
    setPhase({ kind: 'ended', reason });
  };
  // Before paint: reopening never shows the previous outcome.
  useLayoutEffect(() => {
    if (!open) return undefined;
    begin();
    return retire;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, runtime]);

  useEffect(() => {
    if (!open || phase.kind !== 'creating') return undefined;
    const timer = setTimeout(() => {
      if (current.current?.live && !current.current.offer) {
        end('e2ee.accountPair.error.unavailable');
      }
    }, CREATING_TIMEOUT_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, phase.kind]);

  // While asking, keep reading: a phone that cancelled must not be allowed afterwards.
  const reading = phase.kind === 'showing' || (phase.kind === 'confirm' && !busy && !refused);
  const lookupId =
    phase.kind === 'showing' || phase.kind === 'confirm' ? phase.offer.lookupId : undefined;
  const subscribe = useMemo(
    () =>
      lookupId && runtime.subscribeAccountPairingApproval
        ? (changed: () => void) => runtime.subscribeAccountPairingApproval!(lookupId, changed)
        : undefined,
    [lookupId, runtime]
  );
  usePoll(
    open && reading,
    POLL_MS,
    async () => {
      const session = current.current;
      if (!session?.offer || session.answered) return;
      const { offer } = session;
      try {
        // The host shows nothing it did not verify under this code and this account.
        const preview = await runtime.inspectAccountPairing!(offer.pairingString);
        if (!session.live || session.answered) return;
        if (session.preview) {
          if (!preview) end('e2ee.addPhone.ended.cancelled');
          return;
        }
        setError(null);
        if (!preview) {
          // Decided on a successful read, so a request that arrived is never closed unseen.
          const since = unexpectedSince.current;
          if (since !== null && Date.now() - since >= UNEXPECTED_MS) onOpenChange(false);
          return;
        }
        session.preview = preview;
        setPhase({ kind: 'confirm', offer, preview });
      } catch (failure) {
        if (!session.live || session.answered) return;
        const reason = endedReason(failure);
        if (reason) end(reason);
        else if (!session.preview) setError(failureKey(failure));
      }
    },
    subscribe
  );

  const deadline =
    !open || busy
      ? undefined
      : phase.kind === 'showing'
        ? phase.offer.expiresAt
        : phase.kind === 'confirm'
          ? phase.preview.expiresAt
          : undefined;
  const secondsLeft = useSecondsLeft(deadline);
  useEffect(() => {
    if (secondsLeft === 0) end('e2ee.addPhone.ended.expired');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [secondsLeft]);

  const answer = async (work: (session: Session) => Promise<void>) => {
    const session = current.current;
    if (!session?.live || busy) return;
    setBusy(true);
    setError(null);
    session.answered = true;
    try {
      await work(session);
    } catch (failure) {
      // The host refuses to decline a request it already signed for.
      session.answered = false;
      if (!session.live) return;
      const reason = endedReason(failure);
      if (reason) end(reason);
      else setError(failureKey(failure));
    } finally {
      if (session.live) setBusy(false);
    }
  };
  const allow = () =>
    answer(async (session) => {
      if (phase.kind !== 'confirm' && phase.kind !== 'done') return;
      const { offer, preview } = phase;
      const chosen = preview.workspaces.filter((item) => !excluded.has(item.workspaceId));
      // A retry is the approval only where nothing was signed before.
      const signed = new Set(
        phase.kind === 'done'
          ? phase.result.workspaces
              .filter((item) => item.outcome !== 'not-admitted')
              .map((item) => item.workspaceId)
          : []
      );
      rememberE2eeDeviceApproval(
        chosen.filter((item) => !signed.has(item.workspaceId)),
        preview.deviceName
      );
      const result = await runtime.approveAccountPairing!({
        pairingString: offer.pairingString,
        requestId: preview.requestId,
        workspaceIds: chosen.map((workspace) => workspace.workspaceId),
      });
      // Nothing signed yet: closing still refuses the phone instead of leaving it waiting.
      session.answered = result.workspaces.some((item) => item.outcome !== 'not-admitted');
      if (result.workspaces.some((item) => item.outcome === 'admitted')) onAdded?.();
      if (session.live) setPhase({ kind: 'done', offer, preview, result });
    });
  const refuse = () =>
    answer(async (session) => {
      if (phase.kind !== 'confirm') return;
      setRefused(true);
      await runtime.declineAccountPairing!({
        pairingString: phase.offer.pairingString,
        requestId: phase.preview.requestId,
      });
      if (session.live) setPhase({ kind: 'declined' });
    });
  const toggle = (workspaceId: string, checked: boolean) =>
    setExcluded((value) => {
      const next = new Set(value);
      if (checked) next.delete(workspaceId);
      else next.add(workspaceId);
      return next;
    });
  return { phase, busy, error, excluded, refused, secondsLeft, begin, allow, refuse, toggle };
}

/**
 * Adds a phone from an approved computer: this screen shows a one-time QR code, the
 * phone scans it inside Lody, and the person allows it here. Scanning only submits a
 * request; nothing is signed before the click. Closing the dialog drops the code.
 */
export function E2eeAddPhoneDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  runtime: AddPhoneRuntime;
  /** At least one workspace admitted the phone. */
  onAdded?: () => void;
  /** Other ways to continue, shown under the code until a phone scanned it. */
  alternatives?: ReactNode;
  /** False once the phone this code was opened for stopped asking: unless its request
   * arrives under the code shortly, the dialog closes. */
  expected?: boolean;
}) {
  return (
    <Dialog.Root open={props.open} onOpenChange={(open) => props.onOpenChange(open)}>
      <AddPhoneContent {...props} />
    </Dialog.Root>
  );
}

function AddPhoneContent(props: Parameters<typeof E2eeAddPhoneDialog>[0]) {
  const { onOpenChange, alternatives } = props;
  const { t } = useTranslation();
  const requestedName = useRequestedDeviceName();
  const { phase, busy, error, excluded, refused, secondsLeft, begin, allow, refuse, toggle } =
    useAddPhone(props);
  const panel = useRef<HTMLDivElement>(null);
  const complete =
    phase.kind === 'done' && phase.result.workspaces.every((item) => item.outcome === 'admitted');
  const title =
    phase.kind === 'confirm'
      ? 'e2ee.addPhone.confirm.title'
      : phase.kind === 'done'
        ? complete
          ? 'e2ee.addPhone.done.title'
          : 'e2ee.addPhone.partial.title'
        : phase.kind === 'declined'
          ? 'e2ee.addPhone.declined.title'
          : phase.kind === 'ended'
            ? 'e2ee.addPhone.ended.title'
            : 'e2ee.addPhone.action';
  const description =
    phase.kind === 'confirm'
      ? 'e2ee.addPhone.confirm.help'
      : phase.kind === 'done'
        ? complete
          ? 'e2ee.addPhone.done.help'
          : 'e2ee.addPhone.partial.help'
        : phase.kind === 'declined'
          ? 'e2ee.addPhone.declined.help'
          : phase.kind === 'ended'
            ? phase.reason
            : 'e2ee.addPhone.show.help';
  const close = () => onOpenChange(false);
  const chosen =
    phase.kind === 'confirm'
      ? phase.preview.workspaces.filter((item) => !excluded.has(item.workspaceId)).length
      : 0;
  return (
    <Dialog.Content
      ref={panel}
      // A request must never be allowed by a key press aimed at something else.
      initialFocus={panel}
      tabIndex={-1}
      width={420}
      closeLabel={t('common.close')}
      data-testid="e2ee-add-phone-dialog"
      data-phase={phase.kind}
      data-e2ee-pairing-surface=""
    >
      <PrivatePairingSurface>
        <Dialog.Header>
          <Dialog.Title>{t(title)}</Dialog.Title>
          <Dialog.Description aria-live="polite">{t(description)}</Dialog.Description>
        </Dialog.Header>
        {(phase.kind === 'creating' || phase.kind === 'showing') && (
          <div {...stylex.props(styles.show)}>
            <div {...stylex.props(styles.qr)}>
              {phase.kind === 'showing' ? (
                <LedgerQrCode
                  payload={qrPayload(phase.offer.pairingString)}
                  size={208}
                  label={t('e2ee.addPhone.qrLabel')}
                />
              ) : (
                <Spinner />
              )}
            </div>
            <p {...stylex.props(styles.note)}>
              {secondsLeft === null
                ? t('e2ee.addPhone.show.next')
                : `${t('e2ee.addPhone.show.next')} ${t('e2ee.auto.expiresIn', {
                    time: clock(secondsLeft),
                  })}`}
            </p>
            {phase.kind === 'showing' && (
              <details {...stylex.props(styles.manual)}>
                <summary {...stylex.props(styles.summary)}>
                  {t('e2ee.addPhone.show.manual')}
                </summary>
                <p {...stylex.props(styles.note)}>{t('e2ee.addPhone.show.manualHelp')}</p>
                <p
                  data-testid="e2ee-add-phone-code"
                  data-text-selectable=""
                  {...stylex.props(styles.code)}
                >
                  {phase.offer.pairingString}
                </p>
                <CopyCodeButton value={phase.offer.pairingString} />
              </details>
            )}
            {alternatives}
          </div>
        )}
        {phase.kind === 'confirm' && (
          <div {...stylex.props(styles.request)}>
            <div {...stylex.props(styles.device)}>
              <Smartphone size={18} aria-hidden="true" {...stylex.props(styles.icon)} />
              <div {...stylex.props(styles.deviceText)}>
                <span data-testid="e2ee-add-phone-device" {...stylex.props(styles.deviceName)}>
                  {requestedName(phase.preview.deviceName)}
                </span>
                <span {...stylex.props(styles.note)}>
                  {phase.preview.approximateLocation
                    ? t('e2ee.addPhone.confirm.deviceAt', {
                        location: phase.preview.approximateLocation,
                      })
                    : t('e2ee.addPhone.confirm.device')}
                </span>
                <span data-testid="e2ee-add-phone-requested" {...stylex.props(styles.note)}>
                  <E2eeRequestedAt at={phase.preview.requestedAt} />
                </span>
              </div>
            </div>
            {phase.preview.workspaces.length > 0 ? (
              <>
                <p {...stylex.props(styles.note)}>{t('e2ee.addPhone.confirm.scope')}</p>
                <ul {...stylex.props(styles.list)}>
                  {phase.preview.workspaces.map((workspace) => (
                    <li key={workspace.workspaceId}>
                      <label {...stylex.props(styles.row)}>
                        <Checkbox
                          checked={!excluded.has(workspace.workspaceId)}
                          disabled={busy}
                          aria-label={workspace.name}
                          data-workspace-id={workspace.workspaceId}
                          onCheckedChange={(checked) =>
                            toggle(workspace.workspaceId, checked === true)
                          }
                        />
                        <span {...stylex.props(styles.name)}>{workspace.name}</span>
                      </label>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p role="status" {...stylex.props(styles.note)}>
                {t('e2ee.addPhone.confirm.none')}
              </p>
            )}
            {phase.preview.workspaces.length > 0 && phase.preview.unavailable.length > 0 && (
              <p {...stylex.props(styles.note)}>
                {t('e2ee.addPhone.confirm.unavailable', {
                  count: phase.preview.unavailable.length,
                })}
              </p>
            )}
          </div>
        )}
        {phase.kind === 'done' && (
          <ul {...stylex.props(styles.list)}>
            {phase.result.workspaces.map((item) => {
              const name =
                phase.preview.workspaces.find((row) => row.workspaceId === item.workspaceId)
                  ?.name ?? item.workspaceId;
              return (
                <li
                  key={item.workspaceId}
                  data-outcome={item.outcome}
                  {...stylex.props(styles.row)}
                >
                  {item.outcome === 'admitted' ? (
                    <>
                      <CircleCheck size={16} aria-hidden="true" {...stylex.props(styles.success)} />
                      <span {...stylex.props(styles.name)}>{name}</span>
                    </>
                  ) : (
                    <span {...stylex.props(styles.name)}>
                      {t(`e2ee.accountPair.outcome.${item.outcome}`, { name })}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {error && (
          <p role="alert" {...stylex.props(styles.note)}>
            {t(error)}
          </p>
        )}
        {phase.kind !== 'showing' && (
          <Dialog.Footer>
            {phase.kind === 'creating' && (
              <Button variant="secondary" data-testid="e2ee-add-phone-cancel" onClick={close}>
                {t('common.cancel')}
              </Button>
            )}
            {phase.kind === 'confirm' && (
              <>
                <Button
                  variant="secondary"
                  data-testid="e2ee-add-phone-refuse"
                  disabled={busy}
                  onClick={() => void refuse()}
                >
                  {t('e2ee.addPhone.refuse')}
                </Button>
                {phase.preview.workspaces.length > 0 && (
                  <Button
                    data-testid="e2ee-add-phone-allow"
                    disabled={busy || refused || chosen === 0}
                    onClick={() => void allow()}
                  >
                    {busy && <Spinner size="small" />}
                    {t('e2ee.addPhone.allow')}
                  </Button>
                )}
              </>
            )}
            {phase.kind === 'done' && !complete && (
              <Button
                variant="secondary"
                data-testid="e2ee-add-phone-retry"
                disabled={busy}
                onClick={() => void allow()}
              >
                {busy && <Spinner size="small" />}
                {t('common.retry')}
              </Button>
            )}
            {(phase.kind === 'ended' || phase.kind === 'declined') && (
              <Button data-testid="e2ee-add-phone-new-code" onClick={begin}>
                {t('e2ee.addPhone.newCode')}
              </Button>
            )}
            {phase.kind === 'done' && (
              <Button data-testid="e2ee-add-phone-finish" onClick={close}>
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
  show: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: space[3] },
  // Scanners need dark modules on a light field in every theme.
  qr: {
    boxSizing: 'border-box',
    display: 'grid',
    placeItems: 'center',
    width: 240,
    height: 240,
    padding: space[4],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: '#ffffff',
    color: '#000000',
  },
  note: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
  },
  manual: { width: '100%', textAlign: 'center' },
  summary: {
    cursor: 'pointer',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.secondaryLabel,
  },
  code: {
    marginBlock: space[3],
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    fontSize: text.bodySize,
    fontWeight: 600,
    letterSpacing: '0.04em',
    overflowWrap: 'anywhere',
    userSelect: 'all',
    color: colors.label,
  },
  request: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    padding: space[4],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.secondaryBackground,
  },
  device: { display: 'flex', alignItems: 'center', gap: space[3] },
  icon: { flexShrink: 0, color: colors.secondaryLabel },
  deviceText: { display: 'flex', flexDirection: 'column', minWidth: 0 },
  deviceName: { fontWeight: 600, color: colors.label, overflowWrap: 'anywhere' },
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
  row: { display: 'flex', alignItems: 'center', gap: space[2] },
  name: { minWidth: 0, overflowWrap: 'anywhere', color: colors.label },
  success: { flexShrink: 0, color: colors.success },
});
