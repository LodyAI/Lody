import * as stylex from '@stylexjs/stylex';
import type { BotCollabRequestDoc, BotCollabRequestNoticeMeta } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text as textScale } from '@lody/ui/tokens/scales.stylex';
import { useAtomValue } from 'jotai';
import { AlertCircle, CheckCircle2, Clock, XCircle } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import coordinatorIdleAvatarUrl from '../../assets/bot-avatar/idle.png';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { MarkdownRenderer } from '@/components/ai-gui/markdown-renderer';
import {
  useWorkspaceBotById,
  useWorkspaceBotCollabRequest,
} from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { resolveWorkspaceMemberDisplayName } from './bot-collab-request-send';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { toast } from '@/lib/toast';
import { writeWorkspaceBotCollabRequest } from '@/lib/workspace-catalog-write';

const PENDING_BG = `color-mix(in oklab, transparent, ${colors.warning} 12%)`;
const SUCCESS_BG = `color-mix(in oklab, transparent, ${colors.success} 12%)`;
const DANGER_BG = `color-mix(in oklab, transparent, ${colors.destructive} 12%)`;
const RUNNING_BG = `color-mix(in oklab, transparent, ${colors.accent} 12%)`;

const styles = stylex.create({
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    paddingBlock: 10,
    paddingInline: space[3],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    maxWidth: '100%',
    minWidth: 0,
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    flexWrap: 'wrap',
    minWidth: 0,
  },
  titleRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    flex: '1 1 auto',
  },
  avatar: {
    width: 22,
    height: 22,
    flexShrink: 0,
    borderRadius: radius.full,
    backgroundColor: colors.secondaryBackground,
    objectFit: 'contain',
  },
  avatarCover: {
    objectFit: 'cover',
  },
  title: {
    fontSize: textScale.footnoteSize,
    lineHeight: textScale.footnoteLeading,
    fontWeight: 600,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  statusBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    paddingBlock: 2,
    paddingInline: 8,
    borderRadius: radius.full,
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    fontWeight: 600,
    flexShrink: 0,
  },
  badgePending: {
    backgroundColor: PENDING_BG,
    color: colors.warning,
  },
  badgeRunning: {
    backgroundColor: RUNNING_BG,
    color: colors.accent,
  },
  badgeCompleted: {
    backgroundColor: SUCCESS_BG,
    color: colors.success,
  },
  badgeRejected: {
    backgroundColor: DANGER_BG,
    color: colors.destructive,
  },
  badgeMuted: {
    backgroundColor: colors.secondaryBackground,
    color: colors.secondaryLabel,
  },
  promptSnippet: {
    fontSize: textScale.footnoteSize,
    lineHeight: textScale.footnoteLeading,
    color: colors.secondaryLabel,
    paddingLeft: space[2],
    borderLeftWidth: 2,
    borderLeftStyle: 'solid',
    borderLeftColor: colors.separator,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  replySection: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    minWidth: 0,
  },
  replyLabel: {
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    fontWeight: 600,
    color: colors.secondaryLabel,
  },
  replyBody: {
    fontSize: textScale.subheadlineSize,
    lineHeight: textScale.subheadlineLeading,
    color: colors.label,
    minWidth: 0,
    overflowWrap: 'anywhere',
  },
  statusNote: {
    fontSize: textScale.footnoteSize,
    lineHeight: textScale.footnoteLeading,
    color: colors.secondaryLabel,
  },
  footerRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
});

interface BotCollabRequestCardProps {
  readonly meta: BotCollabRequestNoticeMeta;
}

/**
 * Live requester-side card rendered inline in a conversation whenever a user
 * `@`-mentions a colleague's Primary Bot or a Bot calls `lody_bot_request`.
 *
 * Subscribes reactively to Workspace Flock (`['botRequest', toBotId, requestId]`)
 * so pending -> approved/working -> completed/rejected updates appear live
 * without ever exposing the target owner's private chat or unapproved drafts.
 */
