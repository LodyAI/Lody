import { useCallback, useEffect, useMemo } from 'react';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import { useAtomValue } from 'jotai';
import {
  DEFAULT_GITHUB_BASE_URL,
  GitHubPermissionError,
  MACHINE_PROTOCOL_CAPABILITIES,
  MAX_PULL_REQUESTS_BY_NUMBER,
  githubFetchPullRequestsByNumber,
  githubFetchRepoPullRequests,
  machineSupportsGitHostControl,
  machineSupportsProtocolCapability,
  remoteRepoKey,
  type MachineId,
  type MachineViewMeta,
  type PrOverviewKnownRepo,
  type PrOverviewStateFilter,
  type RemotePullRequestSummary,
} from '@lody/shared';
import { usePlatform } from '@lody/platform/react';
import { localCliStartingAtom, localMachineIdAtom } from '@/atoms/local-probe';
import { realOnlineMachineIdsAtom } from '@/atoms/presence';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { subscribeGitHubWorkspaceInvalidation, withGitHubTokenRetry } from '@/lib/github-token';
import type { LegacyWorkspaceQueryStatus } from '@/lib/legacy-workspace-admission';
import { useGithubWorkspaceQuery, useGithubWorkspaceStatus } from './use-github-workspace';
import { useVisibleLocalProjects } from './use-visible-local-projects';
import { useVisibleMachineMetas } from './use-visible-machine-metas';
import { useVisibleMachineIdSet } from './use-visible-session-metas';
import { useLegacyWorkspaceQueryStatus } from './use-workspace-feature';

const DEFAULT_MAX_ALL_REPOS = 8;
const DEFAULT_MAX_PUBLIC_REPOS = 4;
const PR_OVERVIEW_STALE_TIME_MS = 60_000;
const PR_OVERVIEW_GC_TIME_MS = 5 * 60_000;

export type MachinePrFetchCandidate = {
  machineId: MachineId;
  /** True when the daemon can safely serve `list-github-prs` (local IPC or E2EE owned machine). */
  canListGitHubPrs: boolean;
  /** True when the daemon is reachable online and supports `machine/git-host-control` v3. */
  canListGitLabMrs: boolean;
  /** True when this is the local desktop's own machine. */
  isLocal: boolean;
  /** Canonical repo keys registered as local projects on this machine. */
  localRepoKeys?: ReadonlySet<string>;
};

export type RepoFetchPlan =
  | {
      repoKey: string;
      repoFullName: string;
      mode: 'hosted';
      repositoryId?: number;
    }
  | {
      repoKey: string;
      repoFullName: string;
      mode: 'machine_github';
      machineId: MachineId;
      /** True only when Tier 3 anonymous public REST fallback is allowed if local `gh` is absent. */
      allowPublicFallback: boolean;
    }
  | {
      repoKey: string;
      repoFullName: string;
      baseUrl: string;
      mode: 'machine_gitlab';
      machineId: MachineId;
    }
  | {
      repoKey: string;
      repoFullName: string;
      mode: 'public';
    };

type RepoFetchResult = {
  repoKey: string;
  prs: RemotePullRequestSummary[];
  accessible: boolean;
  publicReadable: boolean;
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
  /** Reachable v3 machines eligible for Tier 2 machine-local PR/MR listing. */
  machineCandidates?: readonly MachinePrFetchCandidate[];
  /** Optional session-derived preferred machine per canonical repo key. */
  preferredMachineByRepoKey?: ReadonlyMap<string, MachineId>;
  selectedRepoKey?: string | null;
  maxAllRepos?: number;
  maxPublicRepos?: number;
  /** Read only `candidateRepos`, never the workspace's other hosted repositories. */
  candidatesOnly?: boolean;
};

