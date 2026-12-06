import type { SessionId } from './ids';
import type { SessionMeta } from './schema';

export type SessionLogicalParentRecord = Pick<
  SessionMeta,
  'parentConversationId' | 'openedBySessionId'
>;

export type SessionTreeParentRecord = Pick<
  SessionMeta,
  'parentSessionId' | 'parentConversationId' | 'openedBySessionId'
>;

export type SetParentConversationCandidate = Pick<
  SessionMeta,
  'id' | 'parentSessionId' | 'parentConversationId' | 'openedBySessionId' | 'isArchived'
>;

export type SessionOperationKind =
  | 'archive'
  | 'archive-tree'
  | 'restore'
  | 'delete'
  | 'collaboration';

export type SetParentConversationErrorCode =
  | 'session_not_found'
  | 'session_archived'
  | 'child_tab_unsupported'
  | 'parent_not_found'
  | 'parent_archived'
  | 'self_parent'
  | 'cycle';

export type SetParentConversationValidationError = {
  code: SetParentConversationErrorCode;
  message: string;
};

export type SetParentConversationValidation =
  | { ok: true; resolvedParentId: SessionId | null }
  | { ok: false; error: SetParentConversationValidationError };

const normalizeSessionId = (value: string | null | undefined): SessionId | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? (trimmed as SessionId) : undefined;
};

/**
 * Resolves the effective logical parent conversation for organization, sidebar
 * nesting, and tree actions (Archive / Settle / Snooze / Collaboration Stop).
 *
 * - `parentConversationId === null` explicitly detaches the conversation as standalone.
 * - A non-empty `parentConversationId` string overrides `openedBySessionId`.
 * - `parentConversationId === undefined` falls back to immutable `openedBySessionId`
 *   so existing sessions preserve their historical tree placement.
 */
export function resolveSessionLogicalParentId(
  session: SessionLogicalParentRecord | null | undefined
): SessionId | undefined {
  if (!session) return undefined;
  if (session.parentConversationId === null) return undefined;
  const explicit = normalizeSessionId(session.parentConversationId);
  if (explicit) return explicit;
  return normalizeSessionId(session.openedBySessionId);
}

/**
 * Resolves the authoritative tree parent for hierarchy traversal: physical Tab
 * containment (`parentSessionId`) always takes precedence over logical parent
 * (`parentConversationId` / `openedBySessionId`) per `specs/session-relations.md`.
 */
export function resolveSessionTreeParentId(
  session: SessionTreeParentRecord | null | undefined
): SessionId | undefined {
  if (!session) return undefined;
  return normalizeSessionId(session.parentSessionId) ?? resolveSessionLogicalParentId(session);
}

function resolveRootConversationMeta<T extends Pick<SessionMeta, 'id' | 'parentSessionId'>>(
  sessionId: SessionId,
  sessionsById: ReadonlyMap<SessionId, T>
): T | undefined {
  let currentId: SessionId | undefined = sessionId;
  const seen = new Set<SessionId>();
  while (currentId && !seen.has(currentId)) {
    seen.add(currentId);
    const meta = sessionsById.get(currentId);
    if (!meta) return undefined;
    const containmentParent = normalizeSessionId(meta.parentSessionId);
    if (!containmentParent) return meta;
    currentId = containmentParent;
  }
  return undefined;
}

/**
 * Resolves a session or contained child Tab to its owning root conversation id
 * within `sessionsById`, returning `undefined` if missing or cyclic.
 */
export function resolveSessionRootConversationId<
  T extends Pick<SessionMeta, 'id' | 'parentSessionId'>,
>(sessionId: SessionId, sessionsById: ReadonlyMap<SessionId, T>): SessionId | undefined {
  return resolveRootConversationMeta(sessionId, sessionsById)?.id;
}

