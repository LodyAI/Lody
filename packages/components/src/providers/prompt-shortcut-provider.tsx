import { rendererStreamsHost } from '../lib/streams-host';
import { useOptionalAuthenticatedConvex } from '@/hooks/use-authenticated-convex';
import { useLegacyWorkspaceQueryStatus } from '@/hooks/use-workspace-feature';
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useAtomValue } from 'jotai';
import type { LoroRepo } from 'loro-repo';
import { createLoroStreamsWebSocketAuth, loroStreamsWebSocketAuthPoolKey } from '@lody/shared';
import type { PromptShortcutRuntime, ShortcutRuntimeSnapshot } from '@lody/shared/prompt-shortcuts';
import { getShortcutResourceStreamId } from '@lody/shared/prompt-shortcuts/access';
import { usePlatform, usePlatformSession } from '@lody/platform/react';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { scheduleIdleTask } from '@/lib/idle-task';
import {
  promptShortcutDatabaseName,
  registerPromptShortcutDatabase,
} from '@/lib/prompt-shortcut-storage';
import { useResolvedWorkspaceScope } from '@/hooks/use-resolved-workspace-scope';
import { getIpcServices } from '@/lib/electron-ipc-client';

/** Whether a legacy store exists, so replaying it never creates an empty one. */
async function databaseExists(name: string) {
  const list = await globalThis.indexedDB?.databases?.().catch(() => undefined);
  return list ? list.some((entry) => entry.name === name) : true;
}

const Context = createContext<{
  runtime: PromptShortcutRuntime | null;
  error?: unknown;
  retry?: () => void;
  disabled?: boolean;
  canWrite?: boolean;
}>({ runtime: null });
const DISABLED: ShortcutRuntimeSnapshot = {
  entries: [],
  pendingIds: [],
  errors: {},
  loading: false,
};
const disabledSnapshot = () => DISABLED;
const EMPTY: ShortcutRuntimeSnapshot = { entries: [], pendingIds: [], errors: {}, loading: true };
const noopSubscribe = () => () => {};
const emptySnapshot = () => EMPTY;
// StrictMode and a quick workspace return must finish the previous writer's
// durable writes before reopening the same IndexedDB as a new replica.
const closingDatabases = new Map<string, Promise<void>>();

/**
 * Hands settings an already-open runtime. Storybook renders the real Prompts page
 * through this; the product always mounts `PromptShortcutProvider`.
 */
export function PromptShortcutRuntimeProvider({
  runtime,
  children,
}: {
  runtime: PromptShortcutRuntime;
  children: ReactNode;
}) {
  return <Context.Provider value={{ runtime }}>{children}</Context.Provider>;
}

export function usePromptShortcuts() {
  const { runtime, error, retry, disabled, canWrite } = useContext(Context);
  const snapshot = useSyncExternalStore(
    runtime?.subscribe ?? noopSubscribe,
    runtime?.getSnapshot ?? (disabled ? disabledSnapshot : emptySnapshot),
    disabled ? disabledSnapshot : emptySnapshot
  );
  return {
    runtime,
    canWrite: canWrite ?? true,
    ...snapshot,
    ...(error ? { loading: false, errors: { initialization: error } } : {}),
    retry: () => {
      if (runtime) void runtime.retry();
      else retry?.();
    },
  };
}

function PromptShortcutBodyPrefetcher() {
  const { runtime, entries, loading } = usePromptShortcuts();
  useEffect(() => {
    if (!runtime || loading || entries.length === 0) return undefined;
    const controller = new AbortController();
    const cancelIdle = scheduleIdleTask(() => {
      void runtime.prefetch(entries, { signal: controller.signal });
    });
    return () => {
      controller.abort();
      cancelIdle();
    };
  }, [entries, loading, runtime]);
  return null;
}