function pickMachineForRepo(
  candidates: readonly MachinePrFetchCandidate[],
  provider: 'github' | 'gitlab',
  repoKey: string,
  preferredMachineId?: MachineId
): MachinePrFetchCandidate | null {
  const eligible = candidates.filter((candidate) =>
    provider === 'github' ? candidate.canListGitHubPrs : candidate.canListGitLabMrs
  );
  if (eligible.length === 0) return null;

  // 1. Prefer a machine that already has this repo registered as a local project (local machine wins ties).
  const withLocalRepo = eligible.filter((candidate) => candidate.localRepoKeys?.has(repoKey));
  if (withLocalRepo.length > 0) {
    return withLocalRepo.find((candidate) => candidate.isLocal) ?? withLocalRepo[0]!;
  }

  // 2. Prefer the machine associated with the repo's most recent linked session.
  if (preferredMachineId) {
    const preferred = eligible.find((candidate) => candidate.machineId === preferredMachineId);
    if (preferred) return preferred;
  }

  // 3. Prefer the local desktop machine, then deterministic first eligible machine.
  return eligible.find((candidate) => candidate.isLocal) ?? eligible[0]!;
}

/**
 * Pure fetch planner enforcing privacy, E2EE, ownership, and local-only boundaries:
 * - Tier 1 (`hosted`): Authorized workspace GitHub repos via hosted token (cloud builds only).
 * - Tier 2 (`machine_github` / `machine_gitlab`): Direct machine-local `gh` / GitLab RPC on
 *   reachable v3 machines — works in local-only desktop, E2EE, and unlinked cloud workspaces
 *   without touching Lody product cloud. `machine_github` is strictly limited to local IPC or
 *   E2EE owned machines so shared teammates never borrow the owner's `gh` credentials.
 * - Tier 3 (`public`): Anonymous GitHub REST fallback ONLY for plaintext cloud workspaces once
 *   hosted repositories have settled — NEVER in local-only desktop, E2EE, or pending admission.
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
  machineCandidates = [],
  preferredMachineByRepoKey,
  selectedRepoKey,
  maxAllRepos = DEFAULT_MAX_ALL_REPOS,
  maxPublicRepos = DEFAULT_MAX_PUBLIC_REPOS,
  candidatesOnly = false,
}: PlanRepoPullRequestFetchesInput): RepoFetchPlan[] {
  if (!enabled) return [];

  const allowHosted = Boolean(!isLocalPlatform && workspaceId && githubStatus === 'allowed');
  const allowPublicFallback =
    !isLocalPlatform &&
    legacyStatus === 'allowed' &&
    githubStatus !== 'pending' &&
    hostedReposSettled;
  const allowMachineGitHubRpc =
    isLocalPlatform ||
    (legacyStatus !== 'pending' && githubStatus !== 'pending' && hostedReposSettled);
  const allowMachineGitLabRpc = isLocalPlatform || legacyStatus !== 'pending';

  // Build ordered candidate map (GitHub + GitLab): session/recent repos first, then remaining hosted repos.
  const orderedCandidates = new Map<string, PrOverviewKnownRepo>();
  for (const repo of candidateRepos) {
    if (repo.provider === 'github' && repo.baseUrl.toLowerCase() !== DEFAULT_GITHUB_BASE_URL) {
      continue;
    }
    const key = remoteRepoKey({
      provider: repo.provider,
      baseUrl: repo.provider === 'github' ? DEFAULT_GITHUB_BASE_URL : repo.baseUrl,
      repoPath: repo.repoFullName,
    });
    if (!orderedCandidates.has(key)) {
      orderedCandidates.set(key, repo);
    }
  }
  if (!isLocalPlatform && !candidatesOnly) {
    for (const [key, hosted] of hostedRepoByKey) {
      if (!orderedCandidates.has(key)) {
        orderedCandidates.set(key, {
          provider: 'github',
          baseUrl: DEFAULT_GITHUB_BASE_URL,
          repoFullName: hosted.fullName,
        });
      }
    }
  }

  const toPlan = (key: string, repo: PrOverviewKnownRepo): RepoFetchPlan | null => {
    const preferredMachineId = preferredMachineByRepoKey?.get(key);

    if (repo.provider === 'gitlab') {
      if (!allowMachineGitLabRpc) return null;
      const machine = pickMachineForRepo(machineCandidates, 'gitlab', key, preferredMachineId);
      if (!machine) return null;
      return {
        repoKey: key,
        repoFullName: repo.repoFullName,
        baseUrl: repo.baseUrl,
        mode: 'machine_gitlab',
        machineId: machine.machineId,
      };
    }

    const hosted = hostedRepoByKey.get(key);
    if (hosted && allowHosted) {
      return {
        repoKey: key,
        repoFullName: hosted.fullName,
        mode: 'hosted',
        repositoryId: hosted.id,
      };
    }

    if (allowMachineGitHubRpc) {
      const machine = pickMachineForRepo(machineCandidates, 'github', key, preferredMachineId);
      if (machine) {
        return {
          repoKey: key,
          repoFullName: repo.repoFullName,
          mode: 'machine_github',
          machineId: machine.machineId,
          allowPublicFallback,
        };
      }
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
  const machinePlans: RepoFetchPlan[] = [];
  const publicPlans: RepoFetchPlan[] = [];
  for (const [key, repo] of orderedCandidates) {
    const plan = toPlan(key, repo);
    if (!plan) continue;
    if (plan.mode === 'hosted') {
      hostedPlans.push(plan);
    } else if (plan.mode === 'public') {
      publicPlans.push(plan);
    } else {
      machinePlans.push(plan);
    }
  }

  const selectedHosted = hostedPlans.slice(0, maxAllRepos);
  const afterHostedBudget = Math.max(0, maxAllRepos - selectedHosted.length);
  const selectedMachine = machinePlans.slice(0, afterHostedBudget);
  const remainingBudget = Math.max(0, afterHostedBudget - selectedMachine.length);
  const selectedPublic = publicPlans.slice(0, Math.min(remainingBudget, maxPublicRepos));
  return [...selectedHosted, ...selectedMachine, ...selectedPublic];
}

export type UseRepoPullRequestsOptions = {
  workspaceId?: string | null;
  candidateRepos: readonly PrOverviewKnownRepo[];
  preferredMachineByRepoKey?: ReadonlyMap<string, MachineId>;
  selectedRepoKey?: string | null;
  stateFilter: PrOverviewStateFilter;
  enabled?: boolean;
  maxAllRepos?: number;
  /**
   * Ask for these pull requests (by `remoteRepoKey`) instead of listing repositories.
   * Hosted repositories answer by number, whatever the age. Machine and public reads
   * have no such call: they use the recent and open lists, so an older settled pull
   * request can be missing from the result.
   */
  pullRequestNumbers?: ReadonlyMap<string, readonly number[]>;
};

