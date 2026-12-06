import type { SessionMeta } from '@lody/shared';
import { resolveSidebarLogicalParentRowId } from '@/components/sessions/session-list-rows';
import { buildOpenedBySessionTree, type OpenedBySessionTreeNode } from './session-opened-by-tree';

export function buildArchivedSessionTree(
  sessions: readonly SessionMeta[]
): OpenedBySessionTreeNode<SessionMeta>[] {
  return buildOpenedBySessionTree(sessions, {
    getId: (session) => session.id,
    getOpenedBySessionId: (session) => resolveSidebarLogicalParentRowId(session),
  });
}
