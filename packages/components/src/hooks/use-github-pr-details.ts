import { useCallback, useEffect, useRef, useState } from 'react';
import { useAtomValue, useStore } from 'jotai';
import {
  getServerNow,
  GitHubMergeError,
  GitHubPermissionError,
  githubBranchExists,
  githubCreatePRIssueComment,
  githubDeleteBranch,
  githubDequeuePullRequest,
  githubDisablePullRequestAutoMerge,
  githubEnablePullRequestAutoMerge,
  githubFetchCheckRuns,
  githubFetchPRIssueComments,
  githubFetchPRReviewComments,
  githubFetchPullRequestDetails,
  githubFetchPullRequestReviews,
  githubMarkPullRequestReadyForReview,
  githubMergePullRequest,
  githubSetPullRequestState,
  type GitHubCheckRunsSummary,
  type GitHubIssueComment,
  type GitHubMergeMethod,
  type GitHubPullRequestDetails,
  type GitHubReadRequestOptions,
  type GitHubReview,
  type GitHubReviewThread,
} from '@lody/shared';
import {
  clearSessionPrMergeStatus,
  sessionPrMergeStatusAtomFamily,
  setSessionPrMergeFailed,
  setSessionPrMergedOptimistic,
  setSessionPrMerging,
} from '@/atoms/session-pr-merge-status';
import {
  isGitHubOperationTokenConnectionLostError,
  isGitHubUnauthorizedTokenError,
} from '@/lib/github-token';
import { runWithRetry } from '@/lib/async-retry';
import {
  EMPTY_PR_CACHE_VERSIONS,
  getPrCacheKey,
  readPrCacheEntry,
  writePrCacheEntry,
  type PrCacheEntry,
  type PrCachePayload,
  type PrCacheSliceTimestamps,
} from '@/lib/github-pr-cache';
import {
  isDraftPr,
  isPullRequestMergeabilityPending,
  isPullRequestReadyForReviewTransitionPending,
  mergePullRequestDetailsState,
} from '@/lib/github-pr-details-state';
import { canRunAuthedWorkspaceQuery } from '@/lib/authed-convex-query';
import { useAuthenticatedConvex } from './use-authenticated-convex';
import { useGitHubPrIdentity } from './use-github-pr-identity';

// Delay before probing whether a merged PR's head branch still exists. GitHub
// auto-deletes head branches asynchronously after a merge (when the repo has
// that setting on), so checking immediately races the delete and flip-flops the
// delete-branch button. Waiting a beat lets that settle before we look.
const BRANCH_PROBE_DELAY_MS = 1500;
// Backoff between retries when a probe fails for a transient reason
// (expired token, rate limit, network blip) rather than a real "branch gone".
const BRANCH_PROBE_RETRY_DELAY_MS = 3000;
// Total probe attempts before giving up for this scheduling round. We stop
// retrying but deliberately leave `branchExists` at null (not false) so a later
// payload refresh can probe again instead of hiding the button forever.
const BRANCH_PROBE_MAX_ATTEMPTS = 3;

export type GitHubPrDetailsState = 'idle' | 'loading' | 'ready' | 'error';

export interface GitHubPrDetailsData {
  pullRequest: GitHubPullRequestDetails;
  reviewThreads: GitHubReviewThread[];
  reviews: GitHubReview[];
  issueComments: GitHubIssueComment[];
  checkRuns: GitHubCheckRunsSummary;
}

export interface UseGitHubPrDetailsResult {
  canWrite: boolean;
  state: GitHubPrDetailsState;
  data: GitHubPrDetailsData | null;
  error: Error | null;
  checksPermissionError: boolean;
  /** True while any slice is being revalidated in the background. */
  isRevalidating: boolean;
  /** Fetch every slice from GitHub while bypassing the browser HTTP cache. */
  refresh: () => Promise<GitHubPrDetailsData | null>;
  /** Fetch a fresh PR head + its check runs. Rejects instead of returning
   * cached checks when either GitHub read fails. */
  refreshCheckRuns: () => Promise<GitHubPrDetailsData | null>;
  postComment: (body: string) => Promise<void>;
  isPostingComment: boolean;
  /** Resolves true only when GitHub merged the PR. */
  mergePullRequest: (method: GitHubMergeMethod) => Promise<boolean | 'enqueued'>;
  isMerging: boolean;
  enableAutoMerge: (
    method: GitHubMergeMethod
  ) => Promise<'auto-merge-enabled' | 'enqueued' | 'merged' | false>;
  disableAutoMerge: () => Promise<boolean>;
  dequeuePullRequest: () => Promise<boolean>;
  isUpdatingMergeQueue: boolean;
  setPullRequestState: (state: 'open' | 'closed') => Promise<void>;
  isUpdatingState: boolean;
  /** Resolves true only when the ready-for-review transition landed. */
  markReadyForReview: () => Promise<boolean>;
  isMarkingReady: boolean;
  deleteBranch: () => Promise<void>;
  isDeletingBranch: boolean;
  /** `null` while we haven't checked yet (or the check doesn't apply — PR
   *  still open, etc.), `true` when the head ref is confirmed present on
   *  GitHub, `false` when the branch is gone (never existed, already
   *  deleted, or we just deleted it via `deleteBranch`). */
  branchExists: boolean | null;
}

export interface UseGitHubPrDetailsInput {
  sessionId?: string;
  workspaceId?: string | null;
  repoFullName?: string | null;
  prNumber?: number | null;
  headCommitSha?: string | null;
  enabled?: boolean;
  /**
   * Whether the consumer is on screen. Polling pauses while it is not, exactly
   * like a hidden tab; the initial fetch and manual refreshes still run. Use
   * this instead of `enabled` so a collapsed panel does not fall back to
   * `loading` and flash on reopen.
   */
  visible?: boolean;
}

const EMPTY_CHECK_RUNS: GitHubCheckRunsSummary = {
  status: 'none',
  conclusion: null,
  total: 0,
  runs: [],
};

const MERGEABILITY_POLL_INTERVAL_MS = 1000;
const READY_FOR_REVIEW_SETTLE_TIMEOUT_MS = 15000;
// Check runs change on GitHub's side with no client push unless the webhook →
// Convex fan-out bumps `checkRunsUpdatedAt` (delayed/absent for repos without
// the Lody GitHub App, and never fired for fork PRs). Poll the check-runs slice
// on a bounded interval for the whole time the PR is open so the info bar CI
// pill converges on its own. The rollup is NOT monotonic — after it settles a
// new workflow (deploy/preview), a re-run, a later-registered required check, or
// a new push (new head SHA) can put CI back in flight — so the poll must NOT
// stop at the first settled verdict; it only tears down when the PR merges/closes
// or the tab is hidden.
const CHECK_RUNS_POLL_INTERVAL_MS = 15000;
const FRESH_READ: GitHubReadRequestOptions = { cache: 'reload' };

/**
 * Thrown when GitHub is still reporting the PR as a draft after the
 * ready-for-review settle timeout. Carries no user-facing copy so the UI layer
 * can localize the message instead of the hook hard-coding English.
 */
export class ReadyForReviewStillDraftError extends Error {
  constructor() {
    super('GitHub is still reporting this pull request as a draft.');
    this.name = 'ReadyForReviewStillDraftError';
  }
}

// After a long idle the Convex JWT may be mid-refresh when a slice fetch fires,
// so the token action transiently returns `unauthorized`. Retry each slice on a
// short schedule first. The recovery supervisor below re-runs the whole load on
// a slower schedule while the root auth flow decides whether the session is
// genuinely expired.
const AUTH_RETRY_BACKOFF_MS = [400, 900, 1600];
const AUTH_RECOVERY_BACKOFF_MS = [1000, 3000, 10_000, 30_000];

export function getAuthRecoveryBackoffMs(attempt: number): number {
  const index = Math.min(attempt, AUTH_RECOVERY_BACKOFF_MS.length - 1);
  return AUTH_RECOVERY_BACKOFF_MS[index] ?? 30_000;
}

