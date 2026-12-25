import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import * as stylex from '@stylexjs/stylex';
import { Archive, GitBranch, MessageSquare } from 'lucide-react';
import {
  formatPullRequestNumber,
  type PrDisplayStatus,
  type PrOverviewItem,
  type PrOverviewLinkedSession,
  type PrOverviewSessionState,
} from '@lody/shared';
import { Popover } from '@lody/ui/popover';
import { CachedAvatarImg } from '@/components/cached-avatar-img';
import { RemoteRepoIcon, SessionPrIcon } from '@/components/sidebar-row-shared';
import { formatCompactRelativeTime } from '@/lib/format-relative-time';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { prOverviewStyles as styles } from './pr-overview.stylex';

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

export function getPrSessionStateLabel(state: PrOverviewSessionState, t: TFunction): string {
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

/**
 * At most one quiet inline signal per row — status & CI checks already live on
 * `SessionPrIcon`, so the row never piles up a wall of colored badges.
 */
function getPrimarySignalTag(
  item: PrOverviewItem,
  t: TFunction
): {
  label: string;
  tone: 'warning' | 'danger' | 'success';
  testId?: string;
} | null {
  if (item.displayStatus === 'merged' || item.displayStatus === 'closed') return null;
  if (item.merge === 'd') {
    return { label: t('prs.merge.conflicts', 'Conflicts'), tone: 'danger' };
  }
  if (item.reviewDecision === 'CHANGES_REQUESTED') {
    return { label: t('prs.review.changesRequested', 'Changes requested'), tone: 'danger' };
  }
  if (item.settledButUnmerged) {
    return {
      label: item.allLinkedArchived
        ? t('prs.badge.archivedUnmerged', 'Archived · unmerged')
        : t('prs.badge.settledUnmerged', 'Settled · unmerged'),
      tone: 'warning',
      testId: `pr-settled-unmerged-${item.number}`,
    };
  }
  if (item.reviewDecision === 'APPROVED') {
    return { label: t('prs.review.approved', 'Approved'), tone: 'success' };
  }
  return null;
}

function formatPrRowDate(updatedAtMs: number, locale: string, now: Date): string {
  if (!Number.isFinite(updatedAtMs) || updatedAtMs <= 0) return '';
  const date = new Date(updatedAtMs);
  return new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric',
  }).format(date);
}

export type PrOverviewRowProps = {
  item: PrOverviewItem;
  selected: boolean;
  showRepoName: boolean;
  now: Date;
  nonArchivableSessionIds?: ReadonlySet<string>;
  onSelectPr: (item: PrOverviewItem) => void;
  onOpenSession: (session: PrOverviewLinkedSession, item: PrOverviewItem) => void;
  onArchiveActiveSessions?: (sessionIds: string[], item: PrOverviewItem) => void;
};

