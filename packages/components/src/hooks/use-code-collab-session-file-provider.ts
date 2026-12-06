import { localMachineIdAtom } from '@/atoms/local-probe';
import { collectFileDownload } from '@/lib/file-download';
import { useWorkspaceFeatureReason } from './use-workspace-feature';
import { useSessionWorkspacePath } from './use-session-workspace-path';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useAtomValue } from 'jotai';
import { selectAtom } from 'jotai/utils';
import {
  CODE_COLLAB_ON_DEMAND_QUERY_LIMITS,
  getMachineRoomId,
  getSessionRoomId,
  encodeSessionFilePath,
  getCodeCollabFileIndexFlockDocId,
  codeCollabFileIndexToSharedState,
  machineSupportsCodeCollabOnDemandQueries,
  type CodeCollabAllChangesScope,
  type CodeCollabFileSourceState,
  type CodeCollabRole,
  type CodeCollabV2AllChangesState,
  type CodeCollabV2Error,
  type CodeCollabV2FileIndexSnapshot,
  type CodeCollabV2FileIndexState,
  type CodeCollabV2FileTreeState,
  type MachineId,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import {
  buildSessionFileRootMounts,
  EMPTY_SESSION_FILE_ROOT_MOUNTS,
  getSessionFileRootMountsKey,
  remapSessionFileRecord,
  toSessionFileRequestPath,
  toSessionFileDisplayPath,
  type SessionFileRootMounts,
} from '@/lib/session-file-root-mounts';
import { machineMetaAtomFamily, sessionMetaAtomFamily } from '@/atoms/doc-meta';
import {
  type CodeCollabFileIndexCache,
  type CodeCollabFileIndexLoadState,
  type CodeCollabFileIndexResource,
} from '@/lib/code-collab-file-index-cache';
import { describeCodeCollabError, warnCodeCollab } from '@/lib/code-collab-debug';
import {
  CodeCollabSessionFileProvider,
  codeCollabFileTreeToSessionFileEntries,
  createCodeCollabSessionFileProviderTextState,
  resolveCodeCollabSessionFileProviderSourceState,
  type CodeCollabSessionFileProviderRuntime,
  type CodeCollabSessionFileProviderTextState,
} from '@/lib/code-collab-session-file-provider';
import type { SessionFileProvider, SessionFileProviderEntry } from '@/lib/session-file-provider';

export type CodeCollabSessionFileProviderStatus =
  | 'disabled'
  | 'checking'
  | 'loading'
  | 'ready'
  | 'empty'
  | 'unavailable'
  | 'error';

export type UseCodeCollabSessionFileProviderOptions = {
  readonly workspaceId?: WorkspaceId | string | null;
  readonly sessionId: SessionId | string;
  readonly enabled?: boolean;
  /**
   * When false and the machine supports `codeCollabOnDemandQueries`, skips
   * subscribing to the `:fi:` Flock and `code-collab/get-file-index` RPC,
   * serving searches, directory listings, path checks, and file opens on demand.
   */
  readonly acquireFileIndex?: boolean;
  readonly requestedRole?: CodeCollabRole;
  readonly httpBaseUrl?: string;
  readonly serverBaseUrl?: string;
  readonly machineId?: MachineId | string | null;
  readonly requestedByUserId?: string | null;
  readonly githubRepoFullName?: string | null;
  readonly debugLabel?: string;
};

export type UseCodeCollabSessionFileProviderResult = {
  readonly provider: SessionFileProvider | null;
  readonly status: CodeCollabSessionFileProviderStatus;
  readonly space: null;
  readonly role?: CodeCollabRole;
  readonly message?: string;
  readonly error?: unknown;
};

export const CODE_COLLAB_NO_OWNING_MACHINE_MESSAGE =
  'No CLI machine is available for this Code Collab session.';
export const CODE_COLLAB_UNSUPPORTED_SESSION_MESSAGE =
  'Code Collab v2 file browsing is not available for this session.';
export const CODE_COLLAB_CHECKING_MESSAGE = 'Checking Code Collab session...';
export const CODE_COLLAB_SHARED_STATE_LOADING_MESSAGE = 'Loading Code Collab shared file state...';

const disabledResult: UseCodeCollabSessionFileProviderResult = {
  provider: null,
  status: 'disabled',
  space: null,
};

export type CodeCollabV2MaterializedSharedState = {
  readonly fileTree: CodeCollabV2FileTreeState;
  readonly allChanges: CodeCollabV2AllChangesState;
  readonly generations?: Readonly<Record<string, string>>;
  readonly files: readonly SessionFileProviderEntry[];
  readonly filesByPath: ReadonlyMap<string, SessionFileProviderEntry>;
  readonly version: number;
  readonly snapshotVersion: number;
  readonly sourceState: CodeCollabFileSourceState;
  readonly updatedAtMs?: number;
  /** Which member mounts the display paths above were built with. */
  readonly mountsKey?: string;
};

function entriesByPath(
  files: readonly SessionFileProviderEntry[]
): ReadonlyMap<string, SessionFileProviderEntry> {
  const map = new Map<string, SessionFileProviderEntry>();
  for (const entry of files) map.set(entry.path, entry);
  return map;
}

export function materializeCodeCollabV2FileIndexForFileProvider(args: {
  readonly generations?: Readonly<Record<string, string>>;
  readonly fileIndex?: CodeCollabV2FileIndexState | null;
  readonly revision: number;
  readonly updatedAtMs?: number;
  readonly sourceState: CodeCollabFileSourceState;
  readonly previous?: CodeCollabV2MaterializedSharedState | null;
  /** Project group members outside the main directory, shown at their directory. */
  readonly mounts?: SessionFileRootMounts;
}): CodeCollabV2MaterializedSharedState | null {
  if (!args.fileIndex) return null;
  const mounts = args.mounts ?? EMPTY_SESSION_FILE_ROOT_MOUNTS;
  const mountsKey = getSessionFileRootMountsKey(mounts);
  if (
    args.previous?.snapshotVersion === args.revision &&
    args.previous.sourceState === args.sourceState &&
    args.previous.updatedAtMs === args.updatedAtMs &&
    args.previous.mountsKey === mountsKey
  ) {
    return args.previous;
  }

  const shared = codeCollabFileIndexToSharedState(args.fileIndex);
  // Member roots arrive as encoded keys; every surface below speaks display paths.
  const fileTree = remapSessionFileRecord(shared.fileTree, mounts);
  const allChanges = remapSessionFileRecord(shared.allChanges, mounts);
  // `codeCollabFileTreeToSessionFileEntries` already returns entries sorted by path.
  const files = codeCollabFileTreeToSessionFileEntries(fileTree, args.sourceState);
  const filesByPath = entriesByPath(files);
  return {
    fileTree,
    allChanges,
    generations: args.generations ? remapSessionFileRecord(args.generations, mounts) : undefined,
    files,
    filesByPath,
    version: args.revision,
    snapshotVersion: args.revision,
    sourceState: args.sourceState,
    updatedAtMs: args.updatedAtMs,
    mountsKey,
  };
}

type ProviderTextStateRef = {
  readonly key: string;
  readonly state: CodeCollabSessionFileProviderTextState;
};

type ProviderSharedStateRef = {
  readonly key: string;
  readonly resourceKey: object | null;
  readonly state: CodeCollabV2MaterializedSharedState | null;
};

const IDLE_FILE_INDEX_STATE = Object.freeze({ status: 'idle' as const });
const LOADING_FILE_INDEX_STATE = Object.freeze({ status: 'loading' as const });

type HookFileIndexLoadState = typeof IDLE_FILE_INDEX_STATE | CodeCollabFileIndexLoadState;

type FileIndexTargetPlane = 'local' | 'cloud';

type AcquiredFileIndexResource = {
  readonly requestKey: object;
  readonly cache: CodeCollabFileIndexCache;
  readonly flockDocId: string;
  readonly targetPlane: FileIndexTargetPlane;
  readonly resource: CodeCollabFileIndexResource;
};

type KeyedFileIndexLoadState = {
  readonly requestKey: object;
  readonly state: HookFileIndexLoadState;
};

type LocalCodeCollabFileIndexSnapshot = CodeCollabV2FileIndexSnapshot | CodeCollabV2Error | null;

const isCodeCollabFileIndexSnapshot = (
  result: LocalCodeCollabFileIndexSnapshot
): result is CodeCollabV2FileIndexSnapshot => result?.status === 'ok';

function codeCollabFileIndexErrorMessage(error: unknown): string {
  const codeCollabError = error as { readonly message?: unknown };
  return error instanceof Error
    ? error.message
    : typeof codeCollabError.message === 'string'
      ? codeCollabError.message
      : CODE_COLLAB_UNSUPPORTED_SESSION_MESSAGE;
}

function useCodeCollabFileIndexLoadState(args: {
  readonly enabled: boolean;
  readonly cache: CodeCollabFileIndexCache | null;
  readonly workspaceId: WorkspaceId | string | null | undefined;
  readonly ownerSessionId: SessionId;
  readonly prepareTarget?: () => Promise<FileIndexTargetPlane>;
  readonly loadLocalSnapshot?: () => Promise<LocalCodeCollabFileIndexSnapshot>;
}): HookFileIndexLoadState {
  const [acquired, setAcquired] = useState<AcquiredFileIndexResource | null>(null);
  const [fallbackState, setFallbackState] = useState<KeyedFileIndexLoadState | null>(null);
  const [acquireError, setAcquireError] = useState<KeyedFileIndexLoadState | null>(null);
  const { enabled, cache, workspaceId, ownerSessionId, prepareTarget, loadLocalSnapshot } = args;
  const flockDocId =
    enabled && workspaceId
      ? getCodeCollabFileIndexFlockDocId(workspaceId as WorkspaceId, ownerSessionId)
      : null;
  const requestKey = useMemo<object>(
    () => ({ cache, flockDocId, loadLocalSnapshot, prepareTarget }),
    [cache, flockDocId, loadLocalSnapshot, prepareTarget]
  );

  useEffect(() => {
    setAcquired(null);
    setAcquireError(null);
    if (!flockDocId || (!cache && !loadLocalSnapshot)) {
      setFallbackState({ requestKey, state: IDLE_FILE_INDEX_STATE });
      return undefined;
    }

    let cancelled = false;
    let release: (() => Promise<void>) | null = null;
    let targetPlane: FileIndexTargetPlane = 'cloud';
    let localSnapshotPublished = false;
    const releaseSafely = async (releaseLease: () => Promise<void>): Promise<void> => {
      try {
        await releaseLease();
      } catch (error) {
        warnCodeCollab('file-index cache lease release failed', {
          flockDocId,
          error: describeCodeCollabError(error),
        });
      }
    };

    setFallbackState({ requestKey, state: LOADING_FILE_INDEX_STATE });
    void (async () => {
      targetPlane = (await prepareTarget?.()) ?? 'cloud';
      if (cancelled) return;

      let localSnapshot: CodeCollabV2FileIndexSnapshot | null = null;
      if (targetPlane === 'local') {
        const result = await loadLocalSnapshot?.();
        if (cancelled) return;
        if (result == null) {
          throw new Error('Local Code Collab file-index snapshot is unavailable.');
        }
        if (!isCodeCollabFileIndexSnapshot(result)) {
          throw new Error(codeCollabFileIndexErrorMessage(result));
        }
        localSnapshot = result;
        localSnapshotPublished = true;
        setFallbackState({
          requestKey,
          state: {
            status: 'ready',
            snapshot: {
              resourceKey: requestKey,
              fileIndex: result.fileIndex,
              revision: 1,
              updatedAtMs: result.updatedAtMs,
            },
          },
        });
      }

      if (!cache) {
        if (targetPlane === 'local') return;
        throw new Error('Code Collab shared file state is unavailable.');
      }

      const lease = await cache.acquire(flockDocId);
      release = lease.release;
      if (cancelled) {
        await releaseSafely(lease.release);
        return;
      }
      if (localSnapshot) {
        lease.resource.seed(localSnapshot.fileIndex, localSnapshot.updatedAtMs);
      }
      setAcquired({ requestKey, cache, flockDocId, targetPlane, resource: lease.resource });
    })().catch(async (error: unknown) => {
      if (release) {
        const releaseLease = release;
        release = null;
        await releaseSafely(releaseLease);
      }
      if (cancelled) return;
      if (targetPlane === 'local' && localSnapshotPublished) {
        warnCodeCollab('file-index local flock subscription failed', {
          workspaceId,
          ownerSessionId,
          flockDocId,
          error: describeCodeCollabError(error),
        });
        return;
      }
      setAcquireError({ requestKey, state: { status: 'error', error } });
    });

    return () => {
      cancelled = true;
      if (release) void releaseSafely(release);
    };
  }, [
    cache,
    flockDocId,
    loadLocalSnapshot,
    ownerSessionId,
    prepareTarget,
    requestKey,
    workspaceId,
  ]);

  const activeResource = acquired?.requestKey === requestKey ? acquired : null;
  const subscribe = useCallback(
    (listener: () => void) => activeResource?.resource.subscribe(listener) ?? (() => undefined),
    [activeResource]
  );
  const getSnapshot = useCallback<() => HookFileIndexLoadState>(() => {
    if (!flockDocId) return IDLE_FILE_INDEX_STATE;
    const fallback =
      fallbackState?.requestKey === requestKey ? fallbackState.state : LOADING_FILE_INDEX_STATE;
    if (acquireError?.requestKey === requestKey) return acquireError.state;
    if (!activeResource) return fallback;
    const resourceState = activeResource.resource.getSnapshot();
    if (activeResource.targetPlane === 'local' && resourceState.status !== 'ready') {
      return fallback;
    }
    return resourceState;
  }, [acquireError, activeResource, fallbackState, flockDocId, requestKey]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useCodeCollabSessionFileProvider(
  options: UseCodeCollabSessionFileProviderOptions
): UseCodeCollabSessionFileProviderResult {
  const indexReason = useWorkspaceFeatureReason('code-collab-index');
  const indexAllowed = !indexReason;
  const localMachineId = useAtomValue(localMachineIdAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const sessionId = options.sessionId as SessionId;
  const sessionRoomId = getSessionRoomId(sessionId);
  const parentSessionId = useAtomValue(
    useMemo(
      () => selectAtom(sessionMetaAtomFamily(sessionRoomId), (meta) => meta?.parentSessionId),
      [sessionRoomId]
    )
  );
  const ownerSessionId = (parentSessionId ?? sessionId) as SessionId;
  const ownerMeta = useAtomValue(
    useMemo(
      () =>
        selectAtom(
          sessionMetaAtomFamily(getSessionRoomId(ownerSessionId)),
          (meta) => meta,
          (a, b) =>
            a?.id === b?.id &&
            a?.machineId === b?.machineId &&
            a?.parentSessionId === b?.parentSessionId &&
            a?.project === b?.project &&
            a?.isWorktree === b?.isWorktree &&
            a?.repoFullName === b?.repoFullName &&
            a?.projectRun === b?.projectRun
        ),
      [ownerSessionId]
    )
  );
  // Project group members outside the main directory (additional directory or
  // link) are separate roots; they are shown, searched and opened at their
  // directory name and split back into `rootId` at the transport.
  const ownerProjectRun = ownerMeta?.projectRun;
  const mounts = useMemo(() => buildSessionFileRootMounts(ownerProjectRun), [ownerProjectRun]);
  const desktopPreview = typeof window !== 'undefined' && window.__LODY_ELECTRON__ === true;
  const workspaceRoot = useSessionWorkspacePath(desktopPreview ? ownerMeta : null);
  const workspaceId = options.workspaceId ?? runtime?.workspaceId ?? null;
  const machineId = options.machineId as MachineId | null | undefined;
  const machineOnDemandSupported = useAtomValue(
    useMemo(
      () =>
        selectAtom(
          machineMetaAtomFamily(machineId ? getMachineRoomId(machineId) : '__none__'),
          (meta) => Boolean(meta && machineSupportsCodeCollabOnDemandQueries(meta))
        ),
      [machineId]
    )
  );
  const onDemandQueriesReady = Boolean(
    machineOnDemandSupported &&
    runtime?.requestCodeCollabSearchFiles &&
    runtime?.requestCodeCollabListDir &&
    runtime?.requestCodeCollabCheckPaths
  );
  const shouldAcquireFileIndex = options.acquireFileIndex !== false || !onDemandQueriesReady;
  const textStateRef = useRef<ProviderTextStateRef | null>(null);
  const sharedStateRef = useRef<ProviderSharedStateRef | null>(null);
  const providerInstanceRef = useRef<{
    readonly key: object;
    readonly provider: CodeCollabSessionFileProvider;
  } | null>(null);
  const textStateKey = [workspaceId ?? '', machineId ?? '', ownerSessionId, sessionId].join(
    '\u0000'
  );
  if (textStateRef.current?.key !== textStateKey) {
    textStateRef.current = {
      key: textStateKey,
      state: createCodeCollabSessionFileProviderTextState(),
    };
  }
  const providerTextState = textStateRef.current.state;
  useEffect(
    () => () => {
      providerTextState.diffBlobCache.clear();
    },
    [providerTextState]
  );
  useEffect(() => {
    if (options.enabled === false || !indexAllowed) {
      providerTextState.diffBlobCache.clear();
    }
  }, [providerTextState, options.enabled, indexAllowed]);
  const role = options.requestedRole ?? 'write';
  const sourceState = resolveCodeCollabSessionFileProviderSourceState(role);
  const prepareFileIndexTarget = useMemo(
    () =>
      runtime && machineId
        ? async () => await runtime.prepareSessionTarget(ownerSessionId, machineId)
        : undefined,
    [machineId, ownerSessionId, runtime]
  );
  const loadLocalFileIndexSnapshot = useMemo(
    () =>
      runtime && machineId
        ? async () =>
            await runtime.requestLocalCodeCollabFileIndex(
              machineId,
              { sessionId },
              { ownerSessionId }
            )
        : undefined,
    [machineId, ownerSessionId, runtime, sessionId]
  );
  const fileIndexLoadState = useCodeCollabFileIndexLoadState({
    enabled: indexAllowed && options.enabled !== false && shouldAcquireFileIndex && !!machineId,
    cache: runtime?.codeCollabFileIndexCache ?? null,
    workspaceId,
    ownerSessionId,
    prepareTarget: prepareFileIndexTarget,
    loadLocalSnapshot: loadLocalFileIndexSnapshot,
  });
  const fileIndexSnapshot =
    fileIndexLoadState.status === 'ready' ? fileIndexLoadState.snapshot : null;
  const sharedStateKey = [workspaceId ?? '', machineId ?? '', ownerSessionId, sourceState].join(
    '\u0000'
  );
  const previousSharedState =
    sharedStateRef.current?.key === sharedStateKey &&
    sharedStateRef.current.resourceKey === (fileIndexSnapshot?.resourceKey ?? null)
      ? sharedStateRef.current.state
      : null;
  const materializedSharedState = materializeCodeCollabV2FileIndexForFileProvider({
    generations: fileIndexSnapshot?.generations,
    fileIndex: fileIndexSnapshot?.fileIndex ?? null,
    revision: fileIndexSnapshot?.revision ?? 0,
    updatedAtMs: fileIndexSnapshot?.updatedAtMs,
    sourceState,
    previous: previousSharedState,
    mounts,
  });
  sharedStateRef.current = {
    key: sharedStateKey,
    resourceKey: fileIndexSnapshot?.resourceKey ?? null,
    state: materializedSharedState,
  };

  const rpcRuntime = useMemo<CodeCollabSessionFileProviderRuntime | undefined>(() => {
    if (options.enabled === false || !runtime || !machineId) return undefined;
    const requestedByUserId = options.requestedByUserId?.trim();
    const at = (path: string) => {
      const request = toSessionFileRequestPath(path, mounts);
      return request.rootId === undefined
        ? { path: request.path }
        : { path: request.path, rootId: request.rootId };
    };
    let nextIndexActivation = 0;
    let indexActivation: Promise<void> | undefined;
    const activateDiffIndex = async () => {
      // Index publication is an existing writer action, separate from pure blob reads.
      // Repeated diff activity renews its ten-minute watch without scanning per file.
      if (role === 'read' || Date.now() < nextIndexActivation) return;
      if (!indexActivation) {
        nextIndexActivation = Date.now() + 5_000;
        indexActivation = (async () => {
          const roots = [undefined, ...mounts.map((mount) => mount.rootId)];
          const results = await Promise.allSettled(
            roots.map((rootId) =>
              runtime.requestCodeCollabInitDirectory(
                machineId,
                { sessionId, path: '.', ...(rootId ? { rootId } : {}) },
                { ownerSessionId }
              )
            )
          );
          if (
            results.every(
              (result) => result.status === 'fulfilled' && result.value?.status === 'ok'
            )
          )
            nextIndexActivation = Date.now() + 5 * 60_000;
          else
            warnCodeCollab('diff-index-activation', {
              sessionId,
              message: 'Index activation failed.',
            });
        })().finally(() => {
          nextIndexActivation = Math.max(nextIndexActivation, Date.now() + 5_000);
          indexActivation = undefined;
        });
      }
      await indexActivation;
    };
    return {
      sessionId,
      diffBlobTransportOptions: async () => {
        const config = await runtime.getDiffBlobTransportOptions(machineId);
        if (config.supported)
          void activateDiffIndex().catch((error: unknown) =>
            warnCodeCollab('diff-index-activation', {
              sessionId,
              ...describeCodeCollabError(error),
            })
          );
        return config;
      },
      openDiffManifest: async (request) => {
        const selected = request.path ?? request.focusPath;
        const target = selected === undefined ? undefined : at(selected);
        const result = await runtime.requestCodeCollabOpenDiffManifest(
          machineId,
          {
            sessionId,
            ...request,
            ...(target === undefined
              ? {}
              : {
                  rootId:
                    request.path !== undefined && 'rootId' in target ? target.rootId : undefined,
                  ...(request.path === undefined
                    ? {
                        focusPath:
                          'rootId' in target && target.rootId
                            ? encodeSessionFilePath({
                                rootId: target.rootId,
                                relativePath: target.path,
                              })
                            : target.path,
                      }
                    : { path: target.path }),
                }),
          },
          { ownerSessionId }
        );
        if (result?.status === 'ok')
          return {
            ...result,
            entries: result.entries.map((entry) => ({
              ...entry,
              path: toSessionFileDisplayPath(
                entry.path.startsWith('\0')
                  ? entry.path
                  : request.path !== undefined && target && 'rootId' in target && target.rootId
                    ? encodeSessionFilePath({ rootId: target.rootId, relativePath: entry.path })
                    : entry.path,
                mounts
              ),
            })),
          };
        return result;
      },
      readDiffBlob: async (key, offset, length, filePath) => {
        const target = at(filePath);
        return await runtime.requestCodeCollabReadBlob(
          machineId,
          {
            sessionId,
            key,
            offset,
            length,
            ...('rootId' in target ? { rootId: target.rootId } : {}),
          },
          { ownerSessionId }
        );
      },
      downloadFile: (path, signal) =>
        collectFileDownload(
          (range) =>
            runtime.requestFileDownloadChunk(
              machineId,
              { sessionId, ...at(path), ...range },
              ownerSessionId
            ),
          signal
        ),
      previewFile: async (path, knownDigest) =>
        await runtime.requestFilePreview(
          machineId,
          { sessionId, ...at(path), ...(knownDigest === undefined ? {} : { knownDigest }) },
          { ownerSessionId, workspaceRoot }
        ),
      openText: async (path) =>
        await runtime.requestCodeCollabOpenText(
          machineId,
          { sessionId, ...at(path) },
          { ownerSessionId }
        ),
      refreshText: async (path, digest) =>
        await runtime.requestCodeCollabRefreshText(
          machineId,
          { sessionId, ...at(path), digest },
          { ownerSessionId }
        ),
      saveText: async (path, baseDigest, text, format) =>
        requestedByUserId
          ? await runtime.requestCodeCollabSaveText(
              machineId,
              {
                sessionId,
                requestedByUserId,
                ...at(path),
                baseDigest,
                text,
                ...(format === undefined ? {} : { format }),
              },
              { ownerSessionId }
            )
          : {
              status: 'error',
              code: 'permission_denied',
              message: 'Code Collab save requires a signed-in user.',
            },
      openCurrentDiff: async (path, scope: CodeCollabAllChangesScope | undefined) =>
        await runtime.requestCodeCollabOpenCurrentDiff(
          machineId,
          { sessionId, ...at(path), ...(scope === undefined ? {} : { scope }) },
          { ownerSessionId }
        ),
      openAllChangesDiff: async (focusPath, scope: CodeCollabAllChangesScope | undefined) => {
        const focus = focusPath === undefined ? undefined : at(focusPath);
        const rootIds = [undefined, ...mounts.map((mount) => mount.rootId)];
        const responses = await Promise.all(
          rootIds.map((rootId) =>
            runtime.requestCodeCollabOpenAllChangesDiff(
              machineId,
              {
                sessionId,
                ...(rootId === undefined ? {} : { rootId }),
                ...(scope === undefined ? {} : { scope }),
                ...(focus && focus.rootId === rootId ? { focusPath: focus.path } : {}),
              },
              { ownerSessionId }
            )
          )
        );
        const primary = responses[0];
        if (!primary || primary.status !== 'ok') return primary ?? null;
        const entries: typeof primary.entries = [];
        let truncated = false;
        for (const [index, response] of responses.entries()) {
          const rootId = rootIds[index];
          if (
            rootId &&
            scope === 'uncommitted' &&
            response?.status === 'unavailable' &&
            (response.reason === 'not_a_git_worktree' || response.reason === 'no_commits')
          )
            continue;
          if (!response || response.status !== 'ok') return response;
          for (const entry of response.entries) {
            const path = rootId
              ? encodeSessionFilePath({ rootId, relativePath: entry.path })
              : entry.path;
            entries.push({ ...entry, path: toSessionFileDisplayPath(path, mounts) });
          }
          truncated ||= response.truncated;
        }
        return { ...primary, entries, truncated };
      },
      openTurnDiff: async (path, turnId) =>
        await runtime.requestCodeCollabOpenTurnDiff(
          machineId,
          { sessionId, turnId, ...at(path) },
          { ownerSessionId }
        ),
      initDirectory: async (path) =>
        await runtime.requestCodeCollabInitDirectory(
          machineId,
          { sessionId, ...at(path) },
          { ownerSessionId }
        ),
      supportsOnDemandQueries: onDemandQueriesReady,
      searchFiles: onDemandQueriesReady
        ? async (query, limit) => {
            const boundedLimit = limit ?? CODE_COLLAB_ON_DEMAND_QUERY_LIMITS.defaultSearchLimit;
            const rootIds = [undefined, ...mounts.map((mount) => mount.rootId)];
            const responses = await Promise.all(
              rootIds.map((rootId) =>
                runtime.requestCodeCollabSearchFiles!(
                  machineId,
                  {
                    sessionId,
                    ...(rootId === undefined ? {} : { rootId }),
                    query,
                    limit: boundedLimit,
                  },
                  { ownerSessionId }
                )
              )
            );
            const primary = responses[0];
            if (!primary) return null;
            if (primary.status !== 'ok') return primary;
            if (responses.length === 1) return primary;
            const rootBuckets: Array<
              Array<{ readonly displayPath: string; readonly relativePath: string }>
            > = [
              primary.paths.map((relativePath) => ({ displayPath: relativePath, relativePath })),
            ];
            let truncated = primary.truncated;
            let partialFailure = false;
            for (let index = 1; index < responses.length; index += 1) {
              const response = responses[index];
              const rootId = rootIds[index];
              if (!rootId) continue;
              if (!response || response.status !== 'ok') {
                partialFailure = true;
                continue;
              }
              rootBuckets.push(
                response.paths.map((relativePath) => ({
                  displayPath: toSessionFileDisplayPath(
                    encodeSessionFilePath({ rootId, relativePath }),
                    mounts
                  ),
                  relativePath,
                }))
              );
              truncated ||= response.truncated;
            }
            const mergedPaths = mergeMultiRootSearchResults(rootBuckets, query, boundedLimit);
            const totalCandidates = rootBuckets.reduce((sum, bucket) => sum + bucket.length, 0);
            return {
              status: 'ok' as const,
              paths: mergedPaths,
              truncated: truncated || partialFailure || totalCandidates > boundedLimit,
            };
          }
        : undefined,
      listDir: onDemandQueriesReady
        ? async (dirPath, dirOptions) => {
            const target = at(dirPath);
            const response = await runtime.requestCodeCollabListDir!(
              machineId,
              {
                sessionId,
                ...target,
                ...(dirOptions?.cursor === undefined ? {} : { cursor: dirOptions.cursor }),
                ...(dirOptions?.limit === undefined ? {} : { limit: dirOptions.limit }),
              },
              { ownerSessionId }
            );
            if (!response || response.status !== 'ok') return response;
            const isRoot = !('rootId' in target) && (target.path === '' || target.path === '.');
            if (!isRoot || mounts.length === 0) return response;
            const existingNames = new Set(response.entries.map((entry) => entry.name));
            const extraMountDirs = mounts
              .map((mount) => mount.mountPath.split('/')[0])
              .filter((name): name is string => Boolean(name) && !existingNames.has(name));
            if (extraMountDirs.length === 0) return response;
            const uniqueMountDirs = [...new Set(extraMountDirs)];
            return {
              ...response,
              entries: [
                ...uniqueMountDirs.map((name) => ({ name, kind: 'dir' as const })),
                ...response.entries,
              ],
            };
          }
        : undefined,
      checkPaths: onDemandQueriesReady
        ? async (paths) => {
            if (paths.length === 0) return { status: 'ok' as const, existing: [] };
            if (mounts.length === 0) {
              return await runtime.requestCodeCollabCheckPaths!(
                machineId,
                { sessionId, paths: [...paths] },
                { ownerSessionId }
              );
            }
            const byRoot = new Map<
              string | undefined,
              { readonly requestPaths: string[]; readonly displayByRequest: Map<string, string[]> }
            >();
            for (const displayPath of paths) {
              const target = toSessionFileRequestPath(displayPath, mounts);
              let group = byRoot.get(target.rootId);
              if (!group) {
                group = { requestPaths: [], displayByRequest: new Map() };
                byRoot.set(target.rootId, group);
              }
              let list = group.displayByRequest.get(target.path);
              if (!list) {
                list = [];
                group.displayByRequest.set(target.path, list);
                group.requestPaths.push(target.path);
              }
              list.push(displayPath);
            }
            const results = await Promise.all(
              [...byRoot.entries()].map(async ([rootId, group]) => ({
                group,
                response: await runtime.requestCodeCollabCheckPaths!(
                  machineId,
                  {
                    sessionId,
                    ...(rootId === undefined ? {} : { rootId }),
                    paths: group.requestPaths,
                  },
                  { ownerSessionId }
                ),
              }))
            );
            const existing: string[] = [];
            const directories: string[] = [];
            let anyOk = false;
            for (const { group, response } of results) {
              if (!response || response.status !== 'ok') continue;
              anyOk = true;
              for (const reqPath of response.existing) {
                for (const displayPath of group.displayByRequest.get(reqPath) ?? []) {
                  existing.push(displayPath);
                }
              }
              for (const reqPath of response.directories ?? []) {
                for (const displayPath of group.displayByRequest.get(reqPath) ?? []) {
                  directories.push(displayPath);
                }
              }
            }
            if (!anyOk) return null;
            return {
              status: 'ok' as const,
              existing,
              ...(directories.length > 0 ? { directories } : {}),
            };
          }
        : undefined,
      lspDefinition: async (path, position) =>
        await runtime.requestCodeCollabLspDefinition(
          machineId,
          { sessionId, ...at(path), ...position },
          { ownerSessionId }
        ),
      lspReferences: async (path, position) =>
        await runtime.requestCodeCollabLspReferences(
          machineId,
          { sessionId, ...at(path), ...position },
          { ownerSessionId }
        ),
    };
  }, [
    machineId,
    mounts,
    onDemandQueriesReady,
    options.enabled,
    options.requestedByUserId,
    role,
    ownerSessionId,
    runtime,
    sessionId,
    workspaceRoot,
  ]);

  const providerInstanceKey = useMemo<object>(
    () => ({}),
    [
      indexAllowed,
      machineId,
      localMachineId,
      desktopPreview,
      providerTextState,
      role,
      rpcRuntime,
      sourceState,
    ]
  );

  const canCreateProvider = Boolean(
    (indexAllowed || (desktopPreview && machineId && machineId === localMachineId)) &&
    rpcRuntime &&
    (materializedSharedState || desktopPreview || onDemandQueriesReady)
  );

  const provider = useMemo<CodeCollabSessionFileProvider | null>(() => {
    if (!canCreateProvider || !rpcRuntime) {
      providerInstanceRef.current = null;
      return null;
    }
    if (providerInstanceRef.current?.key === providerInstanceKey) {
      return providerInstanceRef.current.provider;
    }
    const nextProvider = new CodeCollabSessionFileProvider({
      runtime: rpcRuntime,
      role,
      sourceState,
      files: materializedSharedState?.files ?? [],
      filesByPath: materializedSharedState?.filesByPath,
      allChanges: materializedSharedState?.allChanges ?? {},
      updatedAtMs: materializedSharedState?.updatedAtMs,
      textState: providerTextState,
      generations: materializedSharedState?.generations,
    });
    providerInstanceRef.current = { key: providerInstanceKey, provider: nextProvider };
    return nextProvider;
    // `materializedSharedState` is intentionally synced in place by the effect below
    // so Flock updates never replace the provider instance or reset downstream caches.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canCreateProvider, providerInstanceKey, providerTextState, role, rpcRuntime, sourceState]);

  useEffect(() => {
    if (!provider || !materializedSharedState) return;
    provider.updateSnapshot({
      files: materializedSharedState.files,
      filesByPath: materializedSharedState.filesByPath,
      allChanges: materializedSharedState.allChanges,
      generations: materializedSharedState.generations,
      updatedAtMs: materializedSharedState.updatedAtMs,
    });
  }, [materializedSharedState, provider]);

  return useMemo<UseCodeCollabSessionFileProviderResult>(() => {
    if (options.enabled === false) {
      return disabledResult;
    }
    if (indexReason) return { provider, status: 'unavailable', space: null, message: indexReason };
    if (!runtime) {
      return {
        provider: null,
        status: 'checking',
        space: null,
        message: CODE_COLLAB_CHECKING_MESSAGE,
      };
    }
    if (!machineId) {
      return {
        provider: null,
        status: 'unavailable',
        space: null,
        message: CODE_COLLAB_NO_OWNING_MACHINE_MESSAGE,
      };
    }
    const sharedState = materializedSharedState;
    if (sharedState && provider) {
      const fileCount = sharedState.files.length;
      return {
        provider,
        status: fileCount === 0 ? 'empty' : 'ready',
        space: null,
        role,
      };
    }
    if (!shouldAcquireFileIndex && onDemandQueriesReady && provider) {
      return {
        provider,
        status: 'ready',
        space: null,
        role,
      };
    }
    if (fileIndexLoadState.status === 'error') {
      return {
        provider,
        status: 'error',
        space: null,
        error: fileIndexLoadState.error,
        message: codeCollabFileIndexErrorMessage(fileIndexLoadState.error),
      };
    }

    return {
      provider,
      status: fileIndexLoadState.status === 'loading' ? 'loading' : 'checking',
      space: null,
      message: CODE_COLLAB_SHARED_STATE_LOADING_MESSAGE,
    };
  }, [
    indexReason,
    fileIndexLoadState,
    machineId,
    materializedSharedState,
    onDemandQueriesReady,
    options.enabled,
    provider,
    role,
    runtime,
    shouldAcquireFileIndex,
  ]);
}

function scoreMultiRootSearchHit(relativePath: string, normalizedQuery: string): number {
  const lowerPath = relativePath.toLowerCase();
  const slashIndex = lowerPath.lastIndexOf('/');
  const baseName = slashIndex === -1 ? lowerPath : lowerPath.slice(slashIndex + 1);
  if (baseName === normalizedQuery) return 1000;
  if (lowerPath === normalizedQuery) return 980;
  if (baseName.startsWith(normalizedQuery)) return 850 - Math.min(baseName.length, 100);
  if (baseName.includes(normalizedQuery)) return 700 - Math.min(baseName.length, 100);
  if (lowerPath.startsWith(normalizedQuery)) return 550 - Math.min(lowerPath.length, 100);
  if (lowerPath.includes(normalizedQuery)) return 400 - Math.min(lowerPath.length, 100);
  return 100;
}

function mergeMultiRootSearchResults(
  rootBuckets: ReadonlyArray<
    ReadonlyArray<{ readonly displayPath: string; readonly relativePath: string }>
  >,
  query: string,
  limit: number
): string[] {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) {
    const result: string[] = [];
    const seen = new Set<string>();
    let round = 0;
    while (result.length < limit) {
      let progressed = false;
      for (const bucket of rootBuckets) {
        const hit = bucket[round];
        if (!hit) continue;
        progressed = true;
        if (seen.has(hit.displayPath)) continue;
        seen.add(hit.displayPath);
        result.push(hit.displayPath);
        if (result.length >= limit) break;
      }
      if (!progressed) break;
      round += 1;
    }
    return result;
  }

  const scored: Array<{
    readonly displayPath: string;
    readonly score: number;
    readonly rank: number;
  }> = [];
  const seen = new Set<string>();
  for (const bucket of rootBuckets) {
    for (let rank = 0; rank < bucket.length; rank += 1) {
      const hit = bucket[rank]!;
      if (seen.has(hit.displayPath)) continue;
      seen.add(hit.displayPath);
      scored.push({
        displayPath: hit.displayPath,
        score: scoreMultiRootSearchHit(hit.relativePath, normalizedQuery),
        rank,
      });
    }
  }
  scored.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    if (left.rank !== right.rank) return left.rank - right.rank;
    return left.displayPath.localeCompare(right.displayPath);
  });
  return scored.slice(0, limit).map((item) => item.displayPath);
}
