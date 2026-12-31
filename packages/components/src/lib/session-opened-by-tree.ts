import type { SessionMeta } from '@lody/shared';
import {
  normalizeSessionRowId,
  resolveStatusViewParentRowId,
  type StatusViewParentRecord,
} from '@lody/shared/status-view';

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

/** The relation fields a parent lookup reads; `isArchived` rows are passed over. */
export type SidebarParentRecord = StatusViewParentRecord & { isArchived?: boolean };

/**
 * Every known conversation by id, so a parent walk can map a Tab to its owner and
 * pass over an archived ancestor. Pass the full active list (child Tabs included)
 * and, where a surface has them, the archived metas.
 */
export type SidebarParentLookup = (sessionId: string) => SidebarParentRecord | undefined;

export function buildSidebarParentLookup(
  ...lists: ReadonlyArray<readonly SidebarParentRecord[] | null | undefined>
): SidebarParentLookup {
  const byId = new Map<string, SidebarParentRecord>();
  for (const list of lists) {
    for (const record of list ?? []) if (!byId.has(record.id)) byId.set(record.id, record);
  }
  return (sessionId) => byId.get(sessionId);
}

const NO_PARENT_RECORDS: SidebarParentLookup = () => undefined;
const ACTIVE_RECORDS_ARE_ROWS = (record: SidebarParentRecord) => record.isArchived !== true;
/** `isRow` for a list of archived conversations, whose rows are archived themselves. */
export const ALL_PARENT_RECORDS_ARE_ROWS = (_record: SidebarParentRecord) => true;

/**
 * The sidebar ROW id a conversation nests under: the shared
 * `resolveStatusViewParentRowId` rule every surface and the Status view write
 * planner use. `parentConversationId === null` never nests; a set one wins;
 * otherwise `openedBySessionId`, with `openedByRootSessionId` only while that
 * opener is unknown. A Tab maps to its owner and an archived ancestor is passed
 * over for its own parent (`isRow`; an archived list passes
 * {@link ALL_PARENT_RECORDS_ARE_ROWS}). Without a lookup the logical parent id
 * is returned as is.
 */
export function resolveSidebarLogicalParentRowId(
  session: Pick<
    SessionMeta,
    'id' | 'parentConversationId' | 'openedByRootSessionId' | 'openedBySessionId'
  >,
  lookup: SidebarParentLookup = NO_PARENT_RECORDS,
  isRow: (record: SidebarParentRecord) => boolean = ACTIVE_RECORDS_ARE_ROWS
): string | null {
  return resolveStatusViewParentRowId<SidebarParentRecord>(
    {
      id: session.id,
      parentConversationId: session.parentConversationId,
      openedBySessionId: session.openedBySessionId,
      openedByRootSessionId: session.openedByRootSessionId,
    },
    lookup,
    isRow
  );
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

/** Apply the same rule to denormalized rows, including cached and folded lists. */
export function sidebarRowHasUnreadMessages(
  row: SidebarRowRelationFields & { hasUnreadMessages?: boolean }
): boolean {
  return row.hasUnreadMessages === true && !resolveSidebarRowParentId(row);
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
