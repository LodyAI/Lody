'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import { usePostHog } from '@/lib/posthog-context';
import { toast } from '@/lib/toast';
import { useTranslation } from 'react-i18next';
import type {
  GitHostKind,
  GitHubMergeMethod,
  GitHubReviewThread,
  MachineId,
} from '@lody/shared';

import { getPersonalGitHubAuthorizationUrl } from '@/components/settings/github-personal-authorization';
import { openExternalUrl } from '@/lib/native-browser';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '@/atoms';
import { getDurationSinceMs, getPerformanceNowMs } from '@/lib/posthog-analytics';
import {
  isGitHubOperationTokenConnectionLostError,
  isGitHubUnauthorizedTokenError,
} from '@/lib/github-token';
import {
  ReadyForReviewStillDraftError,
  useGitHubPrDetails,
  type UseGitHubPrDetailsResult,
} from '@/hooks/use-github-pr-details';
import { useGitHubPrDiff, type UseGitHubPrDiffResult } from '@/hooks/use-github-pr-diff';
import { useGitLabMrDetails } from '@/hooks/use-gitlab-mr-details';
import { useGitLabMrDiff } from '@/hooks/use-gitlab-mr-diff';
import type { PrCommitSelection } from '@/lib/github-pr-diff';
import { getGitHostPresentation } from '@/lib/git-host-presentation';
import { PrTabView, type PrTabViewData, type PrTabViewState } from './pr-tab-view';
import { resolveConflictsActionAtomFamily } from './session-pr-agent-action';
import {
  capturePrMergeFailed,
  capturePrMergeRequested,
  capturePrMergeSucceeded,
  classifyMergeError,
  resolveCiAnalyticsStatus,
  resolvePrAnalyticsStatus,
} from './diff-pr-analytics';
import {
  notifyPrAutoMergeOutcome,
  setPreferredPrMergeMethod,
  usePreferredPrMergeMethod,
} from './pr-merge-method';

export interface PrTabContainerProps {
  provider?: GitHostKind;
  baseUrl?: string;
  machineId?: MachineId | null;
  repoFullName: string;
  prNumber: number;
  headCommitSha?: string | null;
  leadingSlot?: React.ReactNode;
  className?: string;
  /**
   * Whether this tab is on screen. It stays mounted while the side panel is
   * collapsed, so GitHub/GitLab polling has to pause on the caller's word.
   */
  visible?: boolean;
  /** Session this PR/MR tab belongs to, for analytics breakdown (spec §8d). */
  sessionId?: string | null;
  /** Open conversation that receives PR-tab agent actions; null disables them. */
  actionSessionId: string | null;
}

const NOT_AUTHENTICATED_ERROR_MESSAGE = 'Not authenticated. Please sign in.';

function isRecoverableReadyForReviewAuthError(error: unknown): boolean {
  if (isGitHubUnauthorizedTokenError(error)) return true;
  return error instanceof Error && error.message === NOT_AUTHENTICATED_ERROR_MESSAGE;
}

interface PrTabShellProps extends PrTabContainerProps {
  provider: GitHostKind;
  details: UseGitHubPrDetailsResult;
  prDiff: UseGitHubPrDiffResult;
  changeSelection: PrCommitSelection;
  onChangeSelection: (next: PrCommitSelection) => void;
  approvedByViewer?: boolean;
  approvalsCount?: number;
  isUpdatingApproval?: boolean;
  onToggleApproval?: () => void | Promise<void>;
  onReplyThread?: (input: { thread: GitHubReviewThread; body: string }) => void | Promise<void>;
  onResolveThread?: (input: {
    thread: GitHubReviewThread;
    resolved: boolean;
  }) => void | Promise<void>;
  onGrantChecksPermission?: () => void;
}

