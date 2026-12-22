import { useCallback, useEffect, useMemo } from 'react';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import { useAtomValue } from 'jotai';
import {
  DEFAULT_GITHUB_BASE_URL,
  GitHubPermissionError,
  githubFetchRepoPullRequests,
  remoteRepoKey,
  type PrOverviewKnownRepo,
  type PrOverviewStateFilter,
  type RemotePullRequestSummary,
} from '@lody/shared';
import { usePlatform } from '@lody/platform/react';
import { userAtom } from '@/atoms';
import { cloudOperations } from '@/lib/cloud-api-operations';
import {
  subscribeGitHubWorkspaceInvalidation,
  withGitHubTokenRetry,
} from '@/lib/github-token';
import type { LegacyWorkspaceQueryStatus } from '@/lib/legacy-workspace-admission';
import { useGithubWorkspaceQuery, useGithubWorkspaceStatus } from './use-github-workspace';
import { useLegacyWorkspaceQueryStatus } from './use-workspace-feature';

const DEFAULT_MAX_ALL_REPOS = 8;
const DEFAULT_MAX_PUBLIC_REPOS = 4;
const PR_OVERVIEW_STALE_TIME_MS = 60_000;
const PR_OVERVIEW_GC_TIME_MS = 5 * 60_000;

export type RepoFetchPlan = {
  repoKey: string;
  repoFullName: string;
  mode: 'hosted' | 'public';
  repositoryId?: number;
};

type RepoFetchResult = {
  repoKey: string;
  prs: RemotePullRequestSummary[];
  accessible: boolean;
};

export type PlanRepoPullRequestFetchesInput = {
  enabled: boolean;
  isLocalPlatform: boolean;
  workspaceId?: string | null;
  legacyStatus: LegacyWorkspaceQueryStatus;
  githubStatus: LegacyWorkspaceQueryStatus;
  /** True once hosted workspace repositories have loaded (or hosted query is not applicable). */
  hostedReposSettled: boolean;
  hostedRepoByKey: ReadonlyMap<string, { fullName: string; id?: number }>;
  /** Candidate repos ordered by relevance (active PRs/sessions first). */
  candidateRepos: readonly PrOverviewKnownRepo[];
  selectedRepoKey?: string | null;
  maxAllRepos?: number;
  maxPublicRepos?: number;
};

/**
 * Pure fetch planner enforcing privacy, E2EE, and local-only boundaries:
 * - Local-only desktop builds never issue outbound GitHub requests (Layer 1 stays local).
 * - E2EE workspaces (`legacyStatus === 'blocked'`) and pending admission (`'pending'`)
 *   NEVER issue unauthenticated public probes, so private repo names cannot leak out.
 * - While hosted workspace repositories are still loading, public probes wait so
 *   authorized private repos never fall through to anonymous 404 requests.
 * - Hosted repos with active/recent sessions (earlier in `candidateRepos`) are
 *   prioritized ahead of dormant workspace repos when capped at `maxAllRepos`.
 */
export function planRepoPullRequestFetches({
  enabled,
  isLocalPlatform,
  workspaceId,
  legacyStatus,
  githubStatus,
  hostedReposSettled,
  hostedRepoByKey,
  candidateRepos,
  selectedRepoKey,
  maxAllRepos = DEFAULT_MAX_ALL_REPOS,
  maxPublicRepos = DEFAULT_MAX_PUBLIC_REPOS,
}: PlanRepoPullRequestFetchesInput): RepoFetchPlan[] {
  if (!enabled || isLocalPlatform) return [];

  const allowHosted = Boolean(workspaceId && githubStatus === 'allowed');
  const allowPublicFallback =
    legacyStatus === 'allowed' && githubStatus !== 'pending' && hostedReposSettled;

  // Build ordered github.com candidate map: session/recent repos first, then remaining hosted repos.
  const orderedCandidates = new Map<string, PrOverviewKnownRepo>();
  for (const repo of candidateRepos) {
    if (repo.provider !== 'github' || repo.baseUrl.toLowerCase() !== DEFAULT_GITHUB_BASE_URL) {
      continue;
    }
    const key = remoteRepoKey({
      provider: 'github',
      baseUrl: DEFAULT_GITHUB_BASE_URL,
      repoPath: repo.repoFullName,
    });
    if (!orderedCandidates.has(key)) {
      orderedCandidates.set(key, repo);
    }
  }
  for (const [key, hosted] of hostedRepoByKey) {
    if (!orderedCandidates.has(key)) {
      orderedCandidates.set(key, {
        provider: 'github',
        baseUrl: DEFAULT_GITHUB_BASE_URL,
        repoFullName: hosted.fullName,
      });
    }
  }

  const toPlan = (key: string, repo: PrOverviewKnownRepo): RepoFetchPlan | null => {
    const hosted = hostedRepoByKey.get(key);
    if (hosted && allowHosted) {
      return {
        repoKey: key,
        repoFullName: hosted.fullName,
        mode: 'hosted',
        repositoryId: hosted.id,
      };
    }
    if (!allowPublicFallback) {
      return null;
    }
    return {
      repoKey: key,
      repoFullName: repo.repoFullName,
      mode: 'public',
    };
  };

  if (selectedRepoKey && selectedRepoKey !== 'all') {
    const selected = orderedCandidates.get(selectedRepoKey);
    if (!selected) return [];
    const plan = toPlan(selectedRepoKey, selected);
    return plan ? [plan] : [];
  }

  const hostedPlans: RepoFetchPlan[] = [];
  const publicPlans: RepoFetchPlan[] = [];
  for (const [key, repo] of orderedCandidates) {
    const plan = toPlan(key, repo);
    if (!plan) continue;
    if (plan.mode === 'hosted') {
      hostedPlans.push(plan);
    } else {
      publicPlans.push(plan);
    }
  }

  const selectedHosted = hostedPlans.slice(0, maxAllRepos);
  const remainingBudget = Math.max(0, maxAllRepos - selectedHosted.length);
  const selectedPublic = publicPlans.slice(0, Math.min(remainingBudget, maxPublicRepos));
  return [...selectedHosted, ...selectedPublic];
}