async function runPrSliceWithUnauthorizedRetry(
  fetchOnce: () => Promise<void>,
  isStale: () => boolean
): Promise<void> {
  await runWithRetry<void>({
    run: fetchOnce,
    isStale,
    shouldRetry: (error, attempt) => {
      if (isGitHubUnauthorizedTokenError(error) && attempt < AUTH_RETRY_BACKOFF_MS.length) {
        return { retry: true, delayMs: AUTH_RETRY_BACKOFF_MS[attempt] ?? 0 };
      }
      return false;
    },
  });
}

/**
 * One network request per identical GitHub read in flight, across every hook
 * instance: the PR info bar and the PR tab mount their own hooks for the same
 * pull request, and each used to send its own copy of every request.
 */
/**
 * `join` reuses any read already in flight (polls, invalidations). `fresh`
 * (an explicit refresh, usually right after a merge or close) joins only
 * another fresh read: a poll begun before the write would report the
 * pre-write state.
 */
type GitHubReadSharing = 'join' | 'fresh';

const sharedGitHubReads = new Map<
  string,
  { request: Promise<unknown>; sharing: GitHubReadSharing }
>();

function shareGitHubRead<T>(
  key: string,
  read: () => Promise<T>,
  sharing: GitHubReadSharing
): Promise<T> {
  const pending = sharedGitHubReads.get(key);
  if (pending && (sharing === 'join' || pending.sharing === 'fresh')) {
    return pending.request as Promise<T>;
  }
  const request: Promise<T> = read().finally(() => {
    if (sharedGitHubReads.get(key)?.request === request) sharedGitHubReads.delete(key);
  });
  sharedGitHubReads.set(key, { request, sharing });
  return request;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function createEmptyPayload(): PrCachePayload {
  return {
    pullRequest: null,
    reviewThreads: [],
    reviews: [],
    issueComments: [],
    checkRuns: EMPTY_CHECK_RUNS,
    checksPermissionError: false,
  };
}

function isPayloadReady(payload: PrCachePayload | null): payload is PrCachePayload & {
  pullRequest: GitHubPullRequestDetails;
} {
  return Boolean(payload?.pullRequest);
}

function payloadToData(payload: PrCachePayload | null): GitHubPrDetailsData | null {
  if (!isPayloadReady(payload)) return null;
  return {
    pullRequest: payload.pullRequest,
    reviewThreads: payload.reviewThreads,
    reviews: payload.reviews ?? [],
    issueComments: payload.issueComments,
    checkRuns: payload.checkRuns,
  };
}

type Slice = 'prDetails' | 'reviewComments' | 'reviews' | 'issueComments' | 'checkRuns';
const ALL_SLICES: Slice[] = [
  'prDetails',
  'reviewComments',
  'reviews',
  'issueComments',
  'checkRuns',
];

function sliceToFetchedAtKey(slice: Slice): keyof PrCacheSliceTimestamps {
  switch (slice) {
    case 'prDetails':
      return 'prDetailsFetchedAt';
    case 'reviewComments':
      return 'reviewCommentsFetchedAt';
    case 'reviews':
      return 'reviewsFetchedAt';
    case 'issueComments':
      return 'issueCommentsFetchedAt';
    case 'checkRuns':
      return 'checkRunsFetchedAt';
  }
  throw new Error(`Unknown PR cache slice: ${slice}`);
}

export function useGitHubPrDetails({
  sessionId,
  workspaceId,
  repoFullName,
  prNumber,
  headCommitSha,
  enabled = true,
  visible = true,
}: UseGitHubPrDetailsInput): UseGitHubPrDetailsResult {
  const identity = useGitHubPrIdentity({
    workspaceId,
    sessionId,
    repoFullName,
    prNumber,
    enabled,
    visible,
  });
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

  // Gate token fetches on Convex auth readiness. The token action returns
  // `unauthorized` whenever the request lands without a valid session, which is
  // exactly the window right after a long idle while the WS reconnects and the
  // JWT refreshes. Reuse the shared authed-query gate the other authed hooks
  // use so we never fire a doomed request.
  const { isAuthenticated, isLoading: isConvexAuthLoading } = useAuthenticatedConvex();
  const canFetch =
    enabledWithInputs && (publicRead || canRunAuthedWorkspaceQuery(workspaceId, isAuthenticated));

  const store = useStore();
  const sharedMergeStatus = useAtomValue(sessionPrMergeStatusAtomFamily(sessionId ?? ''));
  const [payload, setPayload] = useState<PrCachePayload | null>(null);
  // The PR `payload`/`state` describe. A switched view keeps the previous PR's
  // values until its cache read lands; they must not render (or enable Merge)
  // as the new PR's.
  const [loadedCacheKey, setLoadedCacheKey] = useState<string | null>(null);
  const [state, setState] = useState<GitHubPrDetailsState>(enabledWithInputs ? 'loading' : 'idle');
  const [isRevalidating, setIsRevalidating] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [checksPermissionError, setChecksPermissionError] = useState(false);
  const [isPostingComment, setIsPostingComment] = useState(false);
  const [localIsMerging, setLocalIsMerging] = useState(false);
  const [isUpdatingMergeQueue, setIsUpdatingMergeQueue] = useState(false);
  const [isUpdatingState, setIsUpdatingState] = useState(false);
  const [isMarkingReady, setIsMarkingReady] = useState(false);
  const [isDeletingBranch, setIsDeletingBranch] = useState(false);
  const [branchExists, setBranchExists] = useState<boolean | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const payloadRef = useRef<PrCachePayload | null>(null);
  const versionsRef = useRef<PrCacheSliceTimestamps>(EMPTY_PR_CACHE_VERSIONS);
  // Tracks the currently running fetch per slice. Lets refresh() (and the
  // convex-driven revalidation) await the existing Promise instead of
  // short-circuiting to a no-op, so the button's loading state stays in sync
  // with whatever's actually in flight.
  const inFlightPromisesRef = useRef<
    Map<Slice, { promise: Promise<void>; sharing: GitHubReadSharing }>
  >(new Map());
  const cacheKeyRef = useRef<string | null>(null);
  // Survives effect re-runs so "resume from a pause" stays distinguishable from
  // "the effect restarted while still visible".
  const pollPausedRef = useRef(false);
  // Pending delayed branch-existence probe for the current PR view. Cleared on
  // cacheKey change / unmount so a probe scheduled for one PR never lands on
  // another.
  const branchProbeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const branchProbeInFlightRef = useRef(false);
  const branchProbeGenerationRef = useRef(0);
  const cancelPendingBranchProbe = useCallback(() => {
    if (branchProbeTimerRef.current) {
      clearTimeout(branchProbeTimerRef.current);
      branchProbeTimerRef.current = null;
    }
    branchProbeGenerationRef.current += 1;
  }, []);

  const cacheKey =
    enabledWithInputs && workspaceId && normalizedRepoFullName && prNumber
      ? `${publicRead ? 'public:' : ''}${getPrCacheKey(workspaceId, normalizedRepoFullName, prNumber, repositoryId)}`
      : null;

  // --- Convex subscription for cache invalidation -------------------------

  // --- Hydration from IDB on (re)mount ------------------------------------
  useEffect(() => {
    if (!enabledWithInputs || !workspaceId || !normalizedRepoFullName || !prNumber) {
      setPayload(null);
      setLoadedCacheKey(null);
      payloadRef.current = null;
      versionsRef.current = EMPTY_PR_CACHE_VERSIONS;
      cacheKeyRef.current = null;
      inFlightPromisesRef.current.clear();
      setState('idle');
      setBranchExists(null);
      cancelPendingBranchProbe();
      setError(null);
      setChecksPermissionError(false);
      setIsPostingComment(false);
      setLocalIsMerging(false);
      setIsUpdatingMergeQueue(false);
      setIsUpdatingState(false);
      setIsMarkingReady(false);
      setIsDeletingBranch(false);
      return undefined;
    }
    let cancelled = false;
    cacheKeyRef.current = cacheKey;
    setBranchExists(null);
    setError(null);
    setChecksPermissionError(false);
    setIsPostingComment(false);
    setLocalIsMerging(false);
    setIsUpdatingMergeQueue(false);
    setIsUpdatingState(false);
    setIsMarkingReady(false);
    setIsDeletingBranch(false);
    // A pending fetch against the previous cacheKey will ignore its own writes
    // thanks to the `cacheKeyRef.current !== cacheKey` guard inside fetchSlice,
    // but its Promise is still held in `inFlightPromisesRef`. Clear it so the
    // new fetchSlice call below isn't deduped onto the abandoned fetch.
    inFlightPromisesRef.current.clear();
    void (async () => {
      const entry = publicRead
        ? null
        : await readPrCacheEntry(workspaceId, normalizedRepoFullName, prNumber, repositoryId);
      if (cancelled || cacheKeyRef.current !== cacheKey) return;
      setLoadedCacheKey(cacheKey);
      if (entry) {
        payloadRef.current = entry.payload;
        versionsRef.current = entry.versions;
        setPayload(entry.payload);
        setChecksPermissionError(entry.payload.checksPermissionError);
        setState(isPayloadReady(entry.payload) ? 'ready' : 'loading');
      } else {
        payloadRef.current = null;
        versionsRef.current = EMPTY_PR_CACHE_VERSIONS;
        setPayload(null);
        setChecksPermissionError(false);
        setState('loading');
      }
    })();
    return () => {
      cancelled = true;
      cancelPendingBranchProbe();
    };
  }, [
    cacheKey,
    repositoryId,
    cancelPendingBranchProbe,
    publicRead,
    enabledWithInputs,
    normalizedRepoFullName,
    prNumber,
    workspaceId,
  ]);

  // --- Fetchers for individual slices -------------------------------------
  const writeCache = useCallback(
    (
      nextPayload: PrCachePayload,
      nextVersions: PrCacheSliceTimestamps,
      targetWorkspaceId: string,
      targetRepo: string,
      targetPrNumber: number
    ) => {
      const targetCacheKey = `${publicRead ? 'public:' : ''}${getPrCacheKey(targetWorkspaceId, targetRepo, targetPrNumber, repositoryId)}`;
      const isCurrentTarget = cacheKeyRef.current === targetCacheKey;
      if (isCurrentTarget) {
        payloadRef.current = nextPayload;
        versionsRef.current = nextVersions;
        setPayload(nextPayload);
        setLoadedCacheKey(targetCacheKey);
      }
      const entry: PrCacheEntry = {
        repositoryId,
        workspaceId: targetWorkspaceId,
        repoFullName: targetRepo,
        prNumber: targetPrNumber,
        payload: nextPayload,
        versions: nextVersions,
        lastWriteAt: Date.now(),
      };
      if (!publicRead) void writePrCacheEntry(entry);
    },
    [repositoryId, publicRead]
  );

  // Probe whether the merged PR's head branch still exists on GitHub, gating the
  // delete-branch button. Held behind a ref so `scheduleBranchProbe` stays
  // dependency-free while still calling the latest closure.
  const runBranchProbeRef = useRef<() => void>(() => {});
  const scheduleBranchProbe = useCallback((delayMs: number) => {
    if (branchProbeTimerRef.current) {
      clearTimeout(branchProbeTimerRef.current);
    }
    branchProbeTimerRef.current = setTimeout(() => {
      branchProbeTimerRef.current = null;
      runBranchProbeRef.current();
    }, delayMs);
  }, []);
  const runBranchProbe = useCallback(async () => {
    if (branchProbeInFlightRef.current) return;
    if (!canFetch || !workspaceId || !normalizedRepoFullName || !prNumber) return;
    const targetCacheKey = cacheKeyRef.current;
    const targetGeneration = branchProbeGenerationRef.current;
    const pr = payloadRef.current?.pullRequest;
    if (!pr?.merged) return;
    const headRef = pr.headRef.trim();
    if (!headRef || headRef === pr.baseRef) return;
    branchProbeInFlightRef.current = true;
    try {
      const exists = await runWithRetry<boolean | null>({
        run: () =>
          withGitHubTokenRetry(
            workspaceId,
            normalizedRepoFullName,
            (token) => githubBranchExists(token, normalizedRepoFullName, headRef),
            repositoryId
          ),
        isStale: () =>
          cacheKeyRef.current !== targetCacheKey ||
          branchProbeGenerationRef.current !== targetGeneration,
        staleResult: () => null,
        shouldRetry: (_error, attempt) =>
          attempt < BRANCH_PROBE_MAX_ATTEMPTS - 1
            ? { retry: true, delayMs: BRANCH_PROBE_RETRY_DELAY_MS }
            : false,
      });
      if (exists === null) return;
      if (cacheKeyRef.current !== targetCacheKey) return;
      setBranchExists(exists);
    } catch {
      if (cacheKeyRef.current !== targetCacheKey) return;
      // Transient failures (expired token, rate limit, network blip) leave
      // `branchExists` at null so a later payload refresh can probe again
      // rather than hiding the delete-branch button forever.
    } finally {
      branchProbeInFlightRef.current = false;
    }
  }, [canFetch, normalizedRepoFullName, prNumber, workspaceId, repositoryId, withGitHubTokenRetry]);
  useEffect(() => {
    runBranchProbeRef.current = () => void runBranchProbe();
  }, [runBranchProbe]);

  const fetchSlice = useCallback(
    function fetchSliceOnce(slice: Slice, sharing: GitHubReadSharing = 'join'): Promise<void> {
      // Every slice read bypasses the browser HTTP cache: GitHub answers
      // `max-age=60`, so a cached body would be recorded as a fresh read and a
      // newer server version would never be fetched.
      const requestOptions = FRESH_READ;
      if (!workspaceId || !normalizedRepoFullName || !prNumber || !cacheKey) {
        return Promise.resolve();
      }
      const targetCacheKey = cacheKey;
      const existing = inFlightPromisesRef.current.get(slice);
      if (existing) {
        if (sharing === 'join' || existing.sharing === 'fresh') return existing.promise;
        // A fresh read starts after this one, which may predate a write.
        return existing.promise.then(() => fetchSliceOnce(slice, sharing));
      }
      setIsRevalidating(true);
      let promise: Promise<void>;
      const run = async (): Promise<void> => {
        const fetchOnce = (): Promise<void> =>
          withGitHubTokenRetry(
            workspaceId,
            normalizedRepoFullName,
            async (token) => {
              if (cacheKeyRef.current !== targetCacheKey) return;
              switch (slice) {
                case 'prDetails': {
                  const fetchedPullRequest = await shareGitHubRead(
                    `prDetails:${cacheKey}:${normalizedRepoFullName}#${prNumber}`,
                    () =>
                      githubFetchPullRequestDetails(
                        token,
                        normalizedRepoFullName,
                        prNumber,
                        requestOptions
                      ),
                    sharing
                  );
                  if (cacheKeyRef.current !== targetCacheKey) return;
                  const prev = payloadRef.current ?? createEmptyPayload();
                  const pullRequest = mergePullRequestDetailsState(
                    prev.pullRequest,
                    fetchedPullRequest
                  );
                  const next: PrCachePayload = { ...prev, pullRequest };
                  const nextVersions: PrCacheSliceTimestamps = {
                    ...versionsRef.current,
                    prDetailsFetchedAt: getServerNow(),
                  };
                  writeCache(next, nextVersions, workspaceId, normalizedRepoFullName, prNumber);
                  break;
                }
                case 'reviewComments': {
                  const reviewThreads = await shareGitHubRead(
                    `reviewComments:${cacheKey}:${normalizedRepoFullName}#${prNumber}`,
                    () =>
                      githubFetchPRReviewComments(
                        token,
                        normalizedRepoFullName,
                        prNumber,
                        requestOptions
                      ),
                    sharing
                  );
                  if (cacheKeyRef.current !== targetCacheKey) return;
                  const prev = payloadRef.current ?? createEmptyPayload();
                  const next: PrCachePayload = { ...prev, reviewThreads };
                  const nextVersions: PrCacheSliceTimestamps = {
                    ...versionsRef.current,
                    reviewCommentsFetchedAt: getServerNow(),
                  };
                  writeCache(next, nextVersions, workspaceId, normalizedRepoFullName, prNumber);
                  break;
                }
                case 'reviews': {
                  const reviews = await shareGitHubRead(
                    `reviews:${cacheKey}:${normalizedRepoFullName}#${prNumber}`,
                    () =>
                      githubFetchPullRequestReviews(
                        token,
                        normalizedRepoFullName,
                        prNumber,
                        requestOptions
                      ),
                    sharing
                  );
                  if (cacheKeyRef.current !== targetCacheKey) return;
                  const prev = payloadRef.current ?? createEmptyPayload();
                  const next: PrCachePayload = { ...prev, reviews };
                  const nextVersions: PrCacheSliceTimestamps = {
                    ...versionsRef.current,
                    reviewsFetchedAt: getServerNow(),
                  };
                  writeCache(next, nextVersions, workspaceId, normalizedRepoFullName, prNumber);
                  break;
                }
                case 'issueComments': {
                  const issueComments = await shareGitHubRead(
                    `issueComments:${cacheKey}:${normalizedRepoFullName}#${prNumber}`,
                    () =>
                      githubFetchPRIssueComments(
                        token,
                        normalizedRepoFullName,
                        prNumber,
                        requestOptions
                      ),
                    sharing
                  );
                  if (cacheKeyRef.current !== targetCacheKey) return;
                  const prev = payloadRef.current ?? createEmptyPayload();
                  const next: PrCachePayload = { ...prev, issueComments };
                  const nextVersions: PrCacheSliceTimestamps = {
                    ...versionsRef.current,
                    issueCommentsFetchedAt: getServerNow(),
                  };
                  writeCache(next, nextVersions, workspaceId, normalizedRepoFullName, prNumber);
                  break;
                }
                case 'checkRuns': {
                  if (cacheKeyRef.current !== targetCacheKey) return;
                  const ref =
                    payloadRef.current?.pullRequest?.headSha || headCommitSha?.trim() || '';
                  if (!ref) return;
                  try {
                    const checkRuns = await shareGitHubRead(
                      `checkRuns:${cacheKey}:${normalizedRepoFullName}@${ref}`,
                      () =>
                        githubFetchCheckRuns(token, normalizedRepoFullName, ref, requestOptions),
                      sharing
                    );
                    if (cacheKeyRef.current !== targetCacheKey) return;
                    const prev = payloadRef.current ?? createEmptyPayload();
                    const next: PrCachePayload = {
                      ...prev,
                      checkRuns,
                      checksPermissionError: false,
                    };
                    const nextVersions: PrCacheSliceTimestamps = {
                      ...versionsRef.current,
                      checkRunsFetchedAt: getServerNow(),
                    };
                    writeCache(next, nextVersions, workspaceId, normalizedRepoFullName, prNumber);
                    setChecksPermissionError(false);
                  } catch (err) {
                    if (cacheKeyRef.current !== targetCacheKey) return;
                    if (err instanceof GitHubPermissionError) {
                      const prev = payloadRef.current ?? createEmptyPayload();
                      const next: PrCachePayload = { ...prev, checksPermissionError: true };
                      const nextVersions: PrCacheSliceTimestamps = {
                        ...versionsRef.current,
                        checkRunsFetchedAt: getServerNow(),
                      };
                      writeCache(next, nextVersions, workspaceId, normalizedRepoFullName, prNumber);
                      setChecksPermissionError(true);
                    } else {
                      throw err;
                    }
                  }
                  break;
                }
              }
            },
            repositoryId
          );
        try {
          await runPrSliceWithUnauthorizedRetry(
            fetchOnce,
            () => cacheKeyRef.current !== targetCacheKey
          );
          if (cacheKeyRef.current === targetCacheKey && isPayloadReady(payloadRef.current)) {
            setState('ready');
            setError(null);
          }
        } catch (err) {
          if (cacheKeyRef.current !== targetCacheKey) return;
          // Record the failure after the per-slice retries are exhausted. Auth
          // failures are picked up by the recovery supervisor below; other
          // failures still surface through the ordinary error state.
          setError(err instanceof Error ? err : new Error(String(err)));
          if (!isPayloadReady(payloadRef.current)) {
            setState('error');
          }
        } finally {
          if (inFlightPromisesRef.current.get(slice)?.promise === promise) {
            inFlightPromisesRef.current.delete(slice);
            if (inFlightPromisesRef.current.size === 0 && cacheKeyRef.current === targetCacheKey) {
              setIsRevalidating(false);
            }
          }
        }
      };
      promise = run();
      inFlightPromisesRef.current.set(slice, { promise, sharing });
      return promise;
    },
    [
      cacheKey,
      headCommitSha,
      normalizedRepoFullName,
      prNumber,
      workspaceId,
      writeCache,
      repositoryId,
      withGitHubTokenRetry,
    ]
  );

  // --- Revalidation on mount (principle #1: click-to-open ⇒ latest) -------
  useEffect(() => {
    if (!canFetch || !cacheKey) return;
    // Always refetch prDetails first so checkRuns can use the fresh headSha.
    void (async () => {
      await fetchSlice('prDetails');
      await Promise.all([
        fetchSlice('reviewComments'),
        fetchSlice('reviews'),
        fetchSlice('issueComments'),
        fetchSlice('checkRuns'),
      ]);
    })();
  }, [cacheKey, canFetch, fetchSlice]);

  // GitHub computes `mergeable` asynchronously. There is no webhook for the
  // background job completing, so keep polling the PR details while the merge
  // box is in the "checking" state.
  useEffect(() => {
    if (publicRead || !canFetch || !cacheKey || !visible) return undefined;
    if (!isPullRequestMergeabilityPending(payload?.pullRequest)) return undefined;

    const intervalId = window.setInterval(() => {
      void fetchSlice('prDetails');
    }, MERGEABILITY_POLL_INTERVAL_MS);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [cacheKey, canFetch, fetchSlice, payload?.pullRequest, visible, publicRead]);

  // GitHub check runs change asynchronously and, when the webhook fan-out is
  // delayed/absent, without any client push. Keep polling the check-runs slice
  // (head SHA re-read via a prDetails refresh first) for the whole time the PR
  // is open — NOT only while the rollup is queued/in_progress — because CI is
  // not monotonic: a settled rollup can flip back to running when a new workflow
  // starts, a check is re-run, a required check is registered late, or a new
  // commit is pushed. Depend on stable open/closed booleans (not the whole
  // `pullRequest` object, which is a fresh reference after every prDetails poll)
  // so the interval isn't torn down and recreated on its own refresh. Pause
  // whenever nobody is watching — a hidden tab or a consumer that reported
  // `visible: false` — and catch up immediately on resume, to avoid burning
  // GitHub quota while the PR view is off screen.
  const prMerged = payload?.pullRequest?.merged ?? false;
  const prState = payload?.pullRequest?.state;
  useEffect(() => {
    if (!canFetch || !cacheKey) return undefined;
    if (!prState || prMerged || prState === 'closed') return undefined;

    let intervalId: number | null = null;
    const poll = () => {
      void (async () => {
        await fetchSlice('prDetails');
        await fetchSlice('checkRuns');
      })();
    };
    const isWatched = () => visible && !document.hidden;
    const stop = () => {
      if (intervalId !== null) {
        window.clearInterval(intervalId);
        intervalId = null;
      }
    };
    const pause = () => {
      pollPausedRef.current = true;
      stop();
    };
    const resume = () => {
      // Only catch up after an actual pause; a plain effect re-run (new
      // `fetchSlice` identity) must not fire an extra pair of requests.
      if (pollPausedRef.current) {
        pollPausedRef.current = false;
        poll();
      }
      if (intervalId === null)
        intervalId = window.setInterval(poll, publicRead ? 300_000 : CHECK_RUNS_POLL_INTERVAL_MS);
    };
    const onWatchedChange = () => {
      if (isWatched()) resume();
      else pause();
    };

    onWatchedChange();
    document.addEventListener('visibilitychange', onWatchedChange);

    return () => {
      document.removeEventListener('visibilitychange', onWatchedChange);
      stop();
    };
  }, [cacheKey, canFetch, fetchSlice, prMerged, prState, visible, publicRead]);

  // --- Per-slice invalidation from Convex ---------------------------------
  useEffect(() => {
    if (!serverVersions || !cacheKey || !isAuthenticated) return;
    const serverMap: Record<Slice, number | null> = {
      prDetails: serverVersions.prDetailsUpdatedAt ?? null,
      reviewComments: serverVersions.reviewCommentsUpdatedAt ?? null,
      reviews: serverVersions.reviewsUpdatedAt ?? null,
      issueComments: serverVersions.issueCommentsUpdatedAt ?? null,
      checkRuns: serverVersions.checkRunsUpdatedAt ?? null,
    };
    for (const slice of ALL_SLICES) {
      const serverTs = serverMap[slice];
      const localTs = versionsRef.current[sliceToFetchedAtKey(slice)];
      if (serverTs == null) continue;
      if (localTs != null && serverTs <= localTs) continue;
      void fetchSlice(slice);
    }
  }, [cacheKey, fetchSlice, isAuthenticated, serverVersions]);

  // --- Public refresh() ---------------------------------------------------
  const refresh = useCallback(async () => {
    if (!enabledWithInputs) {
      await retryIdentity();
      return null;
    }
    await fetchSlice('prDetails', 'fresh');
    await Promise.all([
      fetchSlice('reviewComments', 'fresh'),
      fetchSlice('reviews', 'fresh'),
      fetchSlice('issueComments', 'fresh'),
      fetchSlice('checkRuns', 'fresh'),
    ]);
    return payloadToData(payloadRef.current);
  }, [enabledWithInputs, fetchSlice, retryIdentity]);

  const fetchCurrentPullRequestDetails = useCallback(
    async (
      targetCacheKey: string,
      options?: { allowStaleView?: boolean }
    ): Promise<GitHubPullRequestDetails | null> => {
      if (!workspaceId || !normalizedRepoFullName || !prNumber) return null;
      const fetchedPullRequest = await withGitHubOperationTokenRetry(
        workspaceId,
        normalizedRepoFullName,
        'read',
        (token) =>
          githubFetchPullRequestDetails(token, normalizedRepoFullName, prNumber, FRESH_READ),
        repositoryId
      );
      if (cacheKeyRef.current !== targetCacheKey) {
        return options?.allowStaleView ? fetchedPullRequest : null;
      }
      const prev = payloadRef.current ?? createEmptyPayload();
      const pullRequest = mergePullRequestDetailsState(prev.pullRequest, fetchedPullRequest);
      const next: PrCachePayload = { ...prev, pullRequest };
      const nextVersions: PrCacheSliceTimestamps = {
        ...versionsRef.current,
        prDetailsFetchedAt: getServerNow(),
      };
      writeCache(next, nextVersions, workspaceId, normalizedRepoFullName, prNumber);
      return pullRequest;
    },
    [
      normalizedRepoFullName,
      prNumber,
      workspaceId,
      writeCache,
      repositoryId,
      withGitHubOperationTokenRetry,
    ]
  );

  const refreshCheckRuns = useCallback(async (): Promise<GitHubPrDetailsData | null> => {
    if (!workspaceId || !normalizedRepoFullName || !prNumber || !cacheKey) return null;
    const targetCacheKey = cacheKey;
    const pullRequest = await fetchCurrentPullRequestDetails(targetCacheKey);
    if (!pullRequest) return null;
    try {
      const checkRuns = await withGitHubOperationTokenRetry(
        workspaceId,
        normalizedRepoFullName,
        'read',
        (token) =>
          githubFetchCheckRuns(token, normalizedRepoFullName, pullRequest.headSha, {
            cache: 'reload',
          }),
        repositoryId
      );
      if (cacheKeyRef.current !== targetCacheKey) return null;
      const prev = payloadRef.current ?? createEmptyPayload();
      const next: PrCachePayload = {
        ...prev,
        pullRequest,
        checkRuns,
        checksPermissionError: false,
      };
      const nextVersions: PrCacheSliceTimestamps = {
        ...versionsRef.current,
        checkRunsFetchedAt: getServerNow(),
      };
      writeCache(next, nextVersions, workspaceId, normalizedRepoFullName, prNumber);
      setChecksPermissionError(false);
      return payloadToData(next);
    } catch (caughtError) {
      if (cacheKeyRef.current === targetCacheKey && caughtError instanceof GitHubPermissionError) {
        setChecksPermissionError(true);
      }
      throw caughtError;
    }
  }, [
    cacheKey,
    fetchCurrentPullRequestDetails,
    normalizedRepoFullName,
    prNumber,
    workspaceId,
    writeCache,
    repositoryId,
    withGitHubOperationTokenRetry,
  ]);

  // --- Mutations ----------------------------------------------------------
  const postComment = useCallback(
    async (body: string) => {
      const trimmed = body.trim();
      if (!trimmed) return;
      // A typed comment is user input: silently resolving here would let the
      // composer clear it as if it were posted. Reject so the caller can keep
      // the draft and report the failure.
      if (!workspaceId || !normalizedRepoFullName || !prNumber || !cacheKey) {
        throw new Error('The pull request is not ready yet; the comment was not posted.');
      }
      const targetCacheKey = cacheKey;
      setIsPostingComment(true);
      try {
        const comment = await withGitHubOperationTokenRetry(
          workspaceId,
          normalizedRepoFullName,
          'write',
          (token) => githubCreatePRIssueComment(token, normalizedRepoFullName, prNumber, trimmed),
          repositoryId
        );
        if (cacheKeyRef.current !== targetCacheKey) return;
        const prev = payloadRef.current;
        if (prev) {
          const next: PrCachePayload = {
            ...prev,
            issueComments: [...prev.issueComments, comment],
          };
          const nextVersions: PrCacheSliceTimestamps = {
            ...versionsRef.current,
            issueCommentsFetchedAt: getServerNow(),
          };
          writeCache(next, nextVersions, workspaceId, normalizedRepoFullName, prNumber);
        }
      } catch (err) {
        if (cacheKeyRef.current !== targetCacheKey) return;
        throw err;
      } finally {
        if (cacheKeyRef.current === targetCacheKey) {
          setIsPostingComment(false);
        }
      }
    },
    [
      cacheKey,
      normalizedRepoFullName,
      prNumber,
      workspaceId,
      writeCache,
      repositoryId,
      withGitHubOperationTokenRetry,
    ]
  );

  const mergePullRequest = useCallback(
    async (method: GitHubMergeMethod) => {
      if (!workspaceId || !normalizedRepoFullName || !prNumber || !cacheKey) return false;
      const targetCacheKey = cacheKey;
      const targetSessionId = sessionId;
      const targetWorkspaceId = workspaceId;
      const targetRepoFullName = normalizedRepoFullName;
      const targetPrNumber = prNumber;
      const targetRepositoryId = repositoryId;
      const targetInitialPayload = payloadRef.current;
      const targetInitialVersions = versionsRef.current;

      setLocalIsMerging(true);
      if (targetSessionId) {
        setSessionPrMerging(store, targetSessionId, {
          prNumber: targetPrNumber,
          repoFullName: targetRepoFullName,
        });
      }
      try {
        const currentPullRequest = await fetchCurrentPullRequestDetails(targetCacheKey, {
          allowStaleView: true,
        });
        if (!currentPullRequest) {
          if (targetSessionId) clearSessionPrMergeStatus(store, targetSessionId, 'merging');
          return false;
        }
        if (currentPullRequest.stack) throw new Error('Merge this stack on GitHub.');
        const result = await withGitHubOperationTokenRetry(
          targetWorkspaceId,
          targetRepoFullName,
          'write',
          (token) =>
            githubMergePullRequest(token, targetRepoFullName, targetPrNumber, {
              method,
              sha: currentPullRequest.headSha,
              ...(currentPullRequest.mergeQueue?.enabled ? { mergeQueue: true } : {}),
            }),
          targetRepositoryId
        );
        const stillViewingSamePr = mountedRef.current && cacheKeyRef.current === targetCacheKey;
        if (!result.merged) {
          if (targetSessionId) clearSessionPrMergeStatus(store, targetSessionId, 'merging');
          if (result.queued) {
            const prev = stillViewingSamePr ? payloadRef.current : targetInitialPayload;
            const baseVersions = stillViewingSamePr ? versionsRef.current : targetInitialVersions;
            if (prev?.pullRequest) {
              const next: PrCachePayload = {
                ...prev,
                pullRequest: {
                  ...prev.pullRequest,
                  mergeQueue: {
                    ...prev.pullRequest.mergeQueue,
                    enabled: true,
                    inQueue: true,
                    entry: prev.pullRequest.mergeQueue?.entry ?? null,
                  },
                },
              };
              const nextVersions: PrCacheSliceTimestamps = {
                ...baseVersions,
                prDetailsFetchedAt: getServerNow(),
              };
              if (stillViewingSamePr) {
                writeCache(next, nextVersions, targetWorkspaceId, targetRepoFullName, targetPrNumber);
              } else if (!publicRead) {
                void writePrCacheEntry({
                  repositoryId: targetRepositoryId,
                  workspaceId: targetWorkspaceId,
                  repoFullName: targetRepoFullName,
                  prNumber: targetPrNumber,
                  payload: next,
                  versions: nextVersions,
                  lastWriteAt: Date.now(),
                });
              }
            }
          }
          return stillViewingSamePr && result.queued ? ('enqueued' as const) : false;
        }
        if (targetSessionId) {
          setSessionPrMergedOptimistic(store, targetSessionId, {
            prNumber: targetPrNumber,
            repoFullName: targetRepoFullName,
          });
        }
        // Apply the authoritative merged signal from PUT /merge. We deliberately
        // do NOT call refresh() here: GitHub's GET /pulls/{n} has a short cache
        // window where it still returns merged=false right after the merge
        // succeeds, which would clobber this update. The webhook-driven Convex
        // subscription pulls fresh data once GitHub catches up.
        const prev = stillViewingSamePr ? payloadRef.current : targetInitialPayload;
        const baseVersions = stillViewingSamePr ? versionsRef.current : targetInitialVersions;
        if (prev?.pullRequest) {
          const mergedAt = new Date().toISOString();
          const next: PrCachePayload = {
            ...prev,
            pullRequest: {
              ...prev.pullRequest,
              merged: true,
              state: 'closed',
              mergedAt,
              closedAt: prev.pullRequest.closedAt ?? mergedAt,
            },
          };
          const nextVersions: PrCacheSliceTimestamps = {
            ...baseVersions,
            prDetailsFetchedAt: getServerNow(),
          };
          if (stillViewingSamePr) {
            writeCache(next, nextVersions, targetWorkspaceId, targetRepoFullName, targetPrNumber);
            // The merge may have triggered GitHub's auto-delete of the head
            // branch. Re-probe (deferred, so the delete has time to land) to
            // refresh the delete-branch button now that the PR is merged.
            branchProbeGenerationRef.current += 1;
            scheduleBranchProbe(BRANCH_PROBE_DELAY_MS);
          } else if (!publicRead) {
            void writePrCacheEntry({
              repositoryId: targetRepositoryId,
              workspaceId: targetWorkspaceId,
              repoFullName: targetRepoFullName,
              prNumber: targetPrNumber,
              payload: next,
              versions: nextVersions,
              lastWriteAt: Date.now(),
            });
          }
        }
        return stillViewingSamePr;
      } catch (err) {
        const stillViewingSamePr = mountedRef.current && cacheKeyRef.current === targetCacheKey;
        if (targetSessionId) {
          if (isGitHubOperationTokenConnectionLostError(err) || stillViewingSamePr) {
            clearSessionPrMergeStatus(store, targetSessionId, 'merging');
          } else {
            setSessionPrMergeFailed(store, targetSessionId, {
              prNumber: targetPrNumber,
              repoFullName: targetRepoFullName,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        throw err;
      } finally {
        if (cacheKeyRef.current === targetCacheKey) {
          setLocalIsMerging(false);
        }
      }
    },
    [
      cacheKey,
      fetchCurrentPullRequestDetails,
      normalizedRepoFullName,
      prNumber,
      publicRead,
      scheduleBranchProbe,
      sessionId,
      store,
      workspaceId,
      writeCache,
      repositoryId,
      withGitHubOperationTokenRetry,
    ]
  );

  const enableAutoMerge = useCallback(
    async (
      method: GitHubMergeMethod
    ): Promise<'auto-merge-enabled' | 'enqueued' | 'merged' | false> => {
      if (!workspaceId || !normalizedRepoFullName || !prNumber || !cacheKey) return false;
      const targetCacheKey = cacheKey;
      const targetSessionId = sessionId;
      const targetWorkspaceId = workspaceId;
      const targetRepoFullName = normalizedRepoFullName;
      const targetPrNumber = prNumber;
      const targetRepositoryId = repositoryId;

      setIsUpdatingMergeQueue(true);
      try {
        const currentPullRequest = await fetchCurrentPullRequestDetails(targetCacheKey, {
          allowStaleView: true,
        });
        if (!currentPullRequest || !currentPullRequest.nodeId) return false;
        if (currentPullRequest.stack) throw new Error('Merge this stack on GitHub.');
        const useMergeQueue = Boolean(currentPullRequest.mergeQueue?.enabled);
        const allowedMethods = currentPullRequest.allowedMergeMethods;
        const effectiveMethod: GitHubMergeMethod = useMergeQueue
          ? (currentPullRequest.mergeQueue?.mergeMethod ?? allowedMethods?.[0] ?? method)
          : allowedMethods && allowedMethods.length > 0 && !allowedMethods.includes(method)
            ? (allowedMethods[0] ?? method)
            : method;
        let outcome:
          | { kind: 'auto-merge'; queued: boolean; mergeMethod: GitHubMergeMethod | null }
          | { kind: 'enqueued' }
          | { kind: 'merged' };
        try {
          const result = await withGitHubOperationTokenRetry(
            targetWorkspaceId,
            targetRepoFullName,
            'write',
            (token) =>
              githubEnablePullRequestAutoMerge(token, currentPullRequest.nodeId, {
                method: effectiveMethod,
                expectedHeadOid: currentPullRequest.headSha,
              }),
            targetRepositoryId
          );
          outcome = {
            kind: 'auto-merge',
            queued: result.queued,
            mergeMethod: result.mergeMethod,
          };
        } catch (err) {
          // If the PR became clean between render and click, GitHub rejects
          // enablePullRequestAutoMerge with "Pull request is in clean status".
          // Fall back seamlessly to merging / enqueuing immediately.
          if (
            err instanceof GitHubMergeError &&
            /pull request is in clean status/i.test(err.message)
          ) {
            const mergeResult = await withGitHubOperationTokenRetry(
              targetWorkspaceId,
              targetRepoFullName,
              'write',
              (token) =>
                githubMergePullRequest(token, targetRepoFullName, targetPrNumber, {
                  method,
                  sha: currentPullRequest.headSha,
                  ...(useMergeQueue ? { mergeQueue: true } : {}),
                }),
              targetRepositoryId
            );
            if (mergeResult.merged) {
              outcome = { kind: 'merged' };
            } else if (mergeResult.queued) {
              outcome = { kind: 'enqueued' };
            } else {
              return false;
            }
          } else {
            throw err;
          }
        }

        const stillViewingSamePr = mountedRef.current && cacheKeyRef.current === targetCacheKey;
        const prev = payloadRef.current;
        if (stillViewingSamePr && prev?.pullRequest) {
          const nextVersions: PrCacheSliceTimestamps = {
            ...versionsRef.current,
            prDetailsFetchedAt: getServerNow(),
          };
          if (outcome.kind === 'merged') {
            if (targetSessionId) {
              setSessionPrMergedOptimistic(store, targetSessionId, {
                prNumber: targetPrNumber,
                repoFullName: targetRepoFullName,
              });
            }
            const mergedAt = new Date().toISOString();
            writeCache(
              {
                ...prev,
                pullRequest: {
                  ...prev.pullRequest,
                  merged: true,
                  state: 'closed',
                  mergedAt,
                  closedAt: prev.pullRequest.closedAt ?? mergedAt,
                },
              },
              nextVersions,
              targetWorkspaceId,
              targetRepoFullName,
              targetPrNumber
            );
            branchProbeGenerationRef.current += 1;
            scheduleBranchProbe(BRANCH_PROBE_DELAY_MS);
            return 'merged';
          }
          if (outcome.kind === 'enqueued' || outcome.queued) {
            writeCache(
              {
                ...prev,
                pullRequest: {
                  ...prev.pullRequest,
                  mergeQueue: {
                    ...prev.pullRequest.mergeQueue,
                    enabled: true,
                    inQueue: true,
                    entry: prev.pullRequest.mergeQueue?.entry ?? null,
                  },
                  ...(outcome.kind === 'auto-merge'
                    ? {
                        autoMerge: {
                          ...prev.pullRequest.autoMerge,
                          enabled: true,
                          mergeMethod: outcome.mergeMethod,
                          viewerCanEnable: false,
                          viewerCanDisable: true,
                        },
                      }
                    : {}),
                },
              },
              nextVersions,
              targetWorkspaceId,
              targetRepoFullName,
              targetPrNumber
            );
            return 'enqueued';
          }
          writeCache(
            {
              ...prev,
              pullRequest: {
                ...prev.pullRequest,
                autoMerge: {
                  ...prev.pullRequest.autoMerge,
                  enabled: true,
                  mergeMethod: outcome.mergeMethod,
                  viewerCanEnable: false,
                  viewerCanDisable: true,
                },
              },
            },
            nextVersions,
            targetWorkspaceId,
            targetRepoFullName,
            targetPrNumber
          );
          return 'auto-merge-enabled';
        }
        if (!stillViewingSamePr) return false;
        if (outcome.kind === 'merged') return 'merged';
        if (outcome.kind === 'enqueued' || outcome.queued) return 'enqueued';
        return 'auto-merge-enabled';
      } finally {
        if (cacheKeyRef.current === targetCacheKey) {
          setIsUpdatingMergeQueue(false);
        }
      }
    },
    [
      cacheKey,
      fetchCurrentPullRequestDetails,
      normalizedRepoFullName,
      prNumber,
      repositoryId,
      scheduleBranchProbe,
      sessionId,
      store,
      withGitHubOperationTokenRetry,
      workspaceId,
      writeCache,
    ]
  );

  const disableAutoMerge = useCallback(async (): Promise<boolean> => {
    if (!workspaceId || !normalizedRepoFullName || !prNumber || !cacheKey) return false;
    const targetCacheKey = cacheKey;
    const pullRequestNodeId = payloadRef.current?.pullRequest?.nodeId;
    if (!pullRequestNodeId) return false;
    setIsUpdatingMergeQueue(true);
    try {
      await withGitHubOperationTokenRetry(
        workspaceId,
        normalizedRepoFullName,
        'write',
        (token) => githubDisablePullRequestAutoMerge(token, pullRequestNodeId),
        repositoryId
      );
      if (cacheKeyRef.current !== targetCacheKey) return false;
      const prev = payloadRef.current;
      if (prev?.pullRequest) {
        const next: PrCachePayload = {
          ...prev,
          pullRequest: {
            ...prev.pullRequest,
            autoMerge: {
              ...prev.pullRequest.autoMerge,
              enabled: false,
              mergeMethod: null,
              viewerCanEnable: true,
              viewerCanDisable: false,
            },
          },
        };
        const nextVersions: PrCacheSliceTimestamps = {
          ...versionsRef.current,
          prDetailsFetchedAt: getServerNow(),
        };
        writeCache(next, nextVersions, workspaceId, normalizedRepoFullName, prNumber);
      }
      return true;
    } finally {
      if (cacheKeyRef.current === targetCacheKey) {
        setIsUpdatingMergeQueue(false);
      }
    }
  }, [
    cacheKey,
    normalizedRepoFullName,
    prNumber,
    repositoryId,
    withGitHubOperationTokenRetry,
    workspaceId,
    writeCache,
  ]);

  const dequeuePullRequest = useCallback(async (): Promise<boolean> => {
    if (!workspaceId || !normalizedRepoFullName || !prNumber || !cacheKey) return false;
    const targetCacheKey = cacheKey;
    const pullRequestNodeId = payloadRef.current?.pullRequest?.nodeId;
    if (!pullRequestNodeId) return false;
    setIsUpdatingMergeQueue(true);
    try {
      await withGitHubOperationTokenRetry(
        workspaceId,
        normalizedRepoFullName,
        'write',
        (token) => githubDequeuePullRequest(token, pullRequestNodeId),
        repositoryId
      );
      if (cacheKeyRef.current !== targetCacheKey) return false;
      const prev = payloadRef.current;
      if (prev?.pullRequest) {
        const next: PrCachePayload = {
          ...prev,
          pullRequest: {
            ...prev.pullRequest,
            mergeQueue: {
              ...prev.pullRequest.mergeQueue,
              enabled: true,
              inQueue: false,
              entry: null,
            },
          },
        };
        const nextVersions: PrCacheSliceTimestamps = {
          ...versionsRef.current,
          prDetailsFetchedAt: getServerNow(),
        };
        writeCache(next, nextVersions, workspaceId, normalizedRepoFullName, prNumber);
      }
      return true;
    } finally {
      if (cacheKeyRef.current === targetCacheKey) {
        setIsUpdatingMergeQueue(false);
      }
    }
  }, [
    cacheKey,
    normalizedRepoFullName,
    prNumber,
    repositoryId,
    withGitHubOperationTokenRetry,
    workspaceId,
    writeCache,
  ]);

  const setPullRequestState = useCallback(
    async (nextState: 'open' | 'closed') => {
      if (!workspaceId || !normalizedRepoFullName || !prNumber || !cacheKey) return;
      const targetCacheKey = cacheKey;
      setIsUpdatingState(true);
      try {
        const pullRequest = await withGitHubOperationTokenRetry(
          workspaceId,
          normalizedRepoFullName,
          'write',
          (token) => githubSetPullRequestState(token, normalizedRepoFullName, prNumber, nextState),
          repositoryId
        );
        if (cacheKeyRef.current !== targetCacheKey) return;
        const prev = payloadRef.current;
        if (prev) {
          const next: PrCachePayload = { ...prev, pullRequest };
          const nextVersions: PrCacheSliceTimestamps = {
            ...versionsRef.current,
            prDetailsFetchedAt: getServerNow(),
          };
          writeCache(next, nextVersions, workspaceId, normalizedRepoFullName, prNumber);
        }
      } catch (err) {
        if (cacheKeyRef.current !== targetCacheKey) return;
        throw err;
      } finally {
        if (cacheKeyRef.current === targetCacheKey) {
          setIsUpdatingState(false);
        }
      }
    },
    [
      cacheKey,
      normalizedRepoFullName,
      prNumber,
      workspaceId,
      writeCache,
      repositoryId,
      withGitHubOperationTokenRetry,
    ]
  );

  const markReadyForReview = useCallback(async (): Promise<boolean> => {
    if (!workspaceId || !normalizedRepoFullName || !prNumber || !cacheKey) return false;
    const targetCacheKey = cacheKey;
    const currentPullRequest = payloadRef.current?.pullRequest;
    const pullRequestNodeId = currentPullRequest?.nodeId;
    if (!pullRequestNodeId) return false;
    setIsMarkingReady(true);
    try {
      await withGitHubOperationTokenRetry(
        workspaceId,
        normalizedRepoFullName,
        'write',
        (token) => githubMarkPullRequestReadyForReview(token, pullRequestNodeId),
        repositoryId
      );
      if (cacheKeyRef.current !== targetCacheKey) return false;

      const startedAt = getServerNow();
      for (;;) {
        const pullRequest = await fetchCurrentPullRequestDetails(targetCacheKey);
        if (cacheKeyRef.current !== targetCacheKey) return false;
        const latestPullRequest = pullRequest ?? payloadRef.current?.pullRequest ?? null;
        if (!isPullRequestReadyForReviewTransitionPending(latestPullRequest)) return true;

        if (getServerNow() - startedAt >= READY_FOR_REVIEW_SETTLE_TIMEOUT_MS) {
          if (latestPullRequest != null && isDraftPr(latestPullRequest)) {
            throw new ReadyForReviewStillDraftError();
          }
          return true;
        }

        await delay(MERGEABILITY_POLL_INTERVAL_MS);
        if (cacheKeyRef.current !== targetCacheKey) return false;
      }
    } catch (err) {
      if (cacheKeyRef.current !== targetCacheKey) return false;
      throw err;
    } finally {
      if (cacheKeyRef.current === targetCacheKey) {
        setIsMarkingReady(false);
      }
    }
  }, [
    cacheKey,
    fetchCurrentPullRequestDetails,
    normalizedRepoFullName,
    prNumber,
    workspaceId,
    repositoryId,
    withGitHubOperationTokenRetry,
  ]);

  const deleteBranch = useCallback(async () => {
    if (!workspaceId || !normalizedRepoFullName || !prNumber || !cacheKey) return;
    const targetCacheKey = cacheKey;
    const headRef = payloadRef.current?.pullRequest?.headRef?.trim();
    if (!headRef) return;
    setIsDeletingBranch(true);
    try {
      await withGitHubOperationTokenRetry(
        workspaceId,
        normalizedRepoFullName,
        'write',
        (token) => githubDeleteBranch(token, normalizedRepoFullName, headRef),
        repositoryId
      );
      if (cacheKeyRef.current !== targetCacheKey) return;
      // Branch is gone now; drop any pending probe so it can't race back a
      // stale "still exists" and re-show the button.
      cancelPendingBranchProbe();
      setBranchExists(false);
    } catch (err) {
      if (cacheKeyRef.current !== targetCacheKey) return;
      throw err;
    } finally {
      if (cacheKeyRef.current === targetCacheKey) {
        setIsDeletingBranch(false);
      }
    }
  }, [
    cacheKey,
    cancelPendingBranchProbe,
    normalizedRepoFullName,
    prNumber,
    workspaceId,
    repositoryId,
    withGitHubOperationTokenRetry,
  ]);

  // Schedule the head-branch probe for merged PRs — the actual fetch + retry
  // lives in runBranchProbe; here we just decide when to (re)start it. We defer
  // rather than probe inline so GitHub's post-merge auto-delete has time to
  // settle (see BRANCH_PROBE_DELAY_MS). Fires once per PR: `branchExists` is
  // reset to `null` on cacheKey change (hydration effect above), and a probe
  // already in flight (timer pending) isn't double-scheduled.
  useEffect(() => {
    if (!canFetch || !workspaceId || !normalizedRepoFullName || !prNumber) return undefined;
    if (branchExists !== null) return undefined;
    if (branchProbeTimerRef.current || branchProbeInFlightRef.current) return undefined;
    const pr = payload?.pullRequest;
    if (!pr?.merged) return undefined;
    const headRef = pr.headRef.trim();
    if (!headRef || headRef === pr.baseRef) return undefined;
    branchProbeGenerationRef.current += 1;
    scheduleBranchProbe(BRANCH_PROBE_DELAY_MS);
    return undefined;
  }, [
    branchExists,
    canFetch,
    normalizedRepoFullName,
    payload,
    prNumber,
    scheduleBranchProbe,
    workspaceId,
    repositoryId,
  ]);

  // Convex can briefly look unauthenticated after a long idle while the
  // BetterAuth cookie is still valid. Keep that transition inside the loading
  // state: this hook owns token refresh + retry, while RootApp owns the only
  // confirmed-expiry redirect in the product.
  const payloadIsCurrent = loadedCacheKey === cacheKey;
  const data = payloadToData(payloadIsCurrent ? payload : null);
  const settledUnauthenticated =
    !publicRead && enabledWithInputs && !isConvexAuthLoading && !isAuthenticated;
  const unauthedAndEmpty = settledUnauthenticated && !data;
  const hasUnauthorizedError = error !== null && isGitHubUnauthorizedTokenError(error);
  const recoverableAuthError = (unauthedAndEmpty || hasUnauthorizedError) && !data;
  const currentState: GitHubPrDetailsState = payloadIsCurrent
    ? state
    : cacheKey !== null
      ? 'loading'
      : 'idle';
  const effectiveState: GitHubPrDetailsState = recoverableAuthError ? 'loading' : currentState;

  // Silent recovery from an apparent session expiry. Each refresh goes through
  // runActionWithUnauthorizedRetry, which mints a fresh Convex JWT from the
  // BetterAuth cookie; GitHub 401s also invalidate and refresh their repo token
  // in withGitHubTokenRetry. Keep retrying with a capped backoff until data is
  // available, this PR view is replaced, or RootApp confirms expiry and unmounts
  // the view. No user click participates in this recovery path.
  useEffect(() => {
    if (!enabledWithInputs || !cacheKey) return undefined;
    if (!recoverableAuthError) return undefined;
    const targetCacheKey = cacheKey;
    let cancelled = false;
    let attempt = 0;
    let retryTimeoutId: number | null = null;

    const recover = async () => {
      await refresh();
      if (
        cancelled ||
        cacheKeyRef.current !== targetCacheKey ||
        isPayloadReady(payloadRef.current)
      ) {
        return;
      }
      const delayMs = getAuthRecoveryBackoffMs(attempt);
      attempt += 1;
      retryTimeoutId = window.setTimeout(() => {
        retryTimeoutId = null;
        void recover();
      }, delayMs);
    };

    void recover();

    return () => {
      cancelled = true;
      if (retryTimeoutId !== null) {
        window.clearTimeout(retryTimeoutId);
      }
    };
  }, [cacheKey, enabledWithInputs, recoverableAuthError, refresh]);

  const isSharedMerging =
    Boolean(sessionId) &&
    sharedMergeStatus?.phase === 'merging' &&
    sharedMergeStatus.prNumber === prNumber &&
    sharedMergeStatus.repoFullName === normalizedRepoFullName;

  return {
    canWrite: identity.ready,
    state: identity.error ? 'error' : effectiveState,
    data: enabledWithInputs ? data : null,
    error: identity.error ?? error,

    checksPermissionError,
    isRevalidating,
    refresh,
    refreshCheckRuns,
    postComment,
    isPostingComment,
    mergePullRequest,
    isMerging: localIsMerging || isSharedMerging,
    enableAutoMerge,
    disableAutoMerge,
    dequeuePullRequest,
    isUpdatingMergeQueue,
    setPullRequestState,
    isUpdatingState,
    markReadyForReview,
    isMarkingReady,
    deleteBranch,
    isDeletingBranch,
    branchExists,
  };
}