/** Mounted once by MainLayout, not once per settings panel/composer. */
export function PromptShortcutProvider({
  children,
  enabled,
}: {
  children: ReactNode;
  enabled: boolean;
}) {
  const platform = usePlatform();
  const session = usePlatformSession();
  const workspaceRuntime = useAtomValue(activeWorkspaceRuntimeAtom);

  const scope = useResolvedWorkspaceScope({ enabled });
  const userId = session.status === 'authenticated' ? session.user.id : null;
  const cloud = platform.capabilities.has('cloudAccount');
  const encrypted = workspaceRuntime?.contentMode === 'e2ee';
  const streamsContent = workspaceRuntime?.streamsContent;
  // The runtime's own verdict, so Shortcuts never take a different path than its rooms.
  const nativeEngine = workspaceRuntime?.nativeEngine === true;
  const localDataScope = workspaceRuntime?.localDataScope;
  const waitForContentAdmission = workspaceRuntime?.waitForContentAdmission;
  const workspaceGrantProvider = workspaceRuntime?.getWorkspaceStreamsGrant;
  const workspaceWebSocketAuth = workspaceRuntime?.streamsWebSocketAuth;
  const shortcutRole = workspaceRuntime?.shortcutRole;
  const canWrite =
    useSyncExternalStore(
      shortcutRole?.subscribe ?? noopSubscribe,
      shortcutRole?.get ?? (() => (encrypted ? 'read' : 'write'))
    ) === 'write';
  const cloudSyncEnabled = cloud && workspaceRuntime?.cloudStreamsEnabled !== false;
  const streamsWebSocketEnabled = workspaceRuntime?.streamsWebSocketEnabled === true;
  const wsAuthPoolAccountId = workspaceRuntime?.accountId ?? userId;
  const legacyStatus = useLegacyWorkspaceQueryStatus(scope.workspaceId);
  const auth = useOptionalAuthenticatedConvex();
  const tokenSession = useRef({ userId, id: auth?.authSessionId ?? null });
  // A userless/refetching auth response is not another login or a new outage.
  if (tokenSession.current.userId !== userId || auth?.confirmedUnauthenticated)
    tokenSession.current = { userId, id: auth?.authSessionId ?? null };
  else if (auth?.authSessionId) tokenSession.current.id = auth.authSessionId;
  const authSessionId = tokenSession.current.id;
  const workspaceId =
    (!cloud || (!auth?.confirmedUnauthenticated && (encrypted || legacyStatus === 'allowed'))) &&
    scope.enabled &&
    scope.workspaceId === workspaceRuntime?.workspaceId
      ? scope.workspaceId
      : null;
  const current = useRef({
    workspaceId,
    userId,
    auth,
    authSessionId,
    getWorkspaceStreamsGrant: workspaceGrantProvider,
    shortcutRole,
  });
  current.current = {
    workspaceId,
    userId,
    auth,
    authSessionId,
    getWorkspaceStreamsGrant: workspaceGrantProvider,
    shortcutRole,
  };
  const [generation, setGeneration] = useState(0);
  const [instance, setInstance] = useState<{
    runtime: PromptShortcutRuntime;
    generation: number;
    platform: typeof platform;
    cloud: boolean;
    streamsContent: typeof streamsContent;
    localDataScope: typeof localDataScope;
    isActive: () => boolean;
  } | null>(null);
  const [failure, setFailure] = useState<{
    workspaceId: string;
    userId: string;
    generation: number;
    error: unknown;
  } | null>(null);
  // Render-time identity fencing: never show the old account/workspace for one effect tick.
  const runtime =
    instance?.runtime.workspaceId === workspaceId &&
    instance.runtime.userId === userId &&
    instance.generation === generation &&
    instance.platform === platform &&
    instance.cloud === cloudSyncEnabled &&
    instance.streamsContent === streamsContent &&
    instance.localDataScope === localDataScope &&
    instance.isActive()
      ? instance.runtime
      : null;
  const initializationError =
    failure?.workspaceId === workspaceId &&
    failure.userId === userId &&
    failure.generation === generation
      ? failure.error
      : undefined;

  useEffect(() => {
    if (!workspaceId || !userId) return undefined;
    let disposed = false;
    let owned: PromptShortcutRuntime | undefined;
    let repo: LoroRepo | undefined;
    if (encrypted && (!cloudSyncEnabled || !localDataScope || streamsContent?.mode !== 'protected'))
      return undefined;
    const databaseName = promptShortcutDatabaseName(
      workspaceId,
      userId,
      encrypted ? localDataScope : undefined
    );
    const previousClose = closingDatabases.get(databaseName);
    const check = () => {
      const identity = platform.identity.session.get();
      if (
        disposed ||
        current.current.workspaceId !== workspaceId ||
        current.current.userId !== userId ||
        current.current.authSessionId !== authSessionId ||
        identity.status !== 'authenticated' ||
        identity.user.id !== userId
      )
        throw new Error('Shortcut identity changed');
    };
    const replayAbort = new AbortController();
    const webSocketAuth =
      workspaceWebSocketAuth ??
      (workspaceGrantProvider
        ? createLoroStreamsWebSocketAuth(async ({ reason, previousToken }) => {
            const identity = platform.identity.session.get();
            if (
              current.current.workspaceId !== workspaceId ||
              current.current.userId !== userId ||
              identity.status !== 'authenticated' ||
              identity.user.id !== userId
            )
              throw new Error('Shortcut identity changed');
            return (
              await workspaceGrantProvider({
                forceRefresh: reason === 'unauthorized',
                ...(reason === 'unauthorized' && previousToken !== undefined
                  ? { previousToken }
                  : {}),
              })
            ).token;
          })
        : undefined);
    const opening = (async () => {
      await previousClose;
      if (encrypted) await waitForContentAdmission?.();
      check();
      // This provider file is statically reachable from the boot chunk (the
      // mention textarea imports usePromptShortcuts), so loro-repo and the
      // shortcut Streams stack load only once a workspace/user pair actually
      // needs the shortcut store.
      const desktop = !!getIpcServices()?.nativeWorkspaceMeta;
      const [{ LoroRepo }, { IndexedDBStorageAdaptor }, shortcuts, native, nativeMeta] =
        await Promise.all([
          import('loro-repo'),
          import('loro-repo/storage/indexeddb'),
          import('@lody/shared/prompt-shortcuts'),
          desktop ? import('@/lib/prompt-shortcut-native') : undefined,
          desktop ? import('./native-workspace-meta') : undefined,
        ]);
      const { LocalShortcutStore, PromptShortcutRuntime, PromptShortcutSync } = shortcuts;
      check();
      if (nativeEngine && native) {
        repo = await native.openNativeShortcutRepo(workspaceId);
        check();
        if (await databaseExists(databaseName)) {
          const legacy = new IndexedDBStorageAdaptor({ dbName: databaseName });
          try {
            await native.replayLegacyShortcuts({
              workspaceId,
              databaseName,
              storage: legacy,
              signal: replayAbort.signal,
            });
          } finally {
            if (replayAbort.signal.aborted) await legacy.close().catch(() => {});
            else replayAbort.signal.addEventListener('abort', () => void legacy.close());
          }
          check();
        }
      } else {
        repo = await LoroRepo.create({
          storageAdapter: new IndexedDBStorageAdaptor({
            dbName: databaseName,
          }),
        });
        check();
        if (native && nativeMeta) {
          nativeMeta.markLegacyReplicaUse(native.legacyShortcutReplicaName(databaseName));
          // A failed merge keeps the file; the next open merges it again.
          await native
            .mergeShortcutHandoff(repo, workspaceId)
            .catch((error: unknown) =>
              console.warn('Failed to merge the Prompt Shortcut write-back', error)
            );
          check();
        }
      }
      const store = await LocalShortcutStore.open({ repo, workspaceId, userId });
      const nativeRemote =
        nativeEngine && native && cloudSyncEnabled
          ? native.nativeShortcutRemote(
              workspaceId,
              () => !encrypted || current.current.shortcutRole?.get() === 'write'
            )
          : undefined;
      const sync =
        !nativeEngine && cloudSyncEnabled
          ? new PromptShortcutSync({
              host: rendererStreamsHost(),
              content: encrypted ? streamsContent! : { mode: 'plaintext' },
              canWrite: () => !encrypted || current.current.shortcutRole?.get() === 'write',
              repo,
              workspaceId,
              authPoolKey: loroStreamsWebSocketAuthPoolKey(workspaceId, wsAuthPoolAccountId),
              webSocketEnabled: streamsWebSocketEnabled,
              webSocketAuth,
              now: Date.now,
              grant: async (resource, write, force) => {
                check();
                if (encrypted && write && current.current.shortcutRole?.get() !== 'write')
                  throw new Error('e2ee_shortcuts_read_only');
                if (resource.kind !== 'workspace-index' && resource.kind !== 'workspace-body') {
                  throw new Error(
                    encrypted ? 'e2ee_shortcut_legacy_forbidden' : 'shortcut_legacy_forbidden'
                  );
                }
                const getWorkspaceGrant = current.current.getWorkspaceStreamsGrant;
                if (!getWorkspaceGrant) {
                  throw new Error('Workspace Streams grant provider unavailable');
                }
                const result = await getWorkspaceGrant({
                  write,
                  forceRefresh: force,
                });
                check();
                return {
                  ...result,
                  expiresIn: 300,
                  streamId: getShortcutResourceStreamId(resource),
                };
              },
            })
          : undefined;
      owned = new PromptShortcutRuntime(
        store,
        nativeRemote ??
          (sync
            ? {
                canWrite: () => !encrypted || current.current.shortcutRole?.get() === 'write',
                acquire: (resource, write) => {
                  check();
                  return sync.acquire(resource, write);
                },
                dispose: () => sync.dispose(),
              }
            : undefined)
      );
      check();
      setInstance({
        runtime: owned,
        generation,
        platform,
        cloud: cloudSyncEnabled,
        streamsContent,
        localDataScope,
        isActive: () => !disposed && current.current.authSessionId === authSessionId,
      });
      void owned.flush();
    })().catch((error) => {
      if (!disposed) {
        console.error('Failed to open Prompt Shortcuts', error);
        setFailure({ workspaceId, userId, generation, error });
      }
    });
    let closing: Promise<void> | undefined;
    const close = () => {
      if (closing) return closing;
      disposed = true;
      replayAbort.abort();
      setInstance((value) => (value?.runtime === owned ? null : value));
      closing = opening.then(async () => {
        const results = await Promise.allSettled([owned?.dispose()]);
        await repo?.destroy();
        const failed = results.find((result) => result.status === 'rejected');
        if (failed?.status === 'rejected') throw failed.reason;
      });
      const barrier = closing.catch((error) => {
        console.error('Failed to close Prompt Shortcuts', error);
        closing = undefined;
      });
      closingDatabases.set(databaseName, barrier);
      void barrier.then(() => {
        if (closing) unregister();
        if (closingDatabases.get(databaseName) === barrier) closingDatabases.delete(databaseName);
      });
      return closing;
    };
    const unregister = registerPromptShortcutDatabase(databaseName, close);
    return () => {
      void close().catch(() => undefined);
    };
  }, [
    workspaceId,
    userId,
    authSessionId,
    cloudSyncEnabled,
    streamsWebSocketEnabled,
    wsAuthPoolAccountId,
    workspaceGrantProvider,
    workspaceWebSocketAuth,
    platform,
    generation,
    encrypted,
    streamsContent,
    localDataScope,
    waitForContentAdmission,
    nativeEngine,
  ]);

  useEffect(() => {
    if (!runtime) return undefined;
    const retry = () => {
      void runtime.flush();
    };
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, [runtime]);
  return (
    <Context.Provider
      value={{
        runtime,
        error: initializationError,
        disabled: cloud && !encrypted && legacyStatus === 'blocked',
        canWrite,
        retry: () => setGeneration((value) => value + 1),
      }}
    >
      <PromptShortcutBodyPrefetcher />
      {children}
    </Context.Provider>
  );
}
