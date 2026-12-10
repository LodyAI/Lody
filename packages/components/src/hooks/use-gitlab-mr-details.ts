import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue, useStore } from 'jotai';
import {
  DEFAULT_GITLAB_BASE_URL,
  normalizeGitHostBaseUrl,
  type GitHostMrActionInput,
  type GitHostMrActionResult,
  type GitHostMrDetailsPayload,
  type GitHubMergeMethod,
  type GitLabRepoRef,
  type MachineId,
} from '@lody/shared';
import { currentWorkspaceIdAtom } from '@/atoms';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import {
  clearSessionPrMergeStatus,
  setSessionPrMergeFailed,
  setSessionPrMergedOptimistic,
  setSessionPrMerging,
} from '@/atoms/session-pr-merge-status';
import { isPullRequestMergeabilityPending } from '@/lib/github-pr-details-state';
import type {
  GitHubPrDetailsData,
  GitHubPrDetailsState,
  UseGitHubPrDetailsResult,
} from './use-github-pr-details';

const CACHE_TTL_MS = 15_000;
const MERGEABILITY_POLL_MS = 2_000;
const CHECKS_POLL_MS = 15_000;
const MAX_CACHE_ENTRIES = 64;

interface CachedMrEntry {
  payload: GitHostMrDetailsPayload;
  fetchedAtMs: number;
  seq: number;
}

const mrDetailsCache = new Map<string, CachedMrEntry>();
const mrInFlight = new Map<string, Promise<GitHostMrDetailsPayload>>();
const mrListeners = new Map<string, Set<(payload: GitHostMrDetailsPayload) => void>>();
const mrRequestSeq = new Map<string, number>();

function nextRequestSeq(key: string): number {
  const next = (mrRequestSeq.get(key) ?? 0) + 1;
  mrRequestSeq.set(key, next);
  return next;
}

function setCachedMrEntry(key: string, entry: CachedMrEntry): void {
  mrDetailsCache.delete(key);
  mrDetailsCache.set(key, entry);
  while (mrDetailsCache.size > MAX_CACHE_ENTRIES) {
    const oldest = mrDetailsCache.keys().next().value;
    if (oldest === undefined) break;
    mrDetailsCache.delete(oldest);
    mrRequestSeq.delete(oldest);
  }
}

function notifyMrListeners(key: string, payload: GitHostMrDetailsPayload, seq: number): boolean {
  const current = mrDetailsCache.get(key);
  if (current && seq < current.seq) {
    // Discard stale out-of-order responses so a slow poll never clobbers a newer refresh/action.
    return false;
  }
  setCachedMrEntry(key, { payload, fetchedAtMs: Date.now(), seq });
  const listeners = mrListeners.get(key);
  if (listeners) {
    for (const listener of listeners) {
      listener(payload);
    }
  }
  return true;
}

function subscribeMrKey(
  key: string,
  listener: (payload: GitHostMrDetailsPayload) => void
): () => void {
  let set = mrListeners.get(key);
  if (!set) {
    set = new Set();
    mrListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) {
      mrListeners.delete(key);
    }
  };
}

export function clearGitLabMrDetailsCacheForTest(): void {
  mrDetailsCache.clear();
  mrInFlight.clear();
  mrListeners.clear();
  mrRequestSeq.clear();
}

function toPrDetailsData(payload: GitHostMrDetailsPayload): GitHubPrDetailsData {
  return {
    pullRequest: payload.pullRequest,
    reviewThreads: payload.reviewThreads,
    reviews: payload.reviews,
    issueComments: payload.issueComments,
    checkRuns: payload.checkRuns,
  };
}

type PendingActionKey =
  | 'comment'
  | 'merge'
  | 'state'
  | 'mark-ready'
  | 'delete-branch'
  | 'approval';

export interface UseGitLabMrDetailsInput {
  sessionId?: string;
  machineId?: MachineId | null;
  baseUrl?: string | null;
  repoPath?: string | null;
  mrNumber?: number | null;
  enabled?: boolean;
  visible?: boolean;
}