export function BotCollabRequestCard({ meta }: BotCollabRequestCardProps) {
  const { t } = useTranslation();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const currentUserId = useWorkspaceLocalAccountId();
  const { members } = useWorkspaceMembers();
  const liveRequest = useWorkspaceBotCollabRequest(meta.toBotId, meta.requestId);
  const targetBot = useWorkspaceBotById(meta.toBotId);
  const [cancelling, setCancelling] = useState(false);

  const isIncoming =
    meta.direction === 'incoming' ||
    (meta.direction !== 'outgoing' &&
      Boolean(
        currentUserId &&
        (liveRequest?.toOwnerUserId ?? meta.toOwnerUserId) === currentUserId &&
        (liveRequest?.fromUserId ?? meta.fromUserId) !== currentUserId
      ));

  const targetName =
    resolveWorkspaceMemberDisplayName(members, meta.toOwnerUserId) ||
    meta.toOwnerName?.trim() ||
    meta.toBotName;

  const senderUserId = liveRequest?.fromUserId ?? meta.fromUserId;
  const senderName =
    (senderUserId ? resolveWorkspaceMemberDisplayName(members, senderUserId) : undefined) ||
    liveRequest?.fromUserName?.trim() ||
    meta.fromUserName?.trim() ||
    senderUserId ||
    targetName;

  // Never expose `draft_ready` to the requester — treat it as still processing until owner confirms send.
  const rawStatus = liveRequest?.status ?? meta.status ?? 'pending';
  const visibleStatus = rawStatus === 'draft_ready' ? 'running' : rawStatus;
  const replyText =
    (liveRequest?.status === 'completed' ? liveRequest.replyText : undefined) ?? meta.replyText;
  const rejectionReason =
    (liveRequest?.status === 'rejected' || liveRequest?.status === 'cancelled'
      ? liveRequest.rejectionReason
      : undefined) ?? meta.rejectionReason;
  const errorText =
    (liveRequest?.status === 'failed' ? liveRequest.error : undefined) ?? meta.error;

  const canCancel =
    !isIncoming &&
    visibleStatus === 'pending' &&
    Boolean(liveRequest && runtime && currentUserId && liveRequest.fromUserId === currentUserId);

  const handleCancel = async () => {
    if (!liveRequest || liveRequest.status !== 'pending' || !runtime || cancelling) return;
    setCancelling(true);
    try {
      const now = Date.now();
      const cancelled: BotCollabRequestDoc = {
        ...liveRequest,
        status: 'cancelled',
        completedAt: now,
        updatedAt: now,
      };
      await writeWorkspaceBotCollabRequest(runtime, cancelled);
    } catch (error) {
      toast.error(
        t('bot.collab.cancelFailed', 'Failed to cancel request'),
        error instanceof Error ? { description: error.message } : undefined
      );
    } finally {
      setCancelling(false);
    }
  };

  return (
    <div
      data-testid="bot-collab-request-card"
      data-request-id={meta.requestId}
      data-request-direction={isIncoming ? 'incoming' : 'outgoing'}
      data-request-status={visibleStatus}
      {...stylex.props(styles.card)}
    >
      <div {...stylex.props(styles.header)}>
        <div {...stylex.props(styles.titleRow)}>
          <img
            src={targetBot?.avatarUrl || coordinatorIdleAvatarUrl}
            alt=""
            width={22}
            height={22}
            draggable={false}
            {...stylex.props(styles.avatar, Boolean(targetBot?.avatarUrl) && styles.avatarCover)}
          />
          <span {...stylex.props(styles.title)}>
            {isIncoming
              ? t('bot.collab.incomingReceiptTitle', 'Request from {{name}}', { name: senderName })
              : t('bot.collab.cardTitle', "Request to {{name}}'s assistant", {
                  name: targetName,
                })}
          </span>
        </div>

        {visibleStatus === 'pending' ? (
          <span {...stylex.props(styles.statusBadge, styles.badgePending)}>
            <Clock size={11} aria-hidden="true" />
            {t('bot.collab.statusPending', 'Waiting for approval')}
          </span>
        ) : visibleStatus === 'running' ? (
          <span {...stylex.props(styles.statusBadge, styles.badgeRunning)}>
            <Spinner size="small" />
            {t('bot.collab.statusRunning', 'Approved · Processing')}
          </span>
        ) : visibleStatus === 'completed' ? (
          <span {...stylex.props(styles.statusBadge, styles.badgeCompleted)}>
            <CheckCircle2 size={11} aria-hidden="true" />
            {t('bot.collab.statusCompleted', 'Replied')}
          </span>
        ) : visibleStatus === 'rejected' ? (
          <span {...stylex.props(styles.statusBadge, styles.badgeRejected)}>
            <XCircle size={11} aria-hidden="true" />
            {t('bot.collab.statusRejected', 'Declined')}
          </span>
        ) : visibleStatus === 'failed' ? (
          <span {...stylex.props(styles.statusBadge, styles.badgeRejected)}>
            <AlertCircle size={11} aria-hidden="true" />
            {t('bot.collab.statusFailed', 'Failed')}
          </span>
        ) : (
          <span {...stylex.props(styles.statusBadge, styles.badgeMuted)}>
            {t('bot.collab.statusCancelled', 'Cancelled')}
          </span>
        )}
      </div>

      {isIncoming ? <div {...stylex.props(styles.promptSnippet)}>{meta.prompt}</div> : null}

      {visibleStatus === 'completed' ? (
        replyText ? (
          <div {...stylex.props(styles.replySection)}>
            {isIncoming ? (
              <span {...stylex.props(styles.replyLabel)}>
                {t('bot.collab.sentReplyLabel', 'Reply sent on your behalf')}
              </span>
            ) : null}
            <div {...stylex.props(styles.replyBody)}>
              <MarkdownRenderer text={replyText} />
            </div>
          </div>
        ) : null
      ) : visibleStatus === 'rejected' ? (
        <div {...stylex.props(styles.statusNote)}>
          {isIncoming
            ? rejectionReason
              ? t('bot.collab.incomingRejectedWithReason', 'You declined: {{reason}}', {
                  reason: rejectionReason,
                })
              : t('bot.collab.incomingRejectedDefault', 'You declined this request.')
            : rejectionReason
              ? t('bot.collab.rejectedWithReason', '{{name}} declined: {{reason}}', {
                  name: targetName,
                  reason: rejectionReason,
                })
              : t(
                  'bot.collab.rejectedDefault',
                  '{{name}} declined this request. Their assistant did not run or read any private data.',
                  { name: targetName }
                )}
        </div>
      ) : visibleStatus === 'failed' ? (
        <div {...stylex.props(styles.statusNote)}>
          {errorText || t('bot.collab.failedDefault', 'The request could not be completed.')}
        </div>
      ) : visibleStatus === 'cancelled' ? (
        <div {...stylex.props(styles.statusNote)}>
          {t('bot.collab.cancelledDefault', 'You cancelled this request before approval.')}
        </div>
      ) : !isIncoming ? (
        <>
          <div {...stylex.props(styles.promptSnippet)}>{meta.prompt}</div>
          <div {...stylex.props(styles.footerRow)}>
            <span {...stylex.props(styles.statusNote)}>
              {visibleStatus === 'pending'
                ? t(
                    'bot.collab.pendingHint',
                    '{{name}} must approve before their assistant reads anything or replies.',
                    { name: targetName }
                  )
                : t(
                    'bot.collab.runningHint',
                    '{{name}} approved your request. Waiting for their assistant to reply…',
                    { name: targetName }
                  )}
            </span>
            {canCancel ? (
              <Button
                size="small"
                variant="ghost"
                disabled={cancelling}
                onClick={() => void handleCancel()}
              >
                {t('bot.collab.cancelAction', 'Cancel')}
              </Button>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}
