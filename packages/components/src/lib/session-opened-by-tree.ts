import { resolveSessionLogicalParentId, type SessionMeta } from '@lody/shared';
import { normalizeSessionRowId } from '@lody/shared/status-view';

/**
 * The sidebar's "opened by" tree. The implementation lives in `@lody/shared`
 * so the Status view layout and every phone surface nest rows the same way.
 */
export {
  buildOpenedBySessionTree,
  countOpenedByTreeRoots,
  getPinnedSessionTreeIds,
  hasOpenedByTreeNesting,
  normalizeSessionRowId,
  pinnedFirstRootRank,
  placeOpenedSessionsWithOpeners,
  type BuildOpenedBySessionTreeOptions,
  type OpenedBySessionTreeNode,
} from '@lody/shared/status-view';

export type SidebarRowRelationFields = {
  openedBySessionId?: string | null;
  openerRootSessionId?: string | null;
  openedByRowSessionId?: string | null;
};

/**
 * Resolves the sidebar ROW id a Session nests under, composing directly on
 * `@lody/shared`'s `resolveSessionLogicalParentId`:
 * - `parentConversationId === null` → `null` (standalone, never nests).
 * - Non-empty `parentConversationId` → resolved to its root row.
 * - `parentConversationId === undefined` → uses `openedBySessionId` (and
 *   `openedByRootSessionId` only when `openedBySessionId` is present, never
 *   promoting route-only records into parented rows).
 */
export function resolveSidebarLogicalParentRowId(
  session: Pick<
    SessionMeta,
    'parentConversationId' | 'openedByRootSessionId' | 'openedBySessionId'
  >,
  resolveOpenerRowId?: (openerSessionId: string | null | undefined) => string | null
): string | null {
  const logicalParentId = resolveSessionLogicalParentId(session);
  if (!logicalParentId) return null;
  if (session.parentConversationId === undefined) {
    const provenanceRoot = normalizeSessionRowId(session.openedByRootSessionId);
    if (provenanceRoot) return provenanceRoot;
  }
  return resolveOpenerRowId?.(logicalParentId) ?? logicalParentId;
}

/**
 * Resolves the immutable root route id for creation provenance (`openedBySessionId`),
 * independent of any later `parentConversationId` reparenting or detachment.
 */
export function resolveSidebarOpenerProvenanceRootId(
  session: Pick<SessionMeta, 'openedByRootSessionId' | 'openedBySessionId'>,
  resolveOpenerRowId?: (openerSessionId: string | null | undefined) => string | null
): string | null {
  const openerId = normalizeSessionRowId(session.openedBySessionId);
  if (!openerId) return null;
  return (
    normalizeSessionRowId(session.openedByRootSessionId) ??
    resolveOpenerRowId?.(openerId) ??
    openerId
  );
}

/**
 * Canonical reader for a sidebar/mobile row's logical parent row id.
 * Explicit `openedByRowSessionId === null` means detached standalone and MUST
 * NOT fall back to `openedBySessionId`; only `undefined` falls back.
 */
export function resolveSidebarRowParentId(row: SidebarRowRelationFields): string | null {
  return row.openedByRowSessionId !== undefined
    ? normalizeSessionRowId(row.openedByRowSessionId)
    : normalizeSessionRowId(row.openedBySessionId);
}

/**
 * Canonical reader for "Go to Opener Session" navigation. When `openerRootSessionId`
 * is provided (`string | null`, as every production row builder populates), it
 * follows immutable creation provenance and NEVER reads mutable `openedByRowSessionId`.
 * Only callers that omit `openerRootSessionId` (`undefined`) fall back to
 * `openedByRowSessionId` before `openedBySessionId`.
 */
export function resolveSidebarRowOpenerRootId(row: SidebarRowRelationFields): string | null {
  if (row.openerRootSessionId !== undefined) {
    return (
      normalizeSessionRowId(row.openerRootSessionId) ?? normalizeSessionRowId(row.openedBySessionId)
    );
  }
  return (
    normalizeSessionRowId(row.openedByRowSessionId) ?? normalizeSessionRowId(row.openedBySessionId)
  );
}
