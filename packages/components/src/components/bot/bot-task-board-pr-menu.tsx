import { useCallback, useMemo, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, text } from '@lody/ui/tokens/scales.stylex';
import { Spinner } from '@lody/ui/spinner';
import {
  getSessionPullRequestLegacyFields,
  type GitHubMergeMethod,
  type PrDisplayStatus,
  type SessionPullRequestView,
} from '@lody/shared';
import { usePlatformCapability } from '@lody/platform/react';
import { useAtomValue } from 'jotai';
import {
  ChevronDown,
  Copy,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  GitPullRequestArrow,
  GitPullRequestClosed,
  RotateCw,
  Trash2,
  Wrench,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { currentWorkspaceIdAtom } from '@/atoms';
import { parseGitHubReferenceUrl } from '@/components/ai-gui/github-reference-link';
import { PR_MERGE_METHODS } from '@/components/sessions/pr-merge-button';
import {
  setPreferredPrMergeMethod,
  usePreferredPrMergeMethod,
} from '@/components/sessions/pr-merge-method';
import { resolveGitHostPresentationFromUrl } from '@/lib/git-host-presentation';
import { resolveConflictsActionAtomFamily } from '@/components/sessions/session-pr-agent-action';
import { SessionPrIcon } from '@/components/sidebar-row-shared';
import { useGitHubPrDetails } from '@/hooks/use-github-pr-details';
import { writeTextToClipboard } from '@/lib/clipboard';
import {
  runPullRequestDeleteBranchAction,
  runPullRequestMarkReadyAction,
  runPullRequestMergeAction,
  runPullRequestSetStateAction,
} from '@/lib/github-pr-actions';
import { derivePrDisplayStatusFromDetails, resolveMergeKind } from '@/lib/github-pr-details-state';
import { openExternalUrl } from '@/lib/native-browser';
import { usePostHog } from '@/lib/posthog-context';
import { Menu } from '@/ui/menu';
import { themeColors } from '../../style/theme-colors.stylex';

const styles = stylex.create({
  prButton: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    flexShrink: 0,
    height: 22,
    paddingInlineStart: 6,
    paddingInlineEnd: 5,
    borderWidth: 0,
    borderRadius: radius.full,
    backgroundColor: {
      default: colors.wellBackground,
      ':hover': colors.hoverFill,
      ':is([aria-expanded="true"])': colors.hoverFill,
    },
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
  },
  prNumber: { fontWeight: 500 },
  prStatus: { fontWeight: 500 },
  prOpen: { color: themeColors.githubOpen },
  prQueued: { color: themeColors.githubQueued },
  prMerged: { color: themeColors.githubMerged },
  prClosed: { color: themeColors.githubClosed },
  prDraft: { color: themeColors.githubDraft },
  prFailing: { color: colors.destructive },
  prPending: { color: colors.warning },
  chevron: { flexShrink: 0, color: colors.tertiaryLabel },
  spinner: { width: '14px', height: '14px', flexShrink: 0 },
});

