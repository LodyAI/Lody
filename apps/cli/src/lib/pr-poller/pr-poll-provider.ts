import type {
  PrStatus,
  RemoteRepoRef,
  SessionPullRequestCiState,
  SessionPullRequestMergeState,
} from '@lody/shared';
import type { GitHostService } from '@/lib/git-hosts';
import type { GitHubGraphQlClient } from './github-graphql-client';
import type { ResolvedGitHubCredential } from './github-credential-resolver';
import { buildPrPollBatchQuery } from './graphql-batch-builder';
import type { PrPollBatchPlan } from './pr-poll-select';
import type { PrPollerWorkspaceHandle } from './pr-poller-workspace';
import type { WorkflowRunObservation } from './workflow-runs';

export type PrMergeQueueFailure = {
  commitSha?: string;
  reason?: string;
};

/** One PR/MR observation: lifecycle + head CI rollup + mergeability, from one response. */
export type PrObservation = {
  number: number;
  url: string;
  status: PrStatus;
  headRefName: string;
  /** The PR's base (target) branch, when the provider reports it. Absent for GitLab. */
  baseRefName?: string;
  headSha?: string;
  headRepository?: string;
  updatedAt: string;
  /** Rollup CI state of the head commit; null when the commit has no checks. */
  ciState: SessionPullRequestCiState | null;
  /** PR head commit CI rollup preserved when `mergeQueueFailure` overrides `ciState`. */
  headCiState?: SessionPullRequestCiState | null;
  /** Merge/conflict state; null while the provider is still computing it (or for drafts). */
  mergeState: SessionPullRequestMergeState | null;
  mergeQueueEnabled?: true;
  queuedForMerge?: true;
  /** Present when checks failed in a GitHub Merge Queue or GitLab Merge Train. */
  mergeQueueFailure?: PrMergeQueueFailure;
};

export type ParsedPrPollBatch = {
  workflowRuns?: WorkflowRunObservation[];
  workflowGap?: boolean;
  /**
   * One entry per requested status target. `ok: true, pr: null` is a CONFIRMED
   * provider null (deleted/moved PR/MR); `ok: false` is a malformed/missing entry —
   * a target-local failure that must not count as a successful refresh.
   */
  pullRequests: Array<{ prNumber: number; pr: PrObservation | null; ok: boolean }>;
  /**
   * One entry per discovered branch; newest open first, then newest
   * merged/closed. `ok: false` means one of the branch's queries was
   * missing/malformed — candidates are discarded and the branch must not be
   * treated as a confirmed empty discovery.
   */
  discoveries: Array<{ branch: string; prs: PrObservation[]; ok: boolean }>;
  rateLimit: { cost: number; remaining: number; limit: number; resetAtMs: number | null } | null;
};

/**
 * Provider-neutral error taxonomy. No "dead until restart" outcome exists:
 * - `rate-limited`: freeze the scope until `resetAtMs` (null → caller's default freeze).
 * - `repo-not-found-or-forbidden`: cooldown 15 min → exponential backoff, cap 2 h, reset on success.
 * - `token-invalid`: invalidate the cached token, re-fetch, retry once; then same cooldown schedule.
 * - `network-error`: retry next cycle (also covers timeouts and malformed bodies).
 */
export type PrPollQueryOutcome =
  | { kind: 'success'; batch: ParsedPrPollBatch }
  | { kind: 'rate-limited'; resetAtMs: number | null; message: string }
  | { kind: 'repo-not-found-or-forbidden'; message: string }
  | { kind: 'token-invalid'; message: string }
  | { kind: 'network-error'; message: string };

export type PrPollErrorKind = Exclude<PrPollQueryOutcome['kind'], 'success'>;

export type ResolvedPollCredential = {
  token: string;
  source: 'managed' | 'gh' | 'pat' | 'env' | 'glab';
  /** Stable, non-secret identity of the credential for throttle buckets and state keys. */
  credentialScope: string;
};

export type PreparedPollBatch = {
  includedPrNumbers: ReadonlySet<number>;
  includedBranches: ReadonlySet<string>;
  truncatedCount: number;
  execute(token: string): Promise<PrPollQueryOutcome>;
};

