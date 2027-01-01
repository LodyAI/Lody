import * as stylex from '@stylexjs/stylex';
import {
  BOT_COLLAB_REQUEST_OWNER_NOTE_MAX_CHARS,
  BOT_COLLAB_REQUEST_REASON_MAX_CHARS,
  BOT_COLLAB_REQUEST_REPLY_MAX_CHARS,
  canManageWorkspaceBot,
  listBotCollabContextMessages,
  resolveBotCollabRequestKind,
  type BotCollabRequestAction,
  type BotCollabRequestDoc,
  type WorkspaceBot,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Spinner } from '@lody/ui/spinner';
import { Textarea } from '@lody/ui/textarea';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text as textScale } from '@lody/ui/tokens/scales.stylex';
import { useAtomValue } from 'jotai';
import { Bell, Check, Eye, Reply, Send, ShieldAlert, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { currentWorkspaceIdAtom } from '@/atoms';
import {
  useBotCollabRequestsWithHistory,
  useWorkspaceBotCollabRequests,
} from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { resolveWorkspaceMemberDisplayName } from './bot-collab-request-send';
import { BotCollabAttachments } from './bot-collab-attachments';
import { useIsBotCollabRequestSubmitting, useSendBotCollabAction } from './bot-collab-shared';
import { botSurface } from './bot-surface';

const styles = stylex.create({
  stack: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    paddingBlockStart: space[2],
    paddingInline: space[3],
    flexShrink: 0,
    maxHeight: '42vh',
    overflowY: 'auto',
  },
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    paddingBlock: 10,
    paddingInline: space[3],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    borderWidth: 1,
    borderStyle: 'solid',
    backgroundColor: colors.raisedBackground,
    boxShadow: shadow.card,
  },
  cardEmbedded: { width: '100%', maxWidth: 520 },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    minWidth: 0,
  },
  titleGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  badgeIcon: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 24,
    height: 24,
    borderRadius: radius.full,
    flexShrink: 0,
  },
  headerTitle: {
    fontSize: textScale.subheadlineSize,
    lineHeight: textScale.subheadlineLeading,
    fontWeight: 600,
    color: colors.label,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  quoteBox: {
    paddingBlock: space[2],
    paddingInline: 10,
    borderRadius: radius.medium,
    backgroundColor: colors.secondaryBackground,
    fontSize: textScale.subheadlineSize,
    lineHeight: textScale.subheadlineLeading,
    color: colors.label,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    maxHeight: 160,
    overflowY: 'auto',
  },
  privacyHint: {
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    color: colors.secondaryLabel,
  },
  draftTextarea: {
    minHeight: 88,
    maxHeight: 220,
  },
  /** Wraps as a pair on narrow screens, so no single button is left on its own row. */
  actionPair: { display: 'flex', alignItems: 'center', gap: space[2] },
  noteTextarea: { minHeight: 34, maxHeight: 160 },
  actions: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: space[2],
    flexWrap: 'wrap',
  },
  runningRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    fontSize: textScale.footnoteSize,
    lineHeight: textScale.footnoteLeading,
    color: colors.secondaryLabel,
  },
});

interface BotCollabApprovalBannerProps {
  readonly bot: WorkspaceBot | null | undefined;
}

/** How many earlier messages of this conversation an approved run would receive. */
function useBotCollabContextCount(request: BotCollabRequestDoc): number {
  const requests = useBotCollabRequestsWithHistory();
  return useMemo(() => listBotCollabContextMessages(requests, request).length, [request, requests]);
}

function TextTooLong({ excess }: { excess: number }) {
  const { t } = useTranslation();
  return (
    <div role="alert" {...stylex.props(styles.privacyHint)}>
      {t('bot.collab.textTooLong', 'Shorten this by {{count}} characters.', { count: excess })}
    </div>
  );
}

