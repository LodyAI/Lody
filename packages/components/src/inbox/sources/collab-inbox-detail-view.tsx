import * as stylex from '@stylexjs/stylex';
import {
  resolveBotCollabRequestKind,
  toRequesterVisibleCollabStatus,
  type BotCollabRequestDoc,
  type WorkspaceBot,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MarkdownRenderer } from '@/components/ai-gui/markdown-renderer';
import { BotCollabIncomingRequestCard } from '@/components/bot/bot-collab-approval-banner';
import { BotCollabAttachments } from '@/components/bot/bot-collab-attachments';
import { BotCollabStatusBadge, formatCollabOutcomeCopy } from '@/components/bot/bot-collab-shared';

const NARROW = '@media (max-width: 599px), (max-height: 479px)';

const styles = stylex.create({
  wrapper: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    minWidth: 0,
    paddingBlock: space[4],
    paddingInline: { default: space[6], [NARROW]: space[3] },
  },
  promptQuote: {
    paddingInlineStart: space[3],
    borderInlineStartWidth: 2,
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: colors.separator,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  outcomeBody: {
    minWidth: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.label,
    overflowWrap: 'anywhere',
  },
  footer: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingTop: space[3],
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
});

/**
 * Lazy detail view for an incoming cross-member Bot collaboration request,
 * reusing the full approval, reject-with-note, and private draft editor card.
 */
export function CollabIncomingDetailView({
  bot,
  request,
  requesterName,
}: {
  bot: WorkspaceBot;
  request: BotCollabRequestDoc;
  requesterName: string;
}) {
  return (
    <div {...stylex.props(styles.wrapper)}>
      <BotCollabIncomingRequestCard bot={bot} request={request} requesterName={requesterName} />
    </div>
  );
}

/**
 * Lazy detail view for a settled outgoing collaboration request so the user can
 * read the full reply or decline reason and mark it read without navigating.
 */
export function CollabOutcomeDetailView({
  request,
  targetOwnerName,
  onMarkRead,
}: {
  request: BotCollabRequestDoc;
  targetOwnerName: string;
  onMarkRead?: () => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const requestKind = resolveBotCollabRequestKind(request);
  const visibleStatus = toRequesterVisibleCollabStatus(request.status);
  const replyText = request.status === 'completed' ? request.replyText : undefined;
  const outcomeCopy = formatCollabOutcomeCopy({
    status: visibleStatus,
    kind: requestKind,
    isIncoming: false,
    targetName: targetOwnerName,
    replyText,
    rejectionReason: request.status === 'rejected' ? request.rejectionReason : undefined,
    errorText: request.status === 'failed' ? request.error : undefined,
    errorCode: request.status === 'failed' ? request.errorCode : undefined,
    t,
  });

  const handleMarkRead = () => {
    if (!onMarkRead || busy) return;
    setBusy(true);
    Promise.resolve(onMarkRead())
      .catch((error: unknown) => {
        console.error('Failed to mark collab outcome read', error);
      })
      .finally(() => {
        setBusy(false);
      });
  };

  return (
    <div {...stylex.props(styles.wrapper)}>
      <div {...stylex.props(styles.promptQuote)}>{request.prompt}</div>
      <BotCollabAttachments
        requestId={request.id}
        attachments={request.attachments}
        fullTextFileId={request.promptFileId}
      />
      {visibleStatus === 'completed' && outcomeCopy ? (
        <div {...stylex.props(styles.outcomeBody)}>
          <MarkdownRenderer text={outcomeCopy} size="sm" isStreaming={false} flush />
        </div>
      ) : outcomeCopy ? (
        <div {...stylex.props(styles.outcomeBody)}>{outcomeCopy}</div>
      ) : null}
      {request.status === 'completed' && request.replyFile ? (
        <BotCollabAttachments requestId={request.id} attachments={[request.replyFile]} />
      ) : null}
      <div {...stylex.props(styles.footer)}>
        <BotCollabStatusBadge
          status={visibleStatus}
          kind={requestKind}
          hasReply={Boolean(replyText)}
        />
        {onMarkRead ? (
          <Button size="small" variant="secondary" disabled={busy} onClick={handleMarkRead}>
            {t('inbox.session.markRead', 'Mark read')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
