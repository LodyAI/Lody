import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { atomWithStorage } from 'jotai/utils';
import { PlatformContext } from '@lody/platform/react';
import {
  machineSupportsGitHostControl,
  GitLabRepoRefSchema,
  remoteRepoKey,
  type GitHostBranchListResult,
  type GitHostRepositorySummary,
  type GitLabRepoRef,
  type MachineId,
  type MachineViewMeta,
} from '@lody/shared';
import { currentWorkspaceIdAtom, userAtom } from '@/atoms';
import { workspaceCloudMachinesByIdAtom } from '@/atoms/cloud-machines';
import { getMachineMetaMapAtom } from '@/atoms/machines';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { toast } from '@/lib/toast';

const REPOS_CACHE_TTL_MS = 60_000;
const BRANCHES_CACHE_TTL_MS = 30_000;
const SEARCH_DEBOUNCE_MS = 250;
const MAX_CACHE_ENTRIES = 64;

type CacheEntry<T> = { value: T; fetchedAtMs: number };
type QueryResult<T> = { ok: true; value: T } | { ok: false; error: string };

interface QueryCache<T> {
  entries: Map<string, CacheEntry<T>>;
  inFlight: Map<string, Promise<QueryResult<T>>>;
}

function createQueryCache<T>(): QueryCache<T> {
  return { entries: new Map(), inFlight: new Map() };
}

type RepoPage = { repos: GitHostRepositorySummary[]; nextPage?: number };
const reposCache = createQueryCache<RepoPage>();
const branchesCache = createQueryCache<GitHostBranchListResult>();
const invalidationListeners = new Set<(machineId: MachineId) => void>();

