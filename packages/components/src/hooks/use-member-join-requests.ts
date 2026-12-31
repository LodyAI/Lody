import { useCallback, useEffect, useRef, useState } from 'react';
import { useAtomValue, useStore } from 'jotai';
import type { E2eeMemberReplies, SeatInvitePreview } from '@lody/cloud-api';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import { memberAdmissionsAtom } from '@/atoms/member-join-standing';
import { mayManageMembers } from '@/lib/may-manage-members';
import { useLatestRef } from './use-latest-ref';
import { useMemberJoinLogin } from './use-member-join-login';
import { useReferralPolicyRefresh } from './use-referral-policy-refresh';

type MemberJoins = Omit<E2eeMemberReplies['pending'], 'seatPreview'> & {
  /** Null while nobody could say what the next seat costs. */
  seatPreview: SeatInvitePreview | null;
};
type Runtime = Partial<
  Pick<E2eeWorkspaceRuntime, 'status' | 'memberJoinRequests' | 'subscribePendingMemberRequests'>
>;

const POLL_MS = 10_000;

/** Who waits to join this workspace, with its open invitations and seat cost. Read on the
 * host's push hint, on return to the window, on a slow poll and after every approval from
 * this window; a failed read keeps what was known, except a price from before an approval. */
export function useMemberJoinRequests({
  runtime,
  workspaceId,
  onlyIfManager = false,
  onRead,
}: {
  runtime: Runtime | undefined;
  workspaceId: string;
  /** For a surface nobody qualified yet: reads only while the verified ledger says that this
   * device may answer. */
  onlyIfManager?: boolean;
  /** Runs after each read that succeeded, except while someone is being let in: that list is
   * about to change. */
  onRead?: (joins: MemberJoins) => void;
}) {
  const admission = useAtomValue(memberAdmissionsAtom).get(workspaceId);
  const sameLogin = useMemberJoinLogin();
  const store = useStore();
  /** How many approvals were answered by now, also before the next render. */
  const answered = useCallback(
    () => store.get(memberAdmissionsAtom).get(workspaceId)?.answered ?? 0,
    [store, workspaceId]
  );
  /** `answered`: how many of them the list accounts for. */
  const [known, setKnown] = useState<{
    joins: MemberJoins;
    answered: number;
    sameLogin: () => boolean;
  } | null>(null);
  const [failed, setFailed] = useState(false);
  const [settled, setSettled] = useState(false);
  const owner = useLatestRef(runtime);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const onReadRef = useLatestRef(admission?.running ? undefined : onRead);
  /** Drops a list that was read before the last approval was answered. */
  const apply = useCallback(
    (joins: MemberJoins, before: number) => {
      if (!sameLogin() || before !== answered()) return;
      setKnown({ joins, answered: before, sameLogin });
      setFailed(false);
      onReadRef.current?.(joins);
    },
    [answered, onReadRef, sameLogin]
  );
  const wakeRef = useRef<(() => void) | null>(null);
  const wake = useCallback(() => wakeRef.current?.(), []);
  useEffect(() => {
    // Another runtime has to qualify before its predecessor's list shows again.
    if (onlyIfManager) setKnown(null);
    if (!runtime?.memberJoinRequests) return undefined;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;
    let queued = false;
    const schedule = () => {
      clearTimeout(timer);
      if (disposed) return;
      // Hidden windows wait: showing one reads again at once.
      timer = setTimeout(
        () => (document.visibilityState === 'hidden' ? schedule() : void read()),
        POLL_MS
      );
    };
    const read = async () => {
      if (disposed || !sameLogin()) return;
      if (inFlight) {
        queued = true;
        return;
      }
      inFlight = true;
      clearTimeout(timer);
      try {
        do {
          queued = false;
          const before = answered();
          try {
            const status = onlyIfManager ? await runtime.status?.(workspaceId) : undefined;
            if (disposed || !sameLogin()) return;
            if (onlyIfManager && !(status && mayManageMembers(status))) {
              setKnown(null);
              continue;
            }
            const value = await runtime.memberJoinRequests!(workspaceId);
            if (disposed) return;
            apply(value, before);
          } catch {
            if (disposed || !sameLogin()) return;
            setFailed(true);
            if (before === answered())
              setKnown((last) =>
                last && last.answered !== before
                  ? { ...last, joins: { ...last.joins, seatPreview: null }, answered: before }
                  : last
              );
          }
        } while (queued && !disposed);
      } finally {
        inFlight = false;
        if (!disposed) setSettled(true);
        schedule();
      }
    };
    wakeRef.current = () => {
      if (!disposed) void read();
    };
    const unsubscribe = runtime.subscribePendingMemberRequests?.(workspaceId, () => {
      if (!disposed) void read();
    });
    const onVisibilityOrFocus = () => {
      if (!disposed && document.visibilityState !== 'hidden') void read();
    };
    window.addEventListener('focus', onVisibilityOrFocus);
    document.addEventListener('visibilitychange', onVisibilityOrFocus);
    void read();
    return () => {
      disposed = true;
      wakeRef.current = null;
      clearTimeout(timer);
      unsubscribe?.();
      window.removeEventListener('focus', onVisibilityOrFocus);
      document.removeEventListener('visibilitychange', onVisibilityOrFocus);
    };
  }, [runtime, workspaceId, onlyIfManager, answered, apply, sameLogin]);
  const outdated = known !== null && known.answered !== (admission?.answered ?? 0);
  useEffect(() => {
    if (outdated) wake();
  }, [outdated, wake]);
  const joins = known?.sameLogin() ? known.joins : null;
  const seat = joins?.seatPreview;
  useReferralPolicyRefresh(
    seat?.status === 'billed' ? (seat.policyNextChangeAt ?? seat.promoEndsAt) : undefined,
    wake
  );
  return {
    joins,
    /** Whom this window lets in first: until that is answered and the list was read again,
     * nobody knows what the next seat costs. */
    lettingIn: admission && (admission.running || outdated) ? admission.name : null,
    /** The last read did not answer. */
    failed,
    /** The first read is still under way, so nothing is known either way. */
    loading: !settled && runtime?.memberJoinRequests !== undefined,
    /** Reads soon, in turn with the poll. */
    wake,
    /** Reads now and answers with the list, for an action that must see its own result. */
    refresh: async () => {
      if (!sameLogin()) throw new Error('e2ee_account_mismatch');
      const before = answered();
      const value = await runtime!.memberJoinRequests!(workspaceId);
      if (live.current && owner.current === runtime) apply(value, before);
      return value;
    },
  };
}
