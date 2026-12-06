import type { SessionId } from './ids';
import type { SessionMeta } from './schema';

export type SessionLogicalParentRecord = Pick<
  SessionMeta,
  'parentConversationId' | 'openedBySessionId'
>;

export type SessionUnreadRecord = {
  lastMessageAt?: number | null;
  unreadMessageAt?: number | null;
};

export type SetParentConversationCandidate = Pick<
  SessionMeta,
  'id' | 'parentSessionId' | 'parentConversationId' | 'openedBySessionId' | 'isArchived'
>;

export type SetParentConversationValidationError =
  | { code: 'session_not_found'; message: string }
  | { code: 'session_archived'; message: string }
  | { code: 'child_tab_unsupported'; message: string }
  | { code: 'parent_not_found'; message: string }
  | { code: 'parent_archived'; message: string }
  | { code: 'self_parent'; message: string }
  | { code: 'cycle'; message: string };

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
 * Resolves the effective message timestamp that drives human unread indicators.
 *
 * - `unreadMessageAt === null`: explicitly quiet (e.g. only Agent-consumed turns).
 * - Finite `unreadMessageAt`: latest human-alertable turn completion.
 * - `unreadMessageAt === undefined`: legacy fallback to `lastMessageAt`.
 */
export function resolveSessionEffectiveUnreadAt(
  session: SessionUnreadRecord | null | undefined
): number | null {
  if (!session) return null;
  if (session.unreadMessageAt === null) return null;
  if (typeof session.unreadMessageAt === 'number' && Number.isFinite(session.unreadMessageAt)) {
    return session.unreadMessageAt;
  }
  return typeof session.lastMessageAt === 'number' && Number.isFinite(session.lastMessageAt)
    ? session.lastMessageAt
    : null;
}

function resolveRootConversationId(
  sessionId: SessionId,
  sessionsById: ReadonlyMap<SessionId, SetParentConversationCandidate>
): SessionId | undefined {
  let currentId: SessionId | undefined = sessionId;
  const seen = new Set<SessionId>();
  while (currentId && !seen.has(currentId)) {
    seen.add(currentId);
    const meta = sessionsById.get(currentId);
    if (!meta) return undefined;
    const containmentParent = normalizeSessionId(meta.parentSessionId);
    if (!containmentParent) return meta.id;
    currentId = containmentParent;
  }
  return undefined;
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
  const resolvedTargetId = resolveRootConversationId(normalizedTarget, sessionsById);
  if (!resolvedTargetId) {
    return {
      ok: false,
      error: {
        code: 'parent_not_found',
        message: `Parent conversation not found: ${normalizedTarget}`,
      },
    };
  }
  const targetParent = sessionsById.get(resolvedTargetId);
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
    const cursorRoot = resolveRootConversationId(cursor, sessionsById) ?? cursor;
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

export function isValidParentConversationCandidate(
  sessionId: SessionId,
  candidateId: SessionId,
  sessionsById: ReadonlyMap<SessionId, SetParentConversationCandidate>
): boolean {
  const candidate = sessionsById.get(candidateId);
  if (!candidate || candidate.isArchived || normalizeSessionId(candidate.parentSessionId)) {
    return false;
  }
  return validateSetParentConversation({
    sessionId,
    parentConversationId: candidateId,
    sessionsById,
  }).ok;
}