export function BotTaskBoardPrMenu({
  sessionId,
  pr,
  showRepoPrefix = false,
  onOpenPr,
  onMenuOpenChange,
}: {
  sessionId: string;
  pr: SessionPullRequestView;
  showRepoPrefix?: boolean;
  onOpenPr?: (sessionId: string, pr: SessionPullRequestView) => void;
  onMenuOpenChange?: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const postHog = usePostHog();
  const hasHostedGitHub = usePlatformCapability('githubIntegration');
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  const preferredMergeMethod = usePreferredPrMergeMethod();
  const resolveConflictsAction = useAtomValue(resolveConflictsActionAtomFamily(sessionId));

  const parsedUrl = useMemo(() => parseGitHubReferenceUrl(pr.url), [pr.url]);
  const repoFullName =
    pr.repoFullName?.trim() || (parsedUrl ? `${parsedUrl.owner}/${parsedUrl.repo}` : '');
  const prNumber = pr.number ?? (parsedUrl?.kind === 'pull' ? parsedUrl.number : null);

  const [open, setOpen] = useState(false);
  const [activated, setActivated] = useState(false);

  const details = useGitHubPrDetails({
    sessionId,
    workspaceId: currentWorkspaceId ?? null,
    repoFullName: repoFullName || null,
    prNumber,
    headCommitSha: getSessionPullRequestLegacyFields(pr.pr).headCommitSha,
    enabled: hasHostedGitHub && Boolean(repoFullName && prNumber !== null) && (open || activated),
    visible: open,
  });

  const livePr = details.data?.pullRequest ?? null;
  const busy =
    details.isMerging ||
    details.isUpdatingState ||
    details.isMarkingReady ||
    details.isDeletingBranch;

  const effectiveStatus: PrDisplayStatus = livePr
    ? derivePrDisplayStatusFromDetails(livePr)
    : pr.displayStatus;
  const ciState = pr.ci ?? pr.state?.s ?? null;
  const mergeState = pr.merge ?? pr.state?.m ?? null;

  const mergeKind = livePr ? resolveMergeKind(livePr) : null;
  const isMergeable = livePr
    ? mergeKind === 'ready'
    : pr.readiness === 'y' && pr.status !== 'merged' && pr.status !== 'closed';

  const statusMeta = resolveGitHostPresentationFromUrl(pr.url).getStatusVisual(effectiveStatus);
  const isLiveOpen =
    effectiveStatus === 'open' || effectiveStatus === 'draft' || effectiveStatus === 'queued';
  const isQueued = effectiveStatus === 'queued' || mergeKind === 'queued';
  const hasConflict = isLiveOpen && (mergeKind === 'conflict' || mergeState === 'd');
  const ciFailing = isLiveOpen && (ciState === 'f' || ciState === 'e');
  const ciPending = isLiveOpen && ciState === 'p';
  const baseStatusText = hasConflict
    ? t('bot.board.prConflictShort', 'Conflict')
    : ciFailing
      ? t('bot.board.ciFailShort', 'CI failed')
      : isMergeable
        ? t('sessions.pr.mergeable', 'Mergeable')
        : ciPending
          ? t('bot.board.ciPendingShort', 'CI running')
          : t(statusMeta.labelKey, statusMeta.labelFallback);
  const statusText =
    !hasConflict && !ciFailing && isQueued
      ? t(statusMeta.labelKey, statusMeta.labelFallback)
      : baseStatusText;
  const baseStatusTone =
    hasConflict || ciFailing
      ? styles.prFailing
      : isMergeable
        ? styles.prOpen
        : ciPending
          ? styles.prPending
          : effectiveStatus === 'merged'
            ? styles.prMerged
            : effectiveStatus === 'closed'
              ? styles.prClosed
              : effectiveStatus === 'draft'
                ? styles.prDraft
                : styles.prOpen;
  const statusTone = !hasConflict && !ciFailing && isQueued ? styles.prQueued : baseStatusTone;
  const repoShortName = repoFullName.split('/')[1]?.trim() || repoFullName;
  const baseNumberLabel = prNumber !== null ? `#${prNumber}` : 'PR';
  const numberLabel =
    showRepoPrefix && repoShortName ? `${repoShortName} ${baseNumberLabel}` : baseNumberLabel;

  const orderedMergeMethods = useMemo(
    () => [
      ...PR_MERGE_METHODS.filter((entry) => entry.value === preferredMergeMethod),
      ...PR_MERGE_METHODS.filter((entry) => entry.value !== preferredMergeMethod),
    ],
    [preferredMergeMethod]
  );

  const analyticsBase = useMemo(
    () => ({
      workspaceId: currentWorkspaceId ?? null,
      sessionId,
      repoFullName,
      prNumber: prNumber ?? 0,
    }),
    [currentWorkspaceId, prNumber, repoFullName, sessionId]
  );

  const handleMerge = useCallback(
    async (method: GitHubMergeMethod) => {
      setPreferredPrMergeMethod(method);
      await runPullRequestMergeAction({
        provider: 'github',
        prNumber,
        method,
        details,
        postHog,
        analyticsBase,
        t,
      });
    },
    [analyticsBase, details, postHog, prNumber, t]
  );

  const handleSetState = useCallback(
    async (nextState: 'open' | 'closed') => {
      await runPullRequestSetStateAction({
        provider: 'github',
        nextState,
        setPullRequestState: details.setPullRequestState,
        t,
      });
    },
    [details.setPullRequestState, t]
  );

  const handleMarkReadyForReview = useCallback(async () => {
    await runPullRequestMarkReadyAction({ provider: 'github', details, t });
  }, [details, t]);

  const handleDeleteBranch = useCallback(async () => {
    await runPullRequestDeleteBranchAction({ deleteBranch: details.deleteBranch, t });
  }, [details.deleteBranch, t]);

  const canResolveConflicts = Boolean(
    resolveConflictsAction?.available && !resolveConflictsAction.pending
  );
  const canClose = Boolean(
    details.canWrite && livePr && !livePr.merged && livePr.state !== 'closed'
  );
  const canReopen = Boolean(details.canWrite && livePr && mergeKind === 'closed');
  const canDeleteBranch = Boolean(
    details.canWrite &&
    livePr &&
    mergeKind === 'merged' &&
    details.branchExists === true &&
    livePr.headRef !== livePr.baseRef
  );
  const canMerge = Boolean(details.canWrite && livePr && mergeKind === 'ready' && !livePr.stack);
  const canMarkReady = Boolean(details.canWrite && livePr && mergeKind === 'draft');
  const baseBlockedNotice =
    livePr && details.canWrite
      ? mergeKind === 'conflict'
        ? t('sessions.prTab.verdictConflict', 'Conflicts with the base branch')
        : mergeKind === 'blocked'
          ? t('sessions.prTab.verdictBlocked', 'Merging is blocked')
          : mergeKind === 'checking'
            ? t('sessions.prTab.mergeChecking', 'Checking if the branch can be merged…')
            : null
      : null;
  const blockedNotice =
    livePr && details.canWrite
      ? (baseBlockedNotice ??
        (mergeKind === 'queued'
          ? livePr.mergeQueue?.entry?.position != null
            ? t('sessions.prTab.verdictQueuedPosition', 'Queued to merge (#{{position}})', {
                position: livePr.mergeQueue.entry.position,
              })
            : t('sessions.prTab.verdictQueued', 'Queued to merge')
          : mergeKind === 'auto-merge'
            ? livePr.mergeQueue?.enabled
              ? t('sessions.prTab.verdictAutoMerge', 'Will merge when ready')
              : t('sessions.prTab.verdictAutoMergeStandard', 'Auto-merge enabled')
            : null))
      : null;

  const isLoadingInitial =
    hasHostedGitHub &&
    Boolean(repoFullName && prNumber !== null) &&
    (details.state === 'idle' || details.state === 'loading') &&
    !livePr;
  const isErrorInitial =
    hasHostedGitHub &&
    Boolean(repoFullName && prNumber !== null) &&
    details.state === 'error' &&
    !livePr;

  const hasPrimarySection =
    isLoadingInitial ||
    isErrorInitial ||
    canMerge ||
    canMarkReady ||
    blockedNotice !== null ||
    canReopen ||
    canDeleteBranch ||
    canClose;

  return (
    <Menu.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen) setActivated(true);
        setOpen(nextOpen);
        onMenuOpenChange?.(nextOpen);
      }}
    >
      <Menu.Trigger
        render={
          <button
            type="button"
            title={`${numberLabel} · ${statusText}`}
            data-bot-task-board-pr={prNumber ?? 'pr'}
            {...stylex.props(styles.prButton)}
          />
        }
      >
        {busy ? (
          <Spinner {...stylex.props(styles.spinner)} />
        ) : (
          <SessionPrIcon prStatus={effectiveStatus} prCiState={ciState} />
        )}
        <span {...stylex.props(styles.prNumber)}>{numberLabel}</span>
        <span {...stylex.props(styles.prStatus, statusTone)}>{statusText}</span>
        <ChevronDown size={12} aria-hidden="true" {...stylex.props(styles.chevron)} />
      </Menu.Trigger>
      <Menu.Content align="end">
        {isLoadingInitial ? (
          <Menu.Item disabled icon={<Spinner {...stylex.props(styles.spinner)} />}>
            {t('sessions.prTab.checking', 'Checking…')}
          </Menu.Item>
        ) : null}

        {isErrorInitial ? (
          <Menu.Item icon={RotateCw} closeOnClick={false} onClick={() => void details.refresh()}>
            {t('sessions.prTab.retry', 'Retry')}
          </Menu.Item>
        ) : null}

        {canMerge
          ? orderedMergeMethods.map((entry) => (
              <Menu.Item
                key={entry.value}
                icon={GitMerge}
                disabled={busy}
                onClick={() => void handleMerge(entry.value)}
              >
                {t(entry.labelKey, entry.labelFallback)}
              </Menu.Item>
            ))
          : null}

        {canMarkReady ? (
          <Menu.Item
            icon={GitPullRequest}
            disabled={busy}
            onClick={() => void handleMarkReadyForReview()}
          >
            {t('sessions.prTab.readyForReview', 'Ready for review')}
          </Menu.Item>
        ) : null}

        {blockedNotice ? <Menu.GroupLabel>{blockedNotice}</Menu.GroupLabel> : null}

        {mergeKind === 'conflict' && canResolveConflicts ? (
          <Menu.Item icon={Wrench} disabled={busy} onClick={() => resolveConflictsAction?.run()}>
            {t('sessions.prTab.resolveConflicts', 'Resolve conflicts')}
          </Menu.Item>
        ) : null}

        {canReopen ? (
          <Menu.Item
            icon={GitPullRequestArrow}
            disabled={busy}
            onClick={() => void handleSetState('open')}
          >
            {t('sessions.prTab.reopenAction', 'Reopen pull request')}
          </Menu.Item>
        ) : null}

        {canDeleteBranch ? (
          <Menu.Item icon={Trash2} disabled={busy} onClick={() => void handleDeleteBranch()}>
            {t('sessions.prTab.deleteBranch', 'Delete branch')}
          </Menu.Item>
        ) : null}

        {canClose ? (
          <>
            {canMerge || canMarkReady || blockedNotice !== null ? <Menu.Separator /> : null}
            <Menu.Item
              tone="destructive"
              icon={GitPullRequestClosed}
              disabled={busy}
              onClick={() => void handleSetState('closed')}
            >
              {t('sessions.prTab.closeAction', 'Close pull request')}
            </Menu.Item>
          </>
        ) : null}

        {hasPrimarySection ? <Menu.Separator /> : null}

        {onOpenPr ? (
          <Menu.Item icon={GitPullRequest} onClick={() => onOpenPr(sessionId, pr)}>
            {prNumber !== null
              ? t('sessions.projectMembers.openPr', {
                  number: prNumber,
                  defaultValue: 'Open pull request #{{number}}',
                })
              : t('sessions.contextMenu.openPr', 'Open Pull Request')}
          </Menu.Item>
        ) : null}

        {livePr?.headRef ? (
          <Menu.Item icon={Copy} onClick={() => void writeTextToClipboard(livePr.headRef)}>
            {t('sessions.prTab.copyBranch', 'Copy branch name')}
          </Menu.Item>
        ) : null}

        <Menu.Item icon={ExternalLink} onClick={() => void openExternalUrl(pr.url)}>
          {t('sessions.prTab.openOnGitHub', 'Open on GitHub')}
        </Menu.Item>
      </Menu.Content>
    </Menu.Root>
  );
}
