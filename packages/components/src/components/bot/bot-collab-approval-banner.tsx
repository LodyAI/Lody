import * as stylex from '@stylexjs/stylex';
import {
  canManageWorkspaceBot,
  type BotCollabRequestAction,
  type BotCollabRequestDoc,
  type SessionBotRequestsResponse,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text as textScale } from '@lody/ui/tokens/scales.stylex';
import { useAtomValue } from 'jotai';
import { Check, Eye, Send, ShieldAlert, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { currentWorkspaceIdAtom } from '@/atoms';
import { useWorkspaceBotCollabRequests } from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { sendLocalSessionControl } from '@/lib/electron-ipc-client';
import { toast } from '@/lib/toast';

const WARNING_BG = `color-mix(in oklab, transparent, ${colors.warning} 10%)`;
const WARNING_BORDER = `color-mix(in oklab, transparent, ${colors.warning} 45%)`;
const ACCENT_BG = `color-mix(in oklab, transparent, ${colors.accent} 10%)`;
const ACCENT_BORDER = `color-mix(in oklab, transparent, ${colors.accent} 40%)`;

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
    borderColor: WARNING_BORDER,
    backgroundColor: colors.raisedBackground,
    boxShadow: shadow.card,
  },
  cardDraft: {
    borderColor: ACCENT_BORDER,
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
    backgroundColor: WARNING_BG,
    color: colors.warning,
    flexShrink: 0,
  },
  badgeIconDraft: {
    backgroundColor: ACCENT_BG,
    color: colors.accent,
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
  headerMeta: {
    fontSize: textScale.captionSize,
    lineHeight: textScale.captionLeading,
    color: colors.secondaryLabel,
    flexShrink: 0,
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
  reasonInput: {
    boxSizing: 'border-box',
    width: '100%',
    paddingBlock: 6,
    paddingInline: 10,
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.background,
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: textScale.footnoteSize,
    lineHeight: textScale.footnoteLeading,
    outline: 'none',
  },
  draftTextarea: {
    boxSizing: 'border-box',
    width: '100%',
    minHeight: 88,
    maxHeight: 220,
    resize: 'vertical',
    paddingBlock: 8,
    paddingInline: 10,
    borderRadius: radius.medium,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: colors.background,
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: textScale.subheadlineSize,
    lineHeight: textScale.subheadlineLeading,
    outline: 'none',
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

export interface BotCollabApprovalBannerProps {
  readonly bot: WorkspaceBot | null | undefined;
}

function IncomingRequestItem({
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
  const [draftText, setDraftText] = useState('');
  const [draftLoaded, setDraftLoaded] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);

  const sendAction = useCallback(
    async (action: BotCollabRequestAction): Promise<SessionBotRequestsResponse | null> => {
      const res = await sendLocalSessionControl({
        type: 'session/bot-requests',
        machineId: bot.machineId,
        workspaceId,
        sessionId: bot.activeSessionId,
        action,
      });
      if (!res.ok) {
        toast.error(t('bot.collab.actionFailed', 'Action failed'), {
          description: res.error,
        });
        return null;
      }
      const reply = res.responses.find(
        (item): item is SessionBotRequestsResponse => item.type === 'session/bot-requests_response'
      );
      if (!reply?.ok) {
        toast.error(t('bot.collab.actionFailed', 'Action failed'), {
          description: reply?.error,
        });
        return null;
      }
      return reply;
    },
    [bot.activeSessionId, bot.machineId, t, workspaceId]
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
      setDraftError(
        t('bot.collab.draftLoadFailed', 'Could not load draft from your host machine.')
      );
    }
  }, [bot.id, request.id, sendAction, t]);

  useEffect(() => {
    if (request.status === 'draft_ready' && !draftLoaded && !draftError) {
      void fetchDraft();
    }
  }, [draftError, draftLoaded, fetchDraft, request.status]);

  const handleApprove = async (reviewBeforeSend: boolean) => {
    if (busyAction) return;
    setBusyAction(reviewBeforeSend ? 'draft' : 'approve');
    try {
      await sendAction({
        kind: 'approve',
        toBotId: bot.id,
        requestId: request.id,
        reviewBeforeSend,
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleReject = async () => {
    if (busyAction) return;
    setBusyAction('reject');
    try {
      await sendAction({
        kind: 'reject',
        toBotId: bot.id,
        requestId: request.id,
        ...(rejectReason.trim() ? { reason: rejectReason.trim() } : {}),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSendDraft = async () => {
    if (busyAction || !draftText.trim()) return;
    setBusyAction('send_draft');
    try {
      await sendAction({
        kind: 'send_draft',
        toBotId: bot.id,
        requestId: request.id,
        replyText: draftText.trim(),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancelDraft = async () => {
    if (busyAction) return;
    setBusyAction('cancel_draft');
    try {
      await sendAction({
        kind: 'cancel_draft',
        toBotId: bot.id,
        requestId: request.id,
      });
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div
      data-testid="bot-collab-approval-card"
      data-request-id={request.id}
      data-request-status={request.status}
      {...stylex.props(styles.card, request.status === 'draft_ready' && styles.cardDraft)}
    >
      <div {...stylex.props(styles.header)}>
        <div {...stylex.props(styles.titleGroup)}>
          <span
            {...stylex.props(
              styles.badgeIcon,
              request.status === 'draft_ready' && styles.badgeIconDraft
            )}
            aria-hidden="true"
          >
            {request.status === 'draft_ready' ? <Eye size={13} /> : <ShieldAlert size={13} />}
          </span>
          <span {...stylex.props(styles.headerTitle)}>
            {request.status === 'draft_ready'
              ? t('bot.collab.draftReadyTitle', 'Review reply draft for {{name}}', {
                  name: requesterName,
                })
              : t('bot.collab.incomingTitle', '{{name}} sent a request to your assistant', {
                  name: requesterName,
                })}
          </span>
        </div>
        <span {...stylex.props(styles.headerMeta)}>
          {t('bot.collab.singleUseLabel', 'One-time approval')}
        </span>
      </div>

      <div {...stylex.props(styles.quoteBox)}>{request.prompt}</div>

      {request.status === 'pending' ? (
        <>
          <div {...stylex.props(styles.privacyHint)}>
            {t(
              'bot.collab.approvalPrivacyHint',
              'Nothing has run yet. Approving runs in a fresh isolated session (your private chat history is never shared).'
            )}
          </div>
          {showRejectNote ? (
            <input
              type="text"
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              placeholder={t(
                'bot.collab.rejectReasonPlaceholder',
                'Optional reason for declining…'
              )}
              maxLength={300}
              {...stylex.props(styles.reasonInput)}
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
              {t('bot.collab.draftFirstAction', 'Draft for me first')}
            </Button>
            <Button
              size="small"
              variant="primary"
              disabled={busyAction !== null}
              onClick={() => void handleApprove(false)}
            >
              <Check size={13} aria-hidden="true" />
              {t('bot.collab.approveAndReplyAction', 'Approve & reply')}
            </Button>
          </div>
        </>
      ) : request.status === 'running' ? (
        <div {...stylex.props(styles.runningRow)}>
          <Spinner size="small" />
          <span>
            {t(
              'bot.collab.ownerRunningHint',
              'Generating a reply in an isolated session (your private chat stays untouched)…'
            )}
          </span>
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
              <span>{t('bot.collab.loadingDraft', 'Loading private reply draft…')}</span>
            </div>
          ) : (
            <>
              <textarea
                value={draftText}
                onChange={(e) => setDraftText(e.target.value)}
                aria-label={t('bot.collab.draftEditorLabel', 'Reply draft to send')}
                {...stylex.props(styles.draftTextarea)}
              />
              <div {...stylex.props(styles.privacyHint)}>
                {t(
                  'bot.collab.draftPrivacyHint',
                  'This draft stays private on your machine until you click Send.'
                )}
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
        const matchedMember = members.find((m) => m.userId === req.fromUserId);
        const requesterName =
          matchedMember?.displayName?.trim() ||
          matchedMember?.name?.trim() ||
          req.fromUserName?.trim() ||
          req.fromUserId;
        return (
          <IncomingRequestItem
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
