import type { FileTreeItem } from '@lody/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { buildFileTreeFromPaths } from '../lib/file-tree';
import type {
  FileWorkspaceProvider,
  FileWorkspaceProviderEntry,
} from '../lib/file-workspace-provider';
import { logCodeCollabDebug, warnCodeCollab } from '@/lib/code-collab-debug';

export function buildFileTreeFromFileWorkspaceProviderEntries(
  entries: readonly FileWorkspaceProviderEntry[]
): FileTreeItem[] {
  const tree = buildFileTreeFromPaths(
    entries.filter((entry) => entry.entryType !== 'lazy-directory').map((entry) => entry.path),
    new Set(
      entries
        .filter((entry) => entry.entryType !== 'lazy-directory' && entry.modifiedTime !== undefined)
        .map((entry) => entry.path)
    )
  );
  const directoriesByChildren = new WeakMap<FileTreeItem[], Map<string, FileTreeItem>>();
  const changedChildren = new Set<FileTreeItem[]>();
  for (const entry of entries) {
    if (entry.entryType !== 'lazy-directory' || !entry.directoryId) continue;
    const segments = entry.path.split('/').filter(Boolean);
    let current = tree;
    for (let index = 0; index < segments.length; index += 1) {
      const path = segments.slice(0, index + 1).join('/');
      let directories = directoriesByChildren.get(current);
      if (!directories) {
        directories = new Map(
          current.filter((item) => item.type === 'directory').map((item) => [item.path, item])
        );
        directoriesByChildren.set(current, directories);
      }
      let item = directories.get(path);
      if (!item) {
        item = { path, type: 'directory', children: [] };
        current.push(item);
        directories.set(path, item);
        changedChildren.add(current);
      }
      if (index === segments.length - 1) item.lazyDirectoryId = entry.directoryId;
      item.children ??= [];
      current = item.children;
    }
  }
  for (const children of changedChildren) children.sort(compareFileTreeItems);
  return tree;
}

export const buildFileTreeFromSessionFileProviderEntries =
  buildFileTreeFromFileWorkspaceProviderEntries;

function compareFileTreeItems(left: FileTreeItem, right: FileTreeItem): number {
  if (left.type !== right.type) return left.type === 'directory' ? -1 : 1;
  return left.path.localeCompare(right.path);
}

type FileWorkspaceTreeSnapshot = {
  readonly owner: FileWorkspaceProvider | null | undefined;
  readonly entries: readonly FileWorkspaceProviderEntry[] | null;
  readonly state: FileTreeItem[];
  readonly ready: boolean;
  readonly synced: boolean;
  readonly message: string | undefined;
};

function readProviderCachedFiles(
  provider: FileWorkspaceProvider | null | undefined
): readonly FileWorkspaceProviderEntry[] | null {
  if (!provider || !('getCachedFiles' in provider)) return null;
  // FileWorkspaceProvider lives outside this module; check getCachedFiles structurally.
  const candidate = provider as FileWorkspaceProvider & {
    getCachedFiles?: () => readonly FileWorkspaceProviderEntry[] | null;
  };
  return typeof candidate.getCachedFiles === 'function' ? candidate.getCachedFiles() : null;
}

function createTreeSnapshot(
  provider: FileWorkspaceProvider | null | undefined,
  enabled: boolean
): FileWorkspaceTreeSnapshot {
  if (!enabled || !provider) {
    return {
      owner: provider,
      entries: null,
      state: [],
      ready: false,
      synced: false,
      message: undefined,
    };
  }
  const cachedEntries = readProviderCachedFiles(provider);
  if (
    cachedEntries === null ||
    (cachedEntries.length === 0 && provider.supportsOnDemandQueries && provider.initializeDirectory)
  ) {
    return {
      owner: provider,
      entries: null,
      state: [],
      ready: false,
      synced: false,
      message: undefined,
    };
  }
  const providerState = provider.getState();
  return {
    owner: provider,
    entries: cachedEntries,
    state: buildFileTreeFromFileWorkspaceProviderEntries(cachedEntries),
    ready: true,
    synced: providerState.ready && providerState.sourceState !== 'degraded',
    message: providerState.message,
  };
}

