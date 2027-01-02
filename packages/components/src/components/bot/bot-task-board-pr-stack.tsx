import * as stylex from '@stylexjs/stylex';
import { Popover } from '@lody/ui/popover';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { radius, space, text } from '@lody/ui/tokens/scales.stylex';
import type { SessionPullRequestView } from '@lody/shared';
import { CheckCircle2, Clock } from 'lucide-react';
import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SessionPrIcon } from '@/components/sidebar-row-shared';
import { botSurface } from './bot-surface';
import {
  hasMultiplePullRequestRepos,
  resolveOwnerSessionForPullRequest,
  summarizeBotTaskBoardPullRequests,
  type BotTaskBoardRow,
} from './bot-task-board-model';
import { BotTaskBoardPrMenu } from './bot-task-board-pr-menu';
import { themeColors } from '../../style/theme-colors.stylex';

const MAX_STACKED_PR_AVATARS = 4;
const REDUCED_MOTION = '@media (prefers-reduced-motion: reduce)';
const STACK_FAN_EASE = 'cubic-bezier(0.2, 0, 0, 1)';

const styles = stylex.create({
  clusterTrigger: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    maxWidth: '100%',
    minWidth: 0,
    height: 22,
    paddingBlock: 0,
    paddingInlineStart: 2,
    paddingInlineEnd: space[2],
    borderWidth: 0,
    borderRadius: radius.full,
    backgroundColor: { default: colors.wellBackground, ':hover': colors.hoverFill },
    fontFamily: 'inherit',
    color: colors.label,
    cursor: 'pointer',
    flexShrink: 0,
    transitionProperty: 'background-color, border-color',
    transitionDuration: '120ms',
  },
  avatarStack: {
    display: 'inline-flex',
    alignItems: 'center',
    flexShrink: 0,
  },
  avatarCircle: {
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 18,
    height: 18,
    borderRadius: radius.full,
    boxShadow: `0 0 0 1.5px ${colors.elevatedBackground}`,
    backgroundColor: colors.wellBackground,
    flexShrink: 0,
    transitionProperty: 'margin-inline-start, transform',
    transitionDuration: { default: '180ms', [REDUCED_MOTION]: '0ms' },
    transitionTimingFunction: STACK_FAN_EASE,
  },
  avatarOverlap: {
    marginInlineStart: {
      default: -6,
      [stylex.when.ancestor(':hover')]: 2,
      [stylex.when.ancestor(':focus-visible')]: 2,
    },
  },
  avatarFanned: {
    marginInlineStart: 2,
  },
  avatarOverflow: {
    fontSize: 10,
    fontWeight: 600,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
    backgroundColor: colors.trayBackground,
  },
  clusterSummary: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  summaryOpen: {
    color: themeColors.githubOpen,
    fontWeight: 500,
  },
  summaryMerged: {
    color: themeColors.githubMerged,
    fontWeight: 500,
  },
  summaryDanger: {
    color: colors.destructive,
    fontWeight: 500,
  },
  summaryWarning: {
    color: colors.warning,
    fontWeight: 500,
  },
  popoverBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    minWidth: 260,
    maxWidth: 360,
    maxHeight: 280,
    overflowY: 'auto',
    padding: space[2],
  },
  popoverHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingInline: space[1],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 600,
    color: colors.secondaryLabel,
  },
  popoverRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingBlock: space[1],
    paddingInline: space[1.5],
    borderRadius: radius.medium,
    backgroundColor: colors.wellBackground,
  },
  popoverCiChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 3,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
    flexShrink: 0,
  },
  ciPass: { color: themeColors.githubOpen },
  ciPending: { color: colors.warning },
});

const resolvePrCiState = (pr: SessionPullRequestView) => pr.ci ?? pr.state?.s ?? null;
const resolvePrMergeState = (pr: SessionPullRequestView) => pr.merge ?? pr.state?.m ?? null;

function resolvePrAvatarTone(
  pr: SessionPullRequestView
): 'open' | 'merged' | 'danger' | 'warning' | 'default' {
  const ci = resolvePrCiState(pr);
  const merge = resolvePrMergeState(pr);
  if (pr.status === 'merged') return 'merged';
  if (pr.status === 'closed') return 'danger';
  if (merge === 'd' || ci === 'f' || ci === 'e') return 'danger';
  if (pr.displayStatus === 'queued' || ci === 'p') return 'warning';
  if (pr.status === 'open') return 'open';
  return 'default';
}

