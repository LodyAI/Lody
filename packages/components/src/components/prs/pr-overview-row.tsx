import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import * as stylex from '@stylexjs/stylex';
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  Check,
  Clock,
  ExternalLink,
  GitBranch,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  MessageSquare,
  MessageSquarePlus,
  XCircle,
} from 'lucide-react';
import {
  formatPullRequestNumber,
  type PrDisplayStatus,
  type PrOverviewItem,
  type PrOverviewLinkedSession,
  type PrOverviewSessionState,
} from '@lody/shared';
import { Badge, type BadgeTone } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Popover } from '@lody/ui/popover';
import { Tooltip } from '@lody/ui/tooltip';
import { GitMergeQueueIcon, type GitHostIconComponent } from '@/lib/git-host-presentation';
import { formatCompactRelativeTime } from '@/lib/format-relative-time';
import { prOverviewStyles as styles } from './pr-overview.stylex';

const PR_STATUS_ICON: Record<PrDisplayStatus, GitHostIconComponent> = {
  open: GitPullRequest,
  merged: GitMerge,
  closed: GitPullRequestClosed,
  draft: GitPullRequestDraft,
  queued: GitMergeQueueIcon,
};

const PR_STATUS_TONE = {
  open: styles.prOpen,
  merged: styles.prMerged,
  closed: styles.prClosed,
  draft: styles.prDraft,
  queued: styles.prQueued,
} as const;

const SESSION_DOT_STYLE: Record<PrOverviewSessionState, stylex.StyleXStyles> = {
  working: styles.dotWorking,
  waiting: styles.dotWaiting,
  failed: styles.dotFailed,
  unread: styles.dotUnread,
  focus: styles.dotFocus,
  later: styles.dotLater,
  settled: styles.dotSettled,
  archived: styles.dotArchived,
};

function getPrStatusLabel(status: PrDisplayStatus, t: TFunction): string {
  switch (status) {
    case 'open':
      return t('prs.status.open', 'Open');
    case 'merged':
      return t('prs.status.merged', 'Merged');
    case 'closed':
      return t('prs.status.closed', 'Closed');
    case 'draft':
      return t('prs.status.draft', 'Draft');
    case 'queued':
      return t('prs.status.queued', 'Merge queue');
  }
}

function getSessionStateLabel(state: PrOverviewSessionState, t: TFunction): string {
  switch (state) {
    case 'working':
      return t('prs.sessionState.working', 'Working');
    case 'waiting':
      return t('prs.sessionState.waiting', 'Needs input');
    case 'failed':
      return t('prs.sessionState.failed', 'Failed');
    case 'unread':
      return t('prs.sessionState.unread', 'Unread');
    case 'focus':
      return t('prs.sessionState.focus', 'Active');
    case 'later':
      return t('prs.sessionState.later', 'Later');
    case 'settled':
      return t('prs.sessionState.settled', 'Settled');
    case 'archived':
      return t('prs.sessionState.archived', 'Archived');
  }
}

function getCiBadge(
  ci: PrOverviewItem['ci'],
  t: TFunction
): { tone: BadgeTone; label: string; icon: typeof Check } | null {
  switch (ci) {
    case 's':
      return { tone: 'success', label: t('prs.ci.passed', 'Checks passed'), icon: Check };
    case 'f':
    case 'e':
      return { tone: 'danger', label: t('prs.ci.failed', 'Checks failed'), icon: XCircle };
    case 'p':
    case 'x':
      return { tone: 'running', label: t('prs.ci.pending', 'Checks running'), icon: Clock };
    default:
      return null;
  }
}

function getMergeBadge(
  item: PrOverviewItem,
  t: TFunction
): { tone: BadgeTone; label: string; icon?: typeof AlertTriangle } | null {
  if (item.displayStatus === 'merged' || item.displayStatus === 'closed') return null;
  if (item.displayStatus === 'queued') {
    return { tone: 'warning', label: t('prs.merge.queued', 'In merge queue') };
  }
  switch (item.merge) {
    case 'd':
      return {
        tone: 'danger',
        label: t('prs.merge.conflicts', 'Conflicts'),
        icon: AlertTriangle,
      };
    case 'b':
      return {
        tone: 'warning',
        label: t('prs.merge.blocked', 'Blocked'),
        icon: AlertCircle,
      };
    case 'h':
      return { tone: 'neutral', label: t('prs.merge.behind', 'Behind') };
    case 'c':
      if (item.readiness === 'y' && item.displayStatus === 'open') {
        return { tone: 'success', label: t('prs.merge.ready', 'Ready to merge') };
      }
      return null;
    default:
      return null;
  }
}

function getReviewBadge(
  decision: PrOverviewItem['reviewDecision'],
  t: TFunction
): { tone: BadgeTone; label: string } | null {
  switch (decision) {
    case 'APPROVED':
      return { tone: 'success', label: t('prs.review.approved', 'Approved') };
    case 'CHANGES_REQUESTED':
      return { tone: 'danger', label: t('prs.review.changesRequested', 'Changes requested') };
    case 'REVIEW_REQUIRED':
      return { tone: 'neutral', label: t('prs.review.required', 'Review needed') };
    default:
      return null;
  }
}