function setLruEntry<T>(cache: Map<string, CacheEntry<T>>, key: string, value: T): void {
  cache.delete(key);
  cache.set(key, { value, fetchedAtMs: Date.now() });
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function purgeMachineEntries<T>(cache: QueryCache<T>, machineId: MachineId): void {
  const token = `::${machineId}::`;
  for (const key of cache.entries.keys()) {
    if (key.includes(token)) cache.entries.delete(key);
  }
  for (const key of cache.inFlight.keys()) {
    if (key.includes(token)) cache.inFlight.delete(key);
  }
}

export function invalidateGitLabMachineCache(machineId: MachineId): void {
  purgeMachineEntries(reposCache, machineId);
  purgeMachineEntries(branchesCache, machineId);
  for (const listener of invalidationListeners) {
    listener(machineId);
  }
}

export function clearGitLabMachineReposCacheForTest(): void {
  reposCache.entries.clear();
  reposCache.inFlight.clear();
  branchesCache.entries.clear();
  branchesCache.inFlight.clear();
  invalidationListeners.clear();
}

function useCachedMachineGitHostQuery<T>(args: {
  cache: QueryCache<T>;
  machineId: MachineId | null | undefined;
  ttlMs: number;
  cacheKey: string | null;
  debounceMs: number;
  fetcher: () => Promise<QueryResult<T>>;
}): {
  data: T | null;
  isLoading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
} {
  const { cache, machineId, ttlMs, cacheKey, debounceMs, fetcher } = args;
  const [data, setData] = useState<T | null>(() =>
    cacheKey ? (cache.entries.get(cacheKey)?.value ?? null) : null
  );
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [invalidationEpoch, setInvalidationEpoch] = useState(0);
  const generationRef = useRef(0);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  useEffect(() => {
    if (!machineId) return;
    const listener = (invalidatedId: MachineId) => {
      if (invalidatedId === machineId) {
        setInvalidationEpoch((prev) => prev + 1);
      }
    };
    invalidationListeners.add(listener);
    return () => {
      invalidationListeners.delete(listener);
    };
  }, [machineId]);

  const runFetch = useCallback(
    async (force: boolean) => {
      if (!cacheKey) return;
      const cached = cache.entries.get(cacheKey);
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
        let flight = !force ? cache.inFlight.get(cacheKey) : undefined;
        if (!flight) {
          const started = fetcherRef.current();
          cache.inFlight.set(cacheKey, started);
          flight = started;
          void started.finally(() => {
            if (cache.inFlight.get(cacheKey) === started) {
              cache.inFlight.delete(cacheKey);
            }
          });
        }
        const res = await flight;
        if (generationRef.current !== gen) return;
        if (!res.ok) {
          setError(res.error);
          return;
        }
        setLruEntry(cache.entries, cacheKey, res.value);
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
    const cached = cache.entries.get(cacheKey);
    if (cached) {
      setData(cached.value);
      setError(null);
      if (Date.now() - cached.fetchedAtMs < ttlMs) {
        setIsLoading(false);
        return;
      }
    } else {
      // Clear prior repo's data immediately so Repo A never bleeds into Repo B.
      setData(null);
      setError(null);
    }

    if (debounceMs <= 0) {
      void runFetch(false);
      return () => {
        generationRef.current += 1;
      };
    }

    const timer = window.setTimeout(() => {
      if (generationRef.current !== cancelledGen) return;
      void runFetch(false);
    }, debounceMs);
    return () => {
      window.clearTimeout(timer);
      generationRef.current += 1;
    };
  }, [cache, cacheKey, debounceMs, invalidationEpoch, runFetch, ttlMs]);

  const refresh = useCallback(() => runFetch(true), [runFetch]);
  return { data, isLoading, error, refresh };
}

// A device preference, not a credential or an authorization grant. Only persist
// the identity explicitly chosen by the user, never the discovery response.
type Project = Pick<GitHostRepositorySummary, 'instanceId' | 'remoteRepo' | 'defaultBranch'>;
const projectsAtom = atomWithStorage<Record<string, Project[]>>(
  'lody-gitlab-projects',
  {},
  undefined,
  { getOnInit: true }
);

export function useGitLabProjects() {
  const workspace = useAtomValue(currentWorkspaceIdAtom);
  const user = useAtomValue(userAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const cloudMachinesById = useAtomValue(workspaceCloudMachinesByIdAtom);
  const rawMachines = useAtomValue(getMachineMetaMapAtom);
  const platform = useContext(PlatformContext);
  const cloudApi = platform?.capabilities.has('remoteMachines') ? platform.cloudApi : null;
  const queryCloudProjects = Boolean(cloudApi && workspace && runtime?.contentMode !== 'e2ee');
  const cloudRows = cloudApi?.useQuery(
    cloudOperations.machines.listCloudMachineGitLabProjects,
    queryCloudProjects && workspace ? { workspaceId: workspace } : 'skip'
  );
  const setCloudProjectEnabled = cloudApi?.useMutation(
    cloudOperations.machines.setCloudMachineGitLabProjectEnabled
  );
  const removeCloudInstanceProjects = cloudApi?.useMutation(
    cloudOperations.machines.removeCloudMachineGitLabInstanceProjects
  );
  const [stored, setStored] = useAtom(projectsAtom);
  const scope = useCallback(
    (machineId: MachineId) => JSON.stringify([user?.id, workspace, machineId]),
    [user?.id, workspace]
  );
  const isCloudMachine = useCallback(
    (machineId: MachineId): boolean => {
      if (cloudMachinesById.has(machineId)) return true;
      const meta = rawMachines.get(machineId);
      if (meta?.hostType === 'cloud') return true;
      return Boolean(workspace && meta?.ownerUserId === `svc_ws_${workspace}`);
    },
    [cloudMachinesById, rawMachines, workspace]
  );
  const isTeammatePersonalMachine = useCallback(
    (machineId: MachineId): boolean => {
      if (isCloudMachine(machineId)) return false;
      const ownerUserId = rawMachines.get(machineId)?.ownerUserId;
      return Boolean(ownerUserId && user?.id && ownerUserId !== user.id);
    },
    [isCloudMachine, rawMachines, user?.id]
  );
  const forMachine = useCallback(
    (machineId: MachineId | null | undefined): GitHostRepositorySummary[] => {
      if (!machineId) return [];
      if (isCloudMachine(machineId)) {
        return (cloudRows ?? [])
          .filter((row) => row.machineId === machineId)
          .flatMap((row) => {
            const parsed = GitLabRepoRefSchema.safeParse({
              provider: 'gitlab',
              baseUrl: row.baseUrl,
              repoPath: row.repoPath,
            });
            if (!parsed.success) return [];
            return [
              {
                instanceId: row.instanceId,
                remoteRepo: parsed.data,
                name: parsed.data.repoPath,
                defaultBranch: row.defaultBranch ?? null,
              },
            ];
          });
      }
      if (isTeammatePersonalMachine(machineId)) return [];
      const projects = stored?.[scope(machineId)];
      if (!Array.isArray(projects)) return [];
      return projects.flatMap((project) => {
        const parsed = GitLabRepoRefSchema.safeParse(project?.remoteRepo);
        if (!parsed.success || typeof project.instanceId !== 'string') return [];
        return [
          {
            instanceId: project.instanceId,
            remoteRepo: parsed.data,
            name: parsed.data.repoPath,
            defaultBranch: typeof project.defaultBranch === 'string' ? project.defaultBranch : null,
          },
        ];
      });
    },
    [cloudRows, isCloudMachine, isTeammatePersonalMachine, scope, stored]
  );
  const update = useCallback(
    (
      machineId: MachineId,
      change: { project: Project; enabled: boolean } | { removeInstance: string }
    ) => {
      if (isCloudMachine(machineId)) {
        if (!workspace) return;
        const run =
          'removeInstance' in change
            ? removeCloudInstanceProjects?.({
                workspaceId: workspace,
                machineId,
                instanceId: change.removeInstance,
              })
            : setCloudProjectEnabled?.({
                workspaceId: workspace,
                machineId,
                instanceId: change.project.instanceId,
                baseUrl: change.project.remoteRepo.baseUrl,
                repoPath: change.project.remoteRepo.repoPath,
                defaultBranch: change.project.defaultBranch,
                enabled: change.enabled,
              });
        void run?.catch((err: unknown) => {
          toast.error(err instanceof Error ? err.message : 'Failed to update GitLab project.');
        });
        return;
      }
      const key = scope(machineId);
      setStored((previous) => {
        const items = previous?.[key];
        const next = Array.isArray(items)
          ? items.filter((item) => {
              if (!GitLabRepoRefSchema.safeParse(item?.remoteRepo).success) return false;
              if ('removeInstance' in change) return item.instanceId !== change.removeInstance;
              return remoteRepoKey(item.remoteRepo) !== remoteRepoKey(change.project.remoteRepo);
            })
          : [];
        if ('project' in change && change.enabled) {
          const { instanceId, remoteRepo, defaultBranch } = change.project;
          next.push({ instanceId, remoteRepo, defaultBranch });
        }
        return { ...previous, [key]: next };
      });
    },
    [
      isCloudMachine,
      removeCloudInstanceProjects,
      scope,
      setCloudProjectEnabled,
      setStored,
      workspace,
    ]
  );
  return { forMachine, update };
}

export function useSelectedGitLabProjects(machineId: MachineId | null | undefined) {
  const { forMachine } = useGitLabProjects();
  return useMemo(() => forMachine(machineId), [forMachine, machineId]);
}

export function useGitLabMachineRepos(input: {
  machineId?: MachineId | null;
  machineMeta?: MachineViewMeta | null;
  isMachineOnline?: boolean;
  instanceId: string;
  page: number;
  query?: string;
  enabled?: boolean;
}): {
  repos: GitHostRepositorySummary[];
  nextPage?: number;
  isLoading: boolean;
  error: string | null;
  supported: boolean;
  refresh: () => Promise<void>;
} {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const workspaceId = useAtomValue(currentWorkspaceIdAtom) ?? 'local';
  const userId = useAtomValue(userAtom)?.id;
  const supported = Boolean(
    input.machineId &&
    input.isMachineOnline !== false &&
    machineSupportsGitHostControl(input.machineMeta, 2)
  );
  const active = Boolean((input.enabled ?? true) && runtime && supported && input.machineId);
  const trimmedQuery = input.query?.trim() ?? '';
  const cacheKey = active
    ? `${workspaceId}::${input.machineId}::${JSON.stringify([userId, input.instanceId, input.page, trimmedQuery.toLowerCase()])}`
    : null;

  const { data, isLoading, error, refresh } = useCachedMachineGitHostQuery<RepoPage>({
    cache: reposCache,
    machineId: input.machineId,
    ttlMs: REPOS_CACHE_TTL_MS,
    cacheKey,
    debounceMs: trimmedQuery ? SEARCH_DEBOUNCE_MS : 0,
    fetcher: async () => {
      if (!runtime || !input.machineId) {
        return { ok: false, error: 'Machine runtime unavailable.' };
      }
      const res = await runtime.requestMachineGitHostControl(input.machineId, {
        action: 'list-repos',
        instanceId: input.instanceId,
        page: input.page,
        ...(trimmedQuery ? { query: trimmedQuery } : {}),
        perPage: 50,
      });
      if (!res.ok) return { ok: false, error: res.error };
      return {
        ok: true,
        value: {
          repos: (res.repos ?? []).filter((repo) => repo.instanceId === input.instanceId),
          nextPage: res.nextPage,
        },
      };
    },
  });

  return {
    repos: data?.repos ?? [],
    nextPage: data?.nextPage,
    isLoading,
    error,
    supported,
    refresh,
  };
}

export function useGitLabRepoBranches(input: {
  machineId?: MachineId | null;
  remoteRepo?: GitLabRepoRef | null;
  query?: string;
  enabled?: boolean;
}): {
  branches: string[];
  defaultBranch: string | null;
  isLoading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
} {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const workspaceId = useAtomValue(currentWorkspaceIdAtom) ?? 'local';
  const active = Boolean((input.enabled ?? true) && runtime && input.machineId && input.remoteRepo);
  const trimmedQuery = input.query?.trim() ?? '';
  const cacheKey =
    active && input.remoteRepo
      ? `${workspaceId}::${input.machineId}::${input.remoteRepo.baseUrl}::${input.remoteRepo.repoPath.toLowerCase()}::${trimmedQuery.toLowerCase()}`
      : null;

  const { data, isLoading, error, refresh } = useCachedMachineGitHostQuery<GitHostBranchListResult>(
    {
      cache: branchesCache,
      machineId: input.machineId,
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
    defaultBranch: data?.defaultBranch ?? null,
    isLoading,
    error,
    refresh,
  };
}