export interface PrPollProvider {
  readonly provider: RemoteRepoRef['provider'];
  readonly label: string;
  resolveCredential(
    batch: PrPollBatchPlan,
    handle: PrPollerWorkspaceHandle
  ): Promise<ResolvedPollCredential | null>;
  invalidateCredential(
    batch: PrPollBatchPlan,
    handle: PrPollerWorkspaceHandle,
    credential: ResolvedPollCredential
  ): void;
  prepareBatch(batch: PrPollBatchPlan, maxAliases: number): PreparedPollBatch | null;
}

export function createGitHubPollProvider(
  client: Pick<GitHubGraphQlClient, 'executeBatch'>
): PrPollProvider {
  return {
    provider: 'github',
    label: 'GitHub',
    async resolveCredential(batch, handle) {
      return await handle.resolveCredential(batch.repoFullName, batch.nativeCredentials);
    },
    invalidateCredential(batch, handle, credential) {
      handle.invalidateCredential(batch.repoFullName, credential as ResolvedGitHubCredential);
    },
    prepareBatch(batch, maxAliases) {
      const statusTargets = batch.targets.flatMap((t) =>
        t.kind === 'status' ? [{ prNumber: t.status.prNumber }] : []
      );
      const discoveryTargets = batch.targets.flatMap((t) =>
        t.kind === 'discovery' ? [{ branch: t.discovery.branch }] : []
      );
      const query = buildPrPollBatchQuery({
        repoFullName: batch.repoFullName,
        statusTargets,
        discoveryTargets,
        maxAliases,
      });
      if (!query) return null;
      return {
        includedPrNumbers: new Set(query.statusAliases.map((a) => a.prNumber)),
        includedBranches: new Set(query.discoveryAliases.map((a) => a.branch)),
        truncatedCount: query.truncatedStatusCount + query.truncatedDiscoveryCount,
        execute: (token) => client.executeBatch(query, token),
      };
    },
  };
}

export function createGitLabPollProvider(gitHostService: GitHostService): PrPollProvider {
  return {
    provider: 'gitlab',
    label: 'GitLab',
    async resolveCredential(batch) {
      const instance = gitHostService.resolveGitLabInstance(batch.remoteRepo.baseUrl);
      if (!instance) return null;
      return await gitHostService.resolveGitLabCredential(instance);
    },
    invalidateCredential(batch, _handle, credential) {
      const instance = gitHostService.resolveGitLabInstance(batch.remoteRepo.baseUrl);
      if (instance) gitHostService.invalidateGitLabCredential(instance.id, credential.token);
    },
    prepareBatch(batch, maxAliases) {
      const instance = gitHostService.resolveGitLabInstance(batch.remoteRepo.baseUrl);
      if (!instance) return null;
      const allStatus = [
        ...new Set(batch.targets.flatMap((t) => (t.kind === 'status' ? [t.status.prNumber] : []))),
      ];
      const allBranches = [
        ...new Set(
          batch.targets.flatMap((t) => (t.kind === 'discovery' ? [t.discovery.branch] : []))
        ),
      ];
      // Discovery uses 3 fixed GraphQL aliases regardless of branch count; cap both
      // dimensions conservatively to stay well under GitLab's 250 complexity ceiling.
      const maxBranches = Math.min(10, Math.max(1, maxAliases));
      const statusIids = allStatus.slice(0, 30);
      const discoveryBranches = allBranches.slice(0, maxBranches);
      if (statusIids.length === 0 && discoveryBranches.length === 0) return null;
      return {
        includedPrNumbers: new Set(statusIids),
        includedBranches: new Set(discoveryBranches),
        truncatedCount:
          allStatus.length - statusIids.length + (allBranches.length - discoveryBranches.length),
        execute: (token) =>
          gitHostService.executeGitLabBatch({
            instance,
            repoPath: batch.remoteRepo.repoPath,
            token,
            statusIids,
            discoveryBranches,
          }),
      };
    },
  };
}
