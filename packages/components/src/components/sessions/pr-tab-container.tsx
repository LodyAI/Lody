'use client';

import { useCallback, useMemo, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { usePostHog } from '@/lib/posthog-context';
import { toast } from '@/lib/toast';
import { useTranslation } from 'react-i18next';
import {
  DEFAULT_GITLAB_BASE_URL,
  formatPullRequestUrl,
  type GitHostKind,
  type GitHubMergeMethod,
  type GitHubReviewThread,
  type MachineId,
} from '@lody/shared';

import { usePlatformCapability } from '@lody/platform/react';
import { getPersonalGitHubAuthorizationUrl } from '@/components/settings/github-personal-authorization';
import { openExternalUrl } from '@/lib/native-browser';
import {
  currentWorkspaceIdAtom,
  currentWorkspaceSlugAtom,
  prLinkOpenDestinationAtom,
} from '@/atoms';
import {
  runPullRequestDeleteBranchAction,
  runPullRequestMarkReadyAction,
  runPullRequestMergeAction,
  runPullRequestSetStateAction,
} from '@/lib/github-pr-actions';
import { isGitHubOperationTokenConnectionLostError } from '@/lib/github-token';
import { useGitHubPrDetails, type UseGitHubPrDetailsResult } from '@/hooks/use-github-pr-details';
import { useGitHubPrDiff, type UseGitHubPrDiffResult } from '@/hooks/use-github-pr-diff';
import { useGithubWorkspaceStatus } from '@/hooks/use-github-workspace';
import { useMachineGitHubPrFallbackMachineId } from '@/hooks/use-machine-github-pr-fallback';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { useGitLabMrDetails, type UseGitLabMrDetailsResult } from '@/hooks/use-gitlab-mr-details';
import { useGitLabMrDiff } from '@/hooks/use-gitlab-mr-diff';
import type { PrCommitSelection } from '@/lib/github-pr-diff';
import { PrTabView, type PrTabViewData, type PrTabViewState } from './pr-tab-view';
import { resolveConflictsActionAtomFamily } from './session-pr-agent-action';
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
  headerActionsSlot?: React.ReactNode;
  /** Apply Electron top-bar drag region and Windows caption padding to the header. */
  windowTopChrome?: boolean;
  /** Reserve left titlebar clearance for macOS traffic lights when occupying the window's top-left corner. */
  macOSTitlebarInset?: boolean;
  /** Invoked after the user switches to "Always open in browser" from the failure panel. */
  onAfterPreferExternalBrowser?: () => void;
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

const ALL_CHANGES_SELECTION: PrCommitSelection = { type: 'all' };

function useScopedChangeSelection(
  scopeKey: string
): [PrCommitSelection, (next: PrCommitSelection) => void] {
  const [scoped, setScoped] = useState<{ key: string; selection: PrCommitSelection }>(() => ({
    key: scopeKey,
    selection: ALL_CHANGES_SELECTION,
  }));
  const selection = scoped.key === scopeKey ? scoped.selection : ALL_CHANGES_SELECTION;
  const setSelection = useCallback(
    (next: PrCommitSelection) => {
      setScoped({ key: scopeKey, selection: next });
    },
    [scopeKey]
  );
  return [selection, setSelection];
}

type PrTabShellProps = PrTabContainerProps & {
  prDiff: UseGitHubPrDiffResult;
  changeSelection: PrCommitSelection;
  onChangeSelection: (next: PrCommitSelection) => void;
  onOpenGitHostSettings?: () => void;
} & (
    | {
        provider: 'github';
        details: UseGitHubPrDetailsResult;
        onGrantChecksPermission?: () => void;
      }
    | {
        provider: 'gitlab';
        details: UseGitLabMrDetailsResult;
        onToggleApproval?: () => void | Promise<void>;
        onReplyThread?: (input: {
          thread: GitHubReviewThread;
          body: string;
        }) => void | Promise<void>;
        onResolveThread?: (input: {
          thread: GitHubReviewThread;
          resolved: boolean;
        }) => void | Promise<void>;
      }
  );

function PrTabShell(props: PrTabShellProps) {
  const {
    provider,
    baseUrl,
    repoFullName,
    prNumber,
    leadingSlot,
    headerActionsSlot,
    windowTopChrome,
    macOSTitlebarInset,
    onAfterPreferExternalBrowser,
    className,
    sessionId,
    actionSessionId,
    details,
    prDiff,
    changeSelection,
    onChangeSelection,
  } = props;
  const { t } = useTranslation();
  const postHog = usePostHog();
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const { openSettings } = useOpenSettings();
  const [prLinkOpenDestination, setPrLinkOpenDestination] = useAtom(prLinkOpenDestinationAtom);
  const githubDetails = props.provider === 'github' ? props.details : null;
  const gitlabDetails = props.provider === 'gitlab' ? props.details : null;

  const {
    canWrite,
    state,
    data,
    error,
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
      await runPullRequestMergeAction({
        provider,
        prNumber,
        method,
        details: { data, mergePullRequest },
        postHog,
        analyticsBase,
        t,
      });
    },
    [analyticsBase, data, mergePullRequest, postHog, prNumber, provider, t]
  );

  const enableAutoMerge = githubDetails?.enableAutoMerge;
  const disableAutoMerge = githubDetails?.disableAutoMerge;
  const dequeuePullRequest = githubDetails?.dequeuePullRequest;

  const handleEnableAutoMerge = useCallback(
    async (method: GitHubMergeMethod) => {
      if (!enableAutoMerge) return;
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
    if (!disableAutoMerge) return;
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
    if (!dequeuePullRequest) return;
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
      await runPullRequestSetStateAction({ provider, nextState, setPullRequestState, t });
    },
    [provider, setPullRequestState, t]
  );

  const handleMarkReadyForReview = useCallback(async () => {
    await runPullRequestMarkReadyAction({
      provider,
      details: { markReadyForReview, refresh },
      t,
    });
  }, [markReadyForReview, provider, refresh, t]);

  const handleDeleteBranch = useCallback(async () => {
    await runPullRequestDeleteBranchAction({ deleteBranch, t });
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
      ...(data.mergeQueueCheckRuns ? { mergeQueueCheckRuns: data.mergeQueueCheckRuns } : {}),
      ...(data.environments && data.environments.length > 0
        ? { environments: data.environments }
        : {}),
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

  const externalPrUrl = useMemo(
    () =>
      formatPullRequestUrl(
        provider === 'gitlab'
          ? {
              provider: 'gitlab',
              baseUrl: baseUrl ?? DEFAULT_GITLAB_BASE_URL,
              repoFullName,
              number: prNumber,
            }
          : {
              provider: 'github',
              repoFullName,
              number: prNumber,
            }
      ),
    [baseUrl, prNumber, provider, repoFullName]
  );

  const handlePreferExternalBrowser = useCallback(() => {
    setPrLinkOpenDestination('browser');
    toast.success(
      t(
        'sessions.prTab.alwaysOpenInBrowserToast',
        'Pull request links will now open in your default browser. You can change this anytime in Settings → General.'
      )
    );
    void openExternalUrl(externalPrUrl);
    onAfterPreferExternalBrowser?.();
  }, [externalPrUrl, onAfterPreferExternalBrowser, setPrLinkOpenDestination, t]);

  const handleOpenLinkSettings = useCallback(() => {
    openSettings('preferences');
  }, [openSettings]);

  return (
    <PrTabView
      provider={provider}
      baseUrl={baseUrl}
      repoFullName={repoFullName}
      prNumber={prNumber}
      isAssociated={Boolean(sessionId)}
      onPreferExternalBrowser={
        prLinkOpenDestination !== 'browser' ? handlePreferExternalBrowser : undefined
      }
      onOpenGitHostSettings={props.onOpenGitHostSettings}
      onOpenLinkSettings={workspaceSlug ? handleOpenLinkSettings : undefined}
      state={viewState}
      data={viewData}
      error={error?.message ?? null}
      isRefreshing={isRevalidating}
      isPostingComment={isPostingComment}
      checksPermissionError={githubDetails?.checksPermissionError ?? false}
      leadingSlot={leadingSlot}
      headerActionsSlot={headerActionsSlot}
      windowTopChrome={windowTopChrome}
      macOSTitlebarInset={macOSTitlebarInset}
      mergeMethod={mergeMethod}
      isMerging={isMerging}
      isUpdatingMergeQueue={githubDetails?.isUpdatingMergeQueue ?? false}
      isUpdatingState={isUpdatingState}
      isMarkingReady={isMarkingReady}
      isDeletingBranch={isDeletingBranch}
      approvedByViewer={gitlabDetails?.approvedByViewer}
      approvalsCount={gitlabDetails?.approvalsCount}
      isUpdatingApproval={gitlabDetails?.isUpdatingApproval}
      branchExists={branchExists}
      onSelectMergeMethod={handleSelectMergeMethod}
      onMerge={canWrite && !pullRequest?.stack ? handleMerge : undefined}
      onEnableAutoMerge={
        githubDetails && canWrite && !pullRequest?.stack ? handleEnableAutoMerge : undefined
      }
      onDisableAutoMerge={githubDetails && canWrite ? handleDisableAutoMerge : undefined}
      onDequeuePullRequest={githubDetails && canWrite ? handleDequeuePullRequest : undefined}
      onSetState={canWrite ? handleSetState : undefined}
      onMarkReadyForReview={canWrite ? handleMarkReadyForReview : undefined}
      onDeleteBranch={canWrite ? handleDeleteBranch : undefined}
      onToggleApproval={props.provider === 'gitlab' ? props.onToggleApproval : undefined}
      onReplyThread={props.provider === 'gitlab' ? props.onReplyThread : undefined}
      onResolveThread={props.provider === 'gitlab' ? props.onResolveThread : undefined}
      onResolveConflicts={canResolveConflicts ? resolveConflictsAction?.run : undefined}
      // Pending only counts for an offerable action: while the session hydrates
      // or cannot offer it, the header shows the disabled merge instead.
      isResolvingConflicts={Boolean(
        resolveConflictsAction?.available && resolveConflictsAction.pending
      )}
      onRefresh={handleRefresh}
      onPostComment={canWrite ? handlePostComment : undefined}
      onGrantChecksPermission={
        props.provider === 'github' ? props.onGrantChecksPermission : undefined
      }
      className={className}
    />
  );
}

function GitHubPrTabContainer(props: PrTabContainerProps) {
  const { repoFullName, prNumber, headCommitSha, sessionId, machineId, visible = true } = props;
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const hasHostedGitHub = usePlatformCapability('githubIntegration');
  const githubStatus = useGithubWorkspaceStatus(currentWorkspaceId);
  const { openSettings } = useOpenSettings();
  const fallbackMachineId = useMachineGitHubPrFallbackMachineId({
    workspaceId: currentWorkspaceId ?? null,
    preferredMachineId: machineId ?? null,
  });
  const details = useGitHubPrDetails({
    sessionId: sessionId ?? undefined,
    workspaceId: currentWorkspaceId ?? null,
    repoFullName,
    prNumber,
    headCommitSha,
    fallbackMachineId,
    enabled: true,
    visible,
  });
  const pullRequest = details.data?.pullRequest ?? null;
  const [changeSelection, setChangeSelection] = useScopedChangeSelection(
    `${repoFullName}|${prNumber}|${pullRequest?.headSha ?? ''}`
  );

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
    machineFallbackMachineId: details.readSource === 'machine-gh' ? fallbackMachineId : null,
  });

  const handleGrantChecksPermission = useCallback(() => {
    if (workspaceSlug) void openExternalUrl(getPersonalGitHubAuthorizationUrl(workspaceSlug));
  }, [workspaceSlug]);

  const handleOpenGitHubSettings = useCallback(() => {
    openSettings('github');
  }, [openSettings]);

  const canOpenGitHubSettings = Boolean(
    workspaceSlug && hasHostedGitHub && githubStatus === 'allowed'
  );

  return (
    <PrTabShell
      {...props}
      provider="github"
      details={details}
      prDiff={prDiff}
      changeSelection={changeSelection}
      onChangeSelection={setChangeSelection}
      onGrantChecksPermission={handleGrantChecksPermission}
      onOpenGitHostSettings={canOpenGitHubSettings ? handleOpenGitHubSettings : undefined}
    />
  );
}

