import * as stylex from '@stylexjs/stylex';
import type {
  BotCollabFailureCode,
  BotCollabRequestKind,
  BotCollabRequestNoticeMeta,
  RequesterVisibleCollabRequest,
} from '@lody/shared';
import { Spinner } from '@lody/ui/spinner';
import { radius, space, text as textScale } from '@lody/ui/tokens/scales.stylex';
import type { TFunction } from 'i18next';
import { AlertCircle, Bell, CheckCircle2, Clock, XCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { resolveWorkspaceMemberDisplayName } from './bot-collab-request-send';
import { botSurface } from './bot-surface';

export type RequesterVisibleCollabStatus = RequesterVisibleCollabRequest['status'];

type Members = Parameters<typeof resolveWorkspaceMemberDisplayName>[0];

/** The person who sent a request, by their current name when the directory has one. */
export const collabSenderName = (
  members: Members,
  request: { readonly fromUserId: string; readonly fromUserName?: string }
): string =>
  resolveWorkspaceMemberDisplayName(members, request.fromUserId) ||
  request.fromUserName?.trim() ||
  request.fromUserId;

/** The person a request was sent to, falling back to the name of their Bot. */
export const collabRecipientName = (
  members: Members,
  request: {
    readonly toOwnerUserId: string;
    readonly toOwnerName?: string;
    readonly toBotName: string;
  },
  botName?: string
): string =>
  resolveWorkspaceMemberDisplayName(members, request.toOwnerUserId) ||
  request.toOwnerName?.trim() ||
  botName ||
  request.toBotName;

const styles = stylex.create({
  statusBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    paddingBlock: 2,
    paddingInline: space[2],
    borderRadius: radius.full,
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    fontWeight: 600,
    flexShrink: 0,
  },
});

export function BotCollabStatusBadge({
  status,
  kind = 'request',
  hasReply = true,
  isIncoming = false,
}: {
  status: RequesterVisibleCollabStatus;
  kind?: BotCollabRequestKind;
  hasReply?: boolean;
  isIncoming?: boolean;
}) {
  const { t } = useTranslation();
  switch (status) {
    case 'pending':
      return kind === 'notify' ? (
        <span {...stylex.props(styles.statusBadge, botSurface.toneAccent)}>
          <Bell size={11} aria-hidden="true" />
          {isIncoming
            ? t('bot.collab.statusNotifyIncoming', 'New')
            : t('bot.collab.statusNotifyPending', 'Sent')}
        </span>
      ) : (
        <span {...stylex.props(styles.statusBadge, botSurface.toneWarning)}>
          <Clock size={11} aria-hidden="true" />
          {t('bot.collab.statusPending', 'Pending')}
        </span>
      );
    case 'running':
      return (
        <span {...stylex.props(styles.statusBadge, botSurface.toneAccent)}>
          <Spinner size="small" />
          {t('bot.collab.statusRunning', 'In progress')}
        </span>
      );
    case 'completed':
      return (
        <span {...stylex.props(styles.statusBadge, botSurface.toneSuccess)}>
          <CheckCircle2 size={11} aria-hidden="true" />
          {kind === 'notify' && !hasReply
            ? t('bot.collab.statusAcknowledged', 'Seen')
            : t('bot.collab.statusCompleted', 'Replied')}
        </span>
      );
    case 'rejected':
      return (
        <span {...stylex.props(styles.statusBadge, botSurface.toneDanger)}>
          <XCircle size={11} aria-hidden="true" />
          {t('bot.collab.statusRejected', 'Declined')}
        </span>
      );
    case 'failed':
      return (
        <span {...stylex.props(styles.statusBadge, botSurface.toneDanger)}>
          <AlertCircle size={11} aria-hidden="true" />
          {t('bot.collab.statusFailed', 'Failed')}
        </span>
      );
    case 'cancelled':
      return (
        <span {...stylex.props(styles.statusBadge, botSurface.toneMuted)}>
          {t('bot.collab.statusCancelled', 'Cancelled')}
        </span>
      );
  }
}

function formatBotCollabFailure(
  code: BotCollabFailureCode | undefined,
  t: TFunction
): string | undefined {
  switch (code) {
    case 'cancelled':
      return t('bot.collab.failure.cancelled', 'The reply was stopped before it finished.');
    case 'generation_failed':
      return t('bot.collab.failure.generationFailed', 'The assistant ran into an error.');
    case 'empty_reply':
      return t('bot.collab.failure.emptyReply', 'The assistant finished without a reply.');
    case 'attachment_unavailable':
      return t('bot.collab.failure.attachmentUnavailable', 'An attachment could not be opened.');
    case undefined:
      return undefined;
  }
}

/**
 * How a request ended, in the reader's words, or `null` while it is open. Takes a request
 * or its conversation card, so every surface words the same outcome the same way.
 */
export function formatCollabOutcomeCopy(
  outcome: Pick<
    BotCollabRequestNoticeMeta,
    'kind' | 'status' | 'replyText' | 'rejectionReason' | 'error' | 'errorCode'
  >,
  {
    isIncoming,
    targetName,
    includeDefaults = true,
    t,
  }: { isIncoming: boolean; targetName: string; includeDefaults?: boolean; t: TFunction }
): string | null {
  const { kind, status, replyText, rejectionReason, error, errorCode } = outcome;
  if (status === 'completed') {
    if (!replyText) {
      return kind === 'notify' && isIncoming && includeDefaults
        ? t('bot.collab.incomingAcknowledgedDefault', 'Marked as seen.')
        : null;
    }
    return isIncoming ? `${t('bot.collab.sentReplyLabel', 'Replied')}: ${replyText}` : replyText;
  }
  if (status === 'rejected') {
    if (isIncoming) {
      return rejectionReason
        ? t('bot.collab.incomingRejectedWithReason', 'You declined: {{reason}}', {
            reason: rejectionReason,
          })
        : t('bot.collab.incomingRejectedDefault', 'You declined this request.');
    }
    return rejectionReason
      ? t('bot.collab.rejectedWithReason', '{{name}} declined: {{reason}}', {
          name: targetName,
          reason: rejectionReason,
        })
      : t('bot.collab.rejectedDefault', '{{name}} declined this request.', { name: targetName });
  }
  if (status === 'failed') {
    return (
      formatBotCollabFailure(errorCode, t) ||
      error ||
      (includeDefaults
        ? t('bot.collab.failedDefault', 'The request could not be completed.')
        : null)
    );
  }
  if (status === 'cancelled' && includeDefaults) {
    return t('bot.collab.cancelledDefault', 'You cancelled this.');
  }
  return null;
}
