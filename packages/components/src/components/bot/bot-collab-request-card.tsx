import * as stylex from '@stylexjs/stylex';
import {
  BOT_COLLAB_REQUEST_SETTLED_TTL_MS,
  findPrimaryWorkspaceBot,
  resolveBotCollabRequestKind,
  toRequesterVisibleCollabStatus,
  type BotCollabRequestNoticeMeta,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text as textScale } from '@lody/ui/tokens/scales.stylex';
import { useTranslation } from 'react-i18next';
import coordinatorIdleAvatarUrl from '../../assets/bot-avatar/idle.png';
import { MarkdownRenderer } from '@/components/ai-gui/markdown-renderer';
import {
  resolveBotAvatarUrl,
  useWorkspaceBotById,
  useWorkspaceBotCollabRequest,
  useWorkspaceBotCollabRequests,
  useWorkspaceBotsCatalog,
} from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { resolveWorkspaceMemberDisplayName } from './bot-collab-request-send';
import { BotCollabAttachments } from './bot-collab-attachments';
import {
  BotCollabStatusBadge,
  formatCollabOutcomeCopy,
  useCancelBotCollabRequest,
} from './bot-collab-shared';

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
 * Follows the request row, then the saved copy once that row is pruned,
 * so pending -> approved/working -> completed/rejected updates appear live
 * without ever exposing the target owner's private chat or unapproved drafts.
 */