export type UseRepoPullRequestsResult = {
  remotePrs: RemotePullRequestSummary[];
  hostedRepos: PrOverviewKnownRepo[];
  hostedRepoKeys: ReadonlySet<string>;
  publicReadableRepoKeys: ReadonlySet<string>;
  machineAccessibleRepoKeys: ReadonlySet<string>;
  hasHostedGitHub: boolean;
  hasAnyRemoteAccess: boolean;
  canRefresh: boolean;
  isFetching: boolean;
  isLoading: boolean;
  lastUpdatedAtMs: number | null;
  error: string | null;
  refetch: () => void;
};

export type ResolveMachinePrFetchCandidatesInput = {
  isLocalPlatform: boolean;
  workspaceId?: string | null;
  legacyStatus: LegacyWorkspaceQueryStatus;
  runtimeWorkspaceId?: string | null;
  runtimeContentMode?: string | null;
  runtimeProtectedRpcAvailable?: boolean;
  localMachineId: MachineId | null;
  localCliStarting: boolean;
  realOnlineMachineIds: ReadonlySet<MachineId>;
  visibleMachines: ReadonlyMap<MachineId, Pick<MachineViewMeta, 'id' | 'protocolCapabilities'>>;
  ownedMachineIds: ReadonlySet<MachineId>;
  encryptedSharedMachineIds?: ReadonlySet<MachineId>;
  localRepoKeysByMachine?: ReadonlyMap<MachineId, ReadonlySet<string>>;
};

