import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CodeCollabAllChangesScope, SessionId } from '@lody/shared';
import type { SessionFileMessageCode } from '@/lib/session-file-messages';
import { sessionFileProviderDiffResultToFileDiffData } from '@/lib/session-file-provider-diff';
import type { SessionFileProvider } from '@/lib/session-file-provider';
import type { FileDiffData } from './session-conversation-diff-types';
import {
  shouldRetrySessionProviderDiffErrorMessage,
  useSessionConversationDiffData,
} from './use-session-conversation-diff-data';
import { getSessionDiffErrorMessage } from '@/lib/session-diff-diagnostics';
import { useDiffViewport } from './use-diff-viewport';

const RETRY_DELAY_MS = 800;
const EMPTY_PATHS: string[] = [];
const EMPTY_DIFF_DATA: Record<string, FileDiffData> = {};

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    if (typeof window === 'undefined') {
      resolve();
      return;
    }
    window.setTimeout(resolve, ms);
  });

/**
 * Base ("All Changes") diff loader. Unlike {@link useSessionConversationDiffData}, which pulls
 * each file with its own gated Machine RPC, this fires ONE batched `getAllChangesDiff` request
 * that returns every changed file's current diff. Files the machine could not inline come back
 * `deferred` and are fetched via the shared per-file loader only near the viewport
 * (focus first, bounded). One request
 * means no per-file fan-out, no 1200ms trickle, and a clean single-request retry.
 *
 * Returns the same shape the diff panel consumes from the conversation hook, so the panel can
 * select between the two by `mode`.
 */
