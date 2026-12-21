import { localMachineIdAtom } from '@/atoms/local-probe';
import { useWorkspaceFeatureReason } from './use-workspace-feature';
import { useSessionWorkspacePath } from './use-session-workspace-path';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useAtomValue } from 'jotai';
import { selectAtom } from 'jotai/utils';
import {
  getMachineRoomId,
  getSessionRoomId,
  encodeSessionFilePath,
  getCodeCollabFileIndexFlockDocId,
  codeCollabFileIndexToSharedState,
  machineSupportsCodeCollabOnDemandQueries,
  machineSupportsProtocolCapability,
  MACHINE_PROTOCOL_CAPABILITIES,
  machineSupportsCodeCollabV3Feature,
  machineSupportsCodeCollabV3LocalBrowse,
  machineSupportsCodeCollabV3LocalDiffList,
  machineSupportsCodeCollabV3LocalFiles,
  machineSupportsCodeCollabV3LocalDiff,
  machineSupportsCodeCollabV3LocalSave,
  type CodeCollabAllChangesScope,
  type CodeCollabFileSourceState,
  type CodeCollabRole,
  type CodeCollabV3Plane,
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
import { jsonValueEqual } from '@/lib/json-value-equal';
import {
  checkMultiRootSessionPaths,
  listMultiRootSessionDir,
  searchMultiRootSessionFiles,
} from '@/lib/code-collab-on-demand';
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
import { CodeCollabV3ContextClient, type CodeCollabV3ContextOk } from '@/lib/code-collab-v3';
import { parseTrustedE2eeCodeCollabV3SnapshotFromMachineMeta } from '@lody/shared/e2ee-rpc';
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
   * When false and the machine supports `codeCollabOnDemandQueries` or local v3
   * Browse, skips subscribing to the `:fi:` Flock and `code-collab/get-file-index`
   * RPC, serving searches, directory listings, path checks, and file opens on demand.
   */
  readonly acquireFileIndex?: boolean;
  /**
   * Optional fine-grained flags for whether the caller needs Files/Browse vs
   * Changes/Diff from FI when the host only supports one v3 capability.
   */
  readonly acquireBrowseIndex?: boolean;
  readonly acquireDiffIndex?: boolean;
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
  readonly handshakePending?: boolean;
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
  readonly runtime: object | null;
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

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

export function useMachineOnDemandQueriesSupported(
  machineId: MachineId | string | null | undefined
): boolean {
  return useAtomValue(
    useMemo(
      () =>
        selectAtom(
          machineMetaAtomFamily(machineId ? getMachineRoomId(machineId as MachineId) : '__none__'),
          (meta) => Boolean(meta && machineSupportsCodeCollabOnDemandQueries(meta))
        ),
      [machineId]
    )
  );
}

type V3HandshakeState =
  | { readonly status: 'idle'; readonly key: object }
  | { readonly status: 'checking'; readonly key: object }
  | {
      readonly status: 'settled';
      readonly key: object;
      readonly targetPlane: FileIndexTargetPlane;
      readonly v3Plane: CodeCollabV3Plane;
      readonly context: CodeCollabV3ContextOk | null;
    }
  | { readonly status: 'error'; readonly key: object; readonly error: unknown };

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
            jsonValueEqual(a?.project, b?.project) &&
            a?.isWorktree === b?.isWorktree &&
            a?.repoFullName === b?.repoFullName &&
            jsonValueEqual(a?.projectRun, b?.projectRun)
        ),
      [ownerSessionId]
    )
  );
  // Project group members outside the main directory (additional directory or
  // link) are separate roots; they are shown, searched and opened at their
  // directory name and split back into `rootId` at the transport.
  const ownerProjectRun = ownerMeta?.projectRun;
  const mountsRef = useRef<{
    readonly key: string;
    readonly mounts: SessionFileRootMounts;
  }>({ key: '', mounts: EMPTY_SESSION_FILE_ROOT_MOUNTS });
  const nextMounts = useMemo(() => buildSessionFileRootMounts(ownerProjectRun), [ownerProjectRun]);
  const nextMountsKey = getSessionFileRootMountsKey(nextMounts);
  if (mountsRef.current.key !== nextMountsKey) {
    mountsRef.current = { key: nextMountsKey, mounts: nextMounts };
  }
  const mounts = mountsRef.current.mounts;
  const desktopPreview = typeof window !== 'undefined' && window.__LODY_ELECTRON__ === true;
  const workspaceRoot = useSessionWorkspacePath(desktopPreview ? ownerMeta : null);
  const workspaceId = options.workspaceId ?? runtime?.workspaceId ?? null;
  const machineId = options.machineId as MachineId | null | undefined;
  const machineOnDemandSupported = useMachineOnDemandQueriesSupported(machineId);
  const onDemandQueriesReady = Boolean(
    machineOnDemandSupported &&
    runtime?.requestCodeCollabSearchFiles &&
    runtime?.requestCodeCollabListDir &&
    runtime?.requestCodeCollabCheckPaths
  );
  const machineHasDiffBlobs = useAtomValue(
    useMemo(
      () =>
        selectAtom(
          machineMetaAtomFamily(machineId ? getMachineRoomId(machineId as MachineId) : '__none__'),
          (meta) =>
            machineSupportsProtocolCapability(
              meta,
              MACHINE_PROTOCOL_CAPABILITIES.codeCollabDiffBlobs
            )
        ),
      [machineId]
    )
  );
  const v2RpcListsReady = onDemandQueriesReady && machineHasDiffBlobs;
  const textStateRef = useRef<ProviderTextStateRef | null>(null);
  const sharedStateRef = useRef<ProviderSharedStateRef | null>(null);
  const providerInstanceRef = useRef<{
    readonly key: object;
    readonly provider: CodeCollabSessionFileProvider;
  } | null>(null);
  const streamsAccess =
    runtime?.streamsContent?.mode === 'plaintext' && workspaceId === runtime.workspaceId
      ? runtime.streamsCodeCollabAccess
      : undefined;
  const streamsEpoch = useSyncExternalStore(
    useCallback(
      (listener: () => void) => streamsAccess?.subscribe(listener) ?? (() => undefined),
      [streamsAccess]
    ),
    useCallback(
      () => (machineId ? (streamsAccess?.getEpoch(machineId) ?? 0) : 0),
      [streamsAccess, machineId]
    ),
    () => 0
  );
  const textStateKey = [
    runtime?.accountId ?? '',
    streamsEpoch,
    workspaceId ?? '',
    machineId ?? '',
    ownerSessionId,
    sessionId,
  ].join('\u0000');
  if (textStateRef.current?.key !== textStateKey || textStateRef.current.runtime !== runtime) {
    textStateRef.current = {
      runtime,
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

  const subscribeProtectedMemberRole = useCallback(
    (listener: () => void) =>
      runtime?.protectedMemberRole?.subscribe(listener) ?? (() => undefined),
    [runtime]
  );
  const getProtectedMemberRole = useCallback(
    () => runtime?.protectedMemberRole?.get() ?? null,
    [runtime]
  );
  const protectedMemberRole = useSyncExternalStore(
    subscribeProtectedMemberRole,
    getProtectedMemberRole,
    getProtectedMemberRole
  );
  const e2eeV3ReadMetaKey = useAtomValue(
    useMemo(
      () =>
        selectAtom(
          machineMetaAtomFamily(machineId ? getMachineRoomId(machineId as MachineId) : '__none__'),
          (meta) => {
            const snap = parseTrustedE2eeCodeCollabV3SnapshotFromMachineMeta(meta, {
              saveExecutionReady: true,
            });
            if (!snap) return '';
            return `${snap.hostInstance}:${snap.capabilityGeneration}:${snap.capabilities.codeCollabV3E2eeBrowse ?? 0}:${snap.capabilities.codeCollabV3E2eeFiles ?? 0}:${snap.capabilities.codeCollabV3E2eeDiffList ?? 0}:${snap.capabilities.codeCollabV3E2eeDiff ?? 0}:${snap.capabilities.codeCollabV3E2eeSave ?? 0}`;
          }
        ),
      [machineId]
    )
  );
  const supportsE2eeV3ReadProbe = Boolean(
    runtime &&
    runtime.streamsContent?.mode === 'protected' &&
    runtime.protectedRpcAvailable &&
    (protectedMemberRole === 'owner' ||
      protectedMemberRole === 'admin' ||
      protectedMemberRole === 'member' ||
      protectedMemberRole === 'guest') &&
    typeof runtime.requestCodeCollabV3Context === 'function' &&
    typeof runtime.requestCodeCollabV3Query === 'function' &&
    typeof runtime.requestCodeCollabV3Diff === 'function'
  );
  const supportsStreamsV3ReadProbe = Boolean(
    streamsAccess &&
    runtime?.requestCodeCollabV3Context &&
    runtime.requestCodeCollabV3Query &&
    runtime.requestCodeCollabV3Diff
  );
  const supportsV3ContextProbe = Boolean(
    runtime &&
    (typeof runtime.requestLocalCodeCollabV3Context === 'function' ||
      supportsE2eeV3ReadProbe ||
      supportsStreamsV3ReadProbe)
  );
  const probeEnabled = options.enabled !== false && indexAllowed && supportsV3ContextProbe;
  const handshakeKey = useMemo(
    () => ({
      runtime,
      textStateKey,
      probeEnabled,
      protectedMemberRole,
      supportsE2eeV3ReadProbe,
      e2eeV3ReadMetaKey: supportsE2eeV3ReadProbe ? e2eeV3ReadMetaKey : '',
    }),
    [
      runtime,
      textStateKey,
      probeEnabled,
      protectedMemberRole,
      supportsE2eeV3ReadProbe,
      e2eeV3ReadMetaKey,
    ]
  );
  const [v3HandshakeState, setV3HandshakeState] = useState<V3HandshakeState>(() => ({
    status: 'idle',
    key: handshakeKey,
  }));
  const v3HandshakeRef = useRef<{
    readonly key: object;
    readonly planePromise?: Promise<FileIndexTargetPlane>;
    v3Plane: CodeCollabV3Plane;
    context: CodeCollabV3ContextOk | null;
  } | null>(null);

  useEffect(() => {
    if (
      options.enabled === false ||
      !indexAllowed ||
      !machineId ||
      !runtime ||
      !supportsV3ContextProbe
    ) {
      v3HandshakeRef.current = null;
      setV3HandshakeState({ status: 'idle', key: handshakeKey });
      return undefined;
    }

    let cancelled = false;
    setV3HandshakeState({ status: 'checking', key: handshakeKey });

    const planePromise = runtime.prepareSessionTarget(ownerSessionId, machineId);
    const contextPromise = (async (): Promise<{
      readonly v3Plane: CodeCollabV3Plane;
      readonly context: CodeCollabV3ContextOk | null;
    } | null> => {
      const targetPlane = await planePromise;
      if (cancelled) return { v3Plane: 'local', context: null };
      if (targetPlane === 'local') {
        if (typeof runtime.requestLocalCodeCollabV3Context !== 'function') {
          return { v3Plane: 'local', context: null };
        }
        const res = await runtime.requestLocalCodeCollabV3Context(
          machineId,
          { sessionId },
          { ownerSessionId }
        );
        if (res?.status === 'error') throw new Error(res.code);
        return { v3Plane: 'local', context: res };
      }
      if (
        targetPlane === 'cloud' &&
        supportsStreamsV3ReadProbe &&
        runtime.requestCodeCollabV3Context
      ) {
        const res = await runtime.requestCodeCollabV3Context(
          'streams',
          machineId,
          { sessionId },
          { ownerSessionId }
        );
        if (res?.status === 'error') throw new Error(res.code);
        if (res) return { v3Plane: 'streams', context: res };
        // Only a completed authenticated snapshot can select the old Host.
        // The shared subscription re-arms this handshake when the list arrives.
        if (streamsAccess?.isPending?.()) return null;
      }
      if (supportsE2eeV3ReadProbe && typeof runtime.requestCodeCollabV3Context === 'function') {
        const res = await runtime.requestCodeCollabV3Context(
          'e2ee',
          machineId,
          { sessionId },
          { ownerSessionId }
        );
        if (res?.status === 'error') throw new Error(res.code);
        return { v3Plane: 'e2ee', context: res };
      }
      return { v3Plane: 'local', context: null };
    })();

    v3HandshakeRef.current = {
      key: handshakeKey,
      planePromise,
      v3Plane: 'local',
      context: null,
    };

    void (async () => {
      const [targetPlane, resolved] = await Promise.all([planePromise, contextPromise]);
      if (cancelled || !resolved) return;
      if (v3HandshakeRef.current?.key === handshakeKey) {
        v3HandshakeRef.current.v3Plane = resolved.v3Plane;
        v3HandshakeRef.current.context = resolved.context;
      }
      setV3HandshakeState({
        status: 'settled',
        key: handshakeKey,
        targetPlane,
        v3Plane: resolved.v3Plane,
        context: resolved.context,
      });
    })().catch((error: unknown) => {
      if (cancelled) return;
      setV3HandshakeState({
        status: 'error',
        key: handshakeKey,
        error,
      });
    });

    return () => {
      cancelled = true;
    };
  }, [
    handshakeKey,
    indexAllowed,
    machineId,
    options.enabled,
    ownerSessionId,
    runtime,
    sessionId,
    supportsE2eeV3ReadProbe,
    supportsStreamsV3ReadProbe,
    streamsAccess,
    supportsV3ContextProbe,
  ]);

  const activeHandshake =
    v3HandshakeState.key === handshakeKey ? v3HandshakeState : { status: 'idle' as const };
  const v3HandshakeSettled = !supportsV3ContextProbe || activeHandshake.status === 'settled';
  const v3HandshakeChecking =
    supportsV3ContextProbe &&
    options.enabled !== false &&
    indexAllowed &&
    Boolean(machineId) &&
    (activeHandshake.status === 'idle' || activeHandshake.status === 'checking');
  const v3Plane: CodeCollabV3Plane =
    activeHandshake.status === 'settled' ? activeHandshake.v3Plane : 'local';
  const ordinaryStreams = v3Plane === 'streams';
  const v3Context = activeHandshake.status === 'settled' ? activeHandshake.context : null;
  const v3CapCarrier = v3Context ? { protocolCapabilities: v3Context.capabilities } : null;
  const v3BrowseReady = Boolean(
    v3CapCarrier &&
    (v3Plane !== 'local'
      ? (v3Plane === 'streams' || protectedMemberRole === 'owner') &&
        machineSupportsCodeCollabV3Feature(v3CapCarrier, v3Plane, 'browse') &&
        runtime?.requestCodeCollabV3Query
      : machineSupportsCodeCollabV3LocalBrowse(v3CapCarrier) &&
        runtime?.requestLocalCodeCollabV3Query)
  );
  const v3DiffListReady = Boolean(
    v3CapCarrier &&
    (v3Plane !== 'local'
      ? machineSupportsCodeCollabV3Feature(v3CapCarrier, v3Plane, 'diffList') &&
        runtime?.requestCodeCollabV3Diff
      : machineSupportsCodeCollabV3LocalDiffList(v3CapCarrier) &&
        runtime?.requestLocalCodeCollabV3Diff)
  );
  // Ordinary Streams reads use Session access. Encrypted Files still require owner access.
  const v3FilesReady = Boolean(
    v3CapCarrier &&
    (v3Plane !== 'local'
      ? (v3Plane === 'streams' || protectedMemberRole === 'owner') &&
        machineSupportsCodeCollabV3Feature(v3CapCarrier, v3Plane, 'files') &&
        runtime?.requestCodeCollabV3Query &&
        runtime?.requestCodeCollabV3Read
      : machineSupportsCodeCollabV3LocalFiles(v3CapCarrier) &&
        runtime?.requestLocalCodeCollabV3Query &&
        runtime?.requestLocalCodeCollabV3Read)
  );
  const v3DiffReady = Boolean(
    v3CapCarrier &&
    (v3Plane !== 'local'
      ? machineSupportsCodeCollabV3Feature(v3CapCarrier, v3Plane, 'diff') &&
        runtime?.requestCodeCollabV3Diff &&
        runtime?.requestCodeCollabV3DiffRead
      : machineSupportsCodeCollabV3LocalDiff(v3CapCarrier) &&
        runtime?.requestLocalCodeCollabV3Diff &&
        runtime?.requestLocalCodeCollabV3DiffRead)
  );
  const v3SaveReady = Boolean(
    v3CapCarrier &&
    v3FilesReady &&
    (v3Plane === 'local'
      ? machineSupportsCodeCollabV3LocalSave(v3CapCarrier) && runtime?.requestLocalCodeCollabV3Save
      : (ordinaryStreams || protectedMemberRole === 'owner') &&
        (options.requestedRole === 'write' || options.requestedRole === 'host') &&
        machineSupportsCodeCollabV3Feature(v3CapCarrier, v3Plane, 'save') &&
        runtime?.requestCodeCollabV3Save)
  );
  const role = ordinaryStreams && !v3SaveReady ? 'read' : (options.requestedRole ?? 'write');
  const sourceState = resolveCodeCollabSessionFileProviderSourceState(role);
  const v3Ready = v3BrowseReady || v3DiffListReady || v3FilesReady || v3DiffReady || v3SaveReady;

  const needsFileIndexForBrowse =
    !v3BrowseReady &&
    (options.acquireFileIndex === false
      ? !onDemandQueriesReady
      : options.acquireBrowseIndex !== false);
  const needsFileIndexForDiff =
    (options.acquireDiffIndex ?? options.acquireFileIndex !== false) && !v3DiffListReady;
  const shouldAcquireFileIndex =
    !v2RpcListsReady && (needsFileIndexForBrowse || needsFileIndexForDiff);

  const v3ClientRef = useRef<{
    readonly key: object;
    readonly runtime: typeof runtime;
    readonly plane: CodeCollabV3Plane;
    readonly client: CodeCollabV3ContextClient;
    readonly remoteSave: boolean;
  } | null>(null);
  if (
    runtime &&
    machineId &&
    supportsV3ContextProbe &&
    (v3ClientRef.current?.key !== handshakeKey ||
      v3ClientRef.current.runtime !== runtime ||
      v3ClientRef.current.remoteSave !== (v3Plane !== 'local' && v3SaveReady) ||
      v3ClientRef.current.plane !== v3Plane)
  ) {
    v3ClientRef.current = {
      key: handshakeKey,
      runtime,
      plane: v3Plane,
      remoteSave: v3Plane !== 'local' && v3SaveReady,
      client: new CodeCollabV3ContextClient({
        plane: v3Plane,
        sessionId,
        initialContext: v3Context,
        transport:
          v3Plane !== 'local'
            ? {
                requestContext: async (params) =>
                  (await runtime.requestCodeCollabV3Context?.(v3Plane, machineId, params, {
                    ownerSessionId,
                  })) ?? null,
                query: async (params) =>
                  (await runtime.requestCodeCollabV3Query?.(v3Plane, machineId, params, {
                    ownerSessionId,
                  })) ?? null,
                read: runtime.requestCodeCollabV3Read
                  ? async (params) =>
                      (await runtime.requestCodeCollabV3Read?.(v3Plane, machineId, params, {
                        ownerSessionId,
                      })) ?? null
                  : undefined,
                diff: async (params) =>
                  (await runtime.requestCodeCollabV3Diff?.(v3Plane, machineId, params, {
                    ownerSessionId,
                  })) ?? null,
                save: v3SaveReady
                  ? async (params) => {
                      if (v3Plane === 'e2ee') {
                        return (
                          (await runtime.requestCodeCollabV3Save?.('e2ee', machineId, params, {
                            ownerSessionId,
                          })) ?? null
                        );
                      }
                      if (streamsAccess?.getEpoch(machineId) !== streamsEpoch)
                        return { status: 'error', code: 'permission_denied' };
                      const result = await runtime.requestCodeCollabV3Save?.(
                        'streams',
                        machineId,
                        params,
                        { ownerSessionId }
                      );
                      return streamsAccess?.getEpoch(machineId) === streamsEpoch
                        ? (result ?? null)
                        : { status: 'error', code: 'permission_denied' };
                    }
                  : undefined,
                diffRead: runtime.requestCodeCollabV3DiffRead
                  ? async (params) =>
                      (await runtime.requestCodeCollabV3DiffRead?.(v3Plane, machineId, params, {
                        ownerSessionId,
                      })) ?? null
                  : undefined,
              }
            : {
                requestContext: async (params) =>
                  (await runtime.requestLocalCodeCollabV3Context?.(machineId, params, {
                    ownerSessionId,
                  })) ?? null,
                query: async (params) =>
                  (await runtime.requestLocalCodeCollabV3Query?.(machineId, params, {
                    ownerSessionId,
                  })) ?? null,
                read: runtime.requestLocalCodeCollabV3Read
                  ? async (params) =>
                      (await runtime.requestLocalCodeCollabV3Read?.(machineId, params, {
                        ownerSessionId,
                      })) ?? null
                  : undefined,
                diff: async (params) =>
                  (await runtime.requestLocalCodeCollabV3Diff?.(machineId, params, {
                    ownerSessionId,
                  })) ?? null,
                diffRead: runtime.requestLocalCodeCollabV3DiffRead
                  ? async (params) =>
                      (await runtime.requestLocalCodeCollabV3DiffRead?.(machineId, params, {
                        ownerSessionId,
                      })) ?? null
                  : undefined,
                save: runtime.requestLocalCodeCollabV3Save
                  ? async (params) =>
                      (await runtime.requestLocalCodeCollabV3Save?.(machineId, params, {
                        ownerSessionId,
                      })) ?? null
                  : undefined,
              },
        onContextChanged: (next) => {
          if (v3HandshakeRef.current?.key !== handshakeKey) return;
          v3HandshakeRef.current.context = next;
          setV3HandshakeState((previous) => {
            if (previous.key !== handshakeKey || previous.status !== 'settled') return previous;
            return next
              ? { ...previous, context: next }
              : { status: 'error', key: handshakeKey, error: new Error('context_mismatch') };
          });
          providerInstanceRef.current?.provider.resetV3Caches();
        },
      }),
    };
  }
  const v3Client =
    runtime && machineId && supportsV3ContextProbe ? v3ClientRef.current?.client : undefined;

  const prepareFileIndexTarget = useMemo(
    () =>
      runtime && machineId
        ? async () => {
            if (
              v3HandshakeRef.current?.key === handshakeKey &&
              v3HandshakeRef.current.planePromise
            ) {
              return await v3HandshakeRef.current.planePromise;
            }
            return await runtime.prepareSessionTarget(ownerSessionId, machineId);
          }
        : undefined,
    [handshakeKey, machineId, ownerSessionId, runtime]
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
    enabled:
      indexAllowed &&
      options.enabled !== false &&
      v3HandshakeSettled &&
      shouldAcquireFileIndex &&
      !!machineId,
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
    const requestedByUserId = ordinaryStreams ? undefined : options.requestedByUserId?.trim();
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
      if (ordinaryStreams || role === 'read' || Date.now() < nextIndexActivation) return;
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
      diffBlobTransportOptions: () => runtime.getDiffBlobTransportOptions(machineId),
      openDiffManifest: async (request) => {
        if (
          !v2RpcListsReady &&
          request.turnId === undefined &&
          !request.cursor &&
          !(
            v3HandshakeRef.current?.context &&
            machineSupportsCodeCollabV3Feature(
              { protocolCapabilities: v3HandshakeRef.current.context.capabilities },
              v3HandshakeRef.current.v3Plane,
              'diffList'
            )
          )
        )
          void activateDiffIndex().catch((error: unknown) =>
            warnCodeCollab('diff-index-activation', {
              sessionId,
              ...describeCodeCollabError(error),
            })
          );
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
      readFileChunk: (path, range) =>
        runtime.requestFileDownloadChunk(
          machineId,
          { sessionId, ...at(path), ...range },
          ownerSessionId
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
      onDemandQueries: onDemandQueriesReady
        ? {
            searchFiles: async (query, limit) =>
              await searchMultiRootSessionFiles({
                query,
                limit,
                mounts,
                searchRoot: (rootId, q, boundedLimit) =>
                  runtime.requestCodeCollabSearchFiles!(
                    machineId,
                    {
                      sessionId,
                      ...(rootId === undefined ? {} : { rootId }),
                      query: q,
                      limit: boundedLimit,
                    },
                    { ownerSessionId }
                  ),
              }),
            listDir: (dirPath, dirOptions) =>
              listMultiRootSessionDir({
                dirPath,
                mounts,
                listRoot: (target) =>
                  runtime.requestCodeCollabListDir!(
                    machineId,
                    {
                      sessionId,
                      ...target,
                      ...(dirOptions?.cursor === undefined ? {} : { cursor: dirOptions.cursor }),
                      ...(dirOptions?.limit === undefined ? {} : { limit: dirOptions.limit }),
                    },
                    { ownerSessionId }
                  ),
              }),
            checkPaths: async (paths) => {
              const result = await checkMultiRootSessionPaths({
                paths,
                mounts,
                checkRoot: (rootId, requestPaths) =>
                  runtime.requestCodeCollabCheckPaths!(
                    machineId,
                    {
                      sessionId,
                      ...(rootId === undefined ? {} : { rootId }),
                      paths: [...requestPaths],
                    },
                    { ownerSessionId }
                  ),
              });
              if (!result.anyOk) return result.firstError ?? null;
              return {
                status: 'ok' as const,
                existing: [...result.existing],
                ...(result.directories.length > 0 ? { directories: [...result.directories] } : {}),
              };
            },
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
    v2RpcListsReady,
    options.enabled,
    options.requestedByUserId,
    ordinaryStreams,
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
    (materializedSharedState || desktopPreview || onDemandQueriesReady || v3Ready)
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
      runtime:
        v3Client && v3Ready ? { ...rpcRuntime, v3: { client: v3Client, mounts } } : rpcRuntime,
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
    // `materializedSharedState` and `v3` are intentionally synced in place by the
    // effects below so Flock or handshake updates never replace the provider instance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canCreateProvider, providerInstanceKey, providerTextState, role, rpcRuntime, sourceState]);

  useIsomorphicLayoutEffect(() => {
    if (!provider) return undefined;
    if (v3Client && v3Context && v3Ready) {
      v3Client.setContext(v3Context);
      provider.updateV3Runtime({ client: v3Client, mounts });
    } else {
      provider.updateV3Runtime(undefined);
    }
    return () => {
      if (v3Client?.getPlane() === 'streams') {
        v3Client.setContext(null);
        provider.resetV3Caches({ clearOpenContent: true });
      }
      provider.updateV3Runtime(undefined);
    };
  }, [mounts, provider, v3Client, v3Context, v3Ready]);

  useIsomorphicLayoutEffect(() => {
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
    if (activeHandshake.status === 'error') {
      return {
        provider: null,
        status: 'error',
        space: null,
        error: activeHandshake.error,
        message: codeCollabFileIndexErrorMessage(activeHandshake.error),
      };
    }
    if (v3HandshakeChecking) {
      return {
        provider: null,
        status: 'checking',
        space: null,
        handshakePending: true,
        message: CODE_COLLAB_CHECKING_MESSAGE,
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
    if (!shouldAcquireFileIndex && (onDemandQueriesReady || v3Ready) && provider) {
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
    activeHandshake,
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
    v3HandshakeChecking,
    v3Ready,
  ]);
}