/**
 * Pure machine-candidate resolver enforcing workspace binding, ownership, and
 * E2EE capability contracts before any `machine/git-host-control` v3 RPC runs:
 * - Drops all candidates if `activeWorkspaceRuntimeAtom` does not match `workspaceId`.
 * - In E2EE workspaces, remote `machine/git-host-control` requires owned machines
 *   advertising `e2eeRemoteControl` (non-owner requests are silently dropped by
 *   `authorizeOwnedExecution`, so shared machines are excluded).
 * - In plaintext cloud workspaces, remote machines may run `list-gitlab-mrs` via
 *   sealed RPC, while `list-github-prs` stays strictly on same-computer local IPC.
 */
export function resolveMachinePrFetchCandidates({
  isLocalPlatform,
  workspaceId,
  legacyStatus,
  runtimeWorkspaceId,
  runtimeContentMode,
  runtimeProtectedRpcAvailable,
  localMachineId,
  localCliStarting,
  realOnlineMachineIds,
  visibleMachines,
  ownedMachineIds,
  encryptedSharedMachineIds,
  localRepoKeysByMachine,
}: ResolveMachinePrFetchCandidatesInput): MachinePrFetchCandidate[] {
  if (!runtimeWorkspaceId) return [];
  if (workspaceId && runtimeWorkspaceId !== workspaceId) return [];

  const isEncryptedWorkspace =
    !isLocalPlatform && (legacyStatus === 'blocked' || runtimeContentMode === 'e2ee');
  const list: MachinePrFetchCandidate[] = [];

  for (const [machineId, machine] of visibleMachines) {
    const isLocal = machineId === localMachineId;
    const isReachable = (isLocal && !localCliStarting) || realOnlineMachineIds.has(machineId);
    if (!isReachable || !machineSupportsGitHostControl(machine, 3)) {
      continue;
    }

    const isOwned = isLocal || ownedMachineIds.has(machineId);
    const isEncryptedShared = Boolean(encryptedSharedMachineIds?.has(machineId));
    const canReachEncryptedRemote =
      isEncryptedWorkspace &&
      runtimeContentMode === 'e2ee' &&
      runtimeProtectedRpcAvailable === true &&
      isOwned &&
      !isEncryptedShared &&
      machineSupportsProtocolCapability(machine, MACHINE_PROTOCOL_CAPABILITIES.e2eeRemoteControl);

    const canListGitHubPrs = isLocal || canReachEncryptedRemote;
    const canListGitLabMrs = isLocal || (isEncryptedWorkspace ? canReachEncryptedRemote : true);
    if (!canListGitHubPrs && !canListGitLabMrs) {
      continue;
    }

    list.push({
      machineId,
      canListGitHubPrs,
      canListGitLabMrs,
      isLocal,
      localRepoKeys: localRepoKeysByMachine?.get(machineId),
    });
  }
  return list;
}

function isBenignMachineGitHostDenial(error: string): boolean {
  return (
    /^Verified machine owner required$/i.test(error.trim()) ||
    /^Update Lody on this machine/i.test(error.trim())
  );
}

async function fetchPublicGitHubPrsSafely(
  repoKey: string,
  repoFullName: string,
  stateFilter: PrOverviewStateFilter,
  signal: AbortSignal
): Promise<RepoFetchResult> {
  try {
    const prs = await githubFetchRepoPullRequests('', repoFullName, {
      states: stateFilter,
      limit: 30,
      signal,
    });
    return { repoKey, prs, accessible: true, publicReadable: true };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw err;
    }
    return { repoKey, prs: [], accessible: false, publicReadable: false };
  }
}

type PullRequestNumberBatch = {
  numbers: Set<number>;
  result: Promise<ReadonlyMap<number, RemotePullRequestSummary>>;
};

const pendingNumberBatches = new Map<string, PullRequestNumberBatch>();

/**
 * One pull request by number. Each number is its own cached query, and those that
 * start together for one repository share a single GitHub request.
 */
