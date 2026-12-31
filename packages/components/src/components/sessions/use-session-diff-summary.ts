import { deriveSessionTurnFacts, type SessionTurnFacts } from './session-turn-facts';
import {
  normalizeFileDiff,
  type FileDiff,
  type SessionId,
  type SessionDiffStats,
} from '@lody/shared';
import { useAtomValue } from 'jotai';
import { useCallback, useEffect, useRef, useState } from 'react';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import {
  acquireConversationDerivation,
  loadedStart,
  type ConversationView,
} from '@/lib/conversation-view';
import type {
  SessionFileChangedFilesResult,
  SessionFileChangeEntry,
  SessionFileProvider,
} from '@/lib/session-file-provider';
import {
  areSessionDiffSummariesEqual,
  buildSessionDiffSummary,
  buildSessionDiffSummaryFromProviderChanges,
  EMPTY_SESSION_DIFF_SUMMARY,
  type SessionDiffSummary,
} from './session-diff-summary';

type SessionDiffSummaryState = {
  ready: boolean;
  synced: boolean;
  revision: number;
  source: 'initial' | 'fallback' | 'provider';
  summary: SessionDiffSummary;
  unavailableMessage?: string;
  liveDiffStat?: SessionDiffStats['allChange'];
  changesReady?: boolean;
  changesSynced?: boolean;
  changesUnavailableMessage?: string;
  changesHasMore?: boolean;
  changesLoadingMore?: boolean;
  changesIncomplete?: boolean;
  loadMoreChanges?: () => void;
  refreshChangesNow?: () => void;
};

const INITIAL_STATE: SessionDiffSummaryState = {
  ready: false,
  synced: false,
  revision: 0,
  source: 'initial',
  summary: EMPTY_SESSION_DIFF_SUMMARY,
};

const PROVIDER_DIFF_SUMMARY_MAX_ERROR_RETRIES = 2;
const PROVIDER_DIFF_SUMMARY_RETRY_DELAY_MS = 800;

type SessionHistoryInput = Parameters<typeof buildSessionDiffSummary>[0];
type SessionHistoryEntryInput = NonNullable<SessionHistoryInput>[number];

function getSessionHistoryEntryRole(entry: SessionHistoryEntryInput): string | undefined {
  const role = (entry as { readonly role?: unknown }).role;
  return typeof role === 'string' ? role : undefined;
}

function buildChangedFilesResultFromHistoryEntry(
  entry: SessionHistoryEntryInput
): SessionFileChangedFilesResult {
  const fileDiffs = normalizeHistoryEntryFileDiffs(entry);
  return {
    status: 'ready',
    files: fileDiffs.map((fileDiff) => ({
      path: fileDiff.filePath,
      kind: 'text',
      sourceState: 'historical-turn',
      add: fileDiff.add,
      del: fileDiff.del,
    })),
  };
}

function collectFileDiffsByTurnFromHistory(
  history: SessionHistoryInput
): Record<string, FileDiff[]> {
  const fileDiffsByTurn: Record<string, FileDiff[]> = {};
  for (const entry of history ?? []) {
    if (!entry?.id) continue;
    const fileDiffs = normalizeHistoryEntryFileDiffs(entry);
    if (fileDiffs.length > 0) {
      fileDiffsByTurn[entry.id] = fileDiffs;
    }
  }
  return fileDiffsByTurn;
}

function normalizeHistoryEntryFileDiffs(entry: SessionHistoryEntryInput): FileDiff[] {
  const rawDiffs = (entry as { readonly fileDiff?: unknown }).fileDiff;
  if (!Array.isArray(rawDiffs)) return [];
  return rawDiffs.flatMap((rawDiff) => {
    const normalized = normalizeFileDiff(rawDiff);
    return normalized === undefined ? [] : [normalized];
  });
}

/**
 * Per-turn diff inputs for the whole conversation in order, from a fact table
 * over the view: turns the background pass has not reached yet are absent and
 * appear as the pass completes.
 */
