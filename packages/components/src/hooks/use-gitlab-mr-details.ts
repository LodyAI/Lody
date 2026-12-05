import { useCallback, useEffect, useRef, useState } from 'react';
import { useAtomValue, useStore } from 'jotai';
import {
  DEFAULT_GITLAB_BASE_URL,
  normalizeGitHostBaseUrl,
  type GitHostMrActionInput,
  type GitHostMrDetailsPayload,
  type GitHubMergeMethod,
  type GitLabRepoRef,
  type MachineId,
} from '@lody/shared';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import {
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

interface CachedMrEntry {
  payload: GitHostMrDetailsPayload;
  fetchedAtMs: number;
}

const mrDetailsCache = new Map<string, CachedMrEntry>();
const mrInFlight = new Map<string, Promise<GitHostMrDetailsPayload>>();
const mrListeners = new Map<string, Set<(payload: GitHostMrDetailsPayload) => void>>();

function notifyMrListeners(key: string, payload: GitHostMrDetailsPayload): void {
  mrDetailsCache.set(key, { payload, fetchedAtMs: Date.now() });
  const listeners = mrListeners.get(key);
  if (!listeners) return;
  for (const listener of listeners) {
    listener(payload);
  }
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

function toPrDetailsData(payload: GitHostMrDetailsPayload): GitHubPrDetailsData {
  return {
    pullRequest: payload.pullRequest,
    reviewThreads: payload.reviewThreads,
    reviews: payload.reviews,
    issueComments: payload.issueComments,
    checkRuns: payload.checkRuns,
  };
}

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
  const store = useStore();

  const normalizedBaseUrl =
    normalizeGitHostBaseUrl(baseUrl ?? DEFAULT_GITLAB_BASE_URL) ?? DEFAULT_GITLAB_BASE_URL;
  const normalizedRepoPath = repoPath?.trim() ?? '';
  const active = Boolean(
    enabled && runtime && machineId && normalizedRepoPath && mrNumber != null && mrNumber > 0
  );
  const cacheKey = active
    ? `${machineId}::${normalizedBaseUrl}::${normalizedRepoPath.toLowerCase()}::${mrNumber}`
    : null;

  const remoteRepo: GitLabRepoRef | null =
    active && normalizedRepoPath
      ? { provider: 'gitlab', baseUrl: normalizedBaseUrl, repoPath: normalizedRepoPath }
      : null;

  const [payload, setPayload] = useState<GitHostMrDetailsPayload | null>(() =>
    cacheKey ? (mrDetailsCache.get(cacheKey)?.payload ?? null) : null
  );
  const [state, setState] = useState<GitHubPrDetailsState>(() => {
    if (!active) return 'idle';
    return cacheKey && mrDetailsCache.has(cacheKey) ? 'ready' : 'loading';
  });
  const [error, setError] = useState<Error | null>(null);
  const [isRevalidating, setIsRevalidating] = useState(false);
  const [isPostingComment, setIsPostingComment] = useState(false);
  const [isMerging, setIsMerging] = useState(false);
  const [isUpdatingState, setIsUpdatingState] = useState(false);
  const [isMarkingReady, setIsMarkingReady] = useState(false);
  const [isDeletingBranch, setIsDeletingBranch] = useState(false);
  const [isUpdatingApproval, setIsUpdatingApproval] = useState(false);

  const activeKeyRef = useRef(cacheKey);
  activeKeyRef.current = cacheKey;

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
        notifyMrListeners(cacheKey, next);
        if (activeKeyRef.current === cacheKey) {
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
    async (mrAction: GitHostMrActionInput): Promise<void> => {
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
      await fetchDetails({ force: true });
    },
    [active, fetchDetails, machineId, mrNumber, remoteRepo, runtime]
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
    async (body: string) => {
      setIsPostingComment(true);
      try {
        await runMrAction({ kind: 'comment', body });
      } finally {
        setIsPostingComment(false);
      }
    },
    [runMrAction]
  );

  const mergePullRequest = useCallback(
    async (method: GitHubMergeMethod): Promise<boolean> => {
      setIsMerging(true);
      if (sessionId && mrNumber) {
        setSessionPrMerging(store, sessionId, {
          prNumber: mrNumber,
          repoFullName: normalizedRepoPath || undefined,
        });
      }
      try {
        await runMrAction({
          kind: 'merge',
          method,
          sha: payload?.pullRequest.headSha,
        });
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
      } finally {
        setIsMerging(false);
      }
    },
    [mrNumber, normalizedRepoPath, payload?.pullRequest.headSha, runMrAction, sessionId, store]
  );

  const setPullRequestState = useCallback(
    async (nextState: 'open' | 'closed') => {
      setIsUpdatingState(true);
      try {
        await runMrAction({ kind: 'set-state', state: nextState });
      } finally {
        setIsUpdatingState(false);
      }
    },
    [runMrAction]
  );

  const markReadyForReview = useCallback(async (): Promise<boolean> => {
    setIsMarkingReady(true);
    try {
      await runMrAction({ kind: 'mark-ready' });
      return true;
    } finally {
      setIsMarkingReady(false);
    }
  }, [runMrAction]);

  const deleteBranch = useCallback(async () => {
    const branch = payload?.pullRequest.headRef?.trim();
    if (!branch) {
      throw new Error('Source branch name is unavailable.');
    }
    setIsDeletingBranch(true);
    try {
      await runMrAction({ kind: 'delete-branch', branch });
    } finally {
      setIsDeletingBranch(false);
    }
  }, [payload?.pullRequest.headRef, runMrAction]);

  const approve = useCallback(async () => {
    setIsUpdatingApproval(true);
    try {
      await runMrAction({ kind: 'approve' });
    } finally {
      setIsUpdatingApproval(false);
    }
  }, [runMrAction]);

  const unapprove = useCallback(async () => {
    setIsUpdatingApproval(true);
    try {
      await runMrAction({ kind: 'unapprove' });
    } finally {
      setIsUpdatingApproval(false);
    }
  }, [runMrAction]);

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
    isPostingComment,
    mergePullRequest,
    isMerging,
    setPullRequestState,
    isUpdatingState,
    markReadyForReview,
    isMarkingReady,
    deleteBranch,
    isDeletingBranch,
    branchExists: payload?.pullRequest.merged ? true : null,
    approvedByViewer: payload?.approvedByViewer ?? false,
    approvalsCount: payload?.approvalsCount ?? 0,
    canApprove: active,
    approve,
    unapprove,
    isUpdatingApproval,
    replyToDiscussion,
    resolveDiscussion,
  };
}
