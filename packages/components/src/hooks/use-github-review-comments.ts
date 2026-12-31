import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getServerNow, githubFetchPRReviewComments, type GitHubReviewThread } from '@lody/shared';
import { useGitHubPrIdentity } from './use-github-pr-identity';

type GitHubReviewCommentsStatus = 'idle' | 'loading' | 'success' | 'error';

type GitHubReviewCommentsCacheEntry = {
  repoFullName: string;
  prNumber: number;
  threads: GitHubReviewThread[];
  fetchedAt: number;
};

export type UseGitHubReviewCommentsResult = {
  threads: GitHubReviewThread[];
  status: GitHubReviewCommentsStatus;
  error: Error | null;
  fetchedAt: number | null;
  refresh: () => Promise<void>;
  runWithToken: <T>(
    operation: 'read' | 'write',
    fn: (token: string, repoFullName: string) => Promise<T>
  ) => Promise<T>;
};

const CACHE_TTL_MS = 60_000;
const DB_NAME = 'lody:github-review-comments';
const DB_VERSION = 1;
const STORE_NAME = 'commentsByPullRequest';

const memoryCache = new Map<string, GitHubReviewCommentsCacheEntry>();

function getCacheKey(
  workspaceId: string,
  repoFullName: string,
  prNumber: number,
  repositoryId?: number
): string {
  return `gh-review-comments:${workspaceId}:${repositoryId === undefined ? repoFullName.toLowerCase() : `repository-id:${repositoryId}`}:${prNumber}`;
}

function isOnline(): boolean {
  if (typeof navigator === 'undefined') {
    return true;
  }
  return navigator.onLine;
}

function openCacheDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB not available'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
  });
}

async function idbGet(key: string): Promise<GitHubReviewCommentsCacheEntry | null> {
  try {
    const db = await openCacheDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(key);
      req.onerror = () => reject(req.error);
      req.onsuccess = () =>
        resolve((req.result as GitHubReviewCommentsCacheEntry | undefined) ?? null);
    });
  } catch {
    return null;
  }
}

async function idbSet(key: string, value: GitHubReviewCommentsCacheEntry): Promise<void> {
  try {
    const db = await openCacheDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.put(value, key);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve();
    });
  } catch {
    // ignore
  }
}

function isFresh(entry: GitHubReviewCommentsCacheEntry, now: number): boolean {
  return now - entry.fetchedAt <= CACHE_TTL_MS;
}