function PrTabShell({
  provider,
  baseUrl,
  repoFullName,
  prNumber,
  leadingSlot,
  className,
  sessionId,
  actionSessionId,
  details,
  prDiff,
  changeSelection,
  onChangeSelection,
  approvedByViewer,
  approvalsCount,
  isUpdatingApproval,
  onToggleApproval,
  onReplyThread,
  onResolveThread,
  onGrantChecksPermission,
}: PrTabShellProps) {
  const { t } = useTranslation();
  const postHog = usePostHog();
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  const isGitLab = provider === 'gitlab';
  const presentation = getGitHostPresentation(provider);

  const {
    canWrite,
    state,
    data,
    error,
    checksPermissionError,
    refresh,
    postComment,
    isPostingComment,
    mergePullRequest,
    isMerging,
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
    isRevalidating,
  } = details;
  const mergeMethod = usePreferredPrMergeMethod();
  // PR data belongs to sessionId, while this action must target the open
  // conversation. Keep those identities separate so a child tab never sends
  // its prompt to the workspace owner's (often root) conversation.
  const resolveConflictsAction = useAtomValue(
    resolveConflictsActionAtomFamily(actionSessionId ?? '')
  );
  const canResolveConflicts = Boolean(
    resolveConflictsAction?.available && !resolveConflictsAction.pending
  );

  const analyticsBase = useMemo(
    () => ({
      workspaceId: currentWorkspaceId ?? null,
      sessionId: sessionId ?? null,
      repoFullName,
      prNumber,
    }),
    [currentWorkspaceId, prNumber, repoFullName, sessionId]
  );

  const pullRequest = data?.pullRequest ?? null;

  const handleSelectMergeMethod = useCallback((method: GitHubMergeMethod) => {
    setPreferredPrMergeMethod(method);
  }, []);

  const handleMerge = useCallback(
    async (method: GitHubMergeMethod) => {
      const pr = data?.pullRequest ?? null;
      capturePrMergeRequested(postHog, analyticsBase, {
        mergeMethod: method,
        prStatus: resolvePrAnalyticsStatus(pr),
        ciStatus: resolveCiAnalyticsStatus(data?.checkRuns),
      });
      const startedAt = getPerformanceNowMs();
      try {
        const result = await mergePullRequest(method);
        if (result === 'enqueued') {
          toast.success(t('sessions.prTab.mergeEnqueued', 'Added to the merge queue'));
          return;
        }
        if (!result) {
          if (isGitLab && method === 'rebase') {
            toast.info(t('sessions.prTab.rebaseScheduled', 'Rebase scheduled on GitLab'));
          }
          return;
        }
        capturePrMergeSucceeded(postHog, analyticsBase, {
          mergeMethod: method,
          durationMs: getDurationSinceMs(startedAt),
        });
      } catch (err) {
        capturePrMergeFailed(postHog, analyticsBase, {
          mergeMethod: method,
          errorKind: classifyMergeError(err, pr),
          durationMs: getDurationSinceMs(startedAt),
        });
        // The request only obtains the credential used for the subsequent
        // GitHub merge. If Convex disconnects here, the merge was never sent;
        // the retry above has already had a chance to recover, so leave the
        // action ready to try again instead of exposing a backend transport
        // detail as a merge failure.
        if (!isGitLab && isGitHubOperationTokenConnectionLostError(err)) return;
        const message = err instanceof Error ? err.message : String(err);
        toast.error(
          prNumber
            ? isGitLab
              ? t('sessions.prMergeStatus.failedNumberGitLab', 'Failed to merge {{ref}}', {
                  ref: presentation.formatShortRef(prNumber),
                })
              : t('sessions.prMergeStatus.failedNumber', 'Failed to merge PR #{{number}}', {
                  number: prNumber,
                })
            : t('sessions.prTab.mergeError', 'Failed to merge'),
          { description: message }
        );
      }
    },
    [
      analyticsBase,
      data?.checkRuns,
      data?.pullRequest,
      isGitLab,
      mergePullRequest,
      postHog,
      presentation,
      prNumber,
      t,
    ]
  );

  const handleEnableAutoMerge = useCallback(
    async (method: GitHubMergeMethod) => {
      try {
        const result = await enableAutoMerge(method);
        notifyPrAutoMergeOutcome(result, Boolean(data?.pullRequest.mergeQueue?.enabled), t);
      } catch (err) {
        if (isGitHubOperationTokenConnectionLostError(err)) return;
        const message = err instanceof Error ? err.message : String(err);
        toast.error(t('sessions.prTab.autoMergeError', 'Failed to enable auto-merge'), {
          description: message,
        });
      }
    },
    [data?.pullRequest.mergeQueue?.enabled, enableAutoMerge, t]
  );

  const handleDisableAutoMerge = useCallback(async () => {
    try {
      if (await disableAutoMerge()) {
        toast.success(t('sessions.prTab.autoMergeDisabledToast', 'Auto-merge cancelled'));
      }
    } catch (err) {
      if (isGitHubOperationTokenConnectionLostError(err)) return;
      const message = err instanceof Error ? err.message : String(err);
      toast.error(t('sessions.prTab.disableAutoMergeError', 'Failed to cancel auto-merge'), {
        description: message,
      });
    }
  }, [disableAutoMerge, t]);

  const handleDequeuePullRequest = useCallback(async () => {
    try {
      if (await dequeuePullRequest()) {
        toast.success(t('sessions.prTab.removedFromQueueToast', 'Removed from the merge queue'));
      }
    } catch (err) {
      if (isGitHubOperationTokenConnectionLostError(err)) return;
      const message = err instanceof Error ? err.message : String(err);
      toast.error(t('sessions.prTab.dequeueError', 'Failed to remove from the merge queue'), {
        description: message,
      });
    }
  }, [dequeuePullRequest, t]);

  const handleSetState = useCallback(
    async (nextState: 'open' | 'closed') => {
      try {
        await setPullRequestState(nextState);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        toast.error(
          nextState === 'closed'
            ? isGitLab
              ? t('sessions.prTab.closeErrorGitLab', 'Failed to close merge request')
              : t('sessions.prTab.closeError', 'Failed to close pull request')
            : isGitLab
              ? t('sessions.prTab.reopenErrorGitLab', 'Failed to reopen merge request')
              : t('sessions.prTab.reopenError', 'Failed to reopen pull request'),
          { description: message }
        );
      }
    },
    [isGitLab, setPullRequestState, t]
  );

  const handleMarkReadyForReview = useCallback(async () => {
    try {
      await markReadyForReview();
    } catch (err) {
      let errorForToast: unknown = err;
      if (!isGitLab && isRecoverableReadyForReviewAuthError(err)) {
        try {
          await refresh();
          await markReadyForReview();
          return;
        } catch (retryErr) {
          errorForToast = retryErr;
        }
      }
      const message =
        errorForToast instanceof ReadyForReviewStillDraftError
          ? t(
              'sessions.prTab.readyForReviewStillDraft',
              'GitHub is still reporting this pull request as a draft. Try again in a moment.'
            )
          : errorForToast instanceof Error
            ? errorForToast.message
            : String(errorForToast);
      toast.error(t('sessions.prTab.readyForReviewError', 'Failed to mark as ready for review'), {
        description: message,
      });
    }
  }, [isGitLab, markReadyForReview, refresh, t]);

  const handleDeleteBranch = useCallback(async () => {
    try {
      await deleteBranch();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      toast.error(t('sessions.prTab.deleteBranchError', 'Failed to delete branch'), {
        description: message,
      });
    }
  }, [deleteBranch, t]);

  const handlePostComment = useCallback(
    async (body: string) => {
      try {
        await postComment(body);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        toast.error(t('sessions.prTab.postCommentError', 'Failed to post comment'), {
          description: message,
        });
        throw err;
      }
    },
    [postComment, t]
  );

  const viewState: PrTabViewState =
    state === 'idle' || state === 'loading' ? 'loading' : state === 'error' ? 'error' : 'ready';

  const viewData: PrTabViewData | null = useMemo(() => {
    if (!data) return null;
    return {
      pullRequest: data.pullRequest,
      reviewThreads: data.reviewThreads,
      reviews: data.reviews,
      issueComments: data.issueComments,
      checkRuns: data.checkRuns,
      ...(prDiff.state !== 'idle'
        ? {
            changes: {
              ...prDiff,
              selection: changeSelection,
              onSelectionChange: onChangeSelection,
            },
          }
        : {}),
    };
  }, [changeSelection, data, onChangeSelection, prDiff]);

  const handleRefresh = useCallback(() => refresh(), [refresh]);

  return (
    <PrTabView
      provider={provider}
      baseUrl={baseUrl}
      repoFullName={repoFullName}
      prNumber={prNumber}
      state={viewState}
      data={viewData}
      error={error?.message ?? null}
      isRefreshing={isRevalidating}
      isPostingComment={isPostingComment}
      checksPermissionError={checksPermissionError}
      leadingSlot={leadingSlot}
      mergeMethod={mergeMethod}
      isMerging={isMerging}
      isUpdatingMergeQueue={isUpdatingMergeQueue}
      isUpdatingState={isUpdatingState}
      isMarkingReady={isMarkingReady}
      isDeletingBranch={isDeletingBranch}
      approvedByViewer={approvedByViewer}
      approvalsCount={approvalsCount}
      isUpdatingApproval={isUpdatingApproval}
      branchExists={branchExists}
      onSelectMergeMethod={handleSelectMergeMethod}
      onMerge={canWrite && !pullRequest?.stack ? handleMerge : undefined}
      onEnableAutoMerge={
        !isGitLab && canWrite && !pullRequest?.stack ? handleEnableAutoMerge : undefined
      }
      onDisableAutoMerge={!isGitLab && canWrite ? handleDisableAutoMerge : undefined}
      onDequeuePullRequest={!isGitLab && canWrite ? handleDequeuePullRequest : undefined}
      onSetState={canWrite ? handleSetState : undefined}
      onMarkReadyForReview={canWrite ? handleMarkReadyForReview : undefined}
      onDeleteBranch={canWrite ? handleDeleteBranch : undefined}
      onToggleApproval={onToggleApproval}
      onReplyThread={onReplyThread}
      onResolveThread={onResolveThread}
      onResolveConflicts={canResolveConflicts ? resolveConflictsAction?.run : undefined}
      // Pending only counts for an offerable action: while the session hydrates
      // or cannot offer it, the header shows the disabled merge instead.
      isResolvingConflicts={Boolean(
        resolveConflictsAction?.available && resolveConflictsAction.pending
      )}
      onRefresh={handleRefresh}
      onPostComment={canWrite ? handlePostComment : undefined}
      onGrantChecksPermission={onGrantChecksPermission}
      className={className}
    />
  );
}

