import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { atom, useAtom, useAtomValue, useStore } from 'jotai';
import { SessionForkOperationSchema, type SessionId, type SessionMeta } from '@lody/shared';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import type { RoomSyncState } from '@/lib/room-sync-state';
import { createForkPreviewConversationView, type ConversationView } from '@/lib/conversation-view';
import { useConversationVersion, useTurnRange } from '@/hooks/use-conversation-view';
import {
  acceptOptimisticFork,
  buildOptimisticForkMeta,
  dismissOptimisticFork,
  failOptimisticFork,
  getOptimisticForkError,
  hasForkOriginNotice,
  isStandaloneOptimisticForkPlacement,
  markOptimisticForkDocReady,
  markOptimisticForkMetaReady,
  optimisticForkRegistryAtom,
  setOptimisticForkSyncError,
  startOptimisticFork,
  waitForOptimisticForkSettlement,
  type OptimisticForkPlacement,
  type OptimisticForkRecord,
} from '@/lib/optimistic-session-fork';
import {
  sessionTextDraftsCache,
  setSessionChatInputTextDraft,
} from '@/lib/session-text-draft-cache';
import { useStableCallback } from '@/hooks/use-stable-callback';
import { toast } from '@/lib/toast';

type TranslateFn = (key: string, defaultValue: string) => string;

/**
 * Grace window before promoting a recoverable room sync `'error'` to a visible
 * fork-open failure. Absorbs transient initial-join hiccups and Roost history
 * startup while keeping persistent sync failures visible.
 */
export const OPTIMISTIC_FORK_SYNC_ERROR_GRACE_MS = 3_000;

export function useOptimisticForkRecord(targetSessionId: SessionId): OptimisticForkRecord | null {
  const recordAtom = useMemo(
    () => atom((get) => get(optimisticForkRegistryAtom).active[targetSessionId] ?? null),
    [targetSessionId]
  );
  return useAtomValue(recordAtom);
}

export function useOptimisticRootForkSessions(
  rootSessionId: SessionId,
  realChildAndSideSessionIds: ReadonlySet<SessionId>
): { optimisticTabSessions: SessionMeta[]; optimisticSideSessions: SessionMeta[] } {
  const registry = useAtomValue(optimisticForkRegistryAtom);
  return useMemo(() => {
    const optimisticTabSessions: SessionMeta[] = [];
    const optimisticSideSessions: SessionMeta[] = [];
    for (const record of Object.values(registry.active)) {
      if (
        record.sourceRootSessionId !== rootSessionId ||
        realChildAndSideSessionIds.has(record.targetSessionId)
      ) {
        continue;
      }
      if (record.placement === 'tab') {
        optimisticTabSessions.push(record.optimisticMeta);
      } else if (record.placement === 'side-panel') {
        optimisticSideSessions.push(record.optimisticMeta);
      }
    }
    return { optimisticTabSessions, optimisticSideSessions };
  }, [realChildAndSideSessionIds, registry.active, rootSessionId]);
}

export type UseOptimisticForkChatSurfaceOptions = {
  sessionId: SessionId;
  runtime: WorkspaceRuntime | null;
  optimisticFork: OptimisticForkRecord | null;
  rawConversationView: ConversationView | null;
  sessionDoc: { forkOperation?: unknown };
  sessionDocReady: boolean;
  sessionDocSyncState: RoomSyncState;
  t: TranslateFn;
};

export type OptimisticForkChatSurface = {
  readonly conversationView: ConversationView | null;
  readonly effectiveDocReady: boolean;
  readonly isShowingPreview: boolean;
  readonly isWaitingForSend: boolean;
  readonly failedErrorMessage: string | null;
  gateSend(): Promise<boolean>;
};

/** Tail turns hydrated on the real view before handing off from fork preview. */
const FORK_HANDOFF_TAIL_TURNS = 40;