function collectDescendants<T extends Pick<SessionMeta, 'id'>>(
  sessionId: SessionId,
  sessions: readonly T[],
  ownerOf: (session: T) => SessionId | undefined
): T[] {
  const children = new Map<SessionId, T[]>();
  for (const session of sessions) {
    const owner = ownerOf(session);
    if (!owner) continue;
    const siblings = children.get(owner);
    if (siblings) siblings.push(session);
    else children.set(owner, [session]);
  }
  const visited = new Set<SessionId>([sessionId]);
  const targets: T[] = [];
  for (const parentId of visited) {
    for (const child of children.get(parentId) ?? []) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      targets.push(child);
    }
  }
  return targets;
}

/** Archive contained Tabs only; logical parent relations are not lifecycle ownership. */
export function collectSessionArchiveTargets<T extends Pick<SessionMeta, 'id' | 'parentSessionId'>>(
  sessionId: SessionId,
  sessions: readonly T[]
): T[] {
  return collectDescendants(sessionId, sessions, (session) =>
    normalizeSessionId(session.parentSessionId)
  );
}

/**
 * Contained Tabs plus every sub-conversation attached to this tree (following
 * containment first, then mutable `parentConversationId` falling back to
 * `openedBySessionId`), recursively. Archive follows these only when the user
 * explicitly chose to include them.
 */
export function collectSessionTreeTargets<
  T extends Pick<SessionMeta, 'id'> & SessionTreeParentRecord,
>(sessionId: SessionId, sessions: readonly T[]): T[] {
  return collectDescendants(sessionId, sessions, resolveSessionTreeParentId);
}

/**
 * Walks upward along containment and logical-parent edges to the highest active
 * (non-archived) ancestor for a tree-wide Collaboration Stop operation.
 */
export function resolveSessionCollaborationRootId<
  T extends Pick<SessionMeta, 'id' | 'isArchived'> & SessionTreeParentRecord,
>(
  sessionId: SessionId,
  sessionsById: ReadonlyMap<SessionId, T>,
  resolveArchived?: (session: T) => boolean
): SessionId {
  let current = sessionsById.get(sessionId);
  if (!current) return sessionId;
  const visited = new Set<SessionId>();
  while (!visited.has(current.id)) {
    visited.add(current.id);
    const parentId = resolveSessionTreeParentId(current);
    const parent = parentId ? sessionsById.get(parentId) : undefined;
    if (!parent) break;
    const archived = resolveArchived ? resolveArchived(parent) : parent.isArchived === true;
    if (archived || visited.has(parent.id)) break;
    current = parent;
  }
  return current.id;
}

/**
 * Shared target-selection kernel for both Flock and `listDoc` operation-target
 * snapshots (`archive`, `archive-tree`, `restore`, `delete`, `collaboration`).
 */
export function selectSessionOperationTargetIds<
  T extends Pick<SessionMeta, 'id' | 'isArchived'> & SessionTreeParentRecord,
>(args: {
  sessionId: SessionId;
  operation: SessionOperationKind;
  sessions: readonly T[];
  resolveArchived?: (session: T) => boolean;
}): { rootId: SessionId; descendantIds: SessionId[] } {
  const { sessionId, operation, sessions, resolveArchived } = args;
  const rootId =
    operation === 'collaboration'
      ? resolveSessionCollaborationRootId(
          sessionId,
          new Map(sessions.map((session) => [session.id, session])),
          resolveArchived
        )
      : sessionId;
  const descendants =
    operation === 'collaboration' || operation === 'archive-tree'
      ? collectSessionTreeTargets(rootId, sessions)
      : operation === 'archive'
        ? collectSessionArchiveTargets(rootId, sessions)
        : sessions.filter(
            (session) =>
              session.id !== rootId && normalizeSessionId(session.parentSessionId) === rootId
          );
  return { rootId, descendantIds: descendants.map((session) => session.id) };
}

/**
 * Validates changing `sessionId`'s mutable logical parent (`parentConversationId`).
 * Shared by the UI management flow and MCP `lody_session_manage(action: "set_parent")`.
 */
