import type { SessionMeta } from '@lody/shared';
import {
  buildOpenedBySessionTree,
  resolveSidebarLogicalParentRowId,
  type OpenedBySessionTreeNode,
} from './session-opened-by-tree';

export function buildArchivedSessionTree(
  sessions: readonly SessionMeta[]
): OpenedBySessionTreeNode<SessionMeta>[] {
  return buildOpenedBySessionTree(sessions, {
    getId: (session) => session.id,
    getOpenedBySessionId: (session) => resolveSidebarLogicalParentRowId(session),
  });
}