export function useOptimisticForkChatSurface({
  sessionId,
  runtime,
  optimisticFork,
  rawConversationView,
  sessionDoc,
  sessionDocReady,
  sessionDocSyncState,
  t,
}: UseOptimisticForkChatSurfaceOptions): OptimisticForkChatSurface {
  const store = useStore();
  const tRef = useRef(t);
  tRef.current = t;
  const rawConversationVersion = useConversationVersion(rawConversationView);
  const hasRealForkDirectory = useMemo(
    () => sessionDocReady && hasForkOriginNotice(rawConversationView, sessionId),
    // `rawConversationVersion` is the reactive change signal for `rawConversationView`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rawConversationView, rawConversationVersion, sessionDocReady, sessionId]
  );
  // Pre-hydrate the real view's initial tail window while the preview stays on
  // screen, so handing off from preview to real history never flashes placeholders.
  const rawTurnCount = rawConversationView?.turnCount ?? 0;
  const rawTailFrom = Math.max(0, rawTurnCount - FORK_HANDOFF_TAIL_TURNS);
  const rawTailHydrated = useTurnRange(
    optimisticFork && hasRealForkDirectory ? rawConversationView : null,
    rawTailFrom,
    rawTurnCount,
    { extendToPrecedingUserTurn: true }
  );
  const hasRealForkHistory = hasRealForkDirectory && (!optimisticFork || rawTailHydrated);

  const sourceSessionId =
    optimisticFork && !hasRealForkHistory ? optimisticFork.sourceSessionId : null;
  const peekedSourceHistory = sourceSessionId
    ? (runtime?.peekSessionStore?.(sourceSessionId)?.history ?? null)
    : null;
  const [acquiredSourceHistory, setAcquiredSourceHistory] = useState<{
    sessionId: SessionId;
    history: ConversationView;
  } | null>(null);

  useEffect(() => {
    if (!sourceSessionId || !runtime) {
      setAcquiredSourceHistory(null);
      return;
    }
    let cancelled = false;
    let acquired = false;
    void runtime
      .acquireSessionStore(sourceSessionId)
      .then((sessionStore) => {
        if (cancelled) {
          runtime.releaseSessionStoreRef(sourceSessionId);
          return;
        }
        acquired = true;
        setAcquiredSourceHistory({ sessionId: sourceSessionId, history: sessionStore.history });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      setAcquiredSourceHistory(null);
      if (acquired) {
        runtime.releaseSessionStoreRef(sourceSessionId);
      }
    };
  }, [runtime, sourceSessionId]);

  const sourceHistory =
    acquiredSourceHistory?.sessionId === sourceSessionId
      ? acquiredSourceHistory.history
      : peekedSourceHistory;

  const forkPreviewConversationView = useMemo(() => {
    if (!optimisticFork || hasRealForkHistory || !sourceHistory) return null;
    return createForkPreviewConversationView({
      sourceView: sourceHistory,
      targetSessionId: sessionId,
      sourceSessionId: optimisticFork.sourceSessionId,
      sourceTurnId: optimisticFork.sourceTurnId,
      sourceTitle: optimisticFork.sourceTitle,
    });
  }, [
    hasRealForkHistory,
    optimisticFork?.sourceSessionId,
    optimisticFork?.sourceTitle,
    optimisticFork?.sourceTurnId,
    sessionId,
    sourceHistory,
  ]);

  useEffect(() => {
    if (!forkPreviewConversationView) return;
    return () => {
      forkPreviewConversationView.dispose();
    };
  }, [forkPreviewConversationView]);

  const parsedForkOperation = useMemo(
    () => SessionForkOperationSchema.safeParse(sessionDoc.forkOperation),
    [sessionDoc.forkOperation]
  );
  // Any schema-valid `forkOperation` suppresses `docReady` until the CLI clears it
  // on commit or writes `state: 'failed'` on saga failure.
  const hasActiveForkOperation = parsedForkOperation.success;
  const failedForkOperationMessage =
    parsedForkOperation.success && parsedForkOperation.data.state === 'failed'
      ? (parsedForkOperation.data.error?.message ??
        t('sessions.forkFailed', 'Unable to fork session'))
      : null;

  const isAwaitingDoc =
    optimisticFork?.status.kind === 'awaiting-ready' && !optimisticFork.status.docReady;
  const hasSyncError = isAwaitingDoc && optimisticFork.status.syncError !== null;

  useEffect(() => {
    if (!isAwaitingDoc || !sessionDocReady) {
      return;
    }
    if (failedForkOperationMessage !== null) {
      store.set(optimisticForkRegistryAtom, (prev) =>
        failOptimisticFork(prev, sessionId, failedForkOperationMessage, 'worktree-saga')
      );
      toast.error(failedForkOperationMessage);
      return;
    }
    if (!hasActiveForkOperation && hasRealForkHistory) {
      store.set(optimisticForkRegistryAtom, (prev) => markOptimisticForkDocReady(prev, sessionId));
      return;
    }
    if (hasSyncError && sessionDocSyncState !== 'error') {
      store.set(optimisticForkRegistryAtom, (prev) =>
        setOptimisticForkSyncError(prev, sessionId, null)
      );
    }
  }, [
    failedForkOperationMessage,
    hasActiveForkOperation,
    hasRealForkHistory,
    hasSyncError,
    isAwaitingDoc,
    sessionDocReady,
    sessionDocSyncState,
    sessionId,
    store,
  ]);

  // Isolated from synchronous state transitions so unrelated re-renders (e.g.
  // `metaReady` flipping or `t` identity changing) never reset the grace timer.
  const waitingOnSyncError =
    isAwaitingDoc &&
    !hasSyncError &&
    sessionDocReady &&
    sessionDocSyncState === 'error' &&
    !hasRealForkHistory &&
    failedForkOperationMessage === null;

  useEffect(() => {
    if (!waitingOnSyncError) {
      return;
    }
    const timer = setTimeout(() => {
      const current = store.get(optimisticForkRegistryAtom).active[sessionId];
      if (!current || current.status.kind !== 'awaiting-ready' || current.status.docReady) {
        return;
      }
      const errorMessage = tRef.current(
        'sessions.forkOpenFailed',
        'Session forked, but its conversation could not be loaded'
      );
      store.set(optimisticForkRegistryAtom, (prev) =>
        setOptimisticForkSyncError(prev, sessionId, errorMessage)
      );
      toast.error(errorMessage);
    }, OPTIMISTIC_FORK_SYNC_ERROR_GRACE_MS);
    return () => clearTimeout(timer);
  }, [sessionId, store, waitingOnSyncError]);

  const abortControllerRef = useRef<AbortController | null>(null);
  const sessionDocReadyRef = useRef(sessionDocReady);
  sessionDocReadyRef.current = sessionDocReady;
  const docReadyWaitersRef = useRef<Set<(ready: boolean) => void>>(new Set());

  useEffect(() => {
    const controller = new AbortController();
    abortControllerRef.current = controller;
    return () => {
      controller.abort();
    };
  }, [sessionId]);

  useEffect(() => {
    if (!sessionDocReady || docReadyWaitersRef.current.size === 0) return;
    const waiters = [...docReadyWaitersRef.current];
    docReadyWaitersRef.current.clear();
    for (const resolve of waiters) resolve(true);
  }, [sessionDocReady]);

  const waitForDocReady = useCallback((signal: AbortSignal): Promise<boolean> => {
    if (signal.aborted) return Promise.resolve(false);
    if (sessionDocReadyRef.current) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const finish = (ready: boolean) => {
        docReadyWaitersRef.current.delete(finish);
        signal.removeEventListener('abort', onAbort);
        resolve(ready);
      };
      const onAbort = () => finish(false);
      docReadyWaitersRef.current.add(finish);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }, []);

  const waitingForSendRef = useRef(false);
  const [isWaitingForSend, setIsWaitingForSend] = useState(false);

  const gateSend = useStableCallback(async (): Promise<boolean> => {
    const current = store.get(optimisticForkRegistryAtom).active[sessionId];
    if (!current) return true;
    if (getOptimisticForkError(current.status) !== null || waitingForSendRef.current) return false;
    const signal = abortControllerRef.current?.signal;
    if (!signal || signal.aborted) return false;

    waitingForSendRef.current = true;
    setIsWaitingForSend(true);
    try {
      const settled = await waitForOptimisticForkSettlement(store, sessionId, signal);
      if (!settled || signal.aborted) return false;
      return await waitForDocReady(signal);
    } finally {
      waitingForSendRef.current = false;
      setIsWaitingForSend(false);
    }
  });

  const isShowingPreview = !hasRealForkHistory && forkPreviewConversationView !== null;
  const conversationView = isShowingPreview ? forkPreviewConversationView : rawConversationView;
  const effectiveDocReady = sessionDocReady || isShowingPreview;
  const failedErrorMessage = optimisticFork ? getOptimisticForkError(optimisticFork.status) : null;

  return {
    conversationView,
    effectiveDocReady,
    isShowingPreview,
    isWaitingForSend,
    failedErrorMessage,
    gateSend,
  };
}

export type DirtyForkConfirmation = {
  readonly source: SessionMeta;
  readonly turnId: string;
  readonly targetSessionId: SessionId;
};

export type UseSessionForkControllerOptions = {
  rootSessionId: SessionId;
  hasRealRootMeta: boolean;
  realChildAndSideSessionIds: ReadonlySet<SessionId>;
  runtime: WorkspaceRuntime | null;
  userId: string | undefined;
  workspaceSlug: string | null | undefined;
  canForkSession: (source: SessionMeta) => boolean;
  onActivateTab: (targetSessionId: SessionId) => void;
  onActivateSidePanel: (targetSessionId: SessionId) => void;
  onDismissTab: (sourceSessionId: SessionId, targetSessionId: SessionId) => void;
  onDismissSidePanel: (targetSessionId: SessionId) => void;
  onNavigateToSession: (targetSessionId: SessionId) => void;
  onForkSucceeded?: (info: {
    source: SessionMeta;
    placement: OptimisticForkPlacement;
    partial: boolean;
  }) => void;
  t: TranslateFn;
};

export function useSessionForkController({
  rootSessionId,
  hasRealRootMeta,
  realChildAndSideSessionIds,
  runtime,
  userId,
  workspaceSlug,
  canForkSession,
  onActivateTab,
  onActivateSidePanel,
  onDismissTab,
  onDismissSidePanel,
  onNavigateToSession,
  onForkSucceeded,
  t,
}: UseSessionForkControllerOptions) {
  const store = useStore();
  const [registry, setRegistry] = useAtom(optimisticForkRegistryAtom);
  const [dirtyForkConfirmation, setDirtyForkConfirmation] = useState<DirtyForkConfirmation | null>(
    null
  );

  const activeRouteSessionIdRef = useRef(rootSessionId);
  activeRouteSessionIdRef.current = rootSessionId;
  const hasRealRootMetaRef = useRef(hasRealRootMeta);
  hasRealRootMetaRef.current = hasRealRootMeta;
  const realChildAndSideSessionIdsRef = useRef(realChildAndSideSessionIds);
  realChildAndSideSessionIdsRef.current = realChildAndSideSessionIds;

  const hasRealMetaForTarget = useCallback(
    (placement: OptimisticForkPlacement, targetSessionId: SessionId): boolean =>
      isStandaloneOptimisticForkPlacement(placement)
        ? targetSessionId === activeRouteSessionIdRef.current && hasRealRootMetaRef.current
        : realChildAndSideSessionIdsRef.current.has(targetSessionId),
    []
  );

  useEffect(() => {
    setDirtyForkConfirmation(null);
  }, [rootSessionId]);

  const activeRecords = useMemo(() => Object.values(registry.active), [registry.active]);

  const hasOptimisticSidePanelFork = useMemo(
    () =>
      activeRecords.some(
        (record) =>
          record.placement === 'side-panel' && record.sourceRootSessionId === rootSessionId
      ),
    [activeRecords, rootSessionId]
  );

  const forkingTurnIdBySource = useMemo(() => {
    const map = new Map<SessionId, string>();
    for (const record of activeRecords) {
      if (getOptimisticForkError(record.status) === null && !map.has(record.sourceSessionId)) {
        map.set(record.sourceSessionId, record.sourceTurnId);
      }
    }
    return map;
  }, [activeRecords]);

  useEffect(() => {
    const readyTargets: SessionId[] = [];
    for (const record of activeRecords) {
      if (record.status.kind !== 'awaiting-ready' || record.status.metaReady) continue;
      if (hasRealMetaForTarget(record.placement, record.targetSessionId)) {
        readyTargets.push(record.targetSessionId);
      }
    }
    if (readyTargets.length === 0) return;
    setRegistry((prev) => {
      let next = prev;
      for (const targetId of readyTargets) {
        next = markOptimisticForkMetaReady(next, targetId);
      }
      return next;
    });
  }, [
    activeRecords,
    hasRealMetaForTarget,
    hasRealRootMeta,
    realChildAndSideSessionIds,
    rootSessionId,
    setRegistry,
  ]);

  const startFork = useStableCallback(
    async (
      source: SessionMeta,
      turnId: string,
      placement: OptimisticForkPlacement = 'tab',
      options: {
        targetSessionId?: SessionId;
        draft?: string;
        sourceRootSessionId?: SessionId;
        acknowledgeDirtySource?: true;
        retry?: boolean;
        alreadyOnTargetRoute?: boolean;
      } = {}
    ) => {
      if (!runtime || !userId || !canForkSession(source)) return;
      const currentActive = store.get(optimisticForkRegistryAtom).active;
      const hasInFlightFromSource = Object.values(currentActive).some(
        (record) =>
          record.sourceSessionId === source.id && getOptimisticForkError(record.status) === null
      );
      if (hasInFlightFromSource && !options.targetSessionId && !options.retry) return;

      const targetSessionId = options.targetSessionId ?? (crypto.randomUUID() as SessionId);
      const sourceRootSessionId = options.sourceRootSessionId ?? rootSessionId;
      const originRouteSessionId = activeRouteSessionIdRef.current;
      const sourceTitle = source.title?.trim() || 'Untitled session';
      const optimisticMeta = buildOptimisticForkMeta(source, {
        targetSessionId,
        placement,
        requestedByUserId: userId,
      });

      if (placement === 'tab' && options.draft && !options.targetSessionId && !options.retry) {
        setSessionChatInputTextDraft(targetSessionId, options.draft);
      }
      setRegistry((prev) =>
        startOptimisticFork(prev, {
          targetSessionId,
          sourceSessionId: source.id,
          sourceRootSessionId,
          sourceTurnId: turnId,
          sourceTitle,
          source,
          placement,
          optimisticMeta,
        })
      );

      if (placement === 'tab') {
        onActivateTab(targetSessionId);
      } else if (placement === 'side-panel') {
        onActivateSidePanel(targetSessionId);
      }

      const request = {
        sourceSessionId: source.id,
        sourceTurnId: turnId,
        targetSessionId,
        requestedByUserId: userId,
        ...(placement === 'worktree'
          ? {
              targetContext: {
                kind: 'new-worktree' as const,
                ...(options.acknowledgeDirtySource
                  ? { acknowledgeDirtySource: true as const }
                  : {}),
              },
            }
          : placement === 'new-session'
            ? {
                targetContext: { kind: 'new-session' as const },
              }
            : {}),
        ...(placement === 'side-panel' ? { targetPlacement: 'side-panel' as const } : {}),
      };
      const requestOptions = { timeoutMs: placement === 'worktree' ? 15_000 : 120_000 };
      let response = await runtime.requestSessionFork(source.machineId, request, requestOptions);
      if (
        placement === 'worktree' &&
        !response?.success &&
        response?.error?.code === 'INTERNAL_ERROR'
      ) {
        response = await runtime.requestSessionFork(source.machineId, request, requestOptions);
      }

      if (!(targetSessionId in store.get(optimisticForkRegistryAtom).active)) {
        return;
      }

      if (response?.disposition === 'confirmation-required') {
        setDirtyForkConfirmation({ source, turnId, targetSessionId });
        return;
      }

      if (!response?.success) {
        const errorMessage =
          response?.error?.message ?? t('sessions.forkFailed', 'Unable to fork session');
        if (isStandaloneOptimisticForkPlacement(placement) && !options.alreadyOnTargetRoute) {
          setRegistry((prev) => dismissOptimisticFork(prev, targetSessionId));
        } else {
          setRegistry((prev) => failOptimisticFork(prev, targetSessionId, errorMessage, 'rpc'));
        }
        toast.error(errorMessage);
        return;
      }

      onForkSucceeded?.({ source, placement, partial: response.partial });
      if (response.partial && response.warnings.length > 0) {
        toast.warning(
          t('sessions.forkPartial', 'Session forked with some historical content unavailable')
        );
      }

      // Pre-register the forked target's owning machine before `acceptOptimisticFork`
      // mounts `useSessionDoc`, so dual-homed runtimes route directly to its plane.
      void runtime.prepareSessionTarget?.(targetSessionId, source.machineId)?.catch(() => {});
      setRegistry((prev) =>
        acceptOptimisticFork(prev, targetSessionId, {
          metaReady: hasRealMetaForTarget(placement, targetSessionId),
        })
      );

      if (
        isStandaloneOptimisticForkPlacement(placement) &&
        workspaceSlug &&
        !options.alreadyOnTargetRoute &&
        activeRouteSessionIdRef.current === originRouteSessionId
      ) {
        onNavigateToSession(targetSessionId);
      }
    }
  );

  const retryFork = useStableCallback((targetSessionId: SessionId) => {
    const record = store.get(optimisticForkRegistryAtom).active[targetSessionId];
    if (!record) return;
    if (record.status.kind === 'awaiting-ready' && record.status.syncError !== null) {
      // Post-commit no-resend boundary: `session/fork` already committed this target
      // on the CLI, so retrying must only clear `syncError` and trigger room-scoped
      // sync (resending `session/fork` would collide with `TARGET_SESSION_CONFLICT`).
      setRegistry((prev) => setOptimisticForkSyncError(prev, targetSessionId, null));
      void runtime?.retrySessionSync?.(targetSessionId, record.source.machineId)?.catch(() => {});
      return;
    }
    if (record.status.kind !== 'failed') return;

    if (record.placement === 'worktree') {
      // A worktree saga persists a durable `failed` receipt on the old target
      // doc, so retrying MUST mint a fresh targetSessionId and carry over any
      // composer draft text the user already typed.
      const needsFreshId = record.status.origin === 'worktree-saga';
      const nextTargetSessionId = needsFreshId
        ? (crypto.randomUUID() as SessionId)
        : targetSessionId;
      if (needsFreshId) {
        const draft = sessionTextDraftsCache.get(targetSessionId);
        if (draft) {
          setSessionChatInputTextDraft(nextTargetSessionId, draft);
          setSessionChatInputTextDraft(targetSessionId, '');
        }
        setRegistry((prev) => dismissOptimisticFork(prev, targetSessionId));
      }
      void startFork(record.source, record.sourceTurnId, 'worktree', {
        targetSessionId: nextTargetSessionId,
        sourceRootSessionId: record.sourceRootSessionId,
        acknowledgeDirtySource: true,
        retry: true,
        alreadyOnTargetRoute: true,
      });
      if (needsFreshId && workspaceSlug) {
        onNavigateToSession(nextTargetSessionId);
      }
      return;
    }
    void startFork(record.source, record.sourceTurnId, record.placement, {
      targetSessionId,
      sourceRootSessionId: record.sourceRootSessionId,
      retry: true,
    });
  });

  const dismissFork = useStableCallback((targetSessionId: SessionId) => {
    const record = store.get(optimisticForkRegistryAtom).active[targetSessionId];
    if (!record) return;
    setRegistry((prev) => dismissOptimisticFork(prev, targetSessionId));
    if (record.placement === 'tab') {
      onDismissTab(record.sourceSessionId, targetSessionId);
      return;
    }
    if (record.placement === 'side-panel') {
      onDismissSidePanel(targetSessionId);
      return;
    }
    if (workspaceSlug && activeRouteSessionIdRef.current === targetSessionId) {
      onNavigateToSession(record.sourceRootSessionId);
    }
  });

  const confirmDirtyFork = useStableCallback(() => {
    const confirmation = dirtyForkConfirmation;
    setDirtyForkConfirmation(null);
    if (!confirmation) return;
    void startFork(confirmation.source, confirmation.turnId, 'worktree', {
      targetSessionId: confirmation.targetSessionId,
      acknowledgeDirtySource: true,
      retry: true,
    });
  });

  const cancelDirtyFork = useStableCallback(() => {
    const confirmation = dirtyForkConfirmation;
    setDirtyForkConfirmation(null);
    if (!confirmation) return;
    setRegistry((prev) => dismissOptimisticFork(prev, confirmation.targetSessionId));
  });

  const isOptimisticFork = useCallback(
    (targetSessionId: string): boolean => targetSessionId in registry.active,
    [registry.active]
  );

  const getForkingTurnId = useCallback(
    (sourceSessionId: SessionId): string | undefined => forkingTurnIdBySource.get(sourceSessionId),
    [forkingTurnIdBySource]
  );

  return {
    hasOptimisticSidePanelFork,
    dirtyForkConfirmation,
    isOptimisticFork,
    getForkingTurnId,
    startFork,
    retryFork,
    dismissFork,
    confirmDirtyFork,
    cancelDirtyFork,
  };
}