export function useSessionAllChangesDiffData({
  sessionId,
  filePaths,
  loadFilePaths,
  focusPath,
  fileProvider,
  fileProviderPending = false,
  enabled = true,
  scope = 'branch',
  refreshToken = 0,
  refreshTrigger = null,
  viewport,
}: {
  sessionId: SessionId;
  filePaths: string[];
  loadFilePaths?: string[];
  focusPath?: string | null;
  fileProvider?: SessionFileProvider | null;
  fileProviderPending?: boolean;
  enabled?: boolean;
  scope?: CodeCollabAllChangesScope;
  refreshToken?: number;
  refreshTrigger?: string | number | null;
  viewport?: Omit<Parameters<typeof useDiffViewport>[0], 'active' | 'paths'>;
}): {
  cacheKey: string | null;
  normalizedPaths: string[];
  resolvedByPath: Record<string, FileDiffData>;
  hasAllResolved: boolean;
  isDiffUnavailable: boolean;
  isPanelLoading: boolean;
  batchReady: boolean;
  base: string | null;
  unavailableScopeReason: 'not_a_git_worktree' | 'no_commits' | null;
  unavailableMessage: string | null;
  unavailableMessageCode: SessionFileMessageCode | null;
  viewport: ReturnType<typeof useDiffViewport>;
  reload: () => void;
  refreshing: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  coverage: 'partial' | 'complete' | 'limited';
  loadMore: () => void;
} {
  const normalizedInputPaths = useMemo(
    () => Array.from(new Set(filePaths.filter(Boolean))).toSorted((a, b) => a.localeCompare(b)),
    [filePaths]
  );
  const normalizedPathsKey = useMemo(
    () => JSON.stringify(normalizedInputPaths),
    [normalizedInputPaths]
  );

  const [reloadSeq, setReloadSeq] = useState(0);
  const [providerChangeSeq, setProviderChangeSeq] = useState(0);
  const [loadMoreLoading, setLoadMoreLoading] = useState(false);
  const selfUpdatingProviderRef = useRef(false);
  const loadMoreControllerRef = useRef<AbortController | null>(null);
  const refreshTriggerRef = useRef<string | number | null>(refreshTrigger);
  const reload = useCallback(() => setReloadSeq((value) => value + 1), []);
  useEffect(() => {
    if (!enabled || !fileProvider?.subscribeChangedFiles) return undefined;
    return fileProvider.subscribeChangedFiles(() => {
      if (selfUpdatingProviderRef.current) return;
      setProviderChangeSeq((value) => value + 1);
    });
  }, [enabled, fileProvider]);
  useEffect(() => {
    if (refreshTriggerRef.current === refreshTrigger) return;
    refreshTriggerRef.current = refreshTrigger;
    if (!enabled || !fileProvider?.supportsV3DiffList) return;
    reload();
  }, [enabled, fileProvider?.supportsV3DiffList, refreshTrigger, reload]);
  useEffect(() => {
    if (!enabled || !fileProvider?.supportsV3DiffList) return undefined;
    const handleVisibilityOrFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      reload();
    };
    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    return () => {
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
    };
  }, [enabled, fileProvider?.supportsV3DiffList, reload]);
  const [batch, setBatch] = useState<{
    reloadSeq: number;
    refreshToken: number;
    providerChangeSeq: number;
    provider: SessionFileProvider;
    pathsKey: string;
    scope: CodeCollabAllChangesScope;
    inline: Record<string, FileDiffData>;
    deferred: string[];
    entryPaths: string[];
    base: string | null;
    unavailableScopeReason: 'not_a_git_worktree' | 'no_commits' | null;
    unavailableMessage: string | null;
    unavailableMessageCode: SessionFileMessageCode | null;
  } | null>(null);
  const currentBatch =
    batch !== null && batch.provider === fileProvider && batch.scope === scope ? batch : null;
  const resultPathsKey = currentBatch
    ? JSON.stringify([...currentBatch.entryPaths].sort((a, b) => a.localeCompare(b)))
    : normalizedPathsKey;
  const normalizedPaths = useMemo<string[]>(() => JSON.parse(resultPathsKey), [resultPathsKey]);
  const batchViewport = useDiffViewport({
    active: enabled && viewport !== undefined,
    paths: normalizedPaths,
    priorityPath: viewport?.priorityPath ?? focusPath ?? null,
    scrollContainer: viewport?.scrollContainer ?? null,
    isPathOpen: viewport?.isPathOpen,
  });
  const viewportLoadPaths = viewport ? batchViewport.loadPaths : loadFilePaths;
  const deferredData = useSessionConversationDiffData({
    sessionId,
    mode: 'base',
    filePaths: currentBatch?.deferred ?? EMPTY_PATHS,
    loadFilePaths: viewportLoadPaths,
    priorityFilePath: focusPath,
    fileProvider,
    fileProviderPending,
    requestScope: currentBatch ?? undefined,
    allChangesScope: scope,
    enabled: enabled && currentBatch !== null && currentBatch.deferred.length > 0,
  });

  const resolvedByPath = useMemo(
    () =>
      currentBatch === null
        ? EMPTY_DIFF_DATA
        : {
            ...currentBatch.inline,
            ...Object.fromEntries(
              currentBatch.deferred.flatMap((path) => {
                const data = deferredData.resolvedByPath[path];
                return data ? [[path, data]] : [];
              })
            ),
          },
    [currentBatch, deferredData.resolvedByPath]
  );

  const previousResults = useRef({ fileProvider, scope, resolvedByPath });
  previousResults.current = { fileProvider, scope, resolvedByPath };

  // Keep focusPath out of the fetch deps (it only affects inline ordering, not the result set)
  // so changing the selected file does not re-fire the whole batch.
  const focusPathRef = useRef(focusPath);
  focusPathRef.current = focusPath;

  const canBatch = Boolean(fileProvider?.getAllChangesDiff);
  const isDiffUnavailable =
    !fileProviderPending && (!fileProvider || !canBatch) && normalizedPaths.length > 0;

  useEffect(() => {
    if (!enabled || !fileProvider?.getAllChangesDiff) {
      return undefined;
    }
    let cancelled = false;
    const controller = fileProvider.supportsCancellableDiffReads
      ? new AbortController()
      : undefined;
    const getAllChangesDiff = fileProvider.getAllChangesDiff.bind(fileProvider);

    const publish = (
      inline: Record<string, FileDiffData>,
      deferred: string[] = [],
      extra: {
        base?: string | null;
        unavailableScopeReason?: 'not_a_git_worktree' | 'no_commits' | null;
        unavailableMessage?: string | null;
        unavailableMessageCode?: SessionFileMessageCode | null;
      } = {}
    ): void => {
      if (!cancelled)
        setBatch({
          provider: fileProvider,
          reloadSeq,
          refreshToken,
          providerChangeSeq,
          pathsKey: normalizedPathsKey,
          scope,
          inline,
          deferred,
          entryPaths: [...Object.keys(inline), ...deferred],
          base: extra.base ?? null,
          unavailableScopeReason: extra.unavailableScopeReason ?? null,
          unavailableMessage: extra.unavailableMessage ?? null,
          unavailableMessageCode: extra.unavailableMessageCode ?? null,
        });
    };

    const run = async (): Promise<void> => {
      const focus = focusPathRef.current ?? undefined;
      const requestScope = scope === 'branch' ? undefined : scope;
      const callGetAllChanges = async () => {
        selfUpdatingProviderRef.current = true;
        try {
          return await (controller
            ? getAllChangesDiff(focus, requestScope, controller.signal)
            : getAllChangesDiff(focus, requestScope));
        } finally {
          selfUpdatingProviderRef.current = false;
        }
      };
      let result = await callGetAllChanges();
      if (
        !cancelled &&
        result.status === 'unavailable' &&
        shouldRetrySessionProviderDiffErrorMessage(result.message ?? result.reason)
      ) {
        await delay(RETRY_DELAY_MS);
        if (cancelled) return;
        result = await callGetAllChanges();
      }
      if (cancelled) return;

      if (result.status === 'unavailable') {
        if (scope === 'uncommitted') {
          publish({}, [], {
            unavailableScopeReason: result.scopeReason ?? null,
            unavailableMessage: result.message ?? null,
            unavailableMessageCode: result.messageCode ?? null,
          });
          return;
        }
        // Mark every expected path unavailable so the panel stops spinning.
        const next: Record<string, FileDiffData> = {};
        for (const path of normalizedInputPaths) {
          next[path] = sessionFileProviderDiffResultToFileDiffData({
            status: 'unavailable',
            path,
            reason: result.reason,
            ...(result.messageCode === undefined ? {} : { messageCode: result.messageCode }),
            ...(result.message === undefined ? {} : { message: result.message }),
          });
        }
        publish(next, [], {
          unavailableMessage: result.message ?? null,
          unavailableMessageCode: result.messageCode ?? null,
        });
        return;
      }

      const previous = previousResults.current;
      const reusable = (path: string, contentKey?: string): FileDiffData | undefined => {
        const data =
          previous.fileProvider === fileProvider && previous.scope === scope
            ? previous.resolvedByPath[path]
            : undefined;
        return contentKey && data && 'contentKey' in data && data.contentKey === contentKey
          ? data
          : undefined;
      };
      const deferredPaths: string[] = [];
      const next: Record<string, FileDiffData> = {};
      for (const entry of result.entries) {
        if (entry.diff.status === 'deferred') {
          const data = reusable(entry.path, entry.diff.contentKey);
          // Keep verified unchanged content and its hydrated context mounted.
          // A changed identity still gets a fresh loader under the new base.
          if (data) next[entry.path] = data;
          else deferredPaths.push(entry.path);
          continue;
        }
        next[entry.path] =
          reusable(entry.path, 'contentKey' in entry.diff ? entry.diff.contentKey : undefined) ??
          sessionFileProviderDiffResultToFileDiffData(entry.diff);
      }
      // The machine's current file set is authoritative; the synced index is a hint.
      if (cancelled) return;
      publish(next, deferredPaths, { base: result.base });
    };

    void run().catch((error: unknown) => {
      const message = getSessionDiffErrorMessage(error);
      publish(
        scope === 'branch'
          ? Object.fromEntries(
              normalizedInputPaths.map((path) => [path, { status: 'error', message }])
            )
          : {},
        [],
        { unavailableMessage: message }
      );
    });
    return () => {
      cancelled = true;
      controller?.abort();
    };
    // Refetch when the provider is rebuilt, its changed-file revision advances, the caller bumps
    // refreshToken, the path set changes, or the comparison scope changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    enabled,
    fileProvider,
    normalizedPathsKey,
    scope,
    reloadSeq,
    refreshToken,
    providerChangeSeq,
  ]);

  const activeLoadPaths = viewport ? batchViewport.loadPaths : (loadFilePaths ?? normalizedPaths);
  const hasAllResolved = useMemo(
    () => normalizedPaths.every((path) => Boolean(resolvedByPath[path])),
    [normalizedPaths, resolvedByPath]
  );
  const hasAllActiveResolved = useMemo(
    () => currentBatch !== null && activeLoadPaths.every((path) => Boolean(resolvedByPath[path])),
    [activeLoadPaths, currentBatch, resolvedByPath]
  );
  const isPanelLoading =
    normalizedPaths.length > 0 &&
    !isDiffUnavailable &&
    (viewport || loadFilePaths ? !hasAllActiveResolved : !hasAllResolved);
  const unavailableMessage = currentBatch?.unavailableMessage ?? null;
  const batchReady =
    currentBatch !== null &&
    unavailableMessage === null &&
    (currentBatch.unavailableScopeReason ?? null) === null;

  useEffect(
    () => () => {
      loadMoreControllerRef.current?.abort();
    },
    [enabled, fileProvider, scope]
  );

  const loadMore = useCallback(() => {
    if (!enabled || !fileProvider?.loadMoreAllChangesDiff) return;
    loadMoreControllerRef.current?.abort();
    const controller = new AbortController();
    loadMoreControllerRef.current = controller;
    setLoadMoreLoading(true);
    const requestScope = scope === 'branch' ? undefined : scope;
    void (async () => {
      selfUpdatingProviderRef.current = true;
      let result;
      try {
        result = await fileProvider.loadMoreAllChangesDiff!(requestScope, controller.signal);
      } finally {
        selfUpdatingProviderRef.current = false;
      }
      if (controller.signal.aborted) return;
      setLoadMoreLoading(false);
      if (result.status !== 'ready') {
        if (result.reason === 'permission-denied') {
          setBatch((previous) =>
            previous?.provider === fileProvider && previous.scope === scope
              ? {
                  ...previous,
                  inline: {},
                  deferred: [],
                  entryPaths: [],
                  unavailableMessage: result.message ?? result.reason,
                  unavailableMessageCode: result.messageCode ?? null,
                }
              : previous
          );
        }
        return;
      }
      const previous = previousResults.current;
      const reusable = (path: string, contentKey?: string): FileDiffData | undefined => {
        const data =
          previous.fileProvider === fileProvider && previous.scope === scope
            ? previous.resolvedByPath[path]
            : undefined;
        return contentKey && data && 'contentKey' in data && data.contentKey === contentKey
          ? data
          : undefined;
      };
      const deferredPaths: string[] = [];
      const next: Record<string, FileDiffData> = {};
      for (const entry of result.entries) {
        if (entry.diff.status === 'deferred') {
          const data = reusable(entry.path, entry.diff.contentKey);
          if (data) next[entry.path] = data;
          else deferredPaths.push(entry.path);
          continue;
        }
        next[entry.path] =
          reusable(entry.path, 'contentKey' in entry.diff ? entry.diff.contentKey : undefined) ??
          sessionFileProviderDiffResultToFileDiffData(entry.diff);
      }
      setBatch({
        provider: fileProvider,
        reloadSeq,
        refreshToken,
        providerChangeSeq,
        pathsKey: normalizedPathsKey,
        scope,
        inline: next,
        deferred: deferredPaths,
        entryPaths: [...Object.keys(next), ...deferredPaths],
        base: result.base ?? null,
        unavailableScopeReason: null,
        unavailableMessage: null,
        unavailableMessageCode: null,
      });
    })().catch(() => {
      if (!controller.signal.aborted) {
        setLoadMoreLoading(false);
      }
    });
  }, [
    enabled,
    fileProvider,
    normalizedPathsKey,
    providerChangeSeq,
    refreshToken,
    reloadSeq,
    scope,
  ]);

  const pagingState = fileProvider?.getAllChangesPagingState?.(scope) ?? null;

  return {
    cacheKey: null,
    normalizedPaths,
    resolvedByPath,
    hasAllResolved,
    isDiffUnavailable,
    isPanelLoading,
    batchReady,
    base: currentBatch?.base ?? null,
    unavailableScopeReason: currentBatch?.unavailableScopeReason ?? null,
    unavailableMessage,
    unavailableMessageCode: currentBatch?.unavailableMessageCode ?? null,
    viewport: batchViewport,
    reload,
    refreshing:
      enabled &&
      (currentBatch === null ||
        currentBatch.reloadSeq !== reloadSeq ||
        currentBatch.refreshToken !== refreshToken ||
        currentBatch.providerChangeSeq !== providerChangeSeq ||
        currentBatch.pathsKey !== normalizedPathsKey),
    hasMore: pagingState?.hasMore ?? false,
    loadingMore: loadMoreLoading || (pagingState?.loadingMore ?? false),
    coverage: pagingState?.coverage ?? (currentBatch ? 'complete' : 'partial'),
    loadMore,
  };
}