export function BotCollabIncomingRequestCard({
  bot,
  request,
  requesterName,
  embedded = false,
}: {
  bot: WorkspaceBot;
  request: BotCollabRequestDoc;
  requesterName: string;
  /** Under the message itself, so the card leaves out the title and the quoted text. */
  embedded?: boolean;
}) {
  const { t } = useTranslation();
  const submitting = useIsBotCollabRequestSubmitting(request.id);
  const contextCount = useBotCollabContextCount(request);
  const sendBotAction = useSendBotCollabAction();
  const [pendingView, setPendingView] = useState<'decide' | 'reply' | 'decline'>('decide');
  const [ownerNote, setOwnerNote] = useState('');
  const [rejectReason, setRejectReason] = useState('');
  const [showReplyInput, setShowReplyInput] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [draftText, setDraftText] = useState('');
  const [draftLoaded, setDraftLoaded] = useState(false);
  const [draftTruncated, setDraftTruncated] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);

  const sendAction = useCallback(
    (action: BotCollabRequestAction) => sendBotAction(bot, action),
    [bot, sendBotAction]
  );

  const fetchDraft = useCallback(async () => {
    setDraftError(null);
    const reply = await sendAction({
      kind: 'read_draft',
      toBotId: bot.id,
      requestId: request.id,
    });
    if (reply?.draftReplyText !== undefined) {
      setDraftText(reply.draftReplyText);
      setDraftTruncated(reply.draftTruncated === true);
      setDraftLoaded(true);
    } else {
      setDraftError(t('bot.collab.draftLoadFailed', 'Could not load the draft. Please try again.'));
    }
  }, [bot.id, request.id, sendAction, t]);

  useEffect(() => {
    if (request.status === 'draft_ready' && !draftLoaded && !draftError) {
      void fetchDraft();
    }
  }, [draftError, draftLoaded, fetchDraft, request.status]);

  const hasNote = ownerNote.trim().length > 0;
  const noteExcess = ownerNote.trim().length - BOT_COLLAB_REQUEST_OWNER_NOTE_MAX_CHARS;
  const replyExcess = replyText.trim().length - BOT_COLLAB_REQUEST_REPLY_MAX_CHARS;

  const handleApprove = (reviewBeforeSend: boolean) =>
    sendAction({
      kind: 'approve',
      toBotId: bot.id,
      requestId: request.id,
      reviewBeforeSend,
      ...(hasNote ? { ownerNote: ownerNote.trim() } : {}),
    });

  const handlePersonalReply = () =>
    sendAction({
      kind: 'reply',
      toBotId: bot.id,
      requestId: request.id,
      replyText: replyText.trim(),
    });

  const handleAcknowledge = (directReply?: string) =>
    sendAction({
      kind: 'acknowledge',
      toBotId: bot.id,
      requestId: request.id,
      ...(directReply?.trim() ? { replyText: directReply.trim() } : {}),
    });

  const handleReject = () =>
    sendAction({
      kind: 'reject',
      toBotId: bot.id,
      requestId: request.id,
      ...(rejectReason.trim() ? { reason: rejectReason.trim() } : {}),
    });

  const handleSendDraft = () => {
    const replyText = draftText.trim();
    if (!replyText) return;
    return sendAction({
      kind: 'send_draft',
      toBotId: bot.id,
      requestId: request.id,
      // Only its opening is shown, so the host sends the draft it holds, unchanged.
      ...(draftTruncated ? {} : { replyText }),
    });
  };

  const handleCancelDraft = () =>
    sendAction({
      kind: 'cancel_draft',
      toBotId: bot.id,
      requestId: request.id,
    });

  const requestKind = resolveBotCollabRequestKind(request);
  const isNotify = requestKind === 'notify';
  const isDraftReady = request.status === 'draft_ready';
  const useAccentTone = isNotify || isDraftReady;

  return (
    <div
      data-testid="bot-collab-approval-card"
      data-request-id={request.id}
      data-request-kind={requestKind}
      data-request-status={request.status}
      {...stylex.props(
        styles.card,
        embedded && styles.cardEmbedded,
        useAccentTone ? botSurface.borderAccent : botSurface.borderWarning
      )}
    >
      {embedded ? null : (
        <>
          <div {...stylex.props(styles.header)}>
            <div {...stylex.props(styles.titleGroup)}>
              <span
                {...stylex.props(
                  styles.badgeIcon,
                  useAccentTone ? botSurface.toneAccent : botSurface.toneWarning
                )}
                aria-hidden="true"
              >
                {isNotify ? (
                  <Bell size={13} />
                ) : isDraftReady ? (
                  <Eye size={13} />
                ) : (
                  <ShieldAlert size={13} />
                )}
              </span>
              <span {...stylex.props(styles.headerTitle)}>
                {isNotify
                  ? t('bot.collab.incomingNotifyTitle', 'Message from {{name}}', {
                      name: requesterName,
                    })
                  : request.status === 'draft_ready'
                    ? t('bot.collab.draftReadyTitle', 'Review reply draft for {{name}}', {
                        name: requesterName,
                      })
                    : t('bot.collab.incomingTitle', 'Request from {{name}}', {
                        name: requesterName,
                      })}
              </span>
            </div>
          </div>
          {request.prompt ? (
            <div {...stylex.props(styles.quoteBox)} data-text-selectable="">
              {request.prompt}
            </div>
          ) : null}
          <BotCollabAttachments
            requestId={request.id}
            attachments={request.attachments}
            fullTextFileId={request.promptFileId}
          />
        </>
      )}

      {submitting ? (
        <div {...stylex.props(styles.runningRow)} role="status">
          <Spinner size="small" />
          <span>{t('bot.collab.submitting', 'Submitting…')}</span>
        </div>
      ) : request.status === 'pending' && isNotify ? (
        <>
          {showReplyInput ? (
            <Input
              type="text"
              size="small"
              value={replyText}
              onChange={(e) => setReplyText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && replyText.trim()) {
                  e.preventDefault();
                  void handleAcknowledge(replyText);
                }
              }}
              placeholder={t('bot.collab.replyPlaceholder', 'Write a reply…')}
              maxLength={1000}
            />
          ) : null}
          <div {...stylex.props(styles.actions)}>
            {showReplyInput ? (
              <>
                <Button
                  size="small"
                  variant="ghost"
                  onClick={() => {
                    setShowReplyInput(false);
                    setReplyText('');
                  }}
                >
                  {t('common.cancel', 'Cancel')}
                </Button>
                <Button
                  size="small"
                  variant="primary"
                  disabled={!replyText.trim()}
                  onClick={() => void handleAcknowledge(replyText)}
                >
                  <Send size={13} aria-hidden="true" />
                  {t('bot.collab.sendReplyAction', 'Send')}
                </Button>
              </>
            ) : (
              <>
                <Button size="small" variant="ghost" onClick={() => setShowReplyInput(true)}>
                  <Reply size={13} aria-hidden="true" />
                  {t('bot.collab.replyAction', 'Reply')}
                </Button>
                <Button size="small" variant="primary" onClick={() => void handleAcknowledge()}>
                  <Check size={13} aria-hidden="true" />
                  {t('bot.collab.acknowledgeAction', 'Got it')}
                </Button>
              </>
            )}
          </div>
        </>
      ) : request.status === 'pending' && pendingView === 'reply' ? (
        <>
          <Textarea
            autoFocus
            value={replyText}
            onChange={(e) => setReplyText(e.target.value)}
            placeholder={t('bot.collab.replyPlaceholder', 'Write a reply…')}
            aria-label={t('bot.collab.personalReplyAction', 'Reply myself')}
            resize="vertical"
            xstyle={styles.draftTextarea}
          />
          {replyExcess > 0 ? <TextTooLong excess={replyExcess} /> : null}
          <div {...stylex.props(styles.actions)}>
            <Button size="small" variant="ghost" onClick={() => setPendingView('decide')}>
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button
              size="small"
              variant="primary"
              disabled={!replyText.trim() || replyExcess > 0}
              onClick={() => void handlePersonalReply()}
            >
              <Send size={13} aria-hidden="true" />
              {t('bot.collab.sendReplyAction', 'Send')}
            </Button>
          </div>
        </>
      ) : request.status === 'pending' && pendingView === 'decline' ? (
        <>
          <Input
            autoFocus
            type="text"
            size="small"
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            placeholder={t('bot.collab.rejectReasonPlaceholder', 'Optional reason for declining…')}
            maxLength={BOT_COLLAB_REQUEST_REASON_MAX_CHARS}
          />
          <div {...stylex.props(styles.actions)}>
            <Button size="small" variant="ghost" onClick={() => setPendingView('decide')}>
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button size="small" variant="primary" onClick={() => void handleReject()}>
              <X size={13} aria-hidden="true" />
              {t('bot.collab.declineAction', 'Decline')}
            </Button>
          </div>
        </>
      ) : request.status === 'pending' ? (
        <>
          <Textarea
            rows={1}
            value={ownerNote}
            onChange={(e) => setOwnerNote(e.target.value)}
            placeholder={t(
              'bot.collab.ownerNotePlaceholder',
              'Add a note only your assistant sees…'
            )}
            aria-label={t('bot.collab.ownerNoteLabel', 'Note for your assistant')}
            resize="vertical"
            xstyle={styles.noteTextarea}
          />
          {noteExcess > 0 ? <TextTooLong excess={noteExcess} /> : null}
          <div {...stylex.props(styles.privacyHint)}>
            {contextCount > 0
              ? t(
                  'bot.collab.approveContextHint',
                  'Allow sends the reply directly. Includes the last {{count}} messages between you.',
                  { count: contextCount }
                )
              : t('bot.collab.approveHint', 'Allow sends the reply directly.')}
          </div>
          <div {...stylex.props(styles.actions)}>
            <div {...stylex.props(styles.actionPair)}>
              <Button size="small" variant="ghost" onClick={() => setPendingView('decline')}>
                <X size={13} aria-hidden="true" />
                {t('bot.collab.declineAction', 'Decline')}
              </Button>
              <Button size="small" variant="ghost" onClick={() => setPendingView('reply')}>
                <Reply size={13} aria-hidden="true" />
                {t('bot.collab.personalReplyAction', 'Reply myself')}
              </Button>
            </div>
            <div {...stylex.props(styles.actionPair)}>
              <Button
                size="small"
                variant={hasNote ? 'primary' : 'secondary'}
                disabled={noteExcess > 0}
                onClick={() => void handleApprove(true)}
              >
                <Eye size={13} aria-hidden="true" />
                {t('bot.collab.draftFirstAction', 'Draft first')}
              </Button>
              <Button
                size="small"
                variant={hasNote ? 'secondary' : 'primary'}
                disabled={noteExcess > 0}
                onClick={() => void handleApprove(false)}
              >
                <Check size={13} aria-hidden="true" />
                {t('bot.collab.approveAndReplyAction', 'Allow')}
              </Button>
            </div>
          </div>
        </>
      ) : request.status === 'running' ? (
        <div {...stylex.props(styles.runningRow)}>
          <Spinner size="small" />
          <span>{t('bot.collab.ownerRunningHint', 'Working on a reply…')}</span>
        </div>
      ) : (
        <>
          {draftError ? (
            <div {...stylex.props(styles.runningRow)}>
              <span>{draftError}</span>
              <Button size="small" variant="secondary" onClick={() => void fetchDraft()}>
                {t('common.retry', 'Retry')}
              </Button>
            </div>
          ) : !draftLoaded ? (
            <div {...stylex.props(styles.runningRow)}>
              <Spinner size="small" />
              <span>{t('bot.collab.loadingDraft', 'Loading draft…')}</span>
            </div>
          ) : (
            <>
              <Textarea
                value={draftText}
                readOnly={draftTruncated}
                onChange={(e) => setDraftText(e.target.value)}
                aria-label={t('bot.collab.draftEditorLabel', 'Reply draft to send')}
                resize="vertical"
                xstyle={styles.draftTextarea}
              />
              <div {...stylex.props(styles.privacyHint)}>
                {draftTruncated
                  ? t(
                      'bot.collab.draftTruncatedHint',
                      'This draft is too long to edit here. Sending delivers all of it.'
                    )
                  : t('bot.collab.draftPrivacyHint', 'Only you can see this until you send it.')}
              </div>
              <div {...stylex.props(styles.actions)}>
                <Button size="small" variant="ghost" onClick={() => void handleCancelDraft()}>
                  <X size={13} aria-hidden="true" />
                  {t('bot.collab.discardDraftAction', 'Discard & decline')}
                </Button>
                <Button
                  size="small"
                  variant="primary"
                  disabled={!draftText.trim()}
                  onClick={() => void handleSendDraft()}
                >
                  <Send size={13} aria-hidden="true" />
                  {t('bot.collab.sendDraftAction', 'Send reply to {{name}}', {
                    name: requesterName,
                  })}
                </Button>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}

/**
 * Owner-only incoming cross-member request approval stack rendered at the top of
 * the Bot's conversation view. Completely invisible to non-owners and renders
 * nothing when no incoming requests are active.
 */
export function BotCollabApprovalBanner({ bot }: BotCollabApprovalBannerProps) {
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const currentUserId = useWorkspaceLocalAccountId();
  const { members } = useWorkspaceMembers();
  const requestsMap = useWorkspaceBotCollabRequests(bot?.id);

  const isOwner = Boolean(bot && canManageWorkspaceBot(bot, currentUserId));

  const activeIncoming = useMemo(() => {
    if (!isOwner || !currentUserId) return [];
    return Object.values(requestsMap)
      .filter(
        (req) =>
          req.toOwnerUserId === currentUserId &&
          (req.status === 'pending' || req.status === 'running' || req.status === 'draft_ready')
      )
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
  }, [currentUserId, isOwner, requestsMap]);

  if (!bot || !workspaceId || !isOwner || activeIncoming.length === 0) {
    return null;
  }

  return (
    <div {...stylex.props(styles.stack)} data-testid="bot-collab-approval-banner">
      {activeIncoming.map((req) => {
        const requesterName =
          resolveWorkspaceMemberDisplayName(members, req.fromUserId) ||
          req.fromUserName?.trim() ||
          req.fromUserId;
        return (
          <BotCollabIncomingRequestCard
            key={req.id}
            bot={bot}
            request={req}
            requesterName={requesterName}
          />
        );
      })}
    </div>
  );
}