function collectDiffInputs(
  view: ConversationView,
  facts: ReadonlyMap<string, SessionTurnFacts>
): SessionTurnFacts[] {
  const entries: SessionTurnFacts[] = [];
  for (let i = loadedStart(view); i < view.turnCount; i += 1) {
    const row = view.index(i);
    const fact = row ? facts.get(row.id) : undefined;
    if (fact) entries.push(fact);
  }
  return entries;
}

/**
 * Windowed diff inputs for canonical server-indexed views: reads only turns
 * already hydrated in the window without calling `acquireDirectory()` or
 * walking the full history.
 */
function collectHydratedDiffInputs(view: ConversationView): SessionHistoryEntryInput[] {
  const entries: SessionHistoryEntryInput[] = [];
  for (let i = loadedStart(view); i < view.turnCount; i += 1) {
    const turn = view.turn(i);
    if (turn) entries.push(turn as SessionHistoryEntryInput);
  }
  return entries;
}

/** The diff-relevant identity of one turn. */
const diffInputEntryShape = (entry: SessionDiffInputEntry): unknown => [
  entry?.id ?? '',
  getSessionHistoryEntryRole(entry) ?? '',
  normalizeHistoryEntryFileDiffs(entry).map((fileDiff) => [
    fileDiff.filePath,
    fileDiff.add,
    fileDiff.del,
    fileDiff.cc === undefined
      ? null
      : [
          fileDiff.cc.v,
          fileDiff.cc.fileId,
          fileDiff.cc.baseOpId ?? '',
          fileDiff.cc.opId ?? '',
          fileDiff.cc.base ?? '',
          fileDiff.cc.deleted === true,
        ],
  ]),
];

export function computeSessionDiffInputsFingerprint(history: SessionHistoryInput): string {
  return JSON.stringify((history ?? []).map((entry) => diffInputEntryShape(entry)));
}

type SessionDiffInputEntry = NonNullable<SessionHistoryInput>[number];

/**
 * Per-entry serialization, memoized on the entry object.
 *
 * A fact is replaced only when its turn changed, so an unchanged entry keeps
 * its identity across passes and is never re-serialized.
 */
const diffInputEntryFingerprints = new WeakMap<object, string>();
const diffInputEntryFingerprint = (entry: SessionDiffInputEntry): string => {
  if (!entry || typeof entry !== 'object') return JSON.stringify(diffInputEntryShape(entry));
  const cached = diffInputEntryFingerprints.get(entry);
  if (cached !== undefined) return cached;
  const computed = JSON.stringify(diffInputEntryShape(entry));
  diffInputEntryFingerprints.set(entry, computed);
  return computed;
};

/**
 * Whether the diff-relevant content of the collected turns changed.
 *
 * Facts arrive at token rate while a turn streams and in chunks while the
 * background pass fills the conversation, so this runs once per frame over
 * every turn. Serializing the whole conversation to answer it cost a 144 KiB
 * string per frame on a 4,000-turn session; identical entries are now settled
 * by reference and only a replaced entry is serialized.
 */
export function sessionDiffInputsChanged(
  previous: SessionHistoryInput | undefined,
  next: SessionHistoryInput
): boolean {
  if (previous === undefined) return true;
  const before = previous ?? [];
  const after = next ?? [];
  if (before.length !== after.length) return true;
  for (let index = 0; index < after.length; index += 1) {
    const beforeEntry = before[index];
    const afterEntry = after[index];
    if (beforeEntry === afterEntry) continue;
    if (diffInputEntryFingerprint(beforeEntry) !== diffInputEntryFingerprint(afterEntry)) {
      return true;
    }
  }
  return false;
}

export function selectProviderDiffTurnIds(history: SessionHistoryInput): string[] {
  const turnIds: string[] = [];
  for (const entry of history ?? []) {
    if (!entry?.id) continue;
    const role = getSessionHistoryEntryRole(entry);
    if (role !== undefined && role !== 'assistant') continue;
    turnIds.push(entry.id);
  }
  return turnIds;
}

