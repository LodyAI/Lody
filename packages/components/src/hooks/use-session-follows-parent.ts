import { useMemo } from 'react';
import { atom, useAtomValue } from 'jotai';
import { getSessionRoomId, type SessionId, type SessionMeta } from '@lody/shared';
import { sessionMetaAtomFamily } from '@/atoms/doc-meta';
import { resolveSidebarLogicalParentRowId } from '@/lib/session-opened-by-tree';
import { resolveSessionStatusGroup } from '@/lib/sidebar-status-group';

/**
 * Whether a conversation's parent places it in the Status view, for menus
 * outside the list (`StatusViewRow.followsParent` is the list's own answer).
 * Such a conversation takes no Pin, Later or section of its own.
 */
export function useSessionFollowsParent(sessionId: SessionId | null | undefined): boolean {
  const followsAtom = useMemo(
    () =>
      atom((get) => {
        if (!sessionId) return false;
        const read = (id: string) =>
          get(sessionMetaAtomFamily(getSessionRoomId(id as SessionId))) as SessionMeta | undefined;
        const session = read(sessionId);
        if (!session || session.parentSessionId) return false;
        const parentId = resolveSidebarLogicalParentRowId(session, read);
        const parent = parentId ? read(parentId) : undefined;
        return parent !== undefined && resolveSessionStatusGroup(parent) !== 'settled';
      }),
    [sessionId]
  );
  return useAtomValue(followsAtom);
}