export function BotCollabRequestCard({ meta }: BotCollabRequestCardProps) {
  const { t } = useTranslation();
  const currentUserId = useWorkspaceLocalAccountId();
  const { members } = useWorkspaceMembers();
  const { allBots, avatarsByBotId } = useWorkspaceBotsCatalog();
  const liveRequest = useWorkspaceBotCollabRequest(meta.toBotId, meta.requestId);
  const targetBot = useWorkspaceBotById(meta.toBotId);
  const { cancelRequest, cancellingId, canCancel: runtimeCanCancel } = useCancelBotCollabRequest();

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

  const requesterBot =
    isIncoming && senderUserId ? findPrimaryWorkspaceBot(allBots, senderUserId) : null;
  const avatarUrl = resolveBotAvatarUrl(isIncoming ? requesterBot : targetBot, avatarsByBotId);

  const requestKind = resolveBotCollabRequestKind(liveRequest ?? meta);
  const isNotify = requestKind === 'notify';
  const requests = useWorkspaceBotCollabRequests(meta.toBotId);
  // Another request to the same Bot proves the table is loaded, so a missing row expired.
  const expired =
    !liveRequest &&
    !meta.status &&
    (Object.keys(requests).length > 0 ||
      Date.now() - meta.createdAt > BOT_COLLAB_REQUEST_SETTLED_TTL_MS);
  const visibleStatus = toRequesterVisibleCollabStatus(
    liveRequest?.status ?? meta.status ?? 'pending'
  );
  const replyText =
    (liveRequest?.status === 'completed' ? liveRequest.replyText : undefined) ?? meta.replyText;
  const rejectionReason =
    (liveRequest?.status === 'rejected' || liveRequest?.status === 'cancelled'
      ? liveRequest.rejectionReason
      : undefined) ?? meta.rejectionReason;
  const errorText =
    (liveRequest?.status === 'failed' ? liveRequest.error : undefined) ?? meta.error;
  const replyFile =
    (liveRequest?.status === 'completed' ? liveRequest.replyFile : undefined) ?? meta.replyFile;
  const errorCode =
    (liveRequest?.status === 'failed' ? liveRequest.errorCode : undefined) ?? meta.errorCode;
  const outcomeCopy =
    visibleStatus === 'rejected' || visibleStatus === 'failed' || visibleStatus === 'cancelled'
      ? formatCollabOutcomeCopy({
          status: visibleStatus,
          kind: requestKind,
          isIncoming,
          targetName,
          rejectionReason,
          errorText,
          errorCode,
          t,
        })
      : null;

  const canCancel =
    !isIncoming &&
    visibleStatus === 'pending' &&
    Boolean(
      liveRequest && runtimeCanCancel && currentUserId && liveRequest.fromUserId === currentUserId
    );
  const cancelling = cancellingId === liveRequest?.id;

  return (
    <div
      data-testid="bot-collab-request-card"
      data-request-id={meta.requestId}
      data-request-kind={requestKind}
      data-request-direction={isIncoming ? 'incoming' : 'outgoing'}
      data-request-status={visibleStatus}
      {...stylex.props(styles.card)}
    >
      <div {...stylex.props(styles.header)}>
        <div {...stylex.props(styles.titleRow)}>
          <img
            src={avatarUrl || coordinatorIdleAvatarUrl}
            alt=""
            width={22}
            height={22}
            draggable={false}
            {...stylex.props(styles.avatar, Boolean(avatarUrl) && styles.avatarCover)}
          />
          <span {...stylex.props(styles.title)}>
            {isIncoming
              ? isNotify
                ? t('bot.collab.incomingNotifyTitle', 'Message from {{name}}', { name: senderName })
                : t('bot.collab.incomingReceiptTitle', 'Request from {{name}}', {
                    name: senderName,
                  })
              : isNotify
                ? t('bot.collab.notifyCardTitle', 'Message to {{name}}', { name: targetName })
                : t('bot.collab.cardTitle', 'Request to {{name}}', { name: targetName })}
          </span>
        </div>

        {expired ? null : (
          <BotCollabStatusBadge
            status={visibleStatus}
            kind={requestKind}
            hasReply={Boolean(replyText)}
            isIncoming={isIncoming}
          />
        )}
      </div>

      {(isIncoming || expired || visibleStatus === 'pending' || visibleStatus === 'running') &&
      meta.prompt ? (
        <div {...stylex.props(styles.promptSnippet)}>{meta.prompt}</div>
      ) : null}
      <BotCollabAttachments
        requestId={meta.requestId}
        attachments={liveRequest?.attachments ?? meta.attachments}
        fullTextFileId={liveRequest?.promptFileId ?? meta.promptFileId}
      />

      {expired ? (
        <div {...stylex.props(styles.statusNote)}>
          {t('bot.collab.recordExpired', 'This record is no longer available.')}
        </div>
      ) : visibleStatus === 'completed' ? (
        replyText ? (
          <div {...stylex.props(styles.replySection)}>
            {isIncoming ? (
              <span {...stylex.props(styles.replyLabel)}>
                {t('bot.collab.sentReplyLabel', 'Replied')}
              </span>
            ) : null}
            <div {...stylex.props(styles.replyBody)}>
              <MarkdownRenderer text={replyText} />
            </div>
            {replyFile ? (
              <BotCollabAttachments requestId={meta.requestId} attachments={[replyFile]} />
            ) : null}
          </div>
        ) : isIncoming && isNotify ? (
          <div {...stylex.props(styles.statusNote)}>
            {t('bot.collab.incomingAcknowledgedDefault', 'Marked as seen.')}
          </div>
        ) : null
      ) : outcomeCopy !== null ? (
        <div {...stylex.props(styles.statusNote)}>{outcomeCopy}</div>
      ) : !isIncoming ? (
        <>
          <div {...stylex.props(styles.footerRow)}>
            <span {...stylex.props(styles.statusNote)}>
              {visibleStatus === 'pending'
                ? isNotify
                  ? t('bot.collab.notifyPendingHint', 'Sent to {{name}}', { name: targetName })
                  : t('bot.collab.pendingHint', 'Waiting for {{name}} to respond', {
                      name: targetName,
                    })
                : t('bot.collab.runningHint', '{{name}} allowed this. Working on a reply…', {
                    name: targetName,
                  })}
            </span>
            {canCancel && liveRequest ? (
              <Button
                size="small"
                variant="ghost"
                disabled={cancelling}
                onClick={() => void cancelRequest(liveRequest)}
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
