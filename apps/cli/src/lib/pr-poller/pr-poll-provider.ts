import type {
  PrStatus,
  RemoteRepoRef,
  SessionPullRequestCiState,
  SessionPullRequestMergeState,
} from '@lody/shared';
import type { WorkflowRunObservation } from './workflow-runs';

/** One PR/MR observation: lifecycle + head CI rollup + mergeability, from one response. */
export type PrObservation = {
  number: number;
  url: string;
  status: PrStatus;
  headRefName: string;
  headSha?: string;
  headRepository?: string;
  updatedAt: string;
  /** Rollup CI state of the head commit; null when the commit has no checks. */
  ciState: SessionPullRequestCiState | null;
  /** Merge/conflict state; null while the provider is still computing it (or for drafts). */
  mergeState: SessionPullRequestMergeState | null;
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

export type PrPollBatchRequest = {
  repo: RemoteRepoRef;
  statusNumbers: number[];
  discoveryBranches: string[];
  token: string;
  signal?: AbortSignal;
};
