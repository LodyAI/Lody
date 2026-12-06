import type { SessionMeta } from './schema';
import type { SessionId } from './ids';
import { resolveSessionLogicalParentId } from './session-relations';

/** Archive contained Tabs only; logical parent relations are not lifecycle ownership. */
export function collectSessionArchiveTargets(
  sessionId: SessionId,
  sessions: readonly SessionMeta[]
): SessionMeta[] {
  return collectDescendants(sessionId, sessions, (session) => session.parentSessionId);
}

/**
 * Contained Tabs plus every sub-conversation attached to this tree (following
 * mutable `parentConversationId`, falling back to `openedBySessionId`), recursively.
 * Archive follows these only when the user explicitly chose to include them.
 */
export function collectSessionTreeTargets(
  sessionId: SessionId,
  sessions: readonly SessionMeta[]
): SessionMeta[] {
  return collectDescendants(
    sessionId,
    sessions,
    (session) => session.parentSessionId ?? resolveSessionLogicalParentId(session)
  );
}

function collectDescendants(
  sessionId: SessionId,
  sessions: readonly SessionMeta[],
  ownerOf: (session: SessionMeta) => SessionId | undefined
): SessionMeta[] {
  const children = new Map<SessionId, SessionMeta[]>();
  for (const session of sessions) {
    const owner = ownerOf(session);
    if (!owner) continue;
    const siblings = children.get(owner) ?? [];
    siblings.push(session);
    children.set(owner, siblings);
  }
  const visited = new Set<SessionId>([sessionId]);
  const targets: SessionMeta[] = [];
  for (const parentId of visited) {
    for (const child of children.get(parentId) ?? []) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      targets.push(child);
    }
  }
  return targets;
}