function GitLabMrTabContainer(props: PrTabContainerProps) {
  const { baseUrl, machineId, repoFullName, prNumber, sessionId, visible = true } = props;
  const { t } = useTranslation();
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const { openSettings } = useOpenSettings();
  const details = useGitLabMrDetails({
    sessionId: sessionId ?? undefined,
    machineId,
    baseUrl,
    repoPath: repoFullName,
    mrNumber: prNumber,
    enabled: Boolean(machineId),
    visible,
  });
  const missingMachineError = useMemo(
    () =>
      machineId
        ? null
        : new Error(
            t(
              'sessions.prTab.gitlabMachineUnavailable',
              'No online machine with GitLab integration is available to load this merge request.'
            )
          ),
    [machineId, t]
  );
  const resolvedDetails: UseGitLabMrDetailsResult = useMemo(
    () =>
      missingMachineError
        ? {
            ...details,
            canWrite: false,
            canApprove: false,
            state: 'error',
            data: null,
            error: missingMachineError,
          }
        : details,
    [details, missingMachineError]
  );
  const {
    approvedByViewer,
    approve,
    unapprove,
    replyToDiscussion,
    resolveDiscussion,
    canWrite,
    canApprove,
  } = resolvedDetails;
  const pullRequest = resolvedDetails.data?.pullRequest ?? null;
  const [changeSelection, setChangeSelection] = useScopedChangeSelection(
    `${baseUrl ?? ''}|${repoFullName}|${prNumber}|${pullRequest?.headSha ?? ''}`
  );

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
      if (approvedByViewer) {
        await unapprove();
      } else {
        await approve();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      toast.error(t('sessions.prTab.approvalError', 'Failed to update approval'), {
        description: message,
      });
    }
  }, [approve, approvedByViewer, t, unapprove]);

  const handleReplyThread = useCallback(
    async ({ thread, body }: { thread: GitHubReviewThread; body: string }) => {
      if (!thread.discussionId) return;
      try {
        await replyToDiscussion(thread.discussionId, body);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        toast.error(t('sessions.prTab.postCommentError', 'Failed to post comment'), {
          description: message,
        });
        throw err;
      }
    },
    [replyToDiscussion, t]
  );

  const handleResolveThread = useCallback(
    async ({ thread, resolved }: { thread: GitHubReviewThread; resolved: boolean }) => {
      if (!thread.discussionId) return;
      try {
        await resolveDiscussion(thread.discussionId, resolved);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        toast.error(t('sessions.prTab.resolveDiscussionError', 'Failed to update discussion'), {
          description: message,
        });
      }
    },
    [resolveDiscussion, t]
  );

  const handleOpenGitLabSettings = useCallback(() => {
    openSettings('github', { projectKey: 'gitlab:' });
  }, [openSettings]);

  return (
    <PrTabShell
      {...props}
      provider="gitlab"
      details={resolvedDetails}
      prDiff={prDiff}
      changeSelection={changeSelection}
      onChangeSelection={setChangeSelection}
      onOpenGitHostSettings={workspaceSlug ? handleOpenGitLabSettings : undefined}
      onToggleApproval={canWrite && canApprove ? handleToggleApproval : undefined}
      onReplyThread={canWrite ? handleReplyThread : undefined}
      onResolveThread={canWrite ? handleResolveThread : undefined}
    />
  );
}

export function PrTabContainer(props: PrTabContainerProps) {
  if (props.provider === 'gitlab') {
    return <GitLabMrTabContainer {...props} />;
  }
  return <GitHubPrTabContainer {...props} />;
}
