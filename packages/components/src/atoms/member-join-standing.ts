import { atom } from 'jotai';
import type { MemberJoinRequest } from '@/lib/e2ee-member-join-trust';

/** `asked` once the question has opened by itself, `later` once its card was put off,
 * `failed` while a toast says that the answer did not go through, `answered` once this
 * window has nothing more to ask. */
export type MemberJoinStanding = 'asked' | 'later' | 'allowing' | 'failed' | 'answered';

/** Where each join request stands in this window, by request ID. The window and Settings read
 * the requests on their own, and an answer outlives both, so each must see it before the
 * server confirms it. */
export const memberJoinStandingAtom = atom<
  ReadonlyMap<string, { state: MemberJoinStanding; request: MemberJoinRequest }>
>(new Map());

/** Who waits to join the open workspace, as `E2eeJoinRequests` last read it: the one reader
 * behind Home, the gear and the settings list. `items` is missing until its first answer. */
export const joinRequestsAtom = atom<{
  accountId: string;
  workspaceId: string;
  items?: readonly MemberJoinRequest[];
} | null>(null);

/** Whether anyone still waits to join the open workspace, put off or not. */
export const someoneWaitsToJoinAtom = atom((get) => {
  const standing = get(memberJoinStandingAtom);
  return Boolean(
    get(joinRequestsAtom)?.items?.some(
      ({ requestId }) => standing.get(requestId)?.state !== 'answered'
    )
  );
});

/** Whom the question on screen is about. The `window` asks on any page, also behind Settings,
 * so only the surface it was asked on shows it. */
export const askedMemberJoinAtom = atom<{
  request: MemberJoinRequest;
  on: 'window' | 'members';
} | null>(null);

/** By workspace ID, whom this window is letting in, or let in last, and how many approvals
 * were answered. Each may take the last prepaid seat, so a price that was read before the
 * answer says nothing about the next person. */
export const memberAdmissionsAtom = atom<
  ReadonlyMap<string, { name: string; running: boolean; answered: number }>
>(new Map());