export function validateSetParentConversation(args: {
  sessionId: SessionId;
  parentConversationId: SessionId | null;
  sessionsById: ReadonlyMap<SessionId, SetParentConversationCandidate>;
}): SetParentConversationValidation {
  const { sessionId, parentConversationId, sessionsById } = args;
  const session = sessionsById.get(sessionId);
  if (!session) {
    return {
      ok: false,
      error: { code: 'session_not_found', message: `Session not found: ${sessionId}` },
    };
  }
  if (session.isArchived) {
    return {
      ok: false,
      error: {
        code: 'session_archived',
        message: 'Restore an archived conversation before changing its parent.',
      },
    };
  }
  if (normalizeSessionId(session.parentSessionId)) {
    return {
      ok: false,
      error: {
        code: 'child_tab_unsupported',
        message:
          'Child tabs share a workspace with their root conversation and cannot change parent conversation.',
      },
    };
  }
  if (parentConversationId === null) {
    return { ok: true, resolvedParentId: null };
  }
  const normalizedTarget = normalizeSessionId(parentConversationId);
  if (!normalizedTarget) {
    return {
      ok: false,
      error: { code: 'parent_not_found', message: 'Parent conversation id is required.' },
    };
  }
  const targetParent = resolveRootConversationMeta(normalizedTarget, sessionsById);
  if (!targetParent) {
    return {
      ok: false,
      error: {
        code: 'parent_not_found',
        message: `Parent conversation not found: ${normalizedTarget}`,
      },
    };
  }
  if (targetParent.isArchived) {
    return {
      ok: false,
      error: {
        code: 'parent_archived',
        message: 'Cannot attach to an archived conversation.',
      },
    };
  }
  if (targetParent.id === sessionId) {
    return {
      ok: false,
      error: {
        code: 'self_parent',
        message: 'A conversation cannot be its own parent.',
      },
    };
  }

  // Walk upward from the candidate parent to prevent cycles.
  const visited = new Set<SessionId>([targetParent.id]);
  let cursor: SessionId | undefined = resolveSessionLogicalParentId(targetParent);
  while (cursor) {
    const cursorRoot = resolveSessionRootConversationId(cursor, sessionsById) ?? cursor;
    if (cursorRoot === sessionId) {
      return {
        ok: false,
        error: {
          code: 'cycle',
          message: 'Cannot attach a conversation under one of its own sub-conversations.',
        },
      };
    }
    if (visited.has(cursorRoot)) break;
    visited.add(cursorRoot);
    const meta = sessionsById.get(cursorRoot);
    cursor = meta ? resolveSessionLogicalParentId(meta) : undefined;
  }

  return { ok: true, resolvedParentId: targetParent.id };
}

/**
 * Returns every active root conversation in `sessions` that can legally become
 * `sessionId`'s logical parent without creating a self-reference or cycle, in O(N).
 */
export function filterValidParentConversationCandidates<T extends SetParentConversationCandidate>(
  sessionId: SessionId,
  sessions: readonly T[]
): T[] {
  const byId = new Map<SessionId, T>(sessions.map((session) => [session.id, session]));
  const target = byId.get(sessionId);
  if (!target || target.isArchived || normalizeSessionId(target.parentSessionId)) {
    return [];
  }
  const childrenByRoot = new Map<SessionId, SessionId[]>();
  for (const session of sessions) {
    const logicalParent = resolveSessionLogicalParentId(session);
    if (!logicalParent) continue;
    const parentRoot = resolveSessionRootConversationId(logicalParent, byId) ?? logicalParent;
    const childRoot = resolveSessionRootConversationId(session.id, byId) ?? session.id;
    const siblings = childrenByRoot.get(parentRoot);
    if (siblings) siblings.push(childRoot);
    else childrenByRoot.set(parentRoot, [childRoot]);
  }
  const excluded = new Set<SessionId>([sessionId]);
  for (const rootId of excluded) {
    for (const childRoot of childrenByRoot.get(rootId) ?? []) {
      excluded.add(childRoot);
    }
  }
  return sessions.filter(
    (session) =>
      !session.isArchived &&
      !normalizeSessionId(session.parentSessionId) &&
      !excluded.has(session.id)
  );
}
