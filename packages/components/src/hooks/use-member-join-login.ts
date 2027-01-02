import { useCallback, useContext, useLayoutEffect, useState } from 'react';
import { atom, useStore } from 'jotai';
import { memberJoinWithdrawalAtom } from '@/atoms/member-join-withdrawal';
import { subscribeLocalAuthStateCleared } from '@/lib/auth';
import { toast } from '@/lib/toast';
import { StableSessionSupervisorContext } from './useStableSession';

export const cancelToastId = (requestId: string) => `e2ee-cancel-join:${requestId}`;

const loginAtom = atom({ generation: 0, watching: false });

/** A withdrawal outlives its page. Keep one watch with the window's withdrawals
 * until logout (including another tab) or a new login, never just a token refresh. */
export function useMemberJoinLogin() {
  const store = useStore();
  const session = useContext(StableSessionSupervisorContext);
  const id = session?.getSnapshot().data?.session?.id;
  const [{ generation, boundId }, bind] = useState(() => ({
    generation: store.get(loginAtom).generation,
    boundId: id,
  }));
  // A new login can arrive without unmounting the workspace. An absent session during
  // refresh, or the still-mounted page at logout, must not re-arm the old actions.
  if (id && id !== boundId) bind({ generation: store.get(loginAtom).generation, boundId: id });
  useLayoutEffect(() => {
    const login = store.get(loginAtom);
    if (login.watching || login.generation !== generation) return;
    store.set(loginAtom, { generation, watching: true });
    const end = () => {
      stopLogout();
      stopSession?.();
      store.set(loginAtom, { generation: generation + 1, watching: false });
      for (const id of store.get(memberJoinWithdrawalAtom).keys()) toast.dismiss(cancelToastId(id));
      store.set(memberJoinWithdrawalAtom, new Map());
    };
    const stopLogout = subscribeLocalAuthStateCleared(end);
    const initial = session?.getSnapshot().data;
    let accountId = initial?.user?.id;
    let sessionId = initial?.session?.id;
    const stopSession = session?.subscribe(() => {
      const { data, confirmedUnauthenticated, loginReplaced } = session.getSnapshot();
      if (
        confirmedUnauthenticated ||
        loginReplaced ||
        (accountId && data?.user?.id && data.user.id !== accountId) ||
        (sessionId && data?.session?.id && data.session.id !== sessionId)
      )
        return end();
      accountId ??= data?.user?.id;
      sessionId ??= data?.session?.id;
    });
  }, [generation, session, store]);
  return useCallback(() => store.get(loginAtom).generation === generation, [generation, store]);
}
