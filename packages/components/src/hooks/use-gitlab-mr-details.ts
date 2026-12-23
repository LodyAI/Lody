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
  sessionPrMergeStatusAtomFamily,
  setSessionPrMergeFailed,
  setSessionPrMergedOptimistic,
  setSessionPrMerging,
} from '@/atoms/session-pr-merge-status';
import { isPullRequestMergeabilityPending } from '@/lib/github-pr-details-state';
import type {
  GitHubPrDetailsData,
  GitHubPrDetailsState,
  PrDetailsBaseResult,
} from './use-github-pr-details';
import { usePoll } from './use-poll';

const CACHE_TTL_MS = 15_000;
const MERGEABILITY_POLL_MS = 2_000;
const CHECKS_POLL_MS = 15_000;
const MAX_CACHE_ENTRIES = 64;

interface CachedMrEntry {
  payload: GitHostMrDetailsPayload;
  fetchedAtMs: number;
  seq: number;
}

interface MrCacheSlot {
  entry?: CachedMrEntry;
  inFlight?: { promise: Promise<GitHostMrDetailsPayload>; seq: number };
  listeners: Set<(payload: GitHostMrDetailsPayload) => void>;
  nextSeq: number;
}

const mrCacheSlots = new Map<string, MrCacheSlot>();

function getOrCreateSlot(key: string): MrCacheSlot {
  let slot = mrCacheSlots.get(key);
  if (!slot) {
    slot = { listeners: new Set(), nextSeq: 0 };
    mrCacheSlots.set(key, slot);
  }
  return slot;
}

function touchSlotLru(key: string, slot: MrCacheSlot): void {
  mrCacheSlots.delete(key);
  mrCacheSlots.set(key, slot);
  for (const [candidateKey, candidate] of mrCacheSlots) {
    if (mrCacheSlots.size <= MAX_CACHE_ENTRIES) break;
    if (candidateKey === key || candidate.listeners.size > 0 || candidate.inFlight) continue;
    mrCacheSlots.delete(candidateKey);
  }
}

function nextRequestSeq(key: string): number {
  const slot = getOrCreateSlot(key);
  slot.nextSeq += 1;
  return slot.nextSeq;
}

function publishMrSlotPayload(
  key: string,
  payload: GitHostMrDetailsPayload,
  seq: number
): boolean {
  const slot = getOrCreateSlot(key);
  if (slot.entry && seq < slot.entry.seq) {
    return false;
  }
  slot.entry = { payload, fetchedAtMs: Date.now(), seq };
  touchSlotLru(key, slot);
  for (const listener of slot.listeners) {
    listener(payload);
  }
  return true;
}

function subscribeMrKey(
  key: string,
  listener: (payload: GitHostMrDetailsPayload) => void
): () => void {
  const slot = getOrCreateSlot(key);
  slot.listeners.add(listener);
  return () => {
    slot.listeners.delete(listener);
    if (slot.listeners.size === 0 && !slot.entry && !slot.inFlight) {
      mrCacheSlots.delete(key);
    }
  };
}

export function clearGitLabMrDetailsCacheForTest(): void {
  mrCacheSlots.clear();
}

function subscribeDocumentVisible(changed: () => void): () => void {
  if (typeof document === 'undefined') return () => {};
  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      changed();
    }
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  return () => document.removeEventListener('visibilitychange', onVisibilityChange);
}

