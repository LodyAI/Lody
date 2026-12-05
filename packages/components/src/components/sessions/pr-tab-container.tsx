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
import { ReadyForReviewStillDraftError, useGitHubPrDetails } from '@/hooks/use-github-pr-details';
import { useGitHubPrDiff } from '@/hooks/use-github-pr-diff';
import { useGitLabMrDetails } from '@/hooks/use-gitlab-mr-details';
import { useGitLabMrDiff } from '@/hooks/use-gitlab-mr-diff';
import type { PrCommitSelection } from '@/lib/github-pr-diff';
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
import { setPreferredPrMergeMethod, usePreferredPrMergeMethod } from './pr-merge-method';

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

export function PrTabContainer({
  provider = 'github',
  baseUrl,
  machineId,
  repoFullName,
  prNumber,
  headCommitSha,
  leadingSlot,
  className,
  sessionId,
  actionSessionId,
  visible = true,
}: PrTabContainerProps) {
  const { t } = useTranslation();
  const postHog = usePostHog();
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const isGitLab = provider === 'gitlab';

  const githubDetails = useGitHubPrDetails({
    sessionId: sessionId ?? undefined,
    workspaceId: currentWorkspaceId ?? null,
    repoFullName: isGitLab ? null : repoFullName,
    prNumber: isGitLab ? null : prNumber,
    headCommitSha,
    enabled: !isGitLab,
    visible,
  });
  const gitlabDetails = useGitLabMrDetails({
    sessionId: sessionId ?? undefined,
    machineId: isGitLab ? machineId : null,
    baseUrl,
    repoPath: isGitLab ? repoFullName : null,
    mrNumber: isGitLab ? prNumber : null,
    enabled: isGitLab,
    visible,
  });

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
    setPullRequestState,
    isUpdatingState,
    markReadyForReview,
    isMarkingReady,
    deleteBranch,
    isDeletingBranch,
    branchExists,
    isRevalidating,
  } = isGitLab ? gitlabDetails : githubDetails;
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
  const [changeSelection, setChangeSelection] = useState<PrCommitSelection>({ type: 'all' });
  useEffect(() => {
    setChangeSelection({ type: 'all' });
  }, [pullRequest?.headSha, prNumber, repoFullName, provider, baseUrl]);
  const githubDiff = useGitHubPrDiff({
    workspaceId: currentWorkspaceId ?? null,
    sessionId: sessionId ?? undefined,
    repoFullName: isGitLab ? null : repoFullName,
    prNumber: isGitLab ? null : prNumber,
    baseRef: pullRequest?.baseRef,
    baseSha: pullRequest?.baseSha,
    headSha: pullRequest?.headSha,
    selection: changeSelection,
    visible: visible && !isGitLab,
  });
  const gitlabDiff = useGitLabMrDiff({
    machineId: isGitLab ? machineId : null,
    baseUrl,
    repoPath: isGitLab ? repoFullName : null,
    mrNumber: isGitLab ? prNumber : null,
    baseRef: pullRequest?.baseRef,
    baseSha: pullRequest?.baseSha,
    headSha: pullRequest?.headSha,
    selection: changeSelection,
    enabled: isGitLab,
    visible: visible && isGitLab,
  });
  const prDiff = isGitLab ? gitlabDiff : githubDiff;

  // Reconcile the persisted session PR status from GitHub's live truth. The
  // sidebar + session-header badges read the persisted `status`, which the
  // webhook/CLI own; until those propagate (notably `draft`), this is the only
  // surface that knows the real state. Fire once per resolved status so the
  // owner's write doesn't loop.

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
        await mergePullRequest(method);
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
        if (isGitHubOperationTokenConnectionLostError(err)) return;
        const message = err instanceof Error ? err.message : String(err);
        toast.error(
          prNumber
            ? t('sessions.prMergeStatus.failedNumber', 'Failed to merge PR #{{number}}', {
                number: prNumber,
              })
            : t('sessions.prTab.mergeError', 'Failed to merge'),
          { description: message }
        );
      }
    },
    [analyticsBase, data?.checkRuns, data?.pullRequest, mergePullRequest, postHog, prNumber, t]
  );

  const handleSetState = useCallback(
    async (nextState: 'open' | 'closed') => {
      try {
        await setPullRequestState(nextState);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        toast.error(
          nextState === 'closed'
            ? t('sessions.prTab.closeError', 'Failed to close pull request')
            : t('sessions.prTab.reopenError', 'Failed to reopen pull request'),
          { description: message }
        );
      }
    },
    [setPullRequestState, t]
  );

  const handleMarkReadyForReview = useCallback(async () => {
    try {
      await markReadyForReview();
    } catch (err) {
      let errorForToast: unknown = err;
      if (isRecoverableReadyForReviewAuthError(err)) {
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
  }, [markReadyForReview, refresh, t]);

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
              onSelectionChange: setChangeSelection,
            },
          }
        : {}),
    };
  }, [changeSelection, data, prDiff]);

  // Returned so the error panel's Retry button can hold its pending state for
  // the whole reload (slice fetches or the identity-resolution mutation).
  const handleRefresh = useCallback(() => refresh(), [refresh]);

  const handleToggleApproval = useCallback(async () => {
    if (!isGitLab) return;
    try {
      if (gitlabDetails.approvedByViewer) {
        await gitlabDetails.unapprove();
      } else {
        await gitlabDetails.approve();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      toast.error(t('sessions.prTab.approvalError', 'Failed to update approval'), {
        description: message,
      });
    }
  }, [gitlabDetails, isGitLab, t]);

  const handleReplyThread = useCallback(
    async ({ thread, body }: { thread: GitHubReviewThread; body: string }) => {
      if (!isGitLab || !thread.discussionId) return;
      try {
        await gitlabDetails.replyToDiscussion(thread.discussionId, body);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        toast.error(t('sessions.prTab.postCommentError', 'Failed to post comment'), {
          description: message,
        });
        throw err;
      }
    },
    [gitlabDetails, isGitLab, t]
  );

  const handleResolveThread = useCallback(
    async ({ thread, resolved }: { thread: GitHubReviewThread; resolved: boolean }) => {
      if (!isGitLab || !thread.discussionId) return;
      try {
        await gitlabDetails.resolveDiscussion(thread.discussionId, resolved);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        toast.error(t('sessions.prTab.resolveDiscussionError', 'Failed to update discussion'), {
          description: message,
        });
      }
    },
    [gitlabDetails, isGitLab, t]
  );

  const handleGrantChecksPermission = useCallback(() => {
    if (workspaceSlug) void openExternalUrl(getPersonalGitHubAuthorizationUrl(workspaceSlug));
  }, [workspaceSlug]);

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
      isUpdatingState={isUpdatingState}
      isMarkingReady={isMarkingReady}
      isDeletingBranch={isDeletingBranch}
      approvedByViewer={isGitLab ? gitlabDetails.approvedByViewer : undefined}
      approvalsCount={isGitLab ? gitlabDetails.approvalsCount : undefined}
      isUpdatingApproval={isGitLab ? gitlabDetails.isUpdatingApproval : undefined}
      branchExists={branchExists}
      onSelectMergeMethod={handleSelectMergeMethod}
      onMerge={canWrite && !pullRequest?.stack ? handleMerge : undefined}
      onSetState={canWrite ? handleSetState : undefined}
      onMarkReadyForReview={canWrite ? handleMarkReadyForReview : undefined}
      onDeleteBranch={canWrite ? handleDeleteBranch : undefined}
      onToggleApproval={
        isGitLab && canWrite && gitlabDetails.canApprove ? handleToggleApproval : undefined
      }
      onReplyThread={isGitLab && canWrite ? handleReplyThread : undefined}
      onResolveThread={isGitLab && canWrite ? handleResolveThread : undefined}
      onResolveConflicts={canResolveConflicts ? resolveConflictsAction?.run : undefined}
      // Pending only counts for an offerable action: while the session hydrates
      // or cannot offer it, the header shows the disabled merge instead.
      isResolvingConflicts={Boolean(
        resolveConflictsAction?.available && resolveConflictsAction.pending
      )}
      onRefresh={handleRefresh}
      onPostComment={canWrite ? handlePostComment : undefined}
      onGrantChecksPermission={isGitLab ? undefined : handleGrantChecksPermission}
      className={className}
    />
  );
}
