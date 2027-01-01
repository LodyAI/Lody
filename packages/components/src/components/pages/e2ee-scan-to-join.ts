import { useEffect, useMemo, useRef, useState } from 'react';
import { PAIRING_REQUEST_MAX_LIFETIME_MS } from '@lody/e2ee-core/protocol';
import type { E2eeAccountPairingRequestState, E2eeWorkspaceRuntime } from '@lody/platform';
import { usePoll } from '@/hooks/use-poll';
import { requestFailureCode } from '@/lib/e2ee-actionable-failure';
import { localCodeError } from '@/lib/e2ee-local-code-error';
import { pairingFailureKey } from '@/lib/e2ee-pairing-failure-key';
import { refusalOf } from '@/lib/e2ee-pairing-refusal';
import { pairingLookupId } from '@/lib/pairing-lookup-id';

type ScanToJoinRuntime = Pick<
  E2eeWorkspaceRuntime,
  | 'requestAccountPairing'
  | 'accountPairingRequest'
  | 'subscribeAccountPairingRequest'
  | 'cancelAccountPairing'
  | 'cancelAutomaticPairing'
>;

type Phase =
  | { kind: 'scan' }
  | { kind: 'submitting' }
  /** The other device has the request, or approved it and this one is installing access. */
  | { kind: 'waiting'; state: E2eeAccountPairingRequestState }
  | { kind: 'joined'; state: E2eeAccountPairingRequestState }
  | { kind: 'declined' }
  /** It arrived, and its time ran out. */
  | { kind: 'expired'; state: E2eeAccountPairingRequestState }
  | { kind: 'upgrade' }
  | { kind: 'interrupted' }
  /** The request may not have left this device; `code` sends the same original again. */
  | { kind: 'failed'; code?: string };

const POLL_MS = 3000;
/** Reads after the opened workspace joined before its siblings stop holding it back. */
const SIBLING_READS = 3;
/** Leaving never waits longer than this for the withdrawal. */
const RELEASE_MS = 5000;
/** A code on screen is replaced this long before it stops working. */
export const RENEW_MS = 60_000;
/** It expired, was already used, or belongs to another device that is new, too, which the
 * service does not tell apart: only another code goes on. */
export const DEAD_CODE = 'e2ee.openHere.code.deadScan';

export const isInstalling = (state: E2eeAccountPairingRequestState) =>
  state.workspaces.some((item) => item.approval === 'approved' && item.state === 'pending');
const joinedIds = (state: E2eeAccountPairingRequestState) =>
  state.workspaces.filter((item) => item.state === 'joined').map((item) => item.workspaceId);
const unanswered = (state: E2eeAccountPairingRequestState | null) =>
  state?.status === 'waiting' && joinedIds(state).length === 0 && !isInstalling(state);
/** A code this device shows itself, which has to make room for another one. */
const outlived = (state: E2eeAccountPairingRequestState) =>
  state.direction === 'requester-shows' &&
  (state.status === 'declined' ||
    state.status === 'expired' ||
    (unanswered(state) && state.expiresAt - Date.now() <= RENEW_MS));

/** Refusals worded for whoever holds the code; null keeps the same code retryable. */
function refusal(error: unknown): string | null {
  const raw = requestFailureCode(error);
  const code = refusalOf(error);
  if (code === 'pairing-expired' || code === 'pairing-used') return DEAD_CODE;
  if (raw === 'invalid-input' || raw === 'e2ee_invalid-input') return 'e2ee.scanJoin.nothing.help';
  return code && `e2ee.accountPair.error.${code}`;
}

/**
 * A request of this device that nobody announces: under the code another device shows, or,
 * once a refusal means that nobody may be asked again by itself, under a new one of its own.
 * The device gains nothing until the person allows it on the other device.
 */