export function collectReadyProviderChangedFilesByTurn(
  changedFilesByTurnEntries: readonly (readonly [string, SessionFileChangedFilesResult])[]
): Record<string, readonly SessionFileChangeEntry[]> {
  const changedFilesByTurn: Record<string, readonly SessionFileChangeEntry[]> = {};
  for (const [turnId, changedFiles] of changedFilesByTurnEntries) {
    if (changedFiles.status === 'unavailable') {
      continue;
    }
    if (changedFiles.files.length > 0) {
      changedFilesByTurn[turnId] = changedFiles.files;
    }
  }
  return changedFilesByTurn;
}

export function buildProviderDiffSummaryFromChangedFileResults(
  allChangedFiles: SessionFileChangedFilesResult,
  changedFilesByTurnEntries: readonly (readonly [string, SessionFileChangedFilesResult])[],
  fileDiffsByTurn: Record<string, FileDiff[]> = {}
): {
  readonly summary: SessionDiffSummary;
  readonly unavailableMessage?: string;
} {
  const changedFilesByTurn = collectReadyProviderChangedFilesByTurn(changedFilesByTurnEntries);
  const summary = buildSessionDiffSummaryFromProviderChanges(
    allChangedFiles.status === 'ready' ? allChangedFiles.files : null,
    changedFilesByTurn,
    fileDiffsByTurn
  );

  if (allChangedFiles.status === 'unavailable') {
    return {
      summary,
      unavailableMessage: allChangedFiles.message ?? 'Code Collab diff summary is unavailable',
    };
  }

  return { summary };
}

export function shouldRetryProviderDiffSummaryMessage(message: string): boolean {
  return /\b(timeout|timed out|sync failed|connect request|network|fetch failed|failed to fetch|transient)\b/iu.test(
    message
  );
}