export function useGitHubReviewComments({
  sessionId,
  workspaceId,
  repoFullName,
  prNumber,
  enabled = true,
}: {
  sessionId?: string;
  workspaceId?: string | null;
  repoFullName?: string | null;
  prNumber?: number | null;
  enabled?: boolean;
}): UseGitHubReviewCommentsResult {
  const identity = useGitHubPrIdentity({ workspaceId, sessionId, repoFullName, prNumber, enabled });
  const {
    serverVersions,
    publicRead,
    repositoryId,
    repoFullName: normalizedRepoFullName,
    readReady: enabledWithInputs,
    runRead: withGitHubTokenRetry,
    runOperation: withGitHubOperationTokenRetry,
    retry: retryIdentity,
  } = identity;
  const cacheKey = useMemo(
    () =>
      workspaceId && normalizedRepoFullName && prNumber
        ? `${publicRead ? 'public:' : ''}${getCacheKey(workspaceId, normalizedRepoFullName, prNumber, repositoryId)}`
        : null,
    [workspaceId, normalizedRepoFullName, prNumber, repositoryId, publicRead]
  );

  const [initialCache] = useState<{
    readonly cacheKey: string | null;
    readonly entry: GitHubReviewCommentsCacheEntry | null;
  }>(() => ({
    cacheKey,
    entry: enabledWithInputs && cacheKey ? (memoryCache.get(cacheKey) ?? null) : null,
  }));

  const [threads, setThreads] = useState<GitHubReviewThread[]>(
    () => initialCache.entry?.threads ?? []
  );
  const [loadedCacheKey, setLoadedCacheKey] = useState<string | null>(() =>
    initialCache.entry ? initialCache.cacheKey : null
  );
  const [status, setStatus] = useState<GitHubReviewCommentsStatus>(() =>
    initialCache.entry ? 'success' : 'idle'
  );
  const [error, setError] = useState<Error | null>(null);
  const [fetchedAt, setFetchedAt] = useState<number | null>(
    () => initialCache.entry?.fetchedAt ?? null
  );
  const requestSeqRef = useRef(0);
  const loadedCacheKeyRef = useRef<string | null>(loadedCacheKey);
  loadedCacheKeyRef.current = loadedCacheKey;
  const hasLoadedDataRef = useRef<boolean>(Boolean(initialCache.entry));

  const applyCacheEntry = useCallback(
    (entry: GitHubReviewCommentsCacheEntry, targetKey: string) => {
      loadedCacheKeyRef.current = targetKey;
      hasLoadedDataRef.current = true;
      setLoadedCacheKey(targetKey);
      setThreads(entry.threads);
      setFetchedAt(entry.fetchedAt);
      setStatus('success');
      setError(null);
    },
    []
  );

  const load = useCallback(
    async (options?: { force?: boolean; silent?: boolean }) => {
      if (!enabledWithInputs || !workspaceId || !normalizedRepoFullName || !prNumber || !cacheKey) {
        loadedCacheKeyRef.current = null;
        hasLoadedDataRef.current = false;
        setLoadedCacheKey(null);
        setThreads([]);
        setFetchedAt(null);
        setStatus('idle');
        setError(null);
        return;
      }

      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      const force = options?.force ?? false;
      const silent = options?.silent ?? false;
      const now = getServerNow();
      const memoryHit = memoryCache.get(cacheKey) ?? null;
      const cached = memoryHit ?? (await idbGet(cacheKey));
      if (requestSeqRef.current !== seq) return;

      const hasVisibleDataForKey =
        loadedCacheKeyRef.current === cacheKey && hasLoadedDataRef.current;
      if (cached) {
        memoryCache.set(cacheKey, cached);
        applyCacheEntry(cached, cacheKey);
        if (!force && isFresh(cached, now)) {
          return;
        }
      } else if (!silent && !hasVisibleDataForKey) {
        setStatus('loading');
        setError(null);
      }

      if (!isOnline()) {
        if (!cached && requestSeqRef.current === seq) {
          loadedCacheKeyRef.current = cacheKey;
          hasLoadedDataRef.current = false;
          setLoadedCacheKey(cacheKey);
          setStatus('error');
          setError(new Error('GitHub comments are unavailable while offline'));
        }
        return;
      }

      try {
        const nextThreads = await withGitHubTokenRetry(
          workspaceId,
          normalizedRepoFullName,
          (token) => githubFetchPRReviewComments(token, normalizedRepoFullName, prNumber),
          repositoryId
        );
        if (requestSeqRef.current !== seq) {
          return;
        }
        const entry: GitHubReviewCommentsCacheEntry = {
          repoFullName: normalizedRepoFullName,
          prNumber,
          threads: nextThreads,
          fetchedAt: getServerNow(),
        };
        memoryCache.set(cacheKey, entry);
        void idbSet(cacheKey, entry);
        applyCacheEntry(entry, cacheKey);
      } catch (err) {
        if (requestSeqRef.current !== seq) {
          return;
        }
        loadedCacheKeyRef.current = cacheKey;
        if (!cached && !hasVisibleDataForKey) {
          hasLoadedDataRef.current = false;
        }
        setLoadedCacheKey(cacheKey);
        setStatus(cached || hasVisibleDataForKey ? 'success' : 'error');
        setError(err instanceof Error ? err : new Error(String(err)));
      }
    },
    [
      applyCacheEntry,
      cacheKey,
      enabledWithInputs,
      normalizedRepoFullName,
      prNumber,
      workspaceId,
      repositoryId,
      withGitHubTokenRetry,
    ]
  );

  useEffect(() => {
    if (loadedCacheKeyRef.current !== cacheKey) {
      const memoryHit = enabledWithInputs && cacheKey ? (memoryCache.get(cacheKey) ?? null) : null;
      if (memoryHit && cacheKey) {
        applyCacheEntry(memoryHit, cacheKey);
      } else {
        loadedCacheKeyRef.current = null;
        hasLoadedDataRef.current = false;
        setLoadedCacheKey(null);
        setThreads([]);
        setError(null);
        setFetchedAt(null);
      }
    }
    void load();
    return () => {
      requestSeqRef.current += 1;
    };
  }, [applyCacheEntry, cacheKey, enabledWithInputs, load]);

  useEffect(() => {
    if (!enabledWithInputs || !serverVersions) {
      return;
    }
    const serverUpdatedAt = serverVersions.reviewCommentsUpdatedAt ?? null;
    if (serverUpdatedAt == null) {
      return;
    }
    if (fetchedAt != null && serverUpdatedAt <= fetchedAt) {
      return;
    }
    void load({ force: true, silent: true });
  }, [enabledWithInputs, fetchedAt, load, serverVersions]);

  useEffect(() => {
    if (!enabledWithInputs) {
      return undefined;
    }
    const intervalId = window.setInterval(() => {
      void load({ force: true, silent: true });
    }, CACHE_TTL_MS);
    return () => {
      window.clearInterval(intervalId);
    };
  }, [enabledWithInputs, load]);

  const refresh = useCallback(async () => {
    if (!enabledWithInputs) {
      await retryIdentity();
      return;
    }
    await load({ force: true });
  }, [enabledWithInputs, load, retryIdentity]);

  const runWithToken = useCallback(
    async <T>(
      operation: 'read' | 'write',
      fn: (token: string, repoFullName: string) => Promise<T>
    ): Promise<T> => {
      if (
        !enabledWithInputs ||
        !workspaceId ||
        !normalizedRepoFullName ||
        repositoryId === undefined
      ) {
        throw (
          identity.error ??
          new Error('GitHub repository identity is not ready; no operation was attempted.')
        );
      }
      return withGitHubOperationTokenRetry(
        workspaceId,
        normalizedRepoFullName,
        operation,
        (token) => fn(token, normalizedRepoFullName),
        repositoryId
      );
    },
    [
      enabledWithInputs,
      workspaceId,
      normalizedRepoFullName,
      repositoryId,
      identity.error,
      withGitHubOperationTokenRetry,
    ]
  );

  const stateMatchesKey = loadedCacheKey === cacheKey;
  const syncSwitchedEntry =
    !stateMatchesKey && enabledWithInputs && cacheKey ? (memoryCache.get(cacheKey) ?? null) : null;
  const effectiveThreads = stateMatchesKey ? threads : (syncSwitchedEntry?.threads ?? []);
  const effectiveStatus: GitHubReviewCommentsStatus = stateMatchesKey
    ? status
    : syncSwitchedEntry
      ? 'success'
      : enabledWithInputs && cacheKey
        ? 'loading'
        : 'idle';
  const effectiveFetchedAt = stateMatchesKey ? fetchedAt : (syncSwitchedEntry?.fetchedAt ?? null);
  const effectiveError = stateMatchesKey ? error : null;

  return {
    threads: enabledWithInputs ? effectiveThreads : [],
    status: identity.error ? 'error' : effectiveStatus,
    error: identity.error ?? effectiveError,
    fetchedAt: enabledWithInputs ? effectiveFetchedAt : null,
    refresh,
    runWithToken,
  };
}