export type UseRepoPullRequestsOptions = {
  workspaceId?: string | null;
  candidateRepos: readonly PrOverviewKnownRepo[];
  selectedRepoKey?: string | null;
  stateFilter: PrOverviewStateFilter;
  enabled?: boolean;
  maxAllRepos?: number;
};

export type UseRepoPullRequestsResult = {
  remotePrs: RemotePullRequestSummary[];
  hostedRepos: PrOverviewKnownRepo[];
  hostedRepoKeys: ReadonlySet<string>;
  publicReadableRepoKeys: ReadonlySet<string>;
  hasHostedGitHub: boolean;
  hasAnyRemoteAccess: boolean;
  canRefresh: boolean;
  isFetching: boolean;
  isLoading: boolean;
  lastUpdatedAtMs: number | null;
  error: string | null;
  refetch: () => void;
};

export function useRepoPullRequests({
  workspaceId,
  candidateRepos,
  selectedRepoKey,
  stateFilter,
  enabled = true,
  maxAllRepos = DEFAULT_MAX_ALL_REPOS,
}: UseRepoPullRequestsOptions): UseRepoPullRequestsResult {
  const queryClient = useQueryClient();
  const platform = usePlatform();
  const accountId = useAtomValue(userAtom)?.id ?? null;
  const isLocalPlatform = platform.kind === 'local';
  const legacyStatus = useLegacyWorkspaceQueryStatus(workspaceId);
  const githubStatus = useGithubWorkspaceStatus(workspaceId);
  const canQueryHostedRepos = Boolean(
    enabled && !isLocalPlatform && workspaceId && githubStatus === 'allowed'
  );

  // Evict cached private-repository PR summaries immediately when GitHub tokens
  // or workspace/account access are invalidated.
  useEffect(() => {
    if (!workspaceId) return undefined;
    return subscribeGitHubWorkspaceInvalidation((invalidatedWorkspaceId) => {
      if (invalidatedWorkspaceId === workspaceId) {
        queryClient.removeQueries({ queryKey: ['pr-overview-remote', workspaceId] });
      }
    });
  }, [queryClient, workspaceId]);

  const workspaceRepos = useGithubWorkspaceQuery(
    cloudOperations.github.getWorkspaceRepositories,
    canQueryHostedRepos ? { workspaceId: workspaceId! } : 'skip'
  );

  const hostedRepos = useMemo<PrOverviewKnownRepo[]>(() => {
    if (isLocalPlatform || !workspaceRepos || workspaceRepos.length === 0) return [];
    const seen = new Set<string>();
    const list: PrOverviewKnownRepo[] = [];
    for (const repo of workspaceRepos) {
      const fullName = repo.fullName?.trim();
      if (!fullName) continue;
      const key = fullName.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({
        provider: 'github',
        baseUrl: DEFAULT_GITHUB_BASE_URL,
        repoFullName: fullName,
      });
    }
    return list;
  }, [isLocalPlatform, workspaceRepos]);

  const hostedRepoByKey = useMemo(() => {
    const map = new Map<string, { fullName: string; id?: number }>();
    if (isLocalPlatform) return map;
    for (const repo of workspaceRepos ?? []) {
      const fullName = repo.fullName?.trim();
      if (!fullName) continue;
      const key = remoteRepoKey({
        provider: 'github',
        baseUrl: DEFAULT_GITHUB_BASE_URL,
        repoPath: fullName,
      });
      map.set(key, {
        fullName,
        id: Number.isSafeInteger(repo.id) && repo.id > 0 ? repo.id : undefined,
      });
    }
    return map;
  }, [isLocalPlatform, workspaceRepos]);

  const hostedRepoKeys = useMemo<ReadonlySet<string>>(
    () => new Set(hostedRepoByKey.keys()),
    [hostedRepoByKey]
  );

  const hasHostedGitHub = !isLocalPlatform && githubStatus === 'allowed' && hostedRepoByKey.size > 0;
  const hostedReposSettled = !canQueryHostedRepos || workspaceRepos !== undefined;

  const fetchPlans = useMemo(
    () =>
      planRepoPullRequestFetches({
        enabled,
        isLocalPlatform,
        workspaceId,
        legacyStatus,
        githubStatus,
        hostedReposSettled,
        hostedRepoByKey,
        candidateRepos,
        selectedRepoKey,
        maxAllRepos,
      }),
    [
      candidateRepos,
      enabled,
      githubStatus,
      hostedRepoByKey,
      hostedReposSettled,
      isLocalPlatform,
      legacyStatus,
      maxAllRepos,
      selectedRepoKey,
      workspaceId,
    ]
  );

  const queryResults = useQueries({
    queries: fetchPlans.map((plan) => ({
      queryKey:
        plan.mode === 'hosted'
          ? ([
              'pr-overview-remote',
              workspaceId ?? 'local',
              accountId ?? 'anon',
              'hosted',
              plan.repoFullName.toLowerCase(),
              stateFilter,
            ] as const)
          : ([
              'pr-overview-remote',
              'public',
              'public',
              plan.repoFullName.toLowerCase(),
              stateFilter,
            ] as const),
      enabled,
      staleTime: PR_OVERVIEW_STALE_TIME_MS,
      gcTime: PR_OVERVIEW_GC_TIME_MS,
      retry: false,
      queryFn: async ({ signal }: { signal: AbortSignal }): Promise<RepoFetchResult> => {
        if (plan.mode === 'hosted' && workspaceId) {
          const prs = await withGitHubTokenRetry(
            workspaceId,
            plan.repoFullName,
            (token) =>
              githubFetchRepoPullRequests(token, plan.repoFullName, {
                states: stateFilter,
                limit: 50,
                signal,
              }),
            plan.repositoryId
          );
          return { repoKey: plan.repoKey, prs, accessible: true };
        }
        try {
          const prs = await githubFetchRepoPullRequests('', plan.repoFullName, {
            states: stateFilter,
            limit: 30,
            signal,
          });
          return { repoKey: plan.repoKey, prs, accessible: true };
        } catch (err) {
          if (err instanceof Error && err.name === 'AbortError') {
            throw err;
          }
          // Private, missing, or rate-limited public probes quietly stay on Layer 1.
          if (err instanceof GitHubPermissionError) {
            return { repoKey: plan.repoKey, prs: [], accessible: false };
          }
          return { repoKey: plan.repoKey, prs: [], accessible: false };
        }
      },
    })),
  });

  const remotePrs = useMemo(() => {
    const merged: RemotePullRequestSummary[] = [];
    for (const result of queryResults) {
      if (result.data?.prs.length) {
        merged.push(...result.data.prs);
      }
    }
    return merged;
  }, [queryResults]);

  const publicReadableRepoKeys = useMemo<ReadonlySet<string>>(() => {
    const set = new Set<string>();
    for (const result of queryResults) {
      if (result.data?.accessible) {
        set.add(result.data.repoKey);
      }
    }
    return set;
  }, [queryResults]);

  const hasAnyRemoteAccess = useMemo(
    () => hasHostedGitHub || publicReadableRepoKeys.size > 0,
    [hasHostedGitHub, publicReadableRepoKeys]
  );

  const isFetching = queryResults.some((result) => result.isFetching);
  const isLoading = queryResults.some((result) => result.isLoading);

  const lastUpdatedAtMs = useMemo(() => {
    let latest = 0;
    for (const result of queryResults) {
      if (result.dataUpdatedAt > latest) {
        latest = result.dataUpdatedAt;
      }
    }
    return latest > 0 ? latest : null;
  }, [queryResults]);

  const error = useMemo(() => {
    for (const result of queryResults) {
      if (result.error instanceof Error && !(result.error instanceof GitHubPermissionError)) {
        return result.error.message;
      }
    }
    return null;
  }, [queryResults]);

  const refetch = useCallback(() => {
    for (const result of queryResults) {
      void result.refetch();
    }
  }, [queryResults]);

  return {
    remotePrs,
    hostedRepos,
    hostedRepoKeys,
    publicReadableRepoKeys,
    hasHostedGitHub,
    hasAnyRemoteAccess,
    canRefresh: fetchPlans.length > 0,
    isFetching,
    isLoading,
    lastUpdatedAtMs,
    error,
    refetch,
  };
}