export function useScanToJoin({
  runtime,
  workspaceId,
  onJoined,
}: {
  runtime: ScanToJoinRuntime;
  /** The workspace the page waits for: once it joined, the page takes over. */
  workspaceId: string;
  onJoined: () => void;
}) {
  /** From the first screen until the withdrawal is done: the page's own announced request
   * pauses, because this one replaces it. */
  const [holding, setHolding] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: 'scan' });
  const [error, setError] = useState<string | null>(null);
  /** The current opening; a late reply to an earlier one changes nothing on screen. */
  const opening = useRef<{ live: boolean; submitted: boolean; expiresAt?: number } | null>(null);
  const latest = useRef<E2eeAccountPairingRequestState | null>(null);
  const siblingReads = useRef(0);
  const released = useRef<string | null>(null);
  /** Only a scanned or typed code identifies its request even if the send failed. */
  const unsent = useRef<string | null>(null);
  /** Withdraws the announcement of the device's own code, once this request replaced it. */
  const announced = useRef<(() => Promise<unknown>) | null>(null);
  const withdrawal = useRef<Promise<unknown>>(Promise.resolve());
  /** The submission or withdrawal still on its way. A submission withdraws itself if the
   * person left. */
  const inFlight = useRef<Promise<void>>(Promise.resolve());

  const withdrawAnnouncement = () => {
    const withdraw = announced.current;
    announced.current = null;
    if (withdraw) withdrawal.current = withdraw();
  };
  const cancel = async (expectedLookupId: string | undefined) => {
    if (!expectedLookupId) return;
    try {
      await runtime.cancelAccountPairing?.({ expectedLookupId });
    } catch {
      // Best effort: the request ends at its own deadline.
    }
  };
  const dropUnsent = () => {
    const left = unsent.current;
    unsent.current = null;
    if (left) inFlight.current = cancel(left);
  };
  const scanAgain = () => {
    latest.current = null;
    setError(null);
    setPhase({ kind: 'scan' });
  };
  const interrupt = (reason: string) => {
    latest.current = null;
    setError(reason);
    setPhase({ kind: 'interrupted' });
  };
  const accept = (state: E2eeAccountPairingRequestState) => {
    latest.current = state;
    setError(null);
    const joined = joinedIds(state);
    if (joined.length > 0) {
      setPhase({ kind: 'joined', state });
      const settled = state.status !== 'waiting' || !isInstalling(state);
      // Unticked workspaces would keep the request open until it expires.
      if (
        settled &&
        state.status === 'waiting' &&
        state.lookupId &&
        released.current !== state.lookupId
      ) {
        released.current = state.lookupId;
        void cancel(state.lookupId);
      }
      if (joined.includes(workspaceId)) {
        siblingReads.current += 1;
        if (settled || siblingReads.current >= SIBLING_READS) onJoined();
      }
    } else if (state.status === 'declined') setPhase({ kind: 'declined' });
    else if (state.status === 'expired') setPhase({ kind: 'expired', state });
    else if (state.status === 'upgrade-required') setPhase({ kind: 'upgrade' });
    else setPhase({ kind: 'waiting', state });
  };

  const open = () => {
    const current = { live: true, submitted: false };
    opening.current = current;
    siblingReads.current = 0;
    released.current = null;
    setHolding(true);
    scanAgain();
    return current;
  };
  const begin = () => {
    const current = open();
    // A scan whose page went away while it waited for an answer continues here. One that the
    // person just left does not, so its withdrawal comes first.
    void inFlight.current
      .then(() => runtime.accountPairingRequest!())
      .then(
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
  };
  // The cleanup withdraws at the runtime and workspace it was set up for, so only their change
  // runs it.
  useEffect(
    () => () => {
      // Also when the page goes away: nothing on the other device waits for this one.
      if (opening.current) opening.current.live = false;
      opening.current = null;
      dropUnsent();
      withdrawAnnouncement();
      // A code nobody announced means nothing once it is off the screen.
      const state = latest.current;
      if (state?.direction === 'requester-shows' && unanswered(state)) void cancel(state.lookupId);
      setHolding(false);
      scanAgain();
    },
    [runtime, workspaceId]
  );

  const send = async (code: string) => {
    const current = opening.current;
    if (!current) return;
    const local = localCodeError(code);
    if (local) return setError(local);
    const lookupId = pairingLookupId(code);
    current.submitted = true;
    const left = unsent.current;
    unsent.current = null;
    setError(null);
    setPhase({ kind: 'submitting' });
    // The other device keeps its code open while this one is announced, so the announcement
    // goes only once the request arrived or the person gave up, not while it can be retried.
    announced.current = () => Promise.allSettled([runtime.cancelAutomaticPairing?.(workspaceId)]);
    try {
      // Another code replaces the one that failed, whose request may have arrived after all.
      if (left && left !== lookupId) await cancel(left);
      if (!current.live) return;
      const state = await runtime.requestAccountPairing!({ pairingString: code.trim() });
      if (current.live) {
        withdrawAnnouncement();
        accept(state);
      } else if (lookupId && unanswered(state)) await cancel(lookupId);
    } catch (failure) {
      const refused = refusal(failure);
      if (current.live && !refused) unsent.current = lookupId;
      else if (lookupId) await cancel(lookupId);
      if (!current.live) return;
      setPhase(refused ? { kind: 'scan' } : { kind: 'failed', code: code.trim() });
      setError(refused ?? pairingFailureKey(failure));
    }
  };
  const submit = (code: string) => (inFlight.current = send(code));

  /** After a refusal this computer shows its own code, without announcing it again. */
  const requestCode = async () => {
    const current = opening.current;
    if (!current) return;
    const state = latest.current;
    latest.current = null;
    setPhase({ kind: 'submitting' });
    try {
      if (!current.submitted) {
        current.submitted = true;
        withdrawal.current = Promise.allSettled([runtime.cancelAutomaticPairing?.(workspaceId)]);
        await withdrawal.current;
      }
      if (state && unanswered(state)) await cancel(state.lookupId);
      if (!current.live) return;
      // Without a string the host returns any open request. Check first, then pin the
      // original deadline across lost replies so a concurrent start is refused instead.
      if (current.expiresAt === undefined) {
        const retained = await runtime.accountPairingRequest!();
        if (!current.live) return;
        if (retained?.status === 'waiting')
          return interrupt('e2ee.accountPair.error.pairing-elsewhere');
        current.expiresAt = Date.now() + PAIRING_REQUEST_MAX_LIFETIME_MS;
      }
      const expiresAt = current.expiresAt;
      const next = await runtime.requestAccountPairing!({ expiresAt, preserveExisting: true });
      current.expiresAt = undefined;
      if (
        next.direction !== 'requester-shows' ||
        next.expiresAt !== expiresAt ||
        !next.lookupId ||
        (next.status === 'waiting' && !next.pairingString)
      ) {
        if (current.live) interrupt('e2ee.accountPair.error.pairing-update-required');
        return;
      }
      if (current.live) accept(next);
      else if (unanswered(next)) await cancel(next.lookupId);
    } catch (failure) {
      if (!current.live) return;
      if (refusalOf(failure)) {
        current.expiresAt = undefined;
        return interrupt(pairingFailureKey(failure));
      }
      setPhase({ kind: 'failed' });
      setError(pairingFailureKey(failure));
    }
  };
  const renew = () => (inFlight.current = requestCode());
  const showCode = () => {
    open();
    return renew();
  };

  const polling =
    phase.kind === 'waiting' ||
    (phase.kind === 'joined' && phase.state.status === 'waiting' && isInstalling(phase.state));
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
      // Leaving already forgot the request the last render still waits for.
      if (!asked) return;
      const relevant = () => current?.live && latest.current === asked;
      try {
        const state = await runtime.accountPairingRequest!();
        if (!relevant()) return;
        if (
          !asked.lookupId ||
          state?.lookupId !== asked.lookupId ||
          state.direction !== asked.direction
        ) {
          return interrupt(
            state
              ? 'e2ee.accountPair.error.pairing-elsewhere'
              : 'e2ee.accountPair.error.pairing-expired'
          );
        }
        if (!outlived(state)) accept(state);
        // Out of sight nobody reads the code, and every new one is a request to the service.
        else if (document.visibilityState !== 'hidden') renew();
      } catch (failure) {
        if (relevant()) setError(pairingFailureKey(failure));
      }
    },
    subscribe,
    true
  );
  // This device's own request is sent until it arrives. Not at once: a send that fails
  // immediately would otherwise repeat without a pause.
  usePoll(phase.kind === 'failed' && phase.code === undefined, POLL_MS, renew);

  /** Back to the code: the other device stops asking about this one. */
  const withdraw = () => {
    const state = latest.current;
    if (state && unanswered(state)) inFlight.current = cancel(state.lookupId);
    scanAgain();
  };
  /** Leaving before an answer withdraws the request; an approved one is kept. Settles once
   * that is done, so that this device's next announcement never races it. */
  const leave = async () => {
    const current = opening.current;
    if (!current) return;
    current.live = false;
    opening.current = null;
    dropUnsent();
    withdrawAnnouncement();
    const state = latest.current;
    if (state && unanswered(state)) inFlight.current = cancel(state.lookupId);
    scanAgain();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all([inFlight.current, withdrawal.current]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, RELEASE_MS);
      }),
    ]);
    clearTimeout(timer);
    // The person may be back at the camera already.
    if (!opening.current) setHolding(false);
  };
  return {
    holding,
    phase,
    error,
    clearError: () => setError(null),
    begin,
    submit,
    showCode,
    renew,
    withdraw,
    leave,
  };
}
