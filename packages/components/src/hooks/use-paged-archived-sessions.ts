import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { selectAtom } from 'jotai/utils';
import {
  getSessionIdFromRoomId,
  getSessionRoomId,
  type MachineId,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import {
  archivedSessionListAtom,
  docMetaCacheScopeAtom,
  ownUnhydratedArchivedCountAtomFamily,
  unhydratedArchivedRoomsAtom,
} from '@/atoms/doc-meta';
import { workspaceContentModeAtom } from '@/atoms/workspace-content-mode';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { getMachineMetaMapAtom } from '@/atoms/machines';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import {
  ARCHIVE_SESSION_PAGE_SIZE,
  ensureArchiveTargetIndex,
  entryFromArchivedSessionMeta,
  readArchivedSession,
  readArchiveSessionIndex,
  refreshArchiveIndexRoom,
  saveArchiveSessionIndex,
  type ArchiveTargetIndexEntry,
} from '@/lib/archive-session-index';
import {
  filterSessionsByVisibility,
  isImportedIntoWorkspace,
  isSessionEditableToUser,
  isSessionReadShared,
  resolveSessionVisibilityState,
  type SessionListEntry,
} from '@/lib/session-visibility';
import {
  useResolvedWorkspaceScope,
  type WorkspaceScopeOptions,
} from './use-resolved-workspace-scope';
import { useSessionAccess } from './use-session-access';
import {
  useVisibleLocalProjectKeySet,
  useVisibleMachineIdSet,
} from './use-visible-session-metas';
import { useWorkspaceHistoryAccess } from './use-workspace-history-access';
import { usePlatform } from '@lody/platform/react';

export type ArchiveSortMode = 'newest' | 'oldest' | 'title';
export type ArchiveGroupMode = 'project' | 'flat';

export function useArchivedSessionSummaryCounts(options: WorkspaceScopeOptions = {}): {
  ownArchivedSessionCount: number;
  archivedSessionCountForEmptyCheck: number;
} {
  const scope = useResolvedWorkspaceScope(options);
  const workspaceHistoryReadable = useWorkspaceHistoryAccess(scope);
  const { views: readSharedSessions } = useSessionAccess(scope);
  const currentUserIdValue = useWorkspaceLocalAccountId();
  const currentUserId = scope.enabled ? currentUserIdValue : null;
  const ownUnhydratedCount = useAtomValue(
    ownUnhydratedArchivedCountAtomFamily(currentUserId ?? '')
  );
  const unhydratedRooms = useAtomValue(unhydratedArchivedRoomsAtom);

  const hydratedSummaryAtom = useMemo(
    () =>
      selectAtom(
        archivedSessionListAtom,
        (sessions) => {
          let ownCount = 0;
          for (const session of sessions) {
            if (currentUserId && session.userId === currentUserId) ownCount += 1;
          }
          return { total: sessions.length, ownCount };
        },
        (prev, next) => prev.total === next.total && prev.ownCount === next.ownCount
      ),
    [currentUserId]
  );
  const hydratedSummary = useAtomValue(hydratedSummaryAtom);

  return useMemo(() => {
    if (!scope.enabled) {
      return { ownArchivedSessionCount: 0, archivedSessionCountForEmptyCheck: 0 };
    }
    const ownArchivedSessionCount = ownUnhydratedCount + hydratedSummary.ownCount;
    if (ownArchivedSessionCount > 0) {
      return {
        ownArchivedSessionCount,
        archivedSessionCountForEmptyCheck: ownArchivedSessionCount,
      };
    }
    const totalArchived = unhydratedRooms.size + hydratedSummary.total;
    if (totalArchived === 0) {
      return { ownArchivedSessionCount: 0, archivedSessionCountForEmptyCheck: 0 };
    }
    if (workspaceHistoryReadable) {
      return { ownArchivedSessionCount: 0, archivedSessionCountForEmptyCheck: totalArchived };
    }
    for (const view of readSharedSessions.values()) {
      for (const sharedId of view.readSharedSessionIds) {
        if (unhydratedRooms.has(getSessionRoomId(sharedId as SessionId))) {
          return { ownArchivedSessionCount: 0, archivedSessionCountForEmptyCheck: 1 };
        }
      }
      if (currentUserId && view.memberReadSharedSessions) {
        for (const row of view.memberReadSharedSessions) {
          if (
            row.userId === currentUserId &&
            unhydratedRooms.has(getSessionRoomId(row.sessionId as SessionId))
          ) {
            return { ownArchivedSessionCount: 0, archivedSessionCountForEmptyCheck: 1 };
          }
        }
      }
    }
    return {
      ownArchivedSessionCount: 0,
      archivedSessionCountForEmptyCheck: hydratedSummary.total > 0 ? 1 : 0,
    };
  }, [
    currentUserId,
    hydratedSummary.ownCount,
    hydratedSummary.total,
    ownUnhydratedCount,
    readSharedSessions,
    scope.enabled,
    unhydratedRooms,
    workspaceHistoryReadable,
  ]);
}

function areSetsEqual<T>(left: ReadonlySet<T>, right: ReadonlySet<T>): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

function archiveGroupSortTuple(entry: ArchiveTargetIndexEntry): readonly [number, string] {
  if (entry.localProjectId && entry.machineId) {
    return [0, `local:${entry.machineId}:${entry.localProjectId}`];
  }
  if (entry.repoFullName) {
    return [1, entry.repoFullName];
  }
  return [2, '__chats__'];
}

function compareArchiveIndexEntries(
  a: ArchiveTargetIndexEntry,
  b: ArchiveTargetIndexEntry,
  sortMode: ArchiveSortMode,
  groupMode: ArchiveGroupMode
): number {
  if (groupMode === 'project') {
    const [aKind, aGroup] = archiveGroupSortTuple(a);
    const [bKind, bGroup] = archiveGroupSortTuple(b);
    if (aKind !== bKind) return aKind - bKind;
    if (aGroup !== bGroup) return aGroup.localeCompare(bGroup);
  }
  if (sortMode === 'title') {
    const cmp = a.title.localeCompare(b.title);
    return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
  }
  const delta =
    sortMode === 'newest' ? b.activityAt - a.activityAt : a.activityAt - b.activityAt;
  return delta !== 0 ? delta : a.id.localeCompare(b.id);
}

function matchesSearchIndexEntry(
  entry: ArchiveTargetIndexEntry,
  normalizedQuery: string,
  localProjectSearchByKey?: ReadonlyMap<string, string>
): boolean {
  if (!normalizedQuery) return true;
  if (
    entry.title.toLowerCase().includes(normalizedQuery) ||
    entry.repoFullName.toLowerCase().includes(normalizedQuery) ||
    entry.branchName.toLowerCase().includes(normalizedQuery) ||
    (entry.userId && entry.userId.toLowerCase().includes(normalizedQuery))
  ) {
    return true;
  }
  if (entry.localProjectId && entry.machineId && localProjectSearchByKey) {
    const extra = localProjectSearchByKey.get(`local:${entry.machineId}:${entry.localProjectId}`);
    if (extra && extra.includes(normalizedQuery)) return true;
  }
  return false;
}

export type UsePagedArchivedSessionsOptions = WorkspaceScopeOptions & {
  archiveScope?: 'my' | 'team';
  sortMode?: ArchiveSortMode;
  groupMode?: ArchiveGroupMode;
  searchQuery?: string;
  localProjectSearchByKey?: ReadonlyMap<string, string>;
};

export function usePagedArchivedSessions(options: UsePagedArchivedSessionsOptions = {}) {
  const {
    archiveScope = 'team',
    sortMode = 'newest',
    groupMode = 'flat',
    searchQuery = '',
    localProjectSearchByKey,
  } = options;
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const includeSearchFields =
    sortMode === 'title' || groupMode === 'project' || normalizedQuery.length > 0;

  const platform = usePlatform();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const docMetaScope = useAtomValue(docMetaCacheScopeAtom);
  const admission = useAtomValue(workspaceContentModeAtom);
  const localAccountId = useWorkspaceLocalAccountId();
  const localMachineId = useAtomValue(localMachineIdAtom);
  const machineMetaMap = useAtomValue(getMachineMetaMapAtom);
  const effectiveLocalProjectSearchByKey = useMemo(() => {
    if (localProjectSearchByKey) return localProjectSearchByKey;
    if (!normalizedQuery) return undefined;
    const map = new Map<string, string>();
    for (const [machineId, machine] of machineMetaMap) {
      for (const [projectId, proj] of Object.entries(machine.localProjects ?? {})) {
        const text = `${proj?.name ?? ''} ${proj?.rootPath ?? ''}`.toLowerCase();
        if (text.trim()) map.set(`local:${machineId}:${projectId}`, text);
      }
    }
    return map;
  }, [localProjectSearchByKey, machineMetaMap, normalizedQuery]);

  const admittedRuntime =
    !!runtime &&
    !!localAccountId &&
    runtime.accountId === localAccountId &&
    ((platform.sync.mode === 'local' && runtime.contentMode === 'plaintext') ||
      (admission?.accountId === localAccountId &&
        admission.workspaceId === runtime.workspaceId &&
        admission.workspaceSlug === runtime.workspaceSlug &&
        !!admission.descriptor &&
        'contentMode' in admission.descriptor &&
        admission.descriptor.contentMode === runtime.contentMode));

  const allowEarlyWarmPreview =
    admittedRuntime &&
    runtime.contentMode === 'plaintext' &&
    options.enabled !== false &&
    docMetaScope?.runtime === runtime &&
    !docMetaScope.ready;

  const scope = useResolvedWorkspaceScope({
    ...options,
    docMetaRequired: allowEarlyWarmPreview ? false : options.docMetaRequired,
  });
  const workspaceHistoryReadable = useWorkspaceHistoryAccess({
    ...options,
    docMetaRequired: allowEarlyWarmPreview ? false : options.docMetaRequired,
  });
  const { views: readSharedSessions, loading: sessionAccessLoading } = useSessionAccess(scope);
  const {
    visibleMachineIds,
    ownedMachineIds,
    isLoading: machineLoading,
  } = useVisibleMachineIdSet(scope);
  const { visibleLocalProjectKeys, isLoading: localProjectLoading } =
    useVisibleLocalProjectKeySet(scope);

  const hydratedArchived = useAtomValue(archivedSessionListAtom);
  const unhydratedRooms = useAtomValue(unhydratedArchivedRoomsAtom);
  const currentUserId = scope.enabled ? localAccountId : null;
  const accessLoading = machineLoading || localProjectLoading || sessionAccessLoading;

  const queryKey = `${runtime?.workspaceId ?? ''}:${archiveScope}:${sortMode}:${groupMode}:${normalizedQuery}`;
  const [pageState, setPageState] = useState<{ key: string; limit: number }>({
    key: queryKey,
    limit: ARCHIVE_SESSION_PAGE_SIZE,
  });
  const effectiveLimit = pageState.key === queryKey ? pageState.limit : ARCHIVE_SESSION_PAGE_SIZE;

  useEffect(() => {
    setPageState((prev) =>
      prev.key === queryKey ? prev : { key: queryKey, limit: ARCHIVE_SESSION_PAGE_SIZE }
    );
  }, [queryKey]);

  const [pagedResult, setPagedResult] = useState<{
    runtime: typeof runtime;
    sessions: SessionListEntry[];
    hasMore: boolean;
    loading: boolean;
    groupTotals: ReadonlyMap<string, number>;
  } | null>(null);
  const [watchTick, setWatchTick] = useState(0);

  const usePagedPath =
    scope.enabled &&
    !!runtime &&
    (unhydratedRooms.size > 0 || (allowEarlyWarmPreview && readArchiveSessionIndex(runtime).length > 0));

  useEffect(() => {
    if (!usePagedPath || !runtime) return undefined;
    const watch = runtime.repo.watch(
      (event) => {
        if (event.kind !== 'doc-metadata' && event.kind !== 'doc-existence-changed') return;
        if (!getSessionIdFromRoomId(event.docId)) return;
        refreshArchiveIndexRoom(runtime, event.docId, includeSearchFields);
        setWatchTick((n) => n + 1);
      },
      { kinds: ['doc-metadata', 'doc-existence-changed'] }
    );
    return () => watch.unsubscribe();
  }, [includeSearchFields, runtime, usePagedPath]);

  const hydratedById = useMemo(
    () => new Map(hydratedArchived.map((s) => [s.id, s])),
    [hydratedArchived]
  );

  useEffect(() => {
    if (!usePagedPath || !runtime) {
      setPagedResult(null);
      return undefined;
    }

    const controller = new AbortController();
    let closed = false;

    const isVisibleSession = (session: SessionMeta, byId: ReadonlyMap<string, SessionMeta>) =>
      resolveSessionVisibilityState(session, visibleMachineIds, visibleLocalProjectKeys, {
        machineVisibilityLoading: machineLoading,
        localProjectVisibilityLoading: localProjectLoading,
        currentUserId,
        workspaceHistoryReadable,
        ownedMachineIds,
        readSharedSessions,
        sessionsById: byId,
        workspaceId: scope.workspaceId,
      }) === 'visible';

    const passesArchiveScopeAndPrivacy = (entry: {
      userId?: string | null;
      machineId?: string | null;
      localProjectId?: string | null;
    }) => {
      if (archiveScope === 'my') {
        if (!currentUserId || entry.userId !== currentUserId) return false;
      }
      if (workspaceHistoryReadable) return true;
      if (!entry.localProjectId) return true;
      if (!currentUserId) return false;
      if (localMachineId && entry.machineId === localMachineId) return true;
      if (entry.machineId && ownedMachineIds.has(entry.machineId as MachineId)) return true;
      if (archiveScope === 'my' && entry.userId === currentUserId) return true;
      return false;
    };

    setPagedResult((prev) =>
      prev?.runtime === runtime ? { ...prev, loading: true } : null
    );

    void (async () => {
      try {
        // Fast warm first page on plaintext workspaces before full index finishes.
        if (
          runtime.contentMode === 'plaintext' &&
          admittedRuntime &&
          sortMode === 'newest' &&
          groupMode === 'flat' &&
          !normalizedQuery &&
          effectiveLimit <= ARCHIVE_SESSION_PAGE_SIZE
        ) {
          const warmIds = readArchiveSessionIndex(runtime);
          if (warmIds.length > 0) {
            const warmSessions: SessionListEntry[] = [];
            const warmMap = new Map<string, SessionMeta>(hydratedById);
            for (let i = 0; i < warmIds.length && warmSessions.length < effectiveLimit; i += 10) {
              if (closed) return;
              const chunk = warmIds.slice(i, i + 10);
              const loaded = await Promise.all(
                chunk.map(
                  async (id) =>
                    hydratedById.get(id) ??
                    (await readArchivedSession(runtime, id).catch(() => undefined))
                )
              );
              for (const meta of loaded) {
                if (!meta) continue;
                warmMap.set(meta.id, meta);
              }
              for (const meta of loaded) {
                if (!meta) continue;
                const entry = entryFromArchivedSessionMeta(meta);
                if (!passesArchiveScopeAndPrivacy(entry)) continue;
                if (!isVisibleSession(meta, warmMap)) continue;
                warmSessions.push({ ...meta, id: meta.id });
                if (warmSessions.length >= effectiveLimit) break;
              }
            }
            if (!closed && warmSessions.length > 0) {
              setPagedResult({
                runtime,
                sessions: warmSessions,
                hasMore: unhydratedRooms.size > warmSessions.length || warmIds.length > warmSessions.length,
                loading: unhydratedRooms.size > 0,
                groupTotals: new Map(),
              });
            }
          }
        }

        if (unhydratedRooms.size === 0 && !docMetaScope?.ready) return;

        const indexMap = await ensureArchiveTargetIndex(runtime, unhydratedRooms.keys(), {
          includeSearchFields,
          signal: controller.signal,
        });
        if (closed) return;

        const combinedById = new Map<SessionId, ArchiveTargetIndexEntry>();
        for (const [roomId, entry] of indexMap) {
          if (unhydratedRooms.has(roomId)) combinedById.set(entry.id, entry);
        }
        for (const session of hydratedArchived) {
          combinedById.set(session.id, entryFromArchivedSessionMeta(session));
        }

        // Persist top newest hints on admitted plaintext runtimes for fast subsequent Archive opens.
        if (runtime.contentMode === 'plaintext' && admittedRuntime && combinedById.size > 0) {
          const allEntries = [...combinedById.values()];
          allEntries.sort((a, b) => b.activityAt - a.activityAt || a.id.localeCompare(b.id));
          saveArchiveSessionIndex(
            runtime,
            allEntries.slice(0, 200).map((e) => ({
              id: e.id,
              isArchived: true,
              lastMessageAt: e.activityAt,
              createdAt: '',
            }))
          );
        }

        const openedChildrenByRoot = new Map<SessionId, ArchiveTargetIndexEntry[]>();
        for (const entry of combinedById.values()) {
          const rootId = entry.openedByRootSessionId ?? entry.openedBySessionId;
          if (rootId && rootId !== entry.id && combinedById.has(rootId)) {
            const list = openedChildrenByRoot.get(rootId);
            if (list) list.push(entry);
            else openedChildrenByRoot.set(rootId, [entry]);
          }
        }

        const matchingCandidates: ArchiveTargetIndexEntry[] = [];
        const groupTotals = new Map<string, number>();
        for (const entry of combinedById.values()) {
          if (!passesArchiveScopeAndPrivacy(entry)) continue;
          if (
            !matchesSearchIndexEntry(entry, normalizedQuery, effectiveLocalProjectSearchByKey)
          ) {
            continue;
          }
          matchingCandidates.push(entry);
          if (groupMode === 'project') {
            const [, groupKey] = archiveGroupSortTuple(entry);
            groupTotals.set(groupKey, (groupTotals.get(groupKey) ?? 0) + 1);
          }
        }

        matchingCandidates.sort((a, b) =>
          compareArchiveIndexEntries(a, b, sortMode, groupMode)
        );

        const hydratedMap = new Map<string, SessionMeta>(hydratedById);
        const verifiedRows: SessionListEntry[] = [];
        const includedIds = new Set<SessionId>();
        let cursor = 0;

        while (!closed && cursor < matchingCandidates.length && verifiedRows.length < effectiveLimit) {
          const batch = matchingCandidates.slice(cursor, cursor + 15);
          cursor += batch.length;
          const loaded = await Promise.all(
            batch.map(
              async (candidate) =>
                hydratedById.get(candidate.id) ??
                (await readArchivedSession(runtime, candidate.id).catch(() => undefined))
            )
          );
          if (closed) return;
          for (const meta of loaded) {
            if (meta) hydratedMap.set(meta.id, meta);
          }
          for (const meta of loaded) {
            if (!meta || includedIds.has(meta.id)) continue;
            const currentEntry = entryFromArchivedSessionMeta(meta);
            if (!passesArchiveScopeAndPrivacy(currentEntry)) continue;
            if (
              !matchesSearchIndexEntry(
                currentEntry,
                normalizedQuery,
                effectiveLocalProjectSearchByKey
              )
            ) {
              continue;
            }
            if (!isVisibleSession(meta, hydratedMap)) continue;
            includedIds.add(meta.id);
            verifiedRows.push({ ...meta, id: meta.id });

            const relatedChildren = openedChildrenByRoot.get(meta.id);
            if (relatedChildren?.length) {
              const childMetas = await Promise.all(
                relatedChildren.map(
                  async (child) =>
                    hydratedById.get(child.id) ??
                    (await readArchivedSession(runtime, child.id).catch(() => undefined))
                )
              );
              if (closed) return;
              for (const childMeta of childMetas) {
                if (!childMeta || includedIds.has(childMeta.id)) continue;
                hydratedMap.set(childMeta.id, childMeta);
                if (!isVisibleSession(childMeta, hydratedMap)) continue;
                includedIds.add(childMeta.id);
                verifiedRows.push({ ...childMeta, id: childMeta.id });
              }
            }

            if (verifiedRows.length >= effectiveLimit) break;
          }
        }

        if (!closed) {
          setPagedResult({
            runtime,
            sessions: verifiedRows,
            hasMore: cursor < matchingCandidates.length,
            loading: false,
            groupTotals,
          });
        }
      } catch {
        if (!closed) {
          setPagedResult((prev) =>
            prev?.runtime === runtime ? { ...prev, loading: false } : null
          );
        }
      }
    })();

    return () => {
      closed = true;
      controller.abort();
    };
  }, [
    admittedRuntime,
    archiveScope,
    currentUserId,
    docMetaScope?.ready,
    effectiveLimit,
    groupMode,
    hydratedArchived,
    hydratedById,
    includeSearchFields,
    localMachineId,
    localProjectLoading,
    effectiveLocalProjectSearchByKey,
    machineLoading,
    normalizedQuery,
    ownedMachineIds,
    readSharedSessions,
    runtime,
    scope.workspaceId,
    sortMode,
    unhydratedRooms,
    usePagedPath,
    visibleLocalProjectKeys,
    visibleMachineIds,
    watchTick,
    workspaceHistoryReadable,
  ]);

  const syncVisibleArchived = useMemo(
    () =>
      !usePagedPath && scope.enabled
        ? filterSessionsByVisibility(
            hydratedArchived,
            visibleMachineIds,
            visibleLocalProjectKeys,
            machineLoading,
            currentUserId,
            workspaceHistoryReadable,
            ownedMachineIds,
            readSharedSessions,
            hydratedById,
            scope.workspaceId
          )
        : [],
    [
      currentUserId,
      hydratedArchived,
      hydratedById,
      machineLoading,
      ownedMachineIds,
      readSharedSessions,
      scope.enabled,
       scope.workspaceId,
      usePagedPath,
      visibleLocalProjectKeys,
      visibleMachineIds,
      workspaceHistoryReadable,
    ]
  );

  const archivedSessions = usePagedPath
    ? pagedResult?.runtime === runtime
      ? pagedResult.sessions
      : []
    : syncVisibleArchived;

  const activeById = useMemo(
    () => new Map(archivedSessions.map((session) => [session.id, session])),
    [archivedSessions]
  );

  const prevHistoryOnlyRef = useRef(new Set<string>());
  const historyOnlySessionIds = useMemo(() => {
    const next = new Set(
      archivedSessions
        .filter(
          (session) =>
            (isSessionReadShared(session, readSharedSessions, activeById, currentUserId) ||
              (!!currentUserId && session.userId === currentUserId) ||
              isImportedIntoWorkspace(session, scope.workspaceId, currentUserId)) &&
            !isSessionEditableToUser(
              session,
              visibleMachineIds,
              visibleLocalProjectKeys,
              currentUserId,
              ownedMachineIds
            )
        )
        .map((session) => session.id)
    );
    if (areSetsEqual(prevHistoryOnlyRef.current, next)) return prevHistoryOnlyRef.current;
    prevHistoryOnlyRef.current = next;
    return next;
  }, [
    activeById,
    archivedSessions,
    currentUserId,
    ownedMachineIds,
    readSharedSessions,
    scope.workspaceId,
    visibleLocalProjectKeys,
    visibleMachineIds,
  ]);

  const hasMore = usePagedPath && pagedResult?.runtime === runtime ? pagedResult.hasMore : false;
  const pageLoading =
    usePagedPath && (pagedResult?.runtime !== runtime || pagedResult.loading);

  const loadMore = useCallback(() => {
    if (!hasMore || pageLoading) return;
    setPageState((prev) => ({
      key: queryKey,
      limit: (prev.key === queryKey ? prev.limit : ARCHIVE_SESSION_PAGE_SIZE) + ARCHIVE_SESSION_PAGE_SIZE,
    }));
  }, [hasMore, pageLoading, queryKey]);

  const groupTotals =
    usePagedPath && pagedResult?.runtime === runtime ? pagedResult.groupTotals : null;

  return {
    workspaceHistoryReadable,
    historyOnlySessionIds,
    archivedSessions,
    visibleMachineIds,
    visibleLocalProjectKeys,
    isLoading: accessLoading || pageLoading,
    hasMore,
    loadMore,
    groupTotals,
  };
}