function GitHubPrTabContainer(props: PrTabContainerProps) {
  const { repoFullName, prNumber, headCommitSha, sessionId, visible = true } = props;
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const details = useGitHubPrDetails({
    sessionId: sessionId ?? undefined,
    workspaceId: currentWorkspaceId ?? null,
    repoFullName,
    prNumber,
    headCommitSha,
    enabled: true,
    visible,
  });
  const pullRequest = details.data?.pullRequest ?? null;
  const [changeSelection, setChangeSelection] = useState<PrCommitSelection>({ type: 'all' });
  useEffect(() => {
    setChangeSelection({ type: 'all' });
  }, [pullRequest?.headSha, prNumber, repoFullName]);

  const prDiff = useGitHubPrDiff({
    workspaceId: currentWorkspaceId ?? null,
    sessionId: sessionId ?? undefined,
    repoFullName,
    prNumber,
    baseRef: pullRequest?.baseRef,
    baseSha: pullRequest?.baseSha,
    headSha: pullRequest?.headSha,
    selection: changeSelection,
    visible,
  });

  const handleGrantChecksPermission = useCallback(() => {
    if (workspaceSlug) void openExternalUrl(getPersonalGitHubAuthorizationUrl(workspaceSlug));
  }, [workspaceSlug]);

  return (
    <PrTabShell
      {...props}
      provider="github"
      details={details}
      prDiff={prDiff}
      changeSelection={changeSelection}
      onChangeSelection={setChangeSelection}
      onGrantChecksPermission={handleGrantChecksPermission}
    />
  );
}