export interface UseGitLabMrDetailsResult extends UseGitHubPrDetailsResult {
  approvedByViewer: boolean;
  approvalsCount: number;
  canApprove: boolean;
  approve: () => Promise<void>;
  unapprove: () => Promise<void>;
  isUpdatingApproval: boolean;
  replyToDiscussion: (discussionId: string, body: string) => Promise<void>;
  resolveDiscussion: (discussionId: string, resolved: boolean) => Promise<void>;
}

export function useGitLabMrDetails({
  sessionId,
  machineId,
  baseUrl,
  repoPath,
  mrNumber,
  enabled = true,
  visible = true,
}: UseGitLabMrDetailsInput): UseGitLabMrDetailsResult {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const store = useStore();

  const normalizedBaseUrl =
    normalizeGitHostBaseUrl(baseUrl ?? DEFAULT_GITLAB_BASE_URL) ?? DEFAULT_GITLAB_BASE_URL;
  const normalizedRepoPath = repoPath?.trim() ?? '';
  const active = Boolean(
    enabled && runtime && machineId && normalizedRepoPath && mrNumber != null && mrNumber > 0
  );
  const cacheKey = active
    ? `${workspaceId ?? 'local'}::${machineId}::${normalizedBaseUrl}::${normalizedRepoPath.toLowerCase()}::${mrNumber}`
    : null;

  const remoteRepo = useMemo<GitLabRepoRef | null>(
    () =>
      active && normalizedRepoPath
        ? { provider: 'gitlab', baseUrl: normalizedBaseUrl, repoPath: normalizedRepoPath }
        : null,
    [active, normalizedBaseUrl, normalizedRepoPath]
  );

  const [payload, setPayload] = useState<GitHostMrDetailsPayload | null>(() =>
    cacheKey ? (mrDetailsCache.get(cacheKey)?.payload ?? null) : null
  );
  const [state, setState] = useState<GitHubPrDetailsState>(() => {
    if (!active) return 'idle';
    return cacheKey && mrDetailsCache.has(cacheKey) ? 'ready' : 'loading';
  });
  const [error, setError] = useState<Error | null>(null);
  const [isRevalidating, setIsRevalidating] = useState(false);
  const [pendingActions, setPendingActions] = useState<ReadonlySet<PendingActionKey>>(
    () => new Set()
  );

  const activeKeyRef = useRef(cacheKey);
  activeKeyRef.current = cacheKey;

  const runWithPending = useCallback(
    async <T,>(key: PendingActionKey, fn: () => Promise<T>): Promise<T> => {
      setPendingActions((prev) => {
        const next = new Set(prev);
        next.add(key);
        return next;
      });
      try {
        return await fn();
      } finally {
        setPendingActions((prev) => {
          if (!prev.has(key)) return prev;
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    []
  );

  const fetchDetails = useCallback(
    async (options?: { force?: boolean }): Promise<GitHubPrDetailsData | null> => {
      if (!active || !runtime || !machineId || !remoteRepo || !mrNumber || !cacheKey) {
        return null;
      }
      const cached = mrDetailsCache.get(cacheKey);
      if (!options?.force && cached && Date.now() - cached.fetchedAtMs < CACHE_TTL_MS) {
        setPayload(cached.payload);
        setState('ready');
        setError(null);
        return toPrDetailsData(cached.payload);
      }

      const existingInFlight = !options?.force ? mrInFlight.get(cacheKey) : undefined;
      const reqSeq = existingInFlight ? (mrRequestSeq.get(cacheKey) ?? 0) : nextRequestSeq(cacheKey);
      setIsRevalidating(Boolean(cached));
      if (!cached) {
        setState('loading');
      }

      const promise =
        existingInFlight ??
        (async () => {
          const result = await runtime.requestMachineGitHostControl(machineId, {
            action: 'mr-get-details',
            remoteRepo,
            mrNumber,
          });
          if (!result.ok) {
            throw new Error(result.error);
          }
          if (!result.mrDetails) {
            throw new Error('Machine returned an empty GitLab merge request response.');
          }
          return result.mrDetails;
        })();

      if (!existingInFlight) {
        mrInFlight.set(cacheKey, promise);
      }

      try {
        const next = await promise;
        const applied = notifyMrListeners(cacheKey, next, reqSeq);
        if (applied && activeKeyRef.current === cacheKey) {
          setPayload(next);
          setState('ready');
          setError(null);
        }
        return toPrDetailsData(next);
      } catch (err) {
        const nextErr = err instanceof Error ? err : new Error(String(err));
        if (activeKeyRef.current === cacheKey) {
          setError(nextErr);
          if (!mrDetailsCache.has(cacheKey)) {
            setState('error');
          }
        }
        return null;
      } finally {
        if (mrInFlight.get(cacheKey) === promise) {
          mrInFlight.delete(cacheKey);
        }
        if (activeKeyRef.current === cacheKey) {
          setIsRevalidating(false);
        }
      }
    },
    [active, cacheKey, machineId, mrNumber, remoteRepo, runtime]
  );

  useEffect(() => {
    if (!cacheKey || !active) {
      setPayload(null);
      setState('idle');
      setError(null);
      return;
    }
    const cached = mrDetailsCache.get(cacheKey);
    if (cached) {
      setPayload(cached.payload);
      setState('ready');
      setError(null);
    } else {
      setPayload(null);
      setState('loading');
      setError(null);
    }
    const unsubscribe = subscribeMrKey(cacheKey, (next) => {
      setPayload(next);
      setState('ready');
      setError(null);
    });
    void fetchDetails();
    return unsubscribe;
  }, [active, cacheKey, fetchDetails]);

  const prState = payload?.pullRequest.state;
  const mergeabilityPending = payload
    ? isPullRequestMergeabilityPending(payload.pullRequest)
    : false;
  useEffect(() => {
    if (!active || !visible || prState !== 'open') return;
    const intervalMs = mergeabilityPending ? MERGEABILITY_POLL_MS : CHECKS_POLL_MS;
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void fetchDetails({ force: true });
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [active, fetchDetails, mergeabilityPending, prState, visible]);

  const runMrAction = useCallback(
    async (mrAction: GitHostMrActionInput): Promise<GitHostMrActionResult | undefined> => {
      if (!active || !runtime || !machineId || !remoteRepo || !mrNumber) {
        throw new Error('GitLab machine RPC is unavailable.');
      }
      const res = await runtime.requestMachineGitHostControl(machineId, {
        action: 'mr-action',
        remoteRepo,
        mrNumber,
        mrAction,
      });
      if (!res.ok) {
        throw new Error(res.error);
      }
      if (mrAction.kind === 'delete-branch' && cacheKey) {
        const existing = mrDetailsCache.get(cacheKey);
        if (existing) {
          notifyMrListeners(
            cacheKey,
            { ...existing.payload, branchExists: false },
            nextRequestSeq(cacheKey)
          );
        }
      }
      await fetchDetails({ force: true });
      return res.mrAction;
    },
    [active, cacheKey, fetchDetails, machineId, mrNumber, remoteRepo, runtime]
  );

  const refresh = useCallback(() => fetchDetails({ force: true }), [fetchDetails]);

  const refreshCheckRuns = useCallback(async () => {
    const fresh = await fetchDetails({ force: true });
    if (!fresh) {
      throw new Error('Failed to refresh GitLab pipeline checks.');
    }
    return fresh;
  }, [fetchDetails]);

  const postComment = useCallback(
    (body: string) => runWithPending('comment', () => runMrAction({ kind: 'comment', body }).then(() => undefined)),
    [runMrAction, runWithPending]
  );

  const mergePullRequest = useCallback(
    (method: GitHubMergeMethod): Promise<boolean> =>
      runWithPending('merge', async () => {
        if (sessionId && mrNumber && method !== 'rebase') {
          setSessionPrMerging(store, sessionId, {
            prNumber: mrNumber,
            repoFullName: normalizedRepoPath || undefined,
          });
        }
        try {
          const actionResult = await runMrAction({
            kind: 'merge',
            method,
            sha: payload?.pullRequest.headSha,
          });
          const actuallyMerged = actionResult?.merged !== false;
          if (!actuallyMerged) {
            if (sessionId) clearSessionPrMergeStatus(store, sessionId, 'merging');
            return false;
          }
          if (sessionId && mrNumber) {
            setSessionPrMergedOptimistic(store, sessionId, {
              prNumber: mrNumber,
              repoFullName: normalizedRepoPath || undefined,
            });
          }
          return true;
        } catch (err) {
          if (sessionId && mrNumber) {
            setSessionPrMergeFailed(store, sessionId, {
              prNumber: mrNumber,
              repoFullName: normalizedRepoPath || undefined,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          throw err;
        }
      }),
    [
      mrNumber,
      normalizedRepoPath,
      payload?.pullRequest.headSha,
      runMrAction,
      runWithPending,
      sessionId,
      store,
    ]
  );

  const setPullRequestState = useCallback(
    (nextState: 'open' | 'closed') =>
      runWithPending('state', () =>
        runMrAction({ kind: 'set-state', state: nextState }).then(() => undefined)
      ),
    [runMrAction, runWithPending]
  );

  const markReadyForReview = useCallback(
    (): Promise<boolean> =>
      runWithPending('mark-ready', async () => {
        await runMrAction({ kind: 'mark-ready' });
        return true;
      }),
    [runMrAction, runWithPending]
  );

  const deleteBranch = useCallback(
    () =>
      runWithPending('delete-branch', async () => {
        const branch = payload?.pullRequest.headRef?.trim();
        if (!branch) {
          throw new Error('Source branch name is unavailable.');
        }
        await runMrAction({ kind: 'delete-branch', branch });
      }),
    [payload?.pullRequest.headRef, runMrAction, runWithPending]
  );

  const approve = useCallback(
    () => runWithPending('approval', () => runMrAction({ kind: 'approve' }).then(() => undefined)),
    [runMrAction, runWithPending]
  );

  const unapprove = useCallback(
    () =>
      runWithPending('approval', () => runMrAction({ kind: 'unapprove' }).then(() => undefined)),
    [runMrAction, runWithPending]
  );

  const replyToDiscussion = useCallback(
    async (discussionId: string, body: string) => {
      await runMrAction({ kind: 'reply', discussionId, body });
    },
    [runMrAction]
  );

  const resolveDiscussion = useCallback(
    async (discussionId: string, resolved: boolean) => {
      await runMrAction({ kind: 'resolve-discussion', discussionId, resolved });
    },
    [runMrAction]
  );

  return {
    canWrite: active,
    state,
    data: payload ? toPrDetailsData(payload) : null,
    error,
    checksPermissionError: false,
    isRevalidating,
    refresh,
    refreshCheckRuns,
    postComment,
    isPostingComment: pendingActions.has('comment'),
    mergePullRequest,
    isMerging: pendingActions.has('merge'),
    enableAutoMerge: async () => false,
    disableAutoMerge: async () => false,
    dequeuePullRequest: async () => false,
    isUpdatingMergeQueue: false,
    setPullRequestState,
    isUpdatingState: pendingActions.has('state'),
    markReadyForReview,
    isMarkingReady: pendingActions.has('mark-ready'),
    deleteBranch,
    isDeletingBranch: pendingActions.has('delete-branch'),
    branchExists: payload?.branchExists ?? null,
    approvedByViewer: payload?.approvedByViewer ?? false,
    approvalsCount: payload?.approvalsCount ?? 0,
    canApprove: active,
    approve,
    unapprove,
    isUpdatingApproval: pendingActions.has('approval'),
    replyToDiscussion,
    resolveDiscussion,
  };
}
