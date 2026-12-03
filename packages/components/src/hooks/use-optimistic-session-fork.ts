import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { atom, useAtom, useAtomValue, useStore } from 'jotai';
import { SessionForkOperationSchema, type SessionId, type SessionMeta } from '@lody/shared';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import type { RoomSyncState } from '@/lib/room-sync-state';
import {
  createForkPreviewConversationView,
  type ConversationView,
} from '@/lib/conversation-view';
import { useConversationVersion } from '@/hooks/use-conversation-view';
import {
  acceptOptimisticFork,
  buildOptimisticForkMeta,
  dismissOptimisticFork,
  failOptimisticFork,
  hasForkOriginNotice,
  markOptimisticForkDocReady,
  markOptimisticForkMetaReady,
  optimisticForkRegistryAtom,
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
  const rawConversationVersion = useConversationVersion(rawConversationView);
  const hasRealForkHistory = useMemo(
    () => sessionDocReady && hasForkOriginNotice(rawConversationView, sessionId),
    // `rawConversationVersion` is the reactive change signal for `rawConversationView`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rawConversationView, rawConversationVersion, sessionDocReady, sessionId]
  );

  const sourceSessionId = optimisticFork && !hasRealForkHistory ? optimisticFork.sourceSessionId : null;
  const peekedSourceHistory =
    sourceSessionId ? (runtime?.peekSessionStore?.(sourceSessionId)?.history ?? null) : null;
  const [acquiredSourceHistory, setAcquiredSourceHistory] = useState<{
    sessionId: SessionId;
    history: ConversationView;
  } | null>(null);

  // Hold a ref-counted handle to the source store while showing the preview so
  // reconnect GC cannot dispose it after navigating away (e.g. worktree fork).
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

  // Observe the single mounted session doc for completion (`session-fork-origin`
  // landed and `forkOperation` cleared), worktree-saga failure, or sync error.
  useEffect(() => {
    if (!optimisticFork || optimisticFork.status.kind !== 'awaiting-ready' || !sessionDocReady) {
      return;
    }
    const parsedOp = SessionForkOperationSchema.safeParse(sessionDoc.forkOperation);
    if (parsedOp.success && parsedOp.data.state === 'failed') {
      const errorMessage =
        parsedOp.data.error?.message ?? t('sessions.forkFailed', 'Unable to fork session');
      store.set(optimisticForkRegistryAtom, (prev) =>
        failOptimisticFork(prev, sessionId, errorMessage, 'worktree-saga')
      );
      toast.error(errorMessage);
      return;
    }
    if (!parsedOp.success && hasRealForkHistory) {
      store.set(optimisticForkRegistryAtom, (prev) => markOptimisticForkDocReady(prev, sessionId));
      return;
    }
    if (sessionDocSyncState === 'error' && !hasRealForkHistory) {
      const errorMessage = t(
        'sessions.forkOpenFailed',
        'Session forked, but its conversation could not be loaded'
      );
      store.set(optimisticForkRegistryAtom, (prev) =>
        failOptimisticFork(prev, sessionId, errorMessage, 'sync')
      );
      toast.error(errorMessage);
    }
  }, [
    hasRealForkHistory,
    optimisticFork,
    sessionDoc.forkOperation,
    sessionDocReady,
    sessionDocSyncState,
    sessionId,
    store,
    t,
  ]);

  const abortControllerRef = useRef<AbortController | null>(null);
  const sessionDocReadyRef = useRef(sessionDocReady);
  sessionDocReadyRef.current = sessionDocReady;
  const docReadyWaitersRef = useRef<Set<(ready: boolean) => void>>(new Set());

  useEffect(() => {
    const controller = new AbortController();
    abortControllerRef.current = controller;
    return () => {
      controller.abort();
      const waiters = [...docReadyWaitersRef.current];
      docReadyWaitersRef.current.clear();
      for (const resolve of waiters) resolve(false);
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
    if (current.status.kind === 'failed' || waitingForSendRef.current) return false;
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
  const failedErrorMessage =
    optimisticFork?.status.kind === 'failed' ? optimisticFork.status.errorMessage : null;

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

  useEffect(() => {
    setDirtyForkConfirmation(null);
  }, [rootSessionId]);

  const activeRecords = useMemo(() => Object.values(registry.active), [registry.active]);

  const activeWorktreeFork = useMemo(() => {
    const entry = registry.active[rootSessionId];
    return entry?.placement === 'worktree' ? entry : null;
  }, [registry.active, rootSessionId]);

  const optimisticTabSessions = useMemo(
    () =>
      activeRecords
        .filter(
          (record) =>
            record.placement === 'tab' &&
            record.sourceRootSessionId === rootSessionId &&
            !realChildAndSideSessionIds.has(record.targetSessionId)
        )
        .map((record) => record.optimisticMeta),
    [activeRecords, realChildAndSideSessionIds, rootSessionId]
  );

  const optimisticSideSessions = useMemo(
    () =>
      activeRecords
        .filter(
          (record) =>
            record.placement === 'side-panel' &&
            record.sourceRootSessionId === rootSessionId &&
            !realChildAndSideSessionIds.has(record.targetSessionId)
        )
        .map((record) => record.optimisticMeta),
    [activeRecords, realChildAndSideSessionIds, rootSessionId]
  );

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
      if (record.status.kind !== 'failed' && !map.has(record.sourceSessionId)) {
        map.set(record.sourceSessionId, record.sourceTurnId);
      }
    }
    return map;
  }, [activeRecords]);

  // Second readiness barrier: mark `metaReady` once real session metadata syncs.
  useEffect(() => {
    const readyTargets: SessionId[] = [];
    for (const record of activeRecords) {
      if (record.status.kind !== 'awaiting-ready' || record.status.metaReady) continue;
      const metaArrived =
        record.placement === 'worktree'
          ? record.targetSessionId === rootSessionId && hasRealRootMeta
          : realChildAndSideSessionIds.has(record.targetSessionId);
      if (metaArrived) {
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
  }, [activeRecords, hasRealRootMeta, realChildAndSideSessionIds, rootSessionId, setRegistry]);

  const startFork = useStableCallback(
    async (
      source: SessionMeta,
      turnId: string,
      placement: OptimisticForkPlacement = 'tab',
      options: {
        targetSessionId?: SessionId;
        sourceRootSessionId?: SessionId;
        acknowledgeDirtySource?: true;
        retry?: boolean;
        alreadyOnTargetRoute?: boolean;
      } = {}
    ) => {
      if (!runtime || !userId || !canForkSession(source)) return;
      const currentActive = store.get(optimisticForkRegistryAtom).active;
      const hasInFlightFromSource = Object.values(currentActive).some(
        (record) => record.sourceSessionId === source.id && record.status.kind !== 'failed'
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

      // If the user dismissed the optimistic fork while the RPC was in flight,
      // do not revive it or hijack navigation.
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
        if (placement === 'worktree' && !options.alreadyOnTargetRoute) {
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

      const metaAlreadyPresent =
        placement === 'worktree'
          ? targetSessionId === activeRouteSessionIdRef.current && hasRealRootMeta
          : realChildAndSideSessionIds.has(targetSessionId);
      setRegistry((prev) =>
        acceptOptimisticFork(prev, targetSessionId, { metaReady: metaAlreadyPresent })
      );

      if (
        placement === 'worktree' &&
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
    if (record.placement === 'worktree') {
      // A worktree saga persists a durable `failed` receipt on the old target
      // doc, so retrying MUST mint a fresh targetSessionId and carry over any
      // composer draft text the user already typed.
      const needsFreshId =
        record.status.kind === 'failed' && record.status.origin === 'worktree-saga';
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
    activeWorktreeFork,
    optimisticTabSessions,
    optimisticSideSessions,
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