function toPrDetailsData(payload: GitHostMrDetailsPayload): GitHubPrDetailsData {
  return {
    pullRequest: payload.pullRequest,
    reviewThreads: payload.reviewThreads,
    reviews: payload.reviews,
    issueComments: payload.issueComments,
    checkRuns: payload.checkRuns,
    ...(payload.environments && payload.environments.length > 0
      ? { environments: payload.environments }
      : {}),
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

export interface UseGitLabMrDetailsResult extends PrDetailsBaseResult {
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
  const sessionMergeStatus = useAtomValue(sessionPrMergeStatusAtomFamily(sessionId ?? ''));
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
    cacheKey ? (mrCacheSlots.get(cacheKey)?.entry?.payload ?? null) : null
  );
  const [state, setState] = useState<GitHubPrDetailsState>(() => {
    if (!active) return 'idle';
    return cacheKey && mrCacheSlots.get(cacheKey)?.entry ? 'ready' : 'loading';
  });
  const [error, setError] = useState<Error | null>(null);
  const [isRevalidating, setIsRevalidating] = useState(false);
  const [pendingActions, setPendingActions] = useState<ReadonlySet<PendingActionKey>>(
    () => new Set()
  );

  const activeKeyRef = useRef(cacheKey);
  activeKeyRef.current = cacheKey;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeKeyRef.current = null;
    };
  }, []);

  const runWithPending = useCallback(
    async <T,>(key: PendingActionKey, fn: () => Promise<T>): Promise<T> => {
      const startedKey = activeKeyRef.current;
      setPendingActions((prev) => {
        const next = new Set(prev);
        next.add(key);
        return next;
      });
      try {
        return await fn();
      } finally {
        if (mountedRef.current && activeKeyRef.current === startedKey) {
          setPendingActions((prev) => {
            if (!prev.has(key)) return prev;
            const next = new Set(prev);
            next.delete(key);
            return next;
          });
        }
      }
    },
    []
  );

  const fetchDetails = useCallback(
    async (options?: { force?: boolean }): Promise<GitHubPrDetailsData | null> => {
      if (!active || !runtime || !machineId || !remoteRepo || !mrNumber || !cacheKey) {
        return null;
      }
      const slot = getOrCreateSlot(cacheKey);
      const cached = slot.entry;
      if (!options?.force && cached && Date.now() - cached.fetchedAtMs < CACHE_TTL_MS) {
        if (mountedRef.current && activeKeyRef.current === cacheKey) {
          setPayload(cached.payload);
          setState('ready');
          setError(null);
        }
        return toPrDetailsData(cached.payload);
      }

      if (mountedRef.current && activeKeyRef.current === cacheKey) {
        setIsRevalidating(Boolean(cached));
        if (!cached) {
          setState('loading');
        }
      }

      const existing = !options?.force ? slot.inFlight : undefined;
      if (existing) {
        try {
          const joined = await existing.promise;
          const latest = mrCacheSlots.get(cacheKey)?.entry?.payload ?? joined;
          if (mountedRef.current && activeKeyRef.current === cacheKey) {
            setPayload(latest);
            setState('ready');
            setError(null);
          }
          return toPrDetailsData(latest);
        } catch (err) {
          const nextErr = err instanceof Error ? err : new Error(String(err));
          if (mountedRef.current && activeKeyRef.current === cacheKey) {
            setError(nextErr);
            if (!mrCacheSlots.get(cacheKey)?.entry) {
              setState('error');
            }
          }
          return null;
        } finally {
          if (mountedRef.current && activeKeyRef.current === cacheKey) {
            setIsRevalidating(false);
          }
        }
      }

      const reqSeq = nextRequestSeq(cacheKey);
      const promise = (async () => {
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

      const flight = { promise, seq: reqSeq };
      slot.inFlight = flight;

      try {
        const next = await promise;
        publishMrSlotPayload(cacheKey, next, reqSeq);
        const current = mrCacheSlots.get(cacheKey)?.entry?.payload ?? next;
        return toPrDetailsData(current);
      } catch (err) {
        const nextErr = err instanceof Error ? err : new Error(String(err));
        if (mountedRef.current && activeKeyRef.current === cacheKey) {
          setError(nextErr);
          if (!mrCacheSlots.get(cacheKey)?.entry) {
            setState('error');
          }
        }
        return null;
      } finally {
        if (slot.inFlight === flight) {
          slot.inFlight = undefined;
        }
        if (mountedRef.current && activeKeyRef.current === cacheKey) {
          setIsRevalidating(false);
        }
      }
    },
    [active, cacheKey, machineId, mrNumber, remoteRepo, runtime]
  );

  useEffect(() => {
    setIsRevalidating(false);
    setPendingActions(new Set());
    if (!cacheKey || !active) {
      setPayload(null);
      setState('idle');
      setError(null);
      return;
    }
    const cached = mrCacheSlots.get(cacheKey)?.entry;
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
      if (!mountedRef.current || activeKeyRef.current !== cacheKey) return;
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
  const pollTick = useCallback(async () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    await fetchDetails({ force: true });
  }, [fetchDetails]);
  usePoll(
    active && visible && prState === 'open',
    mergeabilityPending ? MERGEABILITY_POLL_MS : CHECKS_POLL_MS,
    pollTick,
    mergeabilityPending ? undefined : subscribeDocumentVisible
  );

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
        const existing = mrCacheSlots.get(cacheKey)?.entry;
        if (existing) {
          publishMrSlotPayload(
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
    (body: string) =>
      runWithPending('comment', () => runMrAction({ kind: 'comment', body }).then(() => undefined)),
    [runMrAction, runWithPending]
  );

  const mergePullRequest = useCallback(
    (method: GitHubMergeMethod): Promise<boolean | 'enqueued'> =>
      runWithPending('merge', async () => {
        const targetKey = cacheKey;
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
          if (actionResult?.queued) {
            if (sessionId) clearSessionPrMergeStatus(store, sessionId, 'merging');
            return 'enqueued';
          }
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
            const stillViewingSameMr = mountedRef.current && activeKeyRef.current === targetKey;
            if (stillViewingSameMr) {
              clearSessionPrMergeStatus(store, sessionId, 'merging');
            } else {
              setSessionPrMergeFailed(store, sessionId, {
                prNumber: mrNumber,
                repoFullName: normalizedRepoPath || undefined,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
          throw err;
        }
      }),
    [
      cacheKey,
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

  const isExternalMerging = Boolean(
    sessionId &&
      sessionMergeStatus?.phase === 'merging' &&
      (mrNumber == null || sessionMergeStatus.prNumber === mrNumber)
  );

  return {
    canWrite: active,
    state,
    data: payload ? toPrDetailsData(payload) : null,
    error,
    isRevalidating,
    refresh,
    refreshCheckRuns,
    postComment,
    isPostingComment: pendingActions.has('comment'),
    mergePullRequest,
    isMerging: pendingActions.has('merge') || isExternalMerging,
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