function formatPrTooltip(pr: SessionPullRequestView): string {
  const repo = pr.repoFullName?.trim() || '';
  const num = pr.number !== null ? `#${pr.number}` : 'PR';
  const ciState = resolvePrCiState(pr);
  const ci =
    ciState === 's'
      ? ' · CI:pass'
      : ciState === 'f' || ciState === 'e'
        ? ' · CI:fail'
        : ciState === 'p'
          ? ' · CI:pending'
          : '';
  const conflict = resolvePrMergeState(pr) === 'd' ? ' · conflict' : '';
  return `${repo ? `${repo} ` : ''}${num} (${pr.displayStatus}${ci}${conflict})`;
}

/** Shows only CI status not already printed on the adjacent `<BotTaskBoardPrMenu>` pill. */
function PrCiStatusChip({ pr }: { pr: SessionPullRequestView }) {
  const { t } = useTranslation();
  const isLiveOpen = pr.status === 'open' || pr.status === 'draft';
  const ci = resolvePrCiState(pr);
  if (!isLiveOpen || resolvePrMergeState(pr) === 'd' || ci === 'f' || ci === 'e') {
    return null;
  }
  if (ci === 'p' && pr.readiness === 'y') {
    return (
      <span {...stylex.props(styles.popoverCiChip, styles.ciPending)}>
        <Clock size={11} aria-hidden="true" />
        {t('bot.board.ciPendingShort', 'CI running')}
      </span>
    );
  }
  if (ci === 's') {
    return (
      <span {...stylex.props(styles.popoverCiChip, styles.ciPass)}>
        <CheckCircle2 size={11} aria-hidden="true" />
        {t('bot.board.ciPassShort', 'CI passed')}
      </span>
    );
  }
  return null;
}

/**
 * Overlapping avatar-style PR stack for task cards and thread headers.
 * Keeps multi-PR / multi-repo tasks compact while fanning out the stacked PR
 * icons on hover and expanding the per-PR status & merge menu popover on hover
 * or click.
 */
