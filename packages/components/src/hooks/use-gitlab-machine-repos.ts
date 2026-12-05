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

const reposCache = new Map<string, { repos: GitHostRepositorySummary[]; fetchedAtMs: number }>();
const branchesCache = new Map<string, { result: GitHostBranchListResult; fetchedAtMs: number }>();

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

  const [repos, setRepos] = useState<GitHostRepositorySummary[]>(() =>
    cacheKey ? (reposCache.get(cacheKey)?.repos ?? []) : []
  );
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generationRef = useRef(0);

  const fetchRepos = useCallback(
    async (force = false) => {
      if (!active || !runtime || !input.machineId || !cacheKey) return;
      const cached = reposCache.get(cacheKey);
      if (!force && cached && Date.now() - cached.fetchedAtMs < REPOS_CACHE_TTL_MS) {
        setRepos(cached.repos);
        setError(null);
        return;
      }

      const gen = ++generationRef.current;
      setIsLoading(true);
      setError(null);
      try {
        const res = await runtime.requestMachineGitHostControl(input.machineId, {
          action: 'list-repos',
          ...(trimmedQuery ? { query: trimmedQuery } : {}),
          perPage: 50,
        });
        if (generationRef.current !== gen) return;
        if (!res.ok) {
          setError(res.error);
          return;
        }
        const next = res.repos ?? [];
        reposCache.set(cacheKey, { repos: next, fetchedAtMs: Date.now() });
        setRepos(next);
      } catch (err) {
        if (generationRef.current !== gen) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (generationRef.current === gen) {
          setIsLoading(false);
        }
      }
    },
    [active, cacheKey, input.machineId, runtime, trimmedQuery]
  );

  useEffect(() => {
    if (!active || !cacheKey) {
      setRepos([]);
      setIsLoading(false);
      setError(null);
      return;
    }
    const cached = reposCache.get(cacheKey);
    if (cached) {
      setRepos(cached.repos);
      if (Date.now() - cached.fetchedAtMs < REPOS_CACHE_TTL_MS) return;
    }
    const delay = trimmedQuery ? SEARCH_DEBOUNCE_MS : 0;
    const timer = window.setTimeout(() => {
      void fetchRepos(false);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [active, cacheKey, fetchRepos, trimmedQuery]);

  const refresh = useCallback(() => fetchRepos(true), [fetchRepos]);

  return { repos, isLoading, error, supported, refresh };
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

  const [result, setResult] = useState<GitHostBranchListResult | null>(() =>
    cacheKey ? (branchesCache.get(cacheKey)?.result ?? null) : null
  );
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generationRef = useRef(0);

  const fetchBranches = useCallback(
    async (force = false) => {
      if (!active || !runtime || !input.machineId || !input.remoteRepo || !cacheKey) return;
      const cached = branchesCache.get(cacheKey);
      if (!force && cached && Date.now() - cached.fetchedAtMs < BRANCHES_CACHE_TTL_MS) {
        setResult(cached.result);
        setError(null);
        return;
      }

      const gen = ++generationRef.current;
      setIsLoading(true);
      setError(null);
      try {
        const res = await runtime.requestMachineGitHostControl(input.machineId, {
          action: 'list-branches',
          remoteRepo: input.remoteRepo,
          ...(trimmedQuery ? { query: trimmedQuery } : {}),
          perPage: 100,
        });
        if (generationRef.current !== gen) return;
        if (!res.ok) {
          setError(res.error);
          return;
        }
        if (res.branches) {
          branchesCache.set(cacheKey, { result: res.branches, fetchedAtMs: Date.now() });
          setResult(res.branches);
        }
      } catch (err) {
        if (generationRef.current !== gen) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (generationRef.current === gen) {
          setIsLoading(false);
        }
      }
    },
    [active, cacheKey, input.machineId, input.remoteRepo, runtime, trimmedQuery]
  );

  useEffect(() => {
    if (!active || !cacheKey) {
      setResult(null);
      setIsLoading(false);
      setError(null);
      return;
    }
    const cached = branchesCache.get(cacheKey);
    if (cached) {
      setResult(cached.result);
      if (Date.now() - cached.fetchedAtMs < BRANCHES_CACHE_TTL_MS) return;
    }
    const delay = trimmedQuery ? SEARCH_DEBOUNCE_MS : 0;
    const timer = window.setTimeout(() => {
      void fetchBranches(false);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [active, cacheKey, fetchBranches, trimmedQuery]);

  const refresh = useCallback(() => fetchBranches(true), [fetchBranches]);

  return {
    branches: result?.branches ?? [],
    defaultBranch: result?.defaultBranch ?? 'main',
    isLoading,
    error,
    refresh,
  };
}