async function fetchHostedPullRequestByNumber(input: {
  workspaceId: string;
  accountId: string | null;
  repoFullName: string;
  repositoryId?: number;
  number: number;
}): Promise<RemotePullRequestSummary | null> {
  const { workspaceId, accountId, repoFullName, repositoryId, number } = input;
  const key = JSON.stringify([workspaceId, accountId, repoFullName.toLowerCase(), repositoryId]);
  let batch = pendingNumberBatches.get(key);
  if (!batch || batch.numbers.size >= MAX_PULL_REQUESTS_BY_NUMBER) {
    const numbers = new Set<number>();
    const created: PullRequestNumberBatch = {
      numbers,
      result: Promise.resolve().then(async () => {
        if (pendingNumberBatches.get(key) === created) pendingNumberBatches.delete(key);
        const prs = await withGitHubTokenRetry(
          workspaceId,
          repoFullName,
          (token) => githubFetchPullRequestsByNumber(token, repoFullName, [...numbers]),
          repositoryId
        );
        return new Map(prs.map((pr) => [pr.number, pr]));
      }),
    };
    batch = created;
    pendingNumberBatches.set(key, batch);
  }
  batch.numbers.add(number);
  return (await batch.result).get(number) ?? null;
}

export function useRepoPullRequests({
  workspaceId,
  candidateRepos,
  preferredMachineByRepoKey,
  selectedRepoKey,
  stateFilter,
  enabled = true,
  maxAllRepos = DEFAULT_MAX_ALL_REPOS,
  pullRequestNumbers,
}: UseRepoPullRequestsOptions): UseRepoPullRequestsResult {
  const queryClient = useQueryClient();
  const platform = usePlatform();
  const accountId = useWorkspaceLocalAccountId();
  const localMachineId = useAtomValue(localMachineIdAtom);
  const localCliStarting = useAtomValue(localCliStartingAtom);
  const realOnlineMachineIds = useAtomValue(realOnlineMachineIdsAtom);
  const workspaceRuntime = useAtomValue(activeWorkspaceRuntimeAtom);
  const visibleMachineIndex = useVisibleMachineMetas({ includeMachineFlock: false });
  const { ownedMachineIds } = useVisibleMachineIdSet();
  const localProjectIndex = useVisibleLocalProjects({ includeMachineFlock: false });

  const matchedRuntime =
    workspaceRuntime && (!workspaceId || workspaceRuntime.workspaceId === workspaceId)
      ? workspaceRuntime
      : null;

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

  const localRepoKeysByMachine = useMemo(() => {
    const map = new Map<MachineId, Set<string>>();
    for (const entry of localProjectIndex.projects.values()) {
      let key: string | null = null;
      if (entry.project.remoteRepo) {
        key = remoteRepoKey(entry.project.remoteRepo);
      } else if (entry.project.githubRepoFullName) {
        key = remoteRepoKey({
          provider: 'github',
          baseUrl: DEFAULT_GITHUB_BASE_URL,
          repoPath: entry.project.githubRepoFullName,
        });
      }
      if (!key) continue;
      let set = map.get(entry.machineId);
      if (!set) {
        set = new Set<string>();
        map.set(entry.machineId, set);
      }
      set.add(key);
    }
    return map;
  }, [localProjectIndex.projects]);

  const encryptedSharedMachineIds = useMemo<ReadonlySet<MachineId>>(
    () => new Set(visibleMachineIndex.sharedProjectIdsByMachineId?.keys() ?? []),
    [visibleMachineIndex.sharedProjectIdsByMachineId]
  );

  const machineCandidates = useMemo<MachinePrFetchCandidate[]>(
    () =>
      resolveMachinePrFetchCandidates({
        isLocalPlatform,
        workspaceId,
        legacyStatus,
        runtimeWorkspaceId: matchedRuntime?.workspaceId ?? null,
        runtimeContentMode: matchedRuntime?.contentMode ?? null,
        runtimeProtectedRpcAvailable: matchedRuntime?.protectedRpcAvailable === true,
        localMachineId,
        localCliStarting,
        realOnlineMachineIds,
        visibleMachines: visibleMachineIndex.machines,
        ownedMachineIds,
        encryptedSharedMachineIds,
        localRepoKeysByMachine,
      }),
    [
      encryptedSharedMachineIds,
      isLocalPlatform,
      legacyStatus,
      localCliStarting,
      localMachineId,
      localRepoKeysByMachine,
      matchedRuntime?.contentMode,
      matchedRuntime?.protectedRpcAvailable,
      matchedRuntime?.workspaceId,
      ownedMachineIds,
      realOnlineMachineIds,
      visibleMachineIndex.machines,
      workspaceId,
    ]
  );

  const hasHostedGitHub =
    !isLocalPlatform && githubStatus === 'allowed' && hostedRepoByKey.size > 0;
  const hostedReposSettled = !canQueryHostedRepos || workspaceRepos !== undefined;

  const candidatesOnly = pullRequestNumbers !== undefined;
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
        machineCandidates,
        preferredMachineByRepoKey,
        selectedRepoKey,
        maxAllRepos,
        candidatesOnly,
      }),
    [
      candidateRepos,
      candidatesOnly,
      enabled,
      githubStatus,
      hostedRepoByKey,
      hostedReposSettled,
      isLocalPlatform,
      legacyStatus,
      machineCandidates,
      maxAllRepos,
      preferredMachineByRepoKey,
      selectedRepoKey,
      workspaceId,
    ]
  );

  const reads = useMemo(
    () =>
      fetchPlans.flatMap(
        (plan): { plan: RepoFetchPlan; states: PrOverviewStateFilter; number?: number }[] => {
          if (!pullRequestNumbers) return [{ plan, states: stateFilter }];
          if (plan.mode !== 'hosted') {
            return [
              { plan, states: 'all' },
              { plan, states: 'open' },
            ];
          }
          const numbers = pullRequestNumbers.get(plan.repoKey) ?? [];
          return numbers.map((number) => ({ plan, states: 'all', number }));
        }
      ),
    [fetchPlans, pullRequestNumbers, stateFilter]
  );

  const queryResults = useQueries({
    queries: reads.map(({ plan, states, number }) => {
      const isMachinePlan = plan.mode === 'machine_github' || plan.mode === 'machine_gitlab';
      const queryKey =
        plan.mode === 'hosted'
          ? ([
              'pr-overview-remote',
              workspaceId ?? 'local',
              accountId ?? 'anon',
              'hosted',
              plan.repoFullName.toLowerCase(),
              number ?? states,
            ] as const)
          : isMachinePlan
            ? ([
                'machine-rpc',
                workspaceId ?? 'local',
                plan.machineId,
                'git-host-pr-overview',
                accountId ?? 'anon',
                plan.mode,
                plan.repoKey,
                states,
              ] as const)
            : ([
                'pr-overview-remote',
                'public',
                'public',
                plan.repoFullName.toLowerCase(),
                states,
              ] as const);

      return {
        queryKey,
        enabled: enabled && (!isMachinePlan || matchedRuntime !== null),
        // Merged is final, so a merged chip never asks again while it is cached.
        staleTime: (query: { state: { data?: RepoFetchResult } }) =>
          number !== undefined && query.state.data?.prs[0]?.status === 'merged'
            ? Number.POSITIVE_INFINITY
            : PR_OVERVIEW_STALE_TIME_MS,
        gcTime: PR_OVERVIEW_GC_TIME_MS,
        retry: false,
        // A chip remounts on every scroll; a failed read must not repeat with it.
        retryOnMount: number === undefined,
        queryFn: async ({ signal }: { signal: AbortSignal }): Promise<RepoFetchResult> => {
          if (plan.mode === 'hosted' && workspaceId && number !== undefined) {
            const pr = await fetchHostedPullRequestByNumber({
              workspaceId,
              accountId,
              repoFullName: plan.repoFullName,
              repositoryId: plan.repositoryId,
              number,
            });
            return {
              repoKey: plan.repoKey,
              prs: pr ? [pr] : [],
              accessible: true,
              publicReadable: false,
            };
          }

          if (plan.mode === 'hosted' && workspaceId) {
            const prs = await withGitHubTokenRetry(
              workspaceId,
              plan.repoFullName,
              (token) =>
                githubFetchRepoPullRequests(token, plan.repoFullName, {
                  states,
                  limit: 50,
                  signal,
                }),
              plan.repositoryId
            );
            return { repoKey: plan.repoKey, prs, accessible: true, publicReadable: false };
          }

          if (plan.mode === 'machine_github') {
            if (!matchedRuntime) {
              throw new Error('Workspace runtime unavailable');
            }
            const res = await matchedRuntime.requestMachineGitHostControl(plan.machineId, {
              action: 'list-github-prs',
              repoFullName: plan.repoFullName,
              states,
              limit: 50,
            });
            if (res.ok && !res.pullRequestsUnavailableReason) {
              return {
                repoKey: plan.repoKey,
                prs: res.pullRequests ?? [],
                accessible: true,
                publicReadable: false,
              };
            }
            if (res.ok) {
              // In plaintext cloud desktop builds without `gh`, preserve Tier 3 public REST fallback.
              if (
                plan.allowPublicFallback &&
                (res.pullRequestsUnavailableReason === 'gh_missing' ||
                  res.pullRequestsUnavailableReason === 'gh_not_authenticated')
              ) {
                return await fetchPublicGitHubPrsSafely(
                  plan.repoKey,
                  plan.repoFullName,
                  states,
                  signal
                );
              }
              return { repoKey: plan.repoKey, prs: [], accessible: false, publicReadable: false };
            }
            if (plan.allowPublicFallback) {
              const fallback = await fetchPublicGitHubPrsSafely(
                plan.repoKey,
                plan.repoFullName,
                states,
                signal
              );
              if (fallback.accessible) return fallback;
            }
            if (isBenignMachineGitHostDenial(res.error)) {
              return { repoKey: plan.repoKey, prs: [], accessible: false, publicReadable: false };
            }
            // Throw on transient upstream/RPC errors so TanStack Query preserves previously loaded PRs.
            throw new Error(res.error);
          }

          if (plan.mode === 'machine_gitlab') {
            if (!matchedRuntime) {
              throw new Error('Workspace runtime unavailable');
            }
            const res = await matchedRuntime.requestMachineGitHostControl(plan.machineId, {
              action: 'list-gitlab-mrs',
              remoteRepo: {
                provider: 'gitlab',
                baseUrl: plan.baseUrl,
                repoPath: plan.repoFullName,
              },
              states,
              limit: 50,
            });
            if (res.ok && !res.pullRequestsUnavailableReason) {
              return {
                repoKey: plan.repoKey,
                prs: res.pullRequests ?? [],
                accessible: true,
                publicReadable: false,
              };
            }
            if (res.ok || isBenignMachineGitHostDenial(res.error)) {
              return { repoKey: plan.repoKey, prs: [], accessible: false, publicReadable: false };
            }
            throw new Error(res.error);
          }

          return await fetchPublicGitHubPrsSafely(plan.repoKey, plan.repoFullName, states, signal);
        },
      };
    }),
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
      if (result.data?.publicReadable) {
        set.add(result.data.repoKey);
      }
    }
    return set;
  }, [queryResults]);

  const machineAccessibleRepoKeys = useMemo<ReadonlySet<string>>(() => {
    const set = new Set<string>();
    for (const result of queryResults) {
      if (result.data?.accessible && !result.data.publicReadable) {
        set.add(result.data.repoKey);
      }
    }
    return set;
  }, [queryResults]);

  const hasAnyRemoteAccess = useMemo(
    () => hasHostedGitHub || publicReadableRepoKeys.size > 0 || machineAccessibleRepoKeys.size > 0,
    [hasHostedGitHub, machineAccessibleRepoKeys, publicReadableRepoKeys]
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
    machineAccessibleRepoKeys,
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
