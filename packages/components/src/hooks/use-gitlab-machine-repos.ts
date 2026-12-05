import { useCallback, useEffect, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import {
  machineSupportsGitHostManagedRepos,
  type GitHostBranchListResult,
  type GitHostRepositorySummary,
  type GitLabRepoRef,
  type MachineId,
  type MachineViewMeta,
} from '@lody/shared';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';

const REPOS_CACHE_TTL_MS = 60_000;
const BRANCHES_CACHE_TTL_MS = 30_000;
const SEARCH_DEBOUNCE_MS = 250;
const MAX_CACHE_ENTRIES = 64;

type CacheEntry<T> = { value: T; fetchedAtMs: number };

const reposCache = new Map<string, CacheEntry<GitHostRepositorySummary[]>>();
const branchesCache = new Map<string, CacheEntry<GitHostBranchListResult>>();

function setLruEntry<T>(cache: Map<string, CacheEntry<T>>, key: string, value: T): void {
  cache.delete(key);
  cache.set(key, { value, fetchedAtMs: Date.now() });
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function invalidateGitLabMachineCache(machineId: MachineId): void {
  const prefix = `${machineId}::`;
  for (const key of reposCache.keys()) {
    if (key.startsWith(prefix)) reposCache.delete(key);
  }
  for (const key of branchesCache.keys()) {
    if (key.startsWith(prefix)) branchesCache.delete(key);
  }
}

function useCachedMachineGitHostQuery<T>(args: {
  cache: Map<string, CacheEntry<T>>;
  ttlMs: number;
  cacheKey: string | null;
  debounceMs: number;
  fetcher: () => Promise<{ ok: true; value: T } | { ok: false; error: string }>;
}): {
  data: T | null;
  isLoading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
} {
  const { cache, ttlMs, cacheKey, debounceMs, fetcher } = args;
  const [data, setData] = useState<T | null>(() =>
    cacheKey ? (cache.get(cacheKey)?.value ?? null) : null
  );
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generationRef = useRef(0);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  const runFetch = useCallback(
    async (force: boolean) => {
      if (!cacheKey) return;
      const cached = cache.get(cacheKey);
      if (!force && cached && Date.now() - cached.fetchedAtMs < ttlMs) {
        generationRef.current += 1;
        setData(cached.value);
        setError(null);
        setIsLoading(false);
        return;
      }

      const gen = ++generationRef.current;
      setIsLoading(true);
      setError(null);
      try {
        const res = await fetcherRef.current();
        if (generationRef.current !== gen) return;
        if (!res.ok) {
          setError(res.error);
          return;
        }
        setLruEntry(cache, cacheKey, res.value);
        setData(res.value);
      } catch (err) {
        if (generationRef.current !== gen) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (generationRef.current === gen) {
          setIsLoading(false);
        }
      }
    },
    [cache, cacheKey, ttlMs]
  );

  useEffect(() => {
    const cancelledGen = ++generationRef.current;
    if (!cacheKey) {
      setData(null);
      setIsLoading(false);
      setError(null);
      return;
    }
    const cached = cache.get(cacheKey);
    if (cached) {
      setData(cached.value);
      setError(null);
      if (Date.now() - cached.fetchedAtMs < ttlMs) {
        setIsLoading(false);
        return;
      }
    } else {
      // Immediately clear prior repo's data so Repo A's branches/defaultBranch never bleed into Repo B.
      setData(null);
      setError(null);
    }

    const timer = window.setTimeout(() => {
      if (generationRef.current !== cancelledGen) return;
      void runFetch(false);
    }, debounceMs);
    return () => {
      window.clearTimeout(timer);
      generationRef.current += 1;
    };
  }, [cache, cacheKey, debounceMs, runFetch, ttlMs]);

  const refresh = useCallback(() => runFetch(true), [runFetch]);
  return { data, isLoading, error, refresh };
}

export function useGitLabMachineRepos(input: {
  machineId?: MachineId | null;
  machineMeta?: MachineViewMeta | null;
  isMachineOnline?: boolean;
  query?: string;
  enabled?: boolean;
}): {
  repos: GitHostRepositorySummary[];
  isLoading: boolean;
  error: string | null;
  supported: boolean;
  refresh: () => Promise<void>;
} {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const supported = Boolean(
    input.machineId &&
    input.isMachineOnline !== false &&
    machineSupportsGitHostManagedRepos(input.machineMeta)
  );
  const active = Boolean((input.enabled ?? true) && runtime && supported && input.machineId);
  const trimmedQuery = input.query?.trim() ?? '';
  const cacheKey = active ? `${input.machineId}::${trimmedQuery.toLowerCase()}` : null;

  const { data, isLoading, error, refresh } = useCachedMachineGitHostQuery<
    GitHostRepositorySummary[]
  >({
    cache: reposCache,
    ttlMs: REPOS_CACHE_TTL_MS,
    cacheKey,
    debounceMs: trimmedQuery ? SEARCH_DEBOUNCE_MS : 0,
    fetcher: async () => {
      if (!runtime || !input.machineId) {
        return { ok: false, error: 'Machine runtime unavailable.' };
      }
      const res = await runtime.requestMachineGitHostControl(input.machineId, {
        action: 'list-repos',
        ...(trimmedQuery ? { query: trimmedQuery } : {}),
        perPage: 50,
      });
      if (!res.ok) return { ok: false, error: res.error };
      return { ok: true, value: res.repos ?? [] };
    },
  });

  return { repos: data ?? [], isLoading, error, supported, refresh };
}

export function useGitLabRepoBranches(input: {
  machineId?: MachineId | null;
  remoteRepo?: GitLabRepoRef | null;
  query?: string;
  enabled?: boolean;
}): {
  branches: string[];
  defaultBranch: string;
  isLoading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
} {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const active = Boolean(
    (input.enabled ?? true) && runtime && input.machineId && input.remoteRepo
  );
  const trimmedQuery = input.query?.trim() ?? '';
  const cacheKey =
    active && input.remoteRepo
      ? `${input.machineId}::${input.remoteRepo.baseUrl}::${input.remoteRepo.repoPath.toLowerCase()}::${trimmedQuery.toLowerCase()}`
      : null;

  const { data, isLoading, error, refresh } = useCachedMachineGitHostQuery<GitHostBranchListResult>(
    {
      cache: branchesCache,
      ttlMs: BRANCHES_CACHE_TTL_MS,
      cacheKey,
      debounceMs: trimmedQuery ? SEARCH_DEBOUNCE_MS : 0,
      fetcher: async () => {
        if (!runtime || !input.machineId || !input.remoteRepo) {
          return { ok: false, error: 'Machine runtime unavailable.' };
        }
        const res = await runtime.requestMachineGitHostControl(input.machineId, {
          action: 'list-branches',
          remoteRepo: input.remoteRepo,
          ...(trimmedQuery ? { query: trimmedQuery } : {}),
          perPage: 100,
        });
        if (!res.ok) return { ok: false, error: res.error };
        return {
          ok: true,
          value: res.branches ?? { defaultBranch: null, branches: [] },
        };
      },
    }
  );

  return {
    branches: data?.branches ?? [],
    defaultBranch: data?.defaultBranch ?? 'main',
    isLoading,
    error,
    refresh,
  };
}
