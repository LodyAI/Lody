import * as stylex from '@stylexjs/stylex';
import {
  canManageWorkspaceBot,
  resolveBotCollabRequestKind,
  type BotCollabRequestAction,
  type BotCollabRequestDoc,
  type SessionBotRequestsResponse,
  type WorkspaceBot,
  type WorkspaceId,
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
import { useWorkspaceBotCollabRequests } from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { resolveWorkspaceMemberDisplayName } from './bot-collab-request-send';
import { sendBotCollabRequestAction } from './bot-collab-shared';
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

export function BotCollabIncomingRequestCard({
  bot,
  workspaceId,
  request,
  requesterName,
}: {
  bot: WorkspaceBot;
  workspaceId: WorkspaceId;
  request: BotCollabRequestDoc;
  requesterName: string;
}) {
  const { t } = useTranslation();
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [showRejectNote, setShowRejectNote] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [showReplyInput, setShowReplyInput] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [draftText, setDraftText] = useState('');
  const [draftLoaded, setDraftLoaded] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);

  const sendAction = useCallback(
    (action: BotCollabRequestAction): Promise<SessionBotRequestsResponse | null> =>
      sendBotCollabRequestAction({ bot, workspaceId, action, t }),
    [bot, t, workspaceId]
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

  const runBusyAction = async (key: string, action: BotCollabRequestAction) => {
    if (busyAction) return;
    setBusyAction(key);
    try {
      await sendAction(action);
    } finally {
      setBusyAction(null);
    }
  };

  const handleApprove = (reviewBeforeSend: boolean) =>
    runBusyAction(reviewBeforeSend ? 'draft' : 'approve', {
      kind: 'approve',
      toBotId: bot.id,
      requestId: request.id,
      reviewBeforeSend,
    });

  const handleAcknowledge = (directReply?: string) =>
    runBusyAction('acknowledge', {
      kind: 'acknowledge',
      toBotId: bot.id,
      requestId: request.id,
      ...(directReply?.trim() ? { replyText: directReply.trim() } : {}),
    });

  const handleReject = () =>
    runBusyAction('reject', {
      kind: 'reject',
      toBotId: bot.id,
      requestId: request.id,
      ...(rejectReason.trim() ? { reason: rejectReason.trim() } : {}),
    });

  const handleSendDraft = () => {
    const replyText = draftText.trim();
    if (!replyText) return;
    return runBusyAction('send_draft', {
      kind: 'send_draft',
      toBotId: bot.id,
      requestId: request.id,
      replyText,
    });
  };

  const handleCancelDraft = () =>
    runBusyAction('cancel_draft', {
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
        useAccentTone ? botSurface.borderAccent : botSurface.borderWarning
      )}
    >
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

      <div {...stylex.props(styles.quoteBox)}>{request.prompt}</div>

      {request.status === 'pending' && isNotify ? (
        <>
          {showReplyInput ? (
            <Input
              type="text"
              size="small"
              value={replyText}
              onChange={(e) => setReplyText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && replyText.trim() && busyAction === null) {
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
                  disabled={busyAction !== null}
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
                  disabled={busyAction !== null || !replyText.trim()}
                  onClick={() => void handleAcknowledge(replyText)}
                >
                  <Send size={13} aria-hidden="true" />
                  {t('bot.collab.sendReplyAction', 'Send')}
                </Button>
              </>
            ) : (
              <>
                <Button
                  size="small"
                  variant="ghost"
                  disabled={busyAction !== null}
                  onClick={() => setShowReplyInput(true)}
                >
                  <Reply size={13} aria-hidden="true" />
                  {t('bot.collab.replyAction', 'Reply')}
                </Button>
                <Button
                  size="small"
                  variant="primary"
                  disabled={busyAction !== null}
                  onClick={() => void handleAcknowledge()}
                >
                  <Check size={13} aria-hidden="true" />
                  {t('bot.collab.acknowledgeAction', 'Got it')}
                </Button>
              </>
            )}
          </div>
        </>
      ) : request.status === 'pending' ? (
        <>
          {showRejectNote ? (
            <Input
              type="text"
              size="small"
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              placeholder={t(
                'bot.collab.rejectReasonPlaceholder',
                'Optional reason for declining…'
              )}
              maxLength={300}
            />
          ) : null}
          <div {...stylex.props(styles.actions)}>
            {!showRejectNote ? (
              <Button
                size="small"
                variant="ghost"
                disabled={busyAction !== null}
                onClick={() => setShowRejectNote(true)}
              >
                {t('bot.collab.declineWithNote', 'Decline with note')}
              </Button>
            ) : null}
            <Button
              size="small"
              variant="ghost"
              disabled={busyAction !== null}
              onClick={() => void handleReject()}
            >
              <X size={13} aria-hidden="true" />
              {t('bot.collab.declineAction', 'Decline')}
            </Button>
            <Button
              size="small"
              variant="secondary"
              disabled={busyAction !== null}
              onClick={() => void handleApprove(true)}
            >
              <Eye size={13} aria-hidden="true" />
              {t('bot.collab.draftFirstAction', 'Draft first')}
            </Button>
            <Button
              size="small"
              variant="primary"
              disabled={busyAction !== null}
              onClick={() => void handleApprove(false)}
            >
              <Check size={13} aria-hidden="true" />
              {t('bot.collab.approveAndReplyAction', 'Allow')}
            </Button>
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
                onChange={(e) => setDraftText(e.target.value)}
                aria-label={t('bot.collab.draftEditorLabel', 'Reply draft to send')}
                resize="vertical"
                xstyle={styles.draftTextarea}
              />
              <div {...stylex.props(styles.privacyHint)}>
                {t('bot.collab.draftPrivacyHint', 'Only you can see this until you send it.')}
              </div>
              <div {...stylex.props(styles.actions)}>
                <Button
                  size="small"
                  variant="ghost"
                  disabled={busyAction !== null}
                  onClick={() => void handleCancelDraft()}
                >
                  <X size={13} aria-hidden="true" />
                  {t('bot.collab.discardDraftAction', 'Discard & decline')}
                </Button>
                <Button
                  size="small"
                  variant="primary"
                  disabled={busyAction !== null || !draftText.trim()}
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
  const workspaceId = useAtomValue(currentWorkspaceIdAtom) as WorkspaceId | null;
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
            workspaceId={workspaceId}
            request={req}
            requesterName={requesterName}
          />
        );
      })}
    </div>
  );
}
