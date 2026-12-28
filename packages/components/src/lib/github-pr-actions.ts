import type { GitHostKind, GitHubMergeMethod } from '@lody/shared';
import type { TFunction } from 'i18next';
import {
  capturePrMergeFailed,
  capturePrMergeRequested,
  capturePrMergeSucceeded,
  classifyMergeError,
  resolveCiAnalyticsStatus,
  resolvePrAnalyticsStatus,
} from '@/components/sessions/diff-pr-analytics';
import { notifyPrMergeError } from '@/components/sessions/pr-merge-method';
import {
  ReadyForReviewStillDraftError,
  type PrDetailsBaseResult,
} from '@/hooks/use-github-pr-details';
import {
  isGitHubOperationTokenConnectionLostError,
  isGitHubUnauthorizedTokenError,
} from '@/lib/github-token';
import {
  getDurationSinceMs,
  getPerformanceNowMs,
  type PostHogAnalyticsClient,
} from '@/lib/posthog-analytics';
import { toast } from '@/lib/toast';

const NOT_AUTHENTICATED_ERROR_MESSAGE = 'Not authenticated. Please sign in.';

export function isRecoverableReadyForReviewAuthError(error: unknown): boolean {
  if (isGitHubUnauthorizedTokenError(error)) return true;
  return error instanceof Error && error.message === NOT_AUTHENTICATED_ERROR_MESSAGE;
}

export async function runPullRequestMergeAction(args: {
  provider: GitHostKind;
  prNumber: number | null | undefined;
  method: GitHubMergeMethod;
  details: Pick<PrDetailsBaseResult, 'data' | 'mergePullRequest'>;
  postHog: PostHogAnalyticsClient | null | undefined;
  analyticsBase: {
    workspaceId?: string | null;
    sessionId?: string | null;
    repoFullName?: string | null;
    prNumber: number;
  };
  t: TFunction;
}): Promise<boolean | 'enqueued'> {
  const { provider, prNumber, method, details, postHog, analyticsBase, t } = args;
  const isGitLab = provider === 'gitlab';
  const pr = details.data?.pullRequest ?? null;
  capturePrMergeRequested(postHog, analyticsBase, {
    mergeMethod: method,
    prStatus: resolvePrAnalyticsStatus(pr),
    ciStatus: resolveCiAnalyticsStatus(details.data?.checkRuns),
  });
  const startedAt = getPerformanceNowMs();
  try {
    const result = await details.mergePullRequest(method);
    if (result === 'enqueued') {
      toast.success(t('sessions.prTab.mergeEnqueued', 'Added to the merge queue'));
      return result;
    }
    if (!result) {
      if (isGitLab && method === 'rebase') {
        toast.info(t('sessions.prTab.rebaseScheduled', 'Rebase scheduled on GitLab'));
      }
      return false;
    }
    capturePrMergeSucceeded(postHog, analyticsBase, {
      mergeMethod: method,
      durationMs: getDurationSinceMs(startedAt),
    });
    return true;
  } catch (err) {
    capturePrMergeFailed(postHog, analyticsBase, {
      mergeMethod: method,
      errorKind: classifyMergeError(err, pr),
      durationMs: getDurationSinceMs(startedAt),
    });
    if (!isGitLab && isGitHubOperationTokenConnectionLostError(err)) return false;
    notifyPrMergeError(provider, prNumber, err, t);
    return false;
  }
}

export async function runPullRequestSetStateAction(args: {
  provider: GitHostKind;
  nextState: 'open' | 'closed';
  setPullRequestState: PrDetailsBaseResult['setPullRequestState'];
  t: TFunction;
}): Promise<void> {
  const { provider, nextState, setPullRequestState, t } = args;
  const isGitLab = provider === 'gitlab';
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
}

export async function runPullRequestMarkReadyAction(args: {
  provider: GitHostKind;
  details: Pick<PrDetailsBaseResult, 'markReadyForReview' | 'refresh'>;
  t: TFunction;
}): Promise<void> {
  const { provider, details, t } = args;
  const isGitLab = provider === 'gitlab';
  try {
    await details.markReadyForReview();
  } catch (err) {
    let errorForToast: unknown = err;
    if (!isGitLab && isRecoverableReadyForReviewAuthError(err)) {
      try {
        await details.refresh();
        await details.markReadyForReview();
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
}

export async function runPullRequestDeleteBranchAction(args: {
  deleteBranch: PrDetailsBaseResult['deleteBranch'];
  t: TFunction;
}): Promise<void> {
  const { deleteBranch, t } = args;
  try {
    await deleteBranch();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    toast.error(t('sessions.prTab.deleteBranchError', 'Failed to delete branch'), {
      description: message,
    });
  }
}