function GitLabMrTabContainer(props: PrTabContainerProps) {
  const { baseUrl, machineId, repoFullName, prNumber, sessionId, visible = true } = props;
  const { t } = useTranslation();
  const details = useGitLabMrDetails({
    sessionId: sessionId ?? undefined,
    machineId,
    baseUrl,
    repoPath: repoFullName,
    mrNumber: prNumber,
    enabled: true,
    visible,
  });
  const pullRequest = details.data?.pullRequest ?? null;
  const [changeSelection, setChangeSelection] = useState<PrCommitSelection>({ type: 'all' });
  useEffect(() => {
    setChangeSelection({ type: 'all' });
  }, [pullRequest?.headSha, prNumber, repoFullName, baseUrl]);

  const prDiff = useGitLabMrDiff({
    machineId,
    baseUrl,
    repoPath: repoFullName,
    mrNumber: prNumber,
    baseRef: pullRequest?.baseRef,
    baseSha: pullRequest?.baseSha,
    headSha: pullRequest?.headSha,
    selection: changeSelection,
    enabled: true,
    visible,
  });

  const handleToggleApproval = useCallback(async () => {
    try {
      if (details.approvedByViewer) {
        await details.unapprove();
      } else {
        await details.approve();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      toast.error(t('sessions.prTab.approvalError', 'Failed to update approval'), {
        description: message,
      });
    }
  }, [details, t]);

  const handleReplyThread = useCallback(
    async ({ thread, body }: { thread: GitHubReviewThread; body: string }) => {
      if (!thread.discussionId) return;
      try {
        await details.replyToDiscussion(thread.discussionId, body);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        toast.error(t('sessions.prTab.postCommentError', 'Failed to post comment'), {
          description: message,
        });
        throw err;
      }
    },
    [details, t]
  );

  const handleResolveThread = useCallback(
    async ({ thread, resolved }: { thread: GitHubReviewThread; resolved: boolean }) => {
      if (!thread.discussionId) return;
      try {
        await details.resolveDiscussion(thread.discussionId, resolved);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        toast.error(t('sessions.prTab.resolveDiscussionError', 'Failed to update discussion'), {
          description: message,
        });
      }
    },
    [details, t]
  );

  return (
    <PrTabShell
      {...props}
      provider="gitlab"
      details={details}
      prDiff={prDiff}
      changeSelection={changeSelection}
      onChangeSelection={setChangeSelection}
      approvedByViewer={details.approvedByViewer}
      approvalsCount={details.approvalsCount}
      isUpdatingApproval={details.isUpdatingApproval}
      onToggleApproval={
        details.canWrite && details.canApprove ? handleToggleApproval : undefined
      }
      onReplyThread={details.canWrite ? handleReplyThread : undefined}
      onResolveThread={details.canWrite ? handleResolveThread : undefined}
    />
  );
}

export function PrTabContainer(props: PrTabContainerProps) {
  if (props.provider === 'gitlab') {
    return <GitLabMrTabContainer {...props} />;
  }
  return <GitHubPrTabContainer {...props} />;
}
