import { useEffect, useMemo, useRef, useState } from 'react';
import { isAskUserQuestionPermissionMeta, type SessionHistory, type SessionId } from '@lody/shared';
import type { PendingInteractionSummary } from '@lody/plugin-sdk';
import type { WorkspaceRuntime } from '../atoms/runtime';
import { useConversationVersion, useTurnRange } from '../hooks/use-conversation-view';
import { useSessionDoc } from '../hooks/use-session-doc';
import { canonicalJsonKey, type CanonicalJsonKey } from './identity';

export function pendingInteraction(
  turn: SessionHistory | undefined
): PendingInteractionSummary | undefined {
  if (!turn || turn.role !== 'assistant' || turn.finished || turn.endedAt != null) return;
  for (const tool of turn.items ?? []) {
    if (tool.type !== 'tool_call' || !tool.permissionRequest || tool.permissionRequest.outcome)
      continue;
    const req = tool.permissionRequest;
    return {
      requestId: req.requestId,
      turnId: turn.id,
      title: tool.title ?? undefined,
      kind: isAskUserQuestionPermissionMeta(req._meta) ? 'elicitation' : 'permission',
      options: req.options.map((o) => ({
        optionId: o.optionId,
        name: o.name,
        kind: o.kind ?? undefined,
      })),
    };
  }
}

export function watchPendingInteraction(
  runtime: WorkspaceRuntime,
  sessionId: SessionId,
  onChange: (pending: PendingInteractionSummary | undefined) => void
): () => void {
  let disposed = false;
  let acquired = false;
  let unsub: (() => void) | undefined;
  let range: { ready: Promise<void>; release: () => void } | undefined;
  let rangeWindow: { start: number; end: number } | undefined;

  void (async () => {
    try {
      const store = await runtime.acquireSessionStore(sessionId);
      acquired = true;
      if (disposed) {
        acquired = false;
        runtime.releaseSessionStoreRef(sessionId);
        return;
      }
      await store.history.ready;
      if (disposed) {
        if (acquired) {
          acquired = false;
          runtime.releaseSessionStoreRef(sessionId);
        }
        return;
      }

      const emit = (start: number, end: number) => {
        if (disposed) return;
        for (let i = end - 1; i >= start; i--) {
          const found = pendingInteraction(store.history.turn(i));
          if (found) {
            onChange(found);
            return;
          }
        }
        onChange(undefined);
      };

      const sync = () => {
        if (disposed) return;
        const end = store.history.turnCount;
        const start = Math.max(0, end - 8);
        if (!range || rangeWindow?.start !== start || rangeWindow?.end !== end) {
          const prev = range;
          rangeWindow = { start, end };
          const next = end > start ? store.history.acquireRange(start, end) : undefined;
          range = next;
          prev?.release();
          if (next) {
            void next.ready.then(
              () => {
                if (!disposed && range === next) {
                  emit(start, end);
                }
              },
              () => {}
            );
          }
        }
        emit(start, end);
      };

      unsub = store.history.subscribe(sync);
      sync();
    } catch {
      if (acquired) {
        acquired = false;
        runtime.releaseSessionStoreRef(sessionId);
      }
    }
  })();

  return () => {
    if (disposed) return;
    disposed = true;
    unsub?.();
    unsub = undefined;
    range?.release();
    range = undefined;
    if (acquired) {
      acquired = false;
      runtime.releaseSessionStoreRef(sessionId);
    }
  };
}

const EMPTY_PENDING_MAP: ReadonlyMap<string, PendingInteractionSummary> = new Map();

export function usePendingInteractionMap(
  runtime: WorkspaceRuntime | null,
  waitingSessionIds: readonly SessionId[]
): ReadonlyMap<string, PendingInteractionSummary> {
  const [pendingMap, setPendingMap] =
    useState<ReadonlyMap<string, PendingInteractionSummary>>(EMPTY_PENDING_MAP);
  const watchersRef = useRef(new Map<SessionId, () => void>());
  const digestsRef = useRef(new Map<string, CanonicalJsonKey>());

  useEffect(() => {
    const watchers = watchersRef.current;
    const digests = digestsRef.current;
    if (!runtime || waitingSessionIds.length === 0) {
      if (watchers.size > 0) {
        for (const stop of watchers.values()) stop();
        watchers.clear();
      }
      digests.clear();
      setPendingMap((prev) => (prev.size === 0 ? prev : EMPTY_PENDING_MAP));
      return;
    }

    const wanted = new Set(waitingSessionIds);
    let removedAny = false;
    for (const [id, stop] of watchers) {
      if (!wanted.has(id)) {
        stop();
        watchers.delete(id);
        if (digests.delete(id)) removedAny = true;
      }
    }
    if (removedAny) {
      setPendingMap((prev) => {
        const next = new Map<string, PendingInteractionSummary>();
        for (const [k, v] of prev) {
          if (wanted.has(k as SessionId)) next.set(k, v);
        }
        return next.size === 0 ? EMPTY_PENDING_MAP : next;
      });
    }

    for (const sessionId of waitingSessionIds) {
      if (watchers.has(sessionId)) continue;
      const stop = watchPendingInteraction(runtime, sessionId, (value) => {
        if (!value) {
          if (!digests.delete(sessionId)) return;
          setPendingMap((prev) => {
            if (!prev.has(sessionId)) return prev;
            const next = new Map(prev);
            next.delete(sessionId);
            return next.size === 0 ? EMPTY_PENDING_MAP : next;
          });
          return;
        }
        const nextDigest = canonicalJsonKey(value);
        if (digests.get(sessionId) === nextDigest) return;
        digests.set(sessionId, nextDigest);
        setPendingMap((prev) => {
          const next = new Map(prev);
          next.set(sessionId, value);
          return next;
        });
      });
      watchers.set(sessionId, stop);
    }
  }, [runtime, waitingSessionIds]);

  useEffect(() => {
    const watchers = watchersRef.current;
    const digests = digestsRef.current;
    return () => {
      for (const stop of watchers.values()) stop();
      watchers.clear();
      digests.clear();
    };
  }, [runtime]);

  return pendingMap;
}

export function PendingInteractionObserver({
  sessionId,
  publish,
}: {
  sessionId: SessionId;
  publish: (id: string, pending?: PendingInteractionSummary) => void;
}) {
  const { history } = useSessionDoc(sessionId);
  const version = useConversationVersion(history),
    end = history?.turnCount ?? 0,
    start = Math.max(0, end - 8);
  const ready = useTurnRange(history, start, end);
  const pending = useMemo(() => {
    if (!ready) return;
    for (let i = end - 1; i >= start; i--) {
      const x = pendingInteraction(history?.turn(i));
      if (x) return x;
    }
  }, [version, ready, history, start, end]);
  useEffect(() => {
    publish(sessionId, pending);
    return () => publish(sessionId);
  }, [sessionId, pending, publish]);
  return null;
}