export function useSessionDiffSummary(
  sessionId: SessionId,
  options: {
    readonly fileProvider?: SessionFileProvider | null;
    readonly fileProviderPending?: boolean;
    readonly enabled?: boolean;
    readonly refreshChanges?: boolean;
    readonly refreshTrigger?: string | number;
  } = {}
): SessionDiffSummaryState {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const enabled = options.enabled ?? true;
  const fileProvider = options.fileProvider ?? null;
  const fileProviderPending = options.fileProviderPending ?? false;
  const providerModeActive = enabled && fileProvider !== null;
  const refreshChanges = options.refreshChanges ?? false;
  const refreshTrigger = options.refreshTrigger;
  const [state, setState] = useState<SessionDiffSummaryState>(INITIAL_STATE);
  const [liveRead, setLiveRead] = useState<{
    provider: SessionFileProvider;
    status: 'loading' | 'ready' | 'unavailable';
    message?: string;
  } | null>(null);
  const liveReadRef = useRef(liveRead);
  liveReadRef.current = liveRead;
  const activeRefreshSessionRef = useRef<{
    provider: SessionFileProvider;
    sessionId: SessionId;
    refreshChanges: boolean;
  } | null>(null);
  const [manualRefreshSeq, setManualRefreshSeq] = useState(0);
  const refreshChangesNow = useCallback(() => {
    setManualRefreshSeq((seq) => seq + 1);
  }, []);
  const [diffInputsVersion, setDiffInputsVersion] = useState(0);
  const [changedFilesRevision, setChangedFilesRevision] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    return fileProvider?.subscribeChangedFiles?.(() =>
      setChangedFilesRevision((value) => value + 1)
    );
  }, [enabled, fileProvider]);
  const historyRef = useRef<SessionHistoryInput>(undefined);
  /** The entries the last accepted pass produced, for the per-frame compare. */
  const diffInputsSeenRef = useRef<SessionHistoryInput | undefined>(undefined);
  const fileProviderRef = useRef<SessionFileProvider | null>(fileProvider);
  const providerSummaryRetryAttemptsRef = useRef(0);
  const providerSummaryRetryTimeoutRef = useRef<number | null>(null);
  const loadMoreControllerRef = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      loadMoreControllerRef.current?.abort();
    },
    [fileProvider, sessionId]
  );

  const loadMoreChanges = useCallback(() => {
    if (!fileProvider?.loadMoreChangedFiles) return;
    loadMoreControllerRef.current?.abort();
    const controller = new AbortController();
    loadMoreControllerRef.current = controller;
    void fileProvider
      .loadMoreChangedFiles(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        if (result.status !== 'ready') {
          if (result.reason === 'permission-denied') {
            setLiveRead({
              provider: fileProvider,
              status: 'unavailable',
              message: result.message ?? result.reason,
            });
          }
          return;
        }
        const summary = buildSessionDiffSummaryFromProviderChanges(result.files, undefined);
        setState((previous) => ({
          ...previous,
          ready: true,
          synced: true,
          source: 'provider',
          revision: previous.revision + 1,
          summary: {
            ...previous.summary,
            changeEntries: summary.changeEntries,
            changeFilePaths: summary.changeFilePaths,
          },
          unavailableMessage: undefined,
        }));
        setLiveRead({ provider: fileProvider, status: 'ready' });
        setChangedFilesRevision((revision) => revision + 1);
      })
      .catch(() => undefined);
  }, [fileProvider]);

  useEffect(() => {
    if (!enabled || !refreshChanges || fileProviderPending || !fileProvider) {
      activeRefreshSessionRef.current = null;
      return;
    }
    const refresh = fileProvider.refreshChangedFiles?.bind(fileProvider);
    if (!refresh) return;
    const isContinuation =
      activeRefreshSessionRef.current?.provider === fileProvider &&
      activeRefreshSessionRef.current.sessionId === sessionId &&
      activeRefreshSessionRef.current.refreshChanges === true;
    activeRefreshSessionRef.current = { provider: fileProvider, sessionId, refreshChanges: true };
    let active = true;
    let controller = new AbortController();
    const runRefresh = (preserveReadyView: boolean) => {
      if (!active) return;
      if (typeof document !== 'undefined' && document.hidden && preserveReadyView) return;
      controller.abort();
      controller = new AbortController();
      const activeController = controller;
      const alreadyReady =
        preserveReadyView &&
        liveReadRef.current?.provider === fileProvider &&
        liveReadRef.current.status === 'ready';
      if (!alreadyReady) {
        setLiveRead({ provider: fileProvider, status: 'loading' });
      }
      void (async () => {
        try {
          const result = await refresh(activeController.signal);
          if (activeController.signal.aborted || !active) return;
          if (result.status === 'unavailable') {
            if (!alreadyReady || result.reason === 'permission-denied') {
              setLiveRead({
                provider: fileProvider,
                status: 'unavailable',
                message: result.message ?? result.reason,
              });
            }
            return;
          }
          const summary = buildSessionDiffSummaryFromProviderChanges(result.files, undefined);
          setState((previous) => ({
            ...previous,
            ready: true,
            synced: true,
            source: 'provider',
            revision: previous.revision + 1,
            summary: {
              ...previous.summary,
              changeEntries: summary.changeEntries,
              changeFilePaths: summary.changeFilePaths,
            },
            unavailableMessage: undefined,
          }));
          setLiveRead({ provider: fileProvider, status: 'ready' });
          setChangedFilesRevision((revision) => revision + 1);
        } catch (error) {
          if (activeController.signal.aborted || !active) return;
          if (!alreadyReady) {
            setLiveRead({
              provider: fileProvider,
              status: 'unavailable',
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }
      })();
    };

    runRefresh(isContinuation);
    const onForeground = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      runRefresh(true);
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onForeground);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onForeground);
    }
    return () => {
      active = false;
      controller.abort();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onForeground);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onForeground);
      }
    };
  }, [
    enabled,
    refreshChanges,
    fileProvider,
    fileProviderPending,
    sessionId,
    refreshTrigger,
    manualRefreshSeq,
  ]);

  useEffect(() => {
    fileProviderRef.current = fileProvider;
  }, [fileProvider]);

  useEffect(() => {
    if (providerSummaryRetryTimeoutRef.current !== null) {
      window.clearTimeout(providerSummaryRetryTimeoutRef.current);
      providerSummaryRetryTimeoutRef.current = null;
    }
    providerSummaryRetryAttemptsRef.current = 0;
  }, [fileProvider, fileProviderPending, sessionId]);

  useEffect(
    () => () => {
      if (providerSummaryRetryTimeoutRef.current !== null) {
        window.clearTimeout(providerSummaryRetryTimeoutRef.current);
        providerSummaryRetryTimeoutRef.current = null;
      }
    },
    []
  );

  const shouldUpdateFallbackSummary = (): boolean => !fileProviderRef.current;

  useEffect(() => {
    if (!providerModeActive) {
      return;
    }
    setState((prev) => {
      if (
        !prev.ready &&
        prev.source === 'initial' &&
        areSessionDiffSummariesEqual(prev.summary, EMPTY_SESSION_DIFF_SUMMARY)
      ) {
        return prev;
      }
      return {
        ...prev,
        ready: false,
        source: 'initial',
        revision: prev.revision + 1,
        summary: EMPTY_SESSION_DIFF_SUMMARY,
        unavailableMessage: undefined,
      };
    });
  }, [providerModeActive, sessionId]);

  useEffect(() => {
    if (!enabled) {
      historyRef.current = undefined;
      diffInputsSeenRef.current = undefined;
      setState(INITIAL_STATE);
      return undefined;
    }

    // Live Changes does not depend on the optional conversation history reader.
    const history = historyRef.current ?? (fileProvider ? [] : undefined);
    if (!history) {
      return undefined;
    }

    if (!fileProvider) {
      if (!shouldUpdateFallbackSummary()) {
        return undefined;
      }
      const nextSummary = buildSessionDiffSummary(history);
      setState((prev) => {
        if (areSessionDiffSummariesEqual(prev.summary, nextSummary)) {
          if (prev.source === 'fallback') {
            return prev.unavailableMessage === undefined
              ? prev
              : { ...prev, unavailableMessage: undefined };
          }
          return { ...prev, source: 'fallback', unavailableMessage: undefined };
        }
        return {
          ...prev,
          ready: true,
          source: 'fallback',
          revision: prev.revision + 1,
          summary: nextSummary,
          unavailableMessage: undefined,
        };
      });
      return undefined;
    }

    let cancelled = false;
    void (async () => {
      try {
        const turnIds = selectProviderDiffTurnIds(history);
        const allChangedFiles = await fileProvider.listChangedFiles();
        const changedFilesByTurnEntries: (readonly [string, SessionFileChangedFilesResult])[] = [];
        for (const entry of history) {
          if (cancelled) {
            return;
          }
          if (!entry?.id || !turnIds.includes(entry.id)) continue;
          changedFilesByTurnEntries.push([
            entry.id,
            buildChangedFilesResultFromHistoryEntry(entry),
          ] as const);
        }
        if (cancelled) {
          return;
        }
        const providerSummaryResult = buildProviderDiffSummaryFromChangedFileResults(
          allChangedFiles,
          changedFilesByTurnEntries,
          collectFileDiffsByTurnFromHistory(history)
        );
        if (providerSummaryResult.unavailableMessage !== undefined) {
          const shouldRetry =
            shouldRetryProviderDiffSummaryMessage(providerSummaryResult.unavailableMessage) &&
            providerSummaryRetryAttemptsRef.current < PROVIDER_DIFF_SUMMARY_MAX_ERROR_RETRIES &&
            typeof window !== 'undefined';
          if (shouldRetry) {
            providerSummaryRetryAttemptsRef.current += 1;
            const attempt = providerSummaryRetryAttemptsRef.current;
            if (providerSummaryRetryTimeoutRef.current !== null) {
              window.clearTimeout(providerSummaryRetryTimeoutRef.current);
            }
            providerSummaryRetryTimeoutRef.current = window.setTimeout(() => {
              providerSummaryRetryTimeoutRef.current = null;
              if (!cancelled) {
                setDiffInputsVersion((prev) => prev + 1);
              }
            }, PROVIDER_DIFF_SUMMARY_RETRY_DELAY_MS * attempt);
            return;
          }
          setState((prev) => {
            const summaryChanged = !areSessionDiffSummariesEqual(
              prev.summary,
              providerSummaryResult.summary
            );
            if (
              prev.ready &&
              prev.source === 'provider' &&
              !summaryChanged &&
              prev.unavailableMessage === providerSummaryResult.unavailableMessage
            ) {
              return prev;
            }
            return {
              ...prev,
              ready: true,
              source: 'provider',
              revision: summaryChanged ? prev.revision + 1 : prev.revision,
              summary: summaryChanged ? providerSummaryResult.summary : prev.summary,
              unavailableMessage: providerSummaryResult.unavailableMessage,
            };
          });
          return;
        }

        if (providerSummaryRetryTimeoutRef.current !== null) {
          window.clearTimeout(providerSummaryRetryTimeoutRef.current);
          providerSummaryRetryTimeoutRef.current = null;
        }
        providerSummaryRetryAttemptsRef.current = 0;
        const nextSummary = providerSummaryResult.summary;
        const nextSource: SessionDiffSummaryState['source'] = 'provider';
        setState((prev) => {
          if (areSessionDiffSummariesEqual(prev.summary, nextSummary)) {
            if (prev.ready && prev.source === nextSource) {
              return prev.unavailableMessage === undefined
                ? prev
                : { ...prev, unavailableMessage: undefined };
            }
            return { ...prev, ready: true, source: nextSource, unavailableMessage: undefined };
          }
          return {
            ...prev,
            ready: true,
            source: nextSource,
            revision: prev.revision + 1,
            summary: nextSummary,
            unavailableMessage: undefined,
          };
        });
      } catch (error) {
        console.error('Failed to load provider diff summary', { sessionId, error });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    enabled,
    fileProvider,
    fileProviderPending,
    diffInputsVersion,
    changedFilesRevision,
    sessionId,
  ]);

  useEffect(() => {
    let cancelled = false;
    let acquiredStore = false;
    let releaseSync: (() => void) | null = null;
    let unsubscribe: (() => void) | null = null;
    let lease: ReturnType<typeof acquireConversationDerivation<SessionTurnFacts>> | null = null;
    let frame: number | null = null;

    historyRef.current = undefined;
    diffInputsSeenRef.current = undefined;
    setDiffInputsVersion((prev) => prev + 1);
    setState(INITIAL_STATE);

    if (!enabled || !runtime) {
      return () => {
        cancelled = true;
      };
    }

    void (async () => {
      try {
        const store = await runtime.acquireSessionStore(sessionId);
        acquiredStore = true;
        if (cancelled) {
          runtime.releaseSessionStoreRef(sessionId);
          acquiredStore = false;
          return;
        }
        releaseSync = store.acquireSync();

        const isCanonicalView = typeof store.history.readSessionFacts === 'function';
        const readHistoryInputs = (): SessionHistoryInput =>
          isCanonicalView
            ? collectHydratedDiffInputs(store.history)
            : (collectDiffInputs(store.history, lease!.table.facts) as never);

        if (!isCanonicalView) {
          lease = acquireConversationDerivation(store.history, deriveSessionTurnFacts);
        }

        const initialHistory = readHistoryInputs();
        historyRef.current = initialHistory;
        diffInputsSeenRef.current = initialHistory;
        setDiffInputsVersion((prev) => prev + 1);
        if (shouldUpdateFallbackSummary()) {
          const initialSummary = buildSessionDiffSummary(initialHistory);
          setState({
            ready: true,
            synced: false,
            source: 'fallback',
            revision: 0,
            summary: initialSummary,
            unavailableMessage: undefined,
          });
        }

        void store.firstSynced
          .then(() => {
            if (!cancelled) {
              setState((prev) => (prev.synced ? prev : { ...prev, synced: true }));
            }
          })
          .catch(() => {
            // ignore
          });

        const applyDerivedHistory = () => {
          frame = null;
          if (cancelled) return;
          const nextHistory = readHistoryInputs();
          if (!sessionDiffInputsChanged(diffInputsSeenRef.current, nextHistory)) {
            return;
          }
          diffInputsSeenRef.current = nextHistory;
          historyRef.current = nextHistory;
          setDiffInputsVersion((prev) => prev + 1);
          if (!shouldUpdateFallbackSummary()) {
            return;
          }
          const nextSummary = buildSessionDiffSummary(nextHistory);
          setState((prev) => {
            if (areSessionDiffSummariesEqual(prev.summary, nextSummary)) {
              if (prev.source === 'fallback') {
                return prev.unavailableMessage === undefined
                  ? prev
                  : { ...prev, unavailableMessage: undefined };
              }
              return { ...prev, source: 'fallback', unavailableMessage: undefined };
            }
            return {
              ...prev,
              source: 'fallback',
              revision: prev.revision + 1,
              summary: nextSummary,
              unavailableMessage: undefined,
            };
          });
        };
        const scheduleApply = () => {
          if (frame === null) frame = requestAnimationFrame(applyDerivedHistory);
        };
        // Facts change at token rate while a turn streams; refresh once per frame.
        unsubscribe = isCanonicalView
          ? store.history.subscribe(scheduleApply)
          : lease!.table.subscribe(scheduleApply);
      } catch (error) {
        console.error('Failed to load session diff summary', { sessionId, error });
      }
    })();

    return () => {
      cancelled = true;
      if (frame !== null) {
        cancelAnimationFrame(frame);
        frame = null;
      }
      lease?.release();
      if (unsubscribe) {
        unsubscribe();
      }
      if (releaseSync) {
        releaseSync();
      }
      if (acquiredStore) {
        runtime.releaseSessionStoreRef(sessionId);
      }
    };
  }, [enabled, runtime, sessionId]);

  if (fileProvider !== null && state.source !== 'provider') {
    return {
      ...state,
      ready: false,
      source: 'initial',
      summary: EMPTY_SESSION_DIFF_SUMMARY,
      unavailableMessage: undefined,
    };
  }

  const currentLiveRead = liveRead?.provider === fileProvider ? liveRead : null;
  const pagingState = fileProvider?.getChangedFilesPagingState?.() ?? null;
  const pagingFields = {
    ...(pagingState?.hasMore ? { changesHasMore: true, loadMoreChanges } : {}),
    ...(pagingState?.loadingMore ? { changesLoadingMore: true } : {}),
    ...(pagingState && !pagingState.isComplete ? { changesIncomplete: true } : {}),
    ...(fileProvider?.refreshChangedFiles ? { refreshChangesNow } : {}),
  };

  if (refreshChanges && fileProvider?.refreshChangedFiles && currentLiveRead?.status !== 'ready') {
    return {
      ...state,
      ...pagingFields,
      changesReady: currentLiveRead?.status === 'unavailable',
      changesSynced: true,
      changesUnavailableMessage: currentLiveRead?.message,
    };
  }
  if (currentLiveRead?.status === 'ready') {
    if (pagingState && !pagingState.isComplete) {
      return {
        ...state,
        ...pagingFields,
      };
    }
    let add = 0;
    let del = 0;
    for (const entry of state.summary.changeEntries) {
      if (entry.add === undefined || entry.del === undefined)
        return {
          ...state,
          ...pagingFields,
          liveDiffStat: { add: 0, del: 0, files: state.summary.changeEntries.length },
        };
      add += entry.add;
      del += entry.del;
    }
    return {
      ...state,
      ...pagingFields,
      liveDiffStat: { add, del, files: state.summary.changeEntries.length },
    };
  }
  return {
    ...state,
    ...pagingFields,
  };
}