export type PrOverviewRowProps = {
  item: PrOverviewItem;
  ruled: boolean;
  showRepoName: boolean;
  now: Date;
  nonArchivableSessionIds?: ReadonlySet<string>;
  onOpenPr: (item: PrOverviewItem) => void;
  onOpenPrExternal: (item: PrOverviewItem) => void;
  onOpenSession: (session: PrOverviewLinkedSession, item: PrOverviewItem) => void;
  onStartConversation: (item: PrOverviewItem) => void;
  onArchiveActiveSessions?: (sessionIds: string[], item: PrOverviewItem) => void;
};

export function PrOverviewRow({
  item,
  ruled,
  showRepoName,
  now,
  nonArchivableSessionIds,
  onOpenPr,
  onOpenPrExternal,
  onOpenSession,
  onStartConversation,
  onArchiveActiveSessions,
}: PrOverviewRowProps) {
  const { t } = useTranslation();
  const StatusIcon = PR_STATUS_ICON[item.displayStatus];
  const statusLabel = getPrStatusLabel(item.displayStatus, t);
  const prNumberLabel = formatPullRequestNumber(item.provider, item.number);
  const ciBadge = getCiBadge(item.ci, t);
  const mergeBadge = getMergeBadge(item, t);
  const reviewBadge = getReviewBadge(item.reviewDecision, t);
  const primarySession = item.primarySession;
  const extraSessionCount = Math.max(0, item.linkedSessions.length - 1);

  const activeLinkedSessionIds = useMemo(
    () =>
      item.linkedSessions
        .filter(
          (session) => !session.isArchived && !nonArchivableSessionIds?.has(session.sessionId)
        )
        .map((s) => s.sessionId),
    [item.linkedSessions, nonArchivableSessionIds]
  );

  const relativeTime = formatCompactRelativeTime(item.updatedAtMs, now);
  const hasDiffStats = typeof item.additions === 'number' || typeof item.deletions === 'number';

  return (
    <div {...stylex.props(styles.row, ruled && styles.rowRuled)} data-testid={`pr-row-${item.number}`}>
      <Tooltip.Root>
        <Tooltip.Trigger
          render={
            <span
              {...stylex.props(styles.rowStatusSlot, PR_STATUS_TONE[item.displayStatus])}
              aria-label={statusLabel}
            >
              <StatusIcon {...stylex.props(styles.glyph16)} />
            </span>
          }
        />
        <Tooltip.Content>{statusLabel}</Tooltip.Content>
      </Tooltip.Root>

      <div {...stylex.props(styles.rowMain)}>
        <div {...stylex.props(styles.rowTopLine)}>
          <button
            type="button"
            {...stylex.props(styles.prTitleButton)}
            onClick={() => onOpenPr(item)}
            title={
              item.remoteTitle === null
                ? t(
                    'prs.row.sessionDerivedTitleHint',
                    'Title derived from linked conversation (GitHub details unavailable)'
                  )
                : item.title
            }
          >
            <span {...stylex.props(styles.prTitleText)}>{item.title}</span>
            <span {...stylex.props(styles.prNumber)}>{prNumberLabel}</span>
          </button>

          <div {...stylex.props(styles.badgesInline)}>
            {item.settledButUnmerged ? (
              <Badge
                tone="warning"
                icon={<AlertCircle {...stylex.props(styles.glyph12)} />}
                data-testid={`pr-settled-unmerged-${item.number}`}
              >
                {item.allLinkedArchived
                  ? t('prs.badge.archivedUnmerged', 'Archived · unmerged')
                  : t('prs.badge.settledUnmerged', 'Settled · unmerged')}
              </Badge>
            ) : null}
            {reviewBadge ? <Badge tone={reviewBadge.tone}>{reviewBadge.label}</Badge> : null}
            {ciBadge ? (
              <Badge
                tone={ciBadge.tone}
                icon={<ciBadge.icon {...stylex.props(styles.glyph12)} />}
              >
                {ciBadge.label}
              </Badge>
            ) : null}
            {mergeBadge ? (
              <Badge
                tone={mergeBadge.tone}
                icon={
                  mergeBadge.icon ? <mergeBadge.icon {...stylex.props(styles.glyph12)} /> : undefined
                }
              >
                {mergeBadge.label}
              </Badge>
            ) : null}
            {hasDiffStats ? (
              <span {...stylex.props(styles.diffStats)}>
                <span {...stylex.props(styles.added)}>+{item.additions ?? 0}</span>
                <span {...stylex.props(styles.removed)}>-{item.deletions ?? 0}</span>
              </span>
            ) : null}
          </div>
        </div>

        <div {...stylex.props(styles.rowBottomLine)}>
          <div {...stylex.props(styles.metaGroup)}>
            {showRepoName ? (
              <span {...stylex.props(styles.metaItem, styles.repoInlineTag)}>
                {item.repoFullName}
              </span>
            ) : null}
            {item.headRefName ? (
              <span {...stylex.props(styles.metaItem)} title={item.headRefName}>
                <GitBranch {...stylex.props(styles.glyph12)} />
                <span {...stylex.props(styles.branchText)}>{item.headRefName}</span>
              </span>
            ) : null}
            {item.authorLogin ? (
              <span {...stylex.props(styles.metaItem)}>@{item.authorLogin}</span>
            ) : null}
            <span {...stylex.props(styles.metaItem)}>{relativeTime}</span>
            {typeof item.commentCount === 'number' && item.commentCount > 0 ? (
              <span {...stylex.props(styles.metaItem)}>
                <MessageSquare {...stylex.props(styles.glyph12)} />
                {item.commentCount}
              </span>
            ) : null}
          </div>

          <div {...stylex.props(styles.sessionsCluster)}>
            {primarySession ? (
              <>
                <button
                  type="button"
                  {...stylex.props(styles.sessionPill)}
                  onClick={() => onOpenSession(primarySession, item)}
                  title={`${primarySession.title} · ${getSessionStateLabel(primarySession.state, t)}`}
                >
                  <MessageSquare {...stylex.props(styles.sessionPillGlyph)} aria-hidden="true" />
                  <span
                    {...stylex.props(styles.sessionStateDot, SESSION_DOT_STYLE[primarySession.state])}
                    aria-hidden="true"
                  />
                  <span {...stylex.props(styles.sessionPillTitle)}>
                    {item.remoteTitle === null && primarySession.title === item.title
                      ? t('prs.row.openLinkedSession', 'Open conversation')
                      : primarySession.title}
                  </span>
                  <span {...stylex.props(styles.sessionPillState)}>
                    {getSessionStateLabel(primarySession.state, t)}
                  </span>
                </button>

                {extraSessionCount > 0 ? (
                  <Popover.Root>
                    <Popover.Trigger
                      render={
                        <button
                          type="button"
                          {...stylex.props(styles.moreSessionsButton)}
                          aria-label={t('prs.row.moreSessions', '+{{count}} linked conversations', {
                            count: extraSessionCount,
                          })}
                        >
                          +{extraSessionCount}
                        </button>
                      }
                    />
                    <Popover.Content align="start" minWidth={260} maxWidth={360} padding="none">
                      <div {...stylex.props(styles.popoverList)}>
                        <div {...stylex.props(styles.popoverHeader)}>
                          {t('prs.row.linkedSessionsTitle', 'Linked conversations ({{count}})', {
                            count: item.linkedSessions.length,
                          })}
                        </div>
                        {item.linkedSessions.map((session) => (
                          <button
                            key={session.sessionId}
                            type="button"
                            {...stylex.props(styles.popoverSessionRow)}
                            onClick={() => onOpenSession(session, item)}
                          >
                            <span {...stylex.props(styles.popoverSessionLeft)}>
                              <span
                                {...stylex.props(
                                  styles.sessionStateDot,
                                  SESSION_DOT_STYLE[session.state]
                                )}
                                aria-hidden="true"
                              />
                              <span {...stylex.props(styles.sessionPillTitle)}>
                                {session.title}
                              </span>
                            </span>
                            <span {...stylex.props(styles.popoverSessionMeta)}>
                              <span>{getSessionStateLabel(session.state, t)}</span>
                              <span>{formatCompactRelativeTime(session.lastActivityAtMs, now)}</span>
                            </span>
                          </button>
                        ))}
                      </div>
                    </Popover.Content>
                  </Popover.Root>
                ) : null}
              </>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="small"
                onClick={() => onStartConversation(item)}
              >
                <MessageSquarePlus {...stylex.props(styles.glyph14)} />
                {t('prs.row.startConversation', 'Start conversation')}
              </Button>
            )}
          </div>

          <div {...stylex.props(styles.rowActions)}>
            {item.mergedWithActiveSessions &&
            onArchiveActiveSessions &&
            activeLinkedSessionIds.length > 0 ? (
              <Button
                type="button"
                variant="secondary"
                size="small"
                onClick={() => onArchiveActiveSessions(activeLinkedSessionIds, item)}
              >
                <Archive {...stylex.props(styles.glyph14)} />
                {t('prs.row.archiveChats', 'Archive chats')}
              </Button>
            ) : null}

            <Tooltip.Root>
              <Tooltip.Trigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="small"
                    icon
                    aria-label={t('prs.row.openExternal', 'Open on Git host')}
                    onClick={() => onOpenPrExternal(item)}
                  >
                    <ExternalLink {...stylex.props(styles.glyph14)} />
                  </Button>
                }
              />
              <Tooltip.Content>{t('prs.row.openExternal', 'Open on Git host')}</Tooltip.Content>
            </Tooltip.Root>
          </div>
        </div>
      </div>
    </div>
  );
}
