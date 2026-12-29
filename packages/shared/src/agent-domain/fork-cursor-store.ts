/**
 * Pure deterministic `ForkCursorStore` tracking session lineage and ACP v2
 * `cursorId` fork points across a parent/child session tree.
 *
 * Replaces the earlier write-only entity store with a focused structure that
 * owns only the state not already stored in Loro CRDT history.
 */

import type { AgentDomainEvent } from './events';
import type { AgentWireSessionId, SessionScope } from './types';

const CURSOR_TARGET_INDEX = Symbol('ForkCursorStore.cursorTargetIndex');

/** Fork/rewind cursor registered via `cursor_updated`. */
export interface StoredCursorRecord {
  readonly cursorId: string;
  readonly sessionId: AgentWireSessionId;
  readonly targetType: 'message' | 'tool_call' | 'turn';
  readonly targetId: string;
  readonly canFork: boolean;
}

/** Pure immutable store of session parent-child lineage and fork cursors. */
export interface ForkCursorStore {
  readonly rootSessionId: AgentWireSessionId | null;
  readonly parentBySession: ReadonlyMap<AgentWireSessionId, AgentWireSessionId | null>;
  readonly cursorsById: ReadonlyMap<string, StoredCursorRecord>;
  readonly [CURSOR_TARGET_INDEX]: ReadonlyMap<string, string>;
}

const makeCursorTargetKey = (
  sessionId: AgentWireSessionId,
  targetType: StoredCursorRecord['targetType'],
  targetId: string
): string => `${sessionId}\u0000${targetType}\u0000${targetId}`;

/** Create an empty `ForkCursorStore`, optionally seeded with a root session ID. */
export const createForkCursorStore = (
  rootSessionId: AgentWireSessionId | null = null
): ForkCursorStore => {
  const parentBySession = new Map<AgentWireSessionId, AgentWireSessionId | null>();
  if (rootSessionId) {
    parentBySession.set(rootSessionId, null);
  }
  return {
    rootSessionId,
    parentBySession,
    cursorsById: new Map(),
    [CURSOR_TARGET_INDEX]: new Map(),
  };
};

const recordScopeLineage = (
  store: ForkCursorStore,
  scope: SessionScope
): ReadonlyMap<AgentWireSessionId, AgentWireSessionId | null> => {
  const existingParent = store.parentBySession.get(scope.sessionId);
  if (existingParent !== undefined && existingParent === scope.parentSessionId) {
    return store.parentBySession;
  }
  const next = new Map(store.parentBySession);
  if (!next.has(scope.rootSessionId)) {
    next.set(scope.rootSessionId, null);
  }
  next.set(scope.sessionId, scope.parentSessionId);
  return next;
};

/**
 * Pure reducer updating session lineage and fork cursor indices from a domain event.
 * Non-lineage / non-cursor events are O(1) no-ops when the scope is already known.
 */
export const applyForkCursorEvent = (
  store: ForkCursorStore,
  event: AgentDomainEvent
): ForkCursorStore => {
  const nextParents = recordScopeLineage(store, event.scope);
  const rootSessionId = store.rootSessionId ?? event.scope.rootSessionId;

  if (event.kind === 'subagent_upserted') {
    if (nextParents.get(event.childSessionId) === event.scope.sessionId && nextParents === store.parentBySession) {
      return store;
    }
    const withChild = new Map(nextParents);
    withChild.set(event.childSessionId, event.scope.sessionId);
    return {
      ...store,
      rootSessionId,
      parentBySession: withChild,
    };
  }

  if (event.kind === 'cursor_updated') {
    const record: StoredCursorRecord = {
      cursorId: event.cursorId,
      sessionId: event.scope.sessionId,
      targetType: event.targetType,
      targetId: event.targetId,
      canFork: event.canFork,
    };
    const nextCursorsById = new Map(store.cursorsById);
    nextCursorsById.set(event.cursorId, record);

    const targetKey = makeCursorTargetKey(event.scope.sessionId, event.targetType, event.targetId);
    const nextIndex = new Map(store[CURSOR_TARGET_INDEX]);
    if (event.canFork) {
      nextIndex.set(targetKey, event.cursorId);
    } else if (nextIndex.get(targetKey) === event.cursorId) {
      nextIndex.delete(targetKey);
    }

    return {
      rootSessionId,
      parentBySession: nextParents,
      cursorsById: nextCursorsById,
      [CURSOR_TARGET_INDEX]: nextIndex,
    };
  }

  if (nextParents === store.parentBySession && rootSessionId === store.rootSessionId) {
    return store;
  }
  return {
    ...store,
    rootSessionId,
    parentBySession: nextParents,
  };
};

/**
 * Recursively purge descendant child sessions and every fork cursor belonging
 * to `sessionId` or its removed descendants upon re-resuming from `start`.
 */
export const resetSessionCursorsForReplay = (
  store: ForkCursorStore,
  sessionId: AgentWireSessionId
): ForkCursorStore => {
  if (!store.parentBySession.has(sessionId)) return store;

  const purgedSessions = new Set<AgentWireSessionId>([sessionId]);
  const collectDescendants = (parentId: AgentWireSessionId) => {
    for (const [candidateId, candidateParent] of store.parentBySession.entries()) {
      if (candidateParent === parentId && !purgedSessions.has(candidateId)) {
        purgedSessions.add(candidateId);
        collectDescendants(candidateId);
      }
    }
  };
  collectDescendants(sessionId);

  const nextParents = new Map(store.parentBySession);
  for (const id of purgedSessions) {
    if (id !== sessionId) nextParents.delete(id);
  }

  const nextCursorsById = new Map<string, StoredCursorRecord>();
  const nextIndex = new Map<string, string>();
  for (const [cursorId, record] of store.cursorsById.entries()) {
    if (purgedSessions.has(record.sessionId)) continue;
    nextCursorsById.set(cursorId, record);
    if (record.canFork) {
      nextIndex.set(
        makeCursorTargetKey(record.sessionId, record.targetType, record.targetId),
        cursorId
      );
    }
  }

  return {
    ...store,
    parentBySession: nextParents,
    cursorsById: nextCursorsById,
    [CURSOR_TARGET_INDEX]: nextIndex,
  };
};

/**
 * Resolve a forkable `cursorId` for `targetId` (matching `turn`, `message`,
 * `tool_call`, or a direct forkable `cursorId` belonging to `sessionId`).
 */
export const resolveForkCursorId = (
  store: ForkCursorStore,
  sessionId: AgentWireSessionId,
  targetId: string
): string | undefined => {
  const index = store[CURSOR_TARGET_INDEX];
  for (const targetType of ['turn', 'message', 'tool_call'] as const) {
    const found = index.get(makeCursorTargetKey(sessionId, targetType, targetId));
    if (found) return found;
  }
  const direct = store.cursorsById.get(targetId);
  if (direct && direct.sessionId === sessionId && direct.canFork) {
    return direct.cursorId;
  }
  return undefined;
};
