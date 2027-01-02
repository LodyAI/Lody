import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  E2eeAccountPairingApproval,
  E2eeAccountPairingPreview,
  E2eeWorkspaceRuntime,
} from '@lody/platform';
import { usePoll } from '@/hooks/use-poll';
import { useStableCallback } from '@/hooks/use-stable-callback';
import { rememberE2eeDeviceApproval } from '@/lib/e2ee-device-notes';
import { pairingFailureKey } from '@/lib/e2ee-pairing-failure-key';
import { refusalOf } from '@/lib/e2ee-pairing-refusal';
import { useSecondsLeft } from './e2ee-pairing-shared';
import { RENEW_MS } from './e2ee-scan-to-join';

export function toggleExcludedWorkspace(
  excluded: ReadonlySet<string>,
  workspaceId: string,
  ticked: boolean
): ReadonlySet<string> {
  const next = new Set(excluded);
  if (ticked) next.delete(workspaceId);
  else next.add(workspaceId);
  return next;
}

export function unadmittedWorkspaces<T extends { workspaceId: string }>(
  workspaces: readonly T[],
  result: E2eeAccountPairingApproval
): T[] {
  return workspaces.filter(({ workspaceId }) =>
    result.workspaces.some(
      (item) => item.workspaceId === workspaceId && item.outcome !== 'admitted'
    )
  );
}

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
type Workspaces = E2eeAccountPairingPreview['workspaces'];
type Phase =
  | { kind: 'creating' }
  | { kind: 'showing'; offer: Offer }
  | { kind: 'confirm'; offer: Offer; preview: E2eeAccountPairingPreview }
  /** Allowed, but the keys to some workspaces did not get there. */
  | {
      kind: 'partial';
      offer: Offer;
      preview: E2eeAccountPairingPreview;
      /** The host takes a retry only for the same ones. */
      chosen: Workspaces;
      result: E2eeAccountPairingApproval;
    }
  /** The keys are there: the window closes on this. */
  | { kind: 'sent' }
  | { kind: 'declined' }
  /** The code can no longer be used, or there never was one; only a new one continues. */
  | { kind: 'ended'; reason: string; shown: boolean };

/** One shown code. It lives only here: once retired, nothing can approve under it. */
type Session = {
  live: boolean;
  offer?: Offer;
  /** The code shown before this one. Whoever is still typing it may send it until it expires. */
  previous?: Offer;
  /** The verified request under this code, until it is answered in full. */
  preview?: E2eeAccountPairingPreview;
  /** An approval is in flight, or it or a refusal already answered the request. */
  answered: boolean;
};

const POLL_MS = 3000;
/** Escape an unanswered offer-creation spinner so the user can retry. */
const CREATING_TIMEOUT_MS = 15_000;
/** How long a phone's announcement may be gone before the window gives up on that phone. The
 * wait is not for its request: every client sends that under this code before it withdraws
 * the announcement, and the native apps make none, so the next read finds it. It is for a
 * phone that only renews its announcement: that withdraws the old one first, and the new one
 * takes a slow connection a few seconds. */
const UNEXPECTED_MS = 5_000;

/** Refusals after which this code is dead, worded for the device that shows it. */
function endedReason(error: unknown): string | null {
  const code = refusalOf(error);
  if (code === 'pairing-expired' || code === 'pairing-used') return 'e2ee.addPhone.ended.expired';
  if (code === 'pairing-tampered') return 'e2ee.addPhone.ended.tampered';
  if (code === 'pairing-unavailable') return 'e2ee.accountPair.error.pairing-unavailable';
  return null;
}

/**
 * Lets a phone in from a device that is already in: this one shows a one-time code, the
 * phone scans it inside Lody, and the person allows it here. Scanning only submits a
 * request; nothing is signed before Allow. Closing drops a code nobody answered. A phone
 * that did answer keeps waiting, so that the question can be opened again.
 */