export function BotTaskBoardPrStack({
  row,
  fallbackSessionId,
  popoverAlign = 'end',
  onOpenPr,
}: {
  row: Pick<BotTaskBoardRow, 'session' | 'members' | 'pullRequests'>;
  fallbackSessionId?: string;
  popoverAlign?: 'start' | 'end';
  onOpenPr?: (sessionId: string, pr: SessionPullRequestView) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const openChildMenusRef = useRef(0);
  const handlePopoverOpenChange = useCallback(
    (nextOpen: boolean, eventDetails?: { reason?: string; cancel?: () => void }) => {
      if (
        !nextOpen &&
        openChildMenusRef.current > 0 &&
        eventDetails?.reason !== 'escape-key' &&
        eventDetails?.reason !== 'trigger-press'
      ) {
        eventDetails?.cancel?.();
        return;
      }
      if (!nextOpen) {
        openChildMenusRef.current = 0;
      }
      setOpen(nextOpen);
    },
    []
  );
  const handleChildMenuOpenChange = useCallback((menuOpen: boolean) => {
    openChildMenusRef.current = Math.max(0, openChildMenusRef.current + (menuOpen ? 1 : -1));
  }, []);

  const { pullRequests } = row;
  if (pullRequests.length === 0) return null;

  const ownerSessionIdForPr = (prUrl: string) =>
    resolveOwnerSessionForPullRequest(row, prUrl) || fallbackSessionId || '';

  if (pullRequests.length === 1) {
    const pr = pullRequests[0]!;
    return (
      <BotTaskBoardPrMenu
        sessionId={ownerSessionIdForPr(pr.url)}
        pr={pr}
        showRepoPrefix={false}
        onOpenPr={onOpenPr}
      />
    );
  }

  const visiblePrs = pullRequests.slice(0, MAX_STACKED_PR_AVATARS);
  const overflowCount = pullRequests.length - visiblePrs.length;
  const summary = summarizeBotTaskBoardPullRequests(pullRequests);
  const showRepo = hasMultiplePullRequestRepos(pullRequests);

  const summaryTone =
    summary.failingCi > 0 || summary.conflicts > 0
      ? 'danger'
      : summary.pendingCi > 0 || summary.queued > 0
        ? 'warning'
        : summary.merged === summary.total
          ? 'merged'
          : summary.mergeable === summary.total
            ? 'open'
            : 'default';

  const baseSummaryText =
    summary.conflicts > 0
      ? t('bot.board.prClusterConflicts', '{{count}} PR · {{issues}} conflict', {
          count: summary.total,
          issues: summary.conflicts,
        })
      : summary.failingCi > 0
        ? t('bot.board.prClusterCiFail', '{{count}} PR · {{issues}} CI failed', {
            count: summary.total,
            issues: summary.failingCi,
          })
        : summary.pendingCi > 0
          ? t('bot.board.prClusterCiPending', '{{count}} PR · CI running', {
              count: summary.total,
            })
          : summary.merged === summary.total
            ? t('bot.board.prClusterMerged', '{{count}} PR · Merged', {
                count: summary.total,
              })
            : summary.mergeable === summary.total
              ? t('bot.board.prClusterAllMergeable', '{{count}} PR · All mergeable', {
                  count: summary.total,
                })
              : summary.mergeable > 0
                ? t('bot.board.prClusterMergeable', '{{count}} PR · {{ready}} ready', {
                    count: summary.total,
                    ready: summary.mergeable,
                  })
                : t('bot.board.prClusterCount', '{{count}} PR', {
                    count: summary.total,
                  });
  const summaryText =
    !summary.conflicts &&
    !summary.failingCi &&
    !summary.pendingCi &&
    summary.merged !== summary.total &&
    summary.queued > 0
      ? summary.queued === summary.total
        ? t('bot.board.prClusterAllQueued', '{{count}} PR · Queued', { count: summary.total })
        : t('bot.board.prClusterQueued', '{{count}} PR · {{queued}} queued', {
            count: summary.total,
            queued: summary.queued,
          })
      : baseSummaryText;

  return (
    <Popover.Root open={open} onOpenChange={handlePopoverOpenChange}>
      <Popover.Trigger
        openOnHover
        delay={180}
        closeDelay={180}
        render={
          <button
            type="button"
            data-bot-task-board-pr-stack=""
            title={pullRequests.map(formatPrTooltip).join('\n')}
            onClick={(event) => event.stopPropagation()}
            {...stylex.props(stylex.defaultMarker(), styles.clusterTrigger)}
          >
            <span {...stylex.props(styles.avatarStack)} aria-hidden="true">
              {visiblePrs.map((pr, index) => {
                const tone = resolvePrAvatarTone(pr);
                return (
                  <span
                    key={pr.url}
                    style={{ zIndex: visiblePrs.length - index }}
                    {...stylex.props(
                      styles.avatarCircle,
                      index > 0 && styles.avatarOverlap,
                      index > 0 && open && styles.avatarFanned,
                      tone === 'open' && botSurface.prAvatarOpen,
                      tone === 'merged' && botSurface.prAvatarMerged,
                      tone === 'warning' && botSurface.prAvatarWarning,
                      tone === 'danger' && botSurface.prAvatarDanger
                    )}
                  >
                    <SessionPrIcon
                      prStatus={pr.displayStatus}
                      prCiState={resolvePrCiState(pr)}
                      compact
                    />
                  </span>
                );
              })}
              {overflowCount > 0 ? (
                <span
                  style={{ zIndex: 0 }}
                  {...stylex.props(
                    styles.avatarCircle,
                    styles.avatarOverlap,
                    open && styles.avatarFanned,
                    styles.avatarOverflow
                  )}
                >
                  +{overflowCount}
                </span>
              ) : null}
            </span>
            <span
              {...stylex.props(
                styles.clusterSummary,
                summaryTone === 'open' && styles.summaryOpen,
                summaryTone === 'merged' && styles.summaryMerged,
                summaryTone === 'danger' && styles.summaryDanger,
                summaryTone === 'warning' && styles.summaryWarning
              )}
            >
              {summaryText}
            </span>
          </button>
        }
      />
      <Popover.Content side="bottom" align={popoverAlign} padding="none" gap="none">
        <div {...stylex.props(styles.popoverBody)} onClick={(event) => event.stopPropagation()}>
          <div {...stylex.props(styles.popoverHeader)}>
            <span>
              {t('bot.board.prClusterTitle', 'Linked pull requests ({{count}})', {
                count: pullRequests.length,
              })}
            </span>
          </div>
          {pullRequests.map((pr) => (
            <div key={pr.url} {...stylex.props(styles.popoverRow)}>
              <BotTaskBoardPrMenu
                sessionId={ownerSessionIdForPr(pr.url)}
                pr={pr}
                showRepoPrefix={showRepo}
                onOpenPr={onOpenPr}
                onMenuOpenChange={handleChildMenuOpenChange}
              />
              <PrCiStatusChip pr={pr} />
            </div>
          ))}
        </div>
      </Popover.Content>
    </Popover.Root>
  );
}