export function PrOverviewRow({
  item,
  selected,
  showRepoName,
  now,
  nonArchivableSessionIds,
  onSelectPr,
  onOpenSession,
  onArchiveActiveSessions,
}: PrOverviewRowProps) {
  const { t, i18n } = useTranslation();
  const locale = toIntlLocaleOrEn(i18n.resolvedLanguage ?? i18n.language);
  const statusLabel = getPrStatusLabel(item.displayStatus, t);
  const prNumberLabel = formatPullRequestNumber(item.provider, item.number);
  const signalTag = getPrimarySignalTag(item, t);
  const primarySession = item.primarySession;
  const sessionCount = item.linkedSessions.length;

  const activeLinkedSessionIds = useMemo(
    () =>
      item.linkedSessions
        .filter(
          (session) => !session.isArchived && !nonArchivableSessionIds?.has(session.sessionId)
        )
        .map((s) => s.sessionId),
    [item.linkedSessions, nonArchivableSessionIds]
  );

  const dateLabel = useMemo(
    () => formatPrRowDate(item.updatedAtMs, locale, now),
    [item.updatedAtMs, locale, now]
  );
  const hasDiffStats = typeof item.additions === 'number' || typeof item.deletions === 'number';
  const showArchiveAction = Boolean(
    item.mergedWithActiveSessions && onArchiveActiveSessions && activeLinkedSessionIds.length > 0
  );

  return (
    <div
      {...stylex.props(styles.rowShell, selected && styles.rowShellSelected)}
      data-testid={`pr-row-${item.number}`}
      data-selected={selected ? 'true' : undefined}
    >
      <span {...stylex.props(styles.rowStatusSlot)} aria-label={statusLabel}>
        <SessionPrIcon
          prStatus={item.displayStatus}
          prCiState={item.ci}
          provider={item.provider}
          prUrl={item.url}
        />
      </span>

      <div {...stylex.props(styles.rowBody)}>
        <div {...stylex.props(styles.rowTopLine)}>
          <button
            type="button"
            aria-current={selected ? 'true' : undefined}
            {...stylex.props(styles.rowTitleButton)}
            onClick={() => onSelectPr(item)}
            title={
              item.remoteTitle === null
                ? t(
                    'prs.row.sessionDerivedTitleHint',
                    'Title derived from linked conversation (GitHub details unavailable)'
                  )
                : item.title
            }
          >
            {item.title}
          </button>

          {signalTag ? (
            <span
              data-testid={signalTag.testId}
              {...stylex.props(
                styles.signalTag,
                signalTag.tone === 'warning'
                  ? styles.signalTagWarning
                  : signalTag.tone === 'danger'
                    ? styles.signalTagDanger
                    : styles.signalTagSuccess
              )}
            >
              {signalTag.label}
            </span>
          ) : null}

          {dateLabel ? <span {...stylex.props(styles.rowDate)}>{dateLabel}</span> : null}
        </div>

        <div {...stylex.props(styles.rowBottomLine)}>
          <span
            {...stylex.props(styles.rowRepoSegment)}
            title={showRepoName ? `${item.repoFullName} ${prNumberLabel}` : prNumberLabel}
          >
            {showRepoName ? (
              <>
                <RemoteRepoIcon
                  repoFullName={item.repoFullName}
                  provider={item.provider}
                  className={stylex.props(styles.rowRepoAvatar).className}
                />
                <span {...stylex.props(styles.rowRepoPath)}>{item.repoFullName}</span>
                <span {...stylex.props(styles.rowPrNumber)}>{prNumberLabel}</span>
              </>
            ) : (
              <span {...stylex.props(styles.rowPrNumber)}>{prNumberLabel}</span>
            )}
          </span>

          {item.headRefName ? (
            <>
              <span aria-hidden="true" {...stylex.props(styles.rowDotSep)}>
                ·
              </span>
              <span {...stylex.props(styles.rowBranchSegment)} title={item.headRefName}>
                <GitBranch {...stylex.props(styles.glyph12)} aria-hidden="true" />
                <span {...stylex.props(styles.rowBranchText)}>{item.headRefName}</span>
              </span>
            </>
          ) : null}

          {item.authorLogin || hasDiffStats || primarySession || showArchiveAction ? (
            <span {...stylex.props(styles.rowBottomRight)}>
              {item.authorLogin || hasDiffStats ? (
                <span {...stylex.props(styles.rowMetaEnd)}>
                  {item.authorLogin ? (
                    <span {...stylex.props(styles.authorCluster)}>
                      {item.authorAvatarUrl ? (
                        <CachedAvatarImg
                          src={item.authorAvatarUrl}
                          alt=""
                          aria-hidden="true"
                          className={stylex.props(styles.authorAvatar).className}
                        />
                      ) : null}
                      <span {...stylex.props(styles.authorName)}>{item.authorLogin}</span>
                    </span>
                  ) : null}
                  {hasDiffStats ? (
                    <span {...stylex.props(styles.diffStats)}>
                      <span {...stylex.props(styles.added)}>+{item.additions ?? 0}</span>
                      <span {...stylex.props(styles.removed)}>-{item.deletions ?? 0}</span>
                    </span>
                  ) : null}
                </span>
              ) : null}

              {primarySession || showArchiveAction ? (
                <span {...stylex.props(styles.rowInteractiveAction)}>
                  {showArchiveAction && onArchiveActiveSessions ? (
                    <button
                      type="button"
                      {...stylex.props(styles.archiveInlineButton)}
                      onClick={() => onArchiveActiveSessions(activeLinkedSessionIds, item)}
                    >
                      <Archive {...stylex.props(styles.glyph12)} aria-hidden="true" />
                      <span>{t('prs.row.archiveChats', 'Archive chats')}</span>
                    </button>
                  ) : null}

                  {primarySession && sessionCount === 1 ? (
                    <button
                      type="button"
                      {...stylex.props(styles.sessionChip)}
                      data-testid={`pr-session-chip-${item.number}`}
                      onClick={() => onOpenSession(primarySession, item)}
                      aria-label={`${primarySession.title} · ${getPrSessionStateLabel(primarySession.state, t)}`}
                      title={`${primarySession.title} · ${getPrSessionStateLabel(primarySession.state, t)}`}
                    >
                      <span
                        {...stylex.props(
                          styles.sessionStateDot,
                          SESSION_DOT_STYLE[primarySession.state]
                        )}
                        aria-hidden="true"
                      />
                      <MessageSquare {...stylex.props(styles.glyph12)} aria-hidden="true" />
                      <span>1</span>
                    </button>
                  ) : null}

                  {primarySession && sessionCount > 1 ? (
                    <Popover.Root>
                      <Popover.Trigger
                        render={
                          <button
                            type="button"
                            {...stylex.props(styles.sessionChip)}
                            data-testid={`pr-session-chip-${item.number}`}
                            aria-label={t(
                              'prs.row.linkedSessionsTitle',
                              'Linked conversations ({{count}})',
                              { count: sessionCount }
                            )}
                            title={t(
                              'prs.row.linkedSessionsTitle',
                              'Linked conversations ({{count}})',
                              { count: sessionCount }
                            )}
                          >
                            <span
                              {...stylex.props(
                                styles.sessionStateDot,
                                SESSION_DOT_STYLE[primarySession.state]
                              )}
                              aria-hidden="true"
                            />
                            <MessageSquare {...stylex.props(styles.glyph12)} aria-hidden="true" />
                            <span>{sessionCount}</span>
                          </button>
                        }
                      />
                      <Popover.Content align="end" minWidth={260} maxWidth={360} padding="none">
                        <div {...stylex.props(styles.popoverList)}>
                          <div {...stylex.props(styles.popoverHeader)}>
                            {t('prs.row.linkedSessionsTitle', 'Linked conversations ({{count}})', {
                              count: sessionCount,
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
                                <span {...stylex.props(styles.popoverSessionTitle)}>
                                  {session.title}
                                </span>
                              </span>
                              <span {...stylex.props(styles.popoverSessionMeta)}>
                                <span>{getPrSessionStateLabel(session.state, t)}</span>
                                <span>
                                  {formatCompactRelativeTime(session.lastActivityAtMs, now)}
                                </span>
                              </span>
                            </button>
                          ))}
                        </div>
                      </Popover.Content>
                    </Popover.Root>
                  ) : null}
                </span>
              ) : null}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}