export function useAddPhone({
  runtime,
  open,
  onClose,
  onAsked,
  onAllowed,
  onUnfinished,
  resume,
  expected,
}: {
  runtime: AddPhoneRuntime;
  /** The code, or what it led to, is on screen. */
  open: boolean;
  /** Opened for the question of the phone that used the last code. Otherwise another phone
   * needs a new one, and a phone that still asks is refused. */
  resume?: boolean;
  /** The phone it was opened for stopped asking. */
  onClose: () => void;
  /** A phone answered the code, so its question is what the window shows now. */
  onAsked: () => void;
  /** Every chosen workspace let the phone in. `live` is false once another phone's code took
   * the place of its question. */
  onAllowed: (deviceName: string, workspaces: Workspaces, live: boolean) => void;
  /** Allow did not get through, or not everywhere, and the window does not show it. */
  onUnfinished: (deviceName: string, live: boolean) => void;
  /** False once the phone this code was opened for stopped asking: unless its request
   * arrives under the code shortly, the window closes. */
  expected: boolean;
}) {
  const unexpectedSince = useRef<number | null>(null);
  useEffect(() => {
    unexpectedSince.current = open && !expected ? Date.now() : null;
  }, [open, expected]);
  const isOpen = useStableCallback(() => open);
  const [phase, setPhase] = useState<Phase>({ kind: 'creating' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  /** Refuse was chosen but may not have reached the phone: only refusing again remains. */
  const [refused, setRefused] = useState(false);
  const current = useRef<Session | null>(null);
  /** The account's host as of now: an answer from an earlier one is nobody's news here. */
  const host = useRef<AddPhoneRuntime | null>(null);

  /** Refuses a phone that answered a code this device stopped showing, so it stops waiting. */
  const turnAway = ({ pairingString }: Offer, preview?: E2eeAccountPairingPreview) =>
    void (async () => {
      const found = preview ?? (await runtime.inspectAccountPairing!(pairingString));
      if (found)
        await runtime.declineAccountPairing!({ pairingString, requestId: found.requestId });
    })().catch(() => {
      // Best effort: without this code the request can only expire.
    });
  const retire = () => {
    const session = current.current;
    current.current = null;
    if (!session) return;
    session.live = false;
    if (session.offer && !session.answered) turnAway(session.offer, session.preview);
    if (session.previous) turnAway(session.previous);
  };
  const begin = useStableCallback(() => {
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
        setPhase(
          offer.expiresAt > Date.now()
            ? { kind: 'showing', offer }
            : { kind: 'ended', reason: 'e2ee.addPhone.ended.expired', shown: false }
        );
      },
      (failure: unknown) => {
        if (session.live)
          setPhase({
            kind: 'ended',
            reason: endedReason(failure) ?? pairingFailureKey(failure),
            shown: false,
          });
      }
    );
  });
  const end = useStableCallback((reason: string) => {
    const shown = Boolean(current.current?.offer);
    retire();
    setBusy(false);
    setError(null);
    setPhase({ kind: 'ended', reason, shown });
  });
  const start = useStableCallback(() => {
    if (!resume || (!current.current?.preview && phase.kind !== 'ended')) begin();
  });
  // Another account's host, or the app going away, ends the code and refuses its phone. The
  // cleanup keeps the old `retire`: only the host that made the code can refuse under it.
  useLayoutEffect(() => {
    host.current = runtime;
    return () => {
      host.current = null;
      retire();
      setPhase({ kind: 'creating' });
    };
  }, [runtime]);
  // Before paint: reopening never shows the previous outcome, unless reviewing an ended session.
  useLayoutEffect(() => {
    if (!open) return undefined;
    start();
    return () => {
      if (!current.current?.preview) retire();
    };
  }, [open, runtime, start]);

  useEffect(() => {
    if (!open || phase.kind !== 'creating') return undefined;
    const timer = setTimeout(() => {
      if (current.current?.live && !current.current.offer) {
        end('e2ee.accountPair.error.unavailable');
      }
    }, CREATING_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [open, phase.kind, end]);

  // While asking, keep reading: a phone that cancelled must not be allowed afterwards.
  const reading =
    (open && phase.kind === 'showing') || (phase.kind === 'confirm' && !busy && !refused);
  const lookupId =
    phase.kind === 'showing' || phase.kind === 'confirm' ? phase.offer.lookupId : undefined;
  // No hint says that nothing arrived, and with hints the reads are further apart.
  const hinted = expected || phase.kind === 'confirm';
  const subscribe = useMemo(
    () =>
      hinted && lookupId && runtime.subscribeAccountPairingApproval
        ? (changed: () => void) => runtime.subscribeAccountPairingApproval!(lookupId, changed)
        : undefined,
    [hinted, lookupId, runtime]
  );
  usePoll(
    reading,
    POLL_MS,
    async () => {
      const session = current.current;
      if (!session?.offer || session.answered) return;
      const { offer } = session;
      const began = Date.now();
      try {
        // The host shows nothing it did not verify under this code and this account.
        let preview = await runtime.inspectAccountPairing!(offer.pairingString);
        if (!session.live || session.answered) return;
        const { previous } = session;
        if (!preview && previous) {
          preview = await runtime.inspectAccountPairing!(previous.pairingString).catch(() => null);
          if (!session.live || session.answered) return;
          if (preview) {
            session.offer = previous;
            turnAway(offer);
          }
          if (preview || previous.expiresAt <= began) session.previous = undefined;
        }
        if (session.preview) {
          if (!preview) end('e2ee.addPhone.ended.cancelled');
          return;
        }
        setError(null);
        if (!preview) {
          // Decided on a successful read that began after the wait, so a request that arrived
          // is never closed unseen.
          const since = unexpectedSince.current;
          if (since !== null && began - since >= UNEXPECTED_MS) return onClose();
          if (offer.expiresAt - Date.now() > RENEW_MS) return;
          const next = await runtime.accountPairingCode!();
          if (!session.live || session.offer !== offer) return;
          session.offer = next;
          session.previous = offer;
          setPhase({ kind: 'showing', offer: next });
          return;
        }
        session.preview = preview;
        setPhase({ kind: 'confirm', offer: session.offer, preview });
        onAsked();
      } catch (failure) {
        if (!session.live || session.answered) return;
        const reason = endedReason(failure);
        if (reason) end(reason);
        else if (!session.preview)
          setError(
            // The next poll tries again by itself, so there is nothing to press.
            pairingFailureKey(failure, 'e2ee.auto.connectionRetry')
          );
      }
    },
    subscribe
  );

  const deadline = busy
    ? undefined
    : phase.kind === 'showing' && open
      ? phase.offer.expiresAt
      : phase.kind === 'confirm' || phase.kind === 'partial'
        ? phase.preview.expiresAt
        : undefined;
  const secondsLeft = useSecondsLeft(deadline);
  const expire = useStableCallback(() => {
    // A code nobody used, after sleep or an outage. A request has to be made again.
    if (phase.kind === 'showing') begin();
    else end('e2ee.addPhone.ended.expired');
  });
  useEffect(() => {
    if (secondsLeft === 0) expire();
  }, [secondsLeft, expire]);

  const answer = async (
    work: (session: Session) => Promise<void>,
    /** It failed, and the window does not show it. */
    onLost?: (live: boolean) => void
  ) => {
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
      const { live } = session; // Ending it retires it.
      if (live) {
        const reason = endedReason(failure);
        if (reason) end(reason);
        else setError(pairingFailureKey(failure));
      }
      if (host.current === runtime && !(live && isOpen())) onLost?.(live);
    } finally {
      if (session.live) setBusy(false);
      // The window moved on to another phone, so nobody can try again here.
      else if (session.offer && !session.answered) turnAway(session.offer, session.preview);
    }
  };
  const allow = async (chosen: Workspaces) => {
    if (phase.kind !== 'confirm' && phase.kind !== 'partial') return;
    const { offer, preview } = phase;
    const lost = (live: boolean) => onUnfinished(preview.deviceName, live);
    await answer(async (session) => {
      // A retry is the approval only where nothing was signed before.
      const signed = new Set(
        phase.kind === 'partial'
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
      // Nothing signed yet: leaving still refuses the phone instead of leaving it waiting.
      session.answered = result.workspaces.some((item) => item.outcome !== 'not-admitted');
      if (host.current !== runtime) return;
      const { live } = session;
      if (result.workspaces.some((item) => item.outcome !== 'admitted')) {
        if (live) setPhase({ kind: 'partial', offer, preview, chosen, result });
        if (!(live && isOpen())) lost(live);
        return;
      }
      if (live) {
        current.current = null;
        setPhase({ kind: 'sent' });
      }
      onAllowed(preview.deviceName, chosen, live);
    }, lost);
  };
  const refuse = () =>
    answer(async (session) => {
      if (phase.kind !== 'confirm') return;
      setRefused(true);
      try {
        await runtime.declineAccountPairing!({
          pairingString: phase.offer.pairingString,
          requestId: phase.preview.requestId,
        });
      } catch (failure) {
        if (refusalOf(failure) !== 'pairing-used') throw failure;
        // An Allow whose answer was lost, or another device, already signed for it.
        if (session.live) end('e2ee.letIn.alreadyAllowed');
        return;
      }
      if (!session.live) return;
      current.current = null;
      setPhase({ kind: 'declined' });
    });
  const toggle = (workspaceId: string, ticked: boolean) =>
    setExcluded((value) => toggleExcludedWorkspace(value, workspaceId, ticked));
  return {
    phase,
    /** An answer is on its way, so the window already shows what follows it. */
    answering: !busy ? null : refused ? ('refuse' as const) : ('allow' as const),
    error,
    excluded,
    refused,
    /** The person wants another code, whether or not a phone still asks. */
    begin: () => {
      unexpectedSince.current = null;
      begin();
    },
    allow,
    refuse,
    toggle,
    /** Closed without an answer that got through: the phone, and what it still waits for. */
    kept:
      open || busy
        ? null
        : phase.kind === 'confirm'
          ? { ...phase.preview, refusable: true }
          : phase.kind === 'partial'
            ? {
                ...phase.preview,
                workspaces: unadmittedWorkspaces(phase.preview.workspaces, phase.result),
                refusable: false,
              }
            : null,
  };
}