export const useFileWorkspaceTree = (
  provider: FileWorkspaceProvider | null | undefined,
  options?: { enabled?: boolean }
): {
  state: FileTreeItem[];
  ready: boolean;
  synced: boolean;
  message?: string;
  retry: () => void;
} => {
  const enabled = options?.enabled ?? true;
  const [snapshot, setSnapshot] = useState<FileWorkspaceTreeSnapshot>(() =>
    createTreeSnapshot(provider, enabled)
  );
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const [retryNonce, setRetryNonce] = useState(0);
  const lastRetryNonceRef = useRef(retryNonce);
  const retry = useCallback(() => {
    setRetryNonce((nonce) => nonce + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const isRetry = lastRetryNonceRef.current !== retryNonce;
    lastRetryNonceRef.current = retryNonce;

    if (!enabled || !provider) {
      setSnapshot({
        owner: provider,
        entries: null,
        state: [],
        ready: false,
        synced: false,
        message: undefined,
      });
      return () => {
        cancelled = true;
      };
    }

    const currentSnapshot = snapshotRef.current;
    const alreadyHydratedForProvider =
      !isRetry && currentSnapshot.owner === provider && currentSnapshot.ready;
    if (!alreadyHydratedForProvider) {
      const nextInitial = createTreeSnapshot(provider, enabled);
      snapshotRef.current = nextInitial;
      setSnapshot(nextInitial);
    }

    let rootBootstrapRequested = false;
    const maybeBootstrapRootOnDemand = (
      entries: readonly FileWorkspaceProviderEntry[]
    ): boolean => {
      if (
        entries.length === 0 &&
        !rootBootstrapRequested &&
        provider.supportsOnDemandQueries &&
        provider.initializeDirectory
      ) {
        rootBootstrapRequested = true;
        const providerState = provider.getState();
        setSnapshot({
          owner: provider,
          entries: null,
          state: [],
          ready: false,
          synced: false,
          message: providerState.message,
        });
        void provider.initializeDirectory('.').catch((error: unknown) => {
          if (cancelled) return;
          warnCodeCollab('provider on-demand root directory load failed', {
            providerKind: provider.kind,
            error: error instanceof Error ? error.message : String(error),
          });
          setSnapshot((prev) => ({
            ...prev,
            owner: provider,
            ready: true,
            synced: false,
            message: error instanceof Error ? error.message : 'Failed to load files.',
          }));
        });
        return true;
      }
      return false;
    };

    let receivedFromSubscription = false;
    const applyEntries = (entries: readonly FileWorkspaceProviderEntry[], source: string) => {
      if (cancelled) return;
      const providerState = provider.getState();
      if (maybeBootstrapRootOnDemand(entries)) {
        return;
      }
      const nextSynced = providerState.ready && providerState.sourceState !== 'degraded';
      const prev = snapshotRef.current;
      if (
        !isRetry &&
        prev.owner === provider &&
        prev.ready &&
        prev.entries === entries &&
        prev.synced === nextSynced &&
        prev.message === providerState.message
      ) {
        return;
      }
      const tree = buildFileTreeFromFileWorkspaceProviderEntries(entries);
      const nextSnapshot: FileWorkspaceTreeSnapshot = {
        owner: provider,
        entries,
        state: tree,
        ready: true,
        synced: nextSynced,
        message: providerState.message,
      };
      snapshotRef.current = nextSnapshot;
      setSnapshot(nextSnapshot);
      logCodeCollabDebug(`provider file tree ${source}`, {
        providerKind: provider.kind,
        entryCount: entries.length,
        treeRootCount: tree.length,
        synced: nextSynced,
      });
    };

    const unsubscribeFiles = provider.subscribeFiles?.((entries) => {
      receivedFromSubscription = true;
      applyEntries(entries, 'subscription update');
    });

    if (!receivedFromSubscription) {
      const hasReadyCache = snapshotRef.current.owner === provider && snapshotRef.current.ready;
      if (!hasReadyCache) {
        setSnapshot({
          owner: provider,
          entries: null,
          state: [],
          ready: false,
          synced: false,
          message: undefined,
        });
      }
      void (async () => {
        const providerState = provider.getState();
        if (!hasReadyCache) {
          setSnapshot((prev) => ({ ...prev, message: providerState.message }));
        }
        logCodeCollabDebug('provider file tree load start', {
          providerKind: provider.kind,
          providerReady: providerState.ready,
          providerSourceState: providerState.sourceState,
          providerMessage: providerState.message ?? null,
        });
        try {
          const entries = await provider.listFiles();
          if (cancelled || receivedFromSubscription) return;
          applyEntries(entries, 'load completed');
        } catch (error) {
          if (cancelled) return;
          warnCodeCollab('provider file tree load failed', {
            providerKind: provider.kind,
            providerReady: providerState.ready,
            providerSourceState: providerState.sourceState,
            error: error instanceof Error ? error.message : String(error),
          });
          setSnapshot((prev) => ({
            ...prev,
            owner: provider,
            ready: true,
            synced: false,
            message: error instanceof Error ? error.message : 'Failed to load files.',
          }));
        }
      })();
    }

    return () => {
      cancelled = true;
      unsubscribeFiles?.();
    };
  }, [enabled, provider, retryNonce]);

  if (snapshot.owner !== provider || !enabled) {
    return { state: [], ready: false, synced: false, retry };
  }
  return {
    state: snapshot.state,
    ready: snapshot.ready,
    synced: snapshot.synced,
    ...(snapshot.message === undefined ? {} : { message: snapshot.message }),
    retry,
  };
};

export const useSessionFileProviderTree = useFileWorkspaceTree;
