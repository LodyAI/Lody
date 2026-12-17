import * as stylex from '@stylexjs/stylex';
import {
  canManageWorkspaceBot,
  canReadWorkspaceBot,
  findBotMemberChatSession,
  isSessionOwnedByBotWorkItems,
  readSessionPendingDecision,
  type BotActionSpec,
  type SessionMeta,
  type WorkspaceBot,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { field } from '@lody/ui/field/field.tokens.stylex';
import { Spinner } from '@lody/ui/spinner';
import { Textarea } from '@lody/ui/textarea';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { useLocation, useRouter } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import { ArrowUp, Clock } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import coordinatorIdleAvatarUrl from '../../assets/bot-avatar/idle.png';
import { currentWorkspaceSlugAtom } from '@/atoms';
import { docMetaCacheReadyAtom } from '@/atoms/doc-meta';
import { sessionLiveStatusesAtom } from '@/atoms/presence';
import { sessionSendStatesAtom } from '@/atoms/session-send-status';
import { MarkdownRenderer } from '@/components/ai-gui/markdown-renderer';
import { BotDecisionOptionsList } from '@/components/bot/bot-action-bar';
import type { PendingBotDecisionItem } from '@/components/bot/bot-action-engine';
import { useBotConversation } from '@/components/bot/bot-conversation';
import { formatTaskNumber } from '@/components/bot/bot-task-board';
import { extractActiveSessionIdFromPathname } from '@/components/bot/global-needs-you-toast';
import { getEffectiveSessionActivitySummary } from '@/components/sessions/session-list-rows';
import { useMySessionScope, useVisibleSessionMetas } from '@/hooks/use-visible-session-metas';
import { useWorkspaceBotsCatalog } from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceCatalog } from '@/hooks/use-workspace-catalog';
import { isImeComposingKeyboardEvent } from '@/lib/ime';
import { isSessionInMyScope } from '@/lib/session-visibility';
import { useRegisterInboxSource } from '../inbox-context';
import type { InboxItem } from '../types';

const FIELD_FOCUS_RING = `inset 0 0 0 ${field.ringWidth} ${field.ring}`;

const detailStyles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  body: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    overflowY: 'auto',
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    paddingBlock: 14,
    paddingInline: space[4],
  },
  quoteBox: {
    boxSizing: 'border-box',
    maxHeight: 152,
    overflowY: 'auto',
    paddingInlineStart: space[3],
    borderInlineStartWidth: 2,
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: colors.separator,
    color: colors.label,
    minWidth: 0,
  },
  composerSection: {
    flexShrink: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: space[1.5],
    paddingTop: space[3],
    paddingBottom: 10,
    paddingInline: space[4],
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
    backgroundColor: colors.elevatedBackground,
  },
  composerShell: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'flex-end',
    gap: space[2],
    width: '100%',
    minWidth: 0,
    paddingBlock: 4,
    paddingInlineStart: space[3],
    paddingInlineEnd: 4,
    borderRadius: radius.medium,
    cornerShape: corner.round,
    backgroundColor: field.background,
    boxShadow: {
      default: field.well,
      ':focus-within': FIELD_FOCUS_RING,
    },
    cursor: 'text',
    transitionProperty: 'box-shadow',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  composerField: {
    flex: 1,
    minWidth: 0,
    minHeight: 28,
    maxHeight: 96,
    paddingBlock: 4,
    paddingInline: 0,
    color: colors.label,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 400,
    letterSpacing: 'normal',
  },
  footerBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    minHeight: 24,
  },
  dismissButton: {
    marginInlineStart: -8,
    color: { default: colors.secondaryLabel, ':hover': colors.label },
  },
  footerHint: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
    userSelect: 'none',
  },
  spinner: {
    width: 14,
    height: 14,
  },
});

const firstReadableLine = (body: string): string =>
  body
    .split('\n')
    .map((line) => line.replace(/[*_`#>]/g, '').trim())
    .find(Boolean) ?? '';

/**
 * Rich inline detail renderer for a pending Bot decision inside the Global
 * Inbox panel. Lets the user pick an option, type a custom reply, or dismiss
 * without switching views.
 */
function ActiveBotDecisionDetailView({
  item,
  onSelectAction,
  onDismiss,
  onSubmitFeedback,
  onResolved,
}: {
  item: PendingBotDecisionItem;
  onSelectAction?: (action: BotActionSpec) => Promise<void> | void;
  onDismiss?: () => Promise<void> | void;
  onSubmitFeedback?: (feedback: string) => Promise<boolean> | boolean;
  onResolved: () => void;
}) {
  const { t } = useTranslation();
  const [inFlightActionId, setInFlightActionId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [prevItemKey, setPrevItemKey] = useState(item.key);
  if (prevItemKey !== item.key) {
    setPrevItemKey(item.key);
    setDraft('');
  }
  const [isSubmittingReply, setIsSubmittingReply] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    if (el.scrollHeight > 0) {
      el.style.height = `${Math.min(el.scrollHeight, 96)}px`;
    }
  }, [draft, item.key]);

  const handleSelectAction = (action: BotActionSpec) => {
    if (!onSelectAction) return;
    setInFlightActionId(action.id);
    Promise.resolve(onSelectAction(action))
      .then(() => {
        onResolved();
      })
      .catch((error: unknown) => {
        console.error('Failed to execute inbox bot action', error);
      })
      .finally(() => {
        setInFlightActionId((prev) => (prev === action.id ? null : prev));
      });
  };

  const handleDismiss = () => {
    if (!onDismiss) return;
    setInFlightActionId('__dismiss__');
    Promise.resolve(onDismiss())
      .then(() => {
        onResolved();
      })
      .catch((error: unknown) => {
        console.error('Failed to dismiss inbox bot decision', error);
      })
      .finally(() => {
        setInFlightActionId((prev) => (prev === '__dismiss__' ? null : prev));
      });
  };

  const handleSubmit = async () => {
    if (!onSubmitFeedback) return;
    const trimmed = draft.trim();
    if (!trimmed || isSubmittingReply) return;
    setIsSubmittingReply(true);
    try {
      const ok = await onSubmitFeedback(trimmed);
      if (ok) {
        setDraft('');
        onResolved();
      }
    } finally {
      setIsSubmittingReply(false);
    }
  };

  return (
    <div {...stylex.props(detailStyles.root)}>
      <div {...stylex.props(detailStyles.body)}>
        <div {...stylex.props(detailStyles.quoteBox)} data-coordinator-island-quote="">
          <MarkdownRenderer text={item.bubbleBody} size="sm" isStreaming={false} flush />
        </div>
        <BotDecisionOptionsList
          layout="list"
          actions={item.card.actions}
          inFlightId={inFlightActionId}
          onSelectAction={onSelectAction ? handleSelectAction : undefined}
        />
      </div>

      <div {...stylex.props(detailStyles.composerSection)}>
        <div
          onClick={() => textareaRef.current?.focus()}
          {...stylex.props(detailStyles.composerShell)}
        >
          <Textarea
            ref={textareaRef}
            appearance="bare"
            resize="none"
            focusRing={false}
            rows={1}
            value={draft}
            disabled={isSubmittingReply || Boolean(inFlightActionId)}
            placeholder={t(
              'bot.needsYouIsland.inputPlaceholder',
              'None of these? Type your own reply to this message…'
            )}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !isImeComposingKeyboardEvent(event)) {
                event.preventDefault();
                void handleSubmit();
              }
            }}
            xstyle={detailStyles.composerField}
          />
          <Button
            icon
            size="small"
            shape="pill"
            variant="primary"
            disabled={!draft.trim() || isSubmittingReply || Boolean(inFlightActionId)}
            onClick={(event) => {
              event.stopPropagation();
              void handleSubmit();
            }}
            title={t('bot.needsYouIsland.sendReply', 'Send reply')}
            aria-label={t('bot.needsYouIsland.sendReply', 'Send reply')}
          >
            {isSubmittingReply ? (
              <Spinner label={null} {...stylex.props(detailStyles.spinner)} />
            ) : (
              <ArrowUp size={14} aria-hidden="true" />
            )}
          </Button>
        </div>
        <div {...stylex.props(detailStyles.footerBar)}>
          {onDismiss ? (
            <Button
              size="small"
              variant="ghost"
              disabled={Boolean(inFlightActionId) || isSubmittingReply}
              data-coordinator-card-dismiss=""
              onClick={(event) => {
                event.stopPropagation();
                handleDismiss();
              }}
              xstyle={detailStyles.dismissButton}
            >
              <Clock size={13} aria-hidden="true" />
              {t('bot.card.skipForNow', 'Not now')}
            </Button>
          ) : (
            <span />
          )}
          <span {...stylex.props(detailStyles.footerHint)}>
            {t('bot.needsYouIsland.enterToSend', 'Enter to send')}
          </span>
        </div>
      </div>
    </div>
  );
}

/**
 * Route-level bridge used inside `BotChatSurface` to contribute the active
 * Bot's full-history interactive decision cards into the Global Inbox,
 * superseding the coarser workspace metadata entry for the same Bot.
 * Returns true when connected to an InboxProvider.
 */
export function useRegisterActiveBotInboxDecisions(options: {
  bot: WorkspaceBot | null | undefined;
  pendingItems: readonly PendingBotDecisionItem[];
  onJumpToTurn?: (turnId: string) => void;
}): boolean {
  const { bot, pendingItems, onJumpToTurn } = options;
  const { t } = useTranslation();
  const coordinator = useBotConversation();

  const sourceId = bot ? `bot:active-decisions:${bot.id}` : 'bot:active-decisions:none';
  const replacesDedupeKeys = useMemo(() => (bot ? [`bot-decision:${bot.id}`] : undefined), [bot]);

  const items = useMemo<InboxItem[]>(() => {
    if (!bot) return [];
    const botAvatar = bot.avatarUrl || coordinatorIdleAvatarUrl;
    const eyebrowBase = `${bot.name} · ${t('bot.needsYouIsland.peekEyebrow', 'Needs your call')}`;

    return pendingItems.map((item) => {
      const linkedTask = item.card.linkedTasks[0];
      const taskNum = linkedTask ? formatTaskNumber(linkedTask.taskNumber) : null;
      const taskTitle =
        linkedTask?.workItemTitle?.trim() || linkedTask?.session?.title?.trim() || null;
      const summaryLine = firstReadableLine(item.bubbleBody) || item.card.title;
      const timestamp =
        typeof item.createdAt === 'number' && Number.isFinite(item.createdAt)
          ? item.createdAt
          : Date.now();

      return {
        id: `bot-decision-active:${bot.id}:${item.key}`,
        sourceId,
        category: 'bot',
        urgency: 'action',
        priority: 20,
        eyebrow: eyebrowBase,
        title: taskTitle ? `${taskNum ? `${taskNum} ` : ''}${taskTitle}` : summaryLine,
        subtitle: taskTitle ? summaryLine : undefined,
        badge: taskNum && !taskTitle ? taskNum : undefined,
        timestamp,
        visual: {
          kind: 'avatar',
          src: botAvatar,
          cover: Boolean(bot.avatarUrl),
        },
        isCurrentContext: true,
        suppressedFromPeek: false,
        openLabel: t('bot.needsYouIsland.jumpToMessage', 'Jump to message'),
        onOpen: onJumpToTurn ? () => onJumpToTurn(item.turnId) : undefined,
        onDismiss: coordinator?.onDismissBubbleCard
          ? () =>
              coordinator.onDismissBubbleCard!({
                turnId: item.turnId,
                bubbleId: item.bubbleId,
              })
          : undefined,
        detailEyebrow: eyebrowBase,
        detailTitle: taskTitle ? `${taskNum ? `${taskNum} ` : ''}${taskTitle}` : item.card.title,
        renderDetail: ({ backToList }) => (
          <ActiveBotDecisionDetailView
            item={item}
            onSelectAction={
              coordinator?.onExecuteBubbleAction
                ? (action) =>
                    coordinator.onExecuteBubbleAction!({
                      turnId: item.turnId,
                      bubbleId: item.bubbleId,
                      bubbleBody: item.bubbleBody,
                      bubbleReplyTo: item.bubbleReplyTo,
                      activeThreadRootId: coordinator.activeThreadRootId,
                      cardKind: item.card.kind,
                      action,
                    })
                : undefined
            }
            onDismiss={
              coordinator?.onDismissBubbleCard
                ? () =>
                    coordinator.onDismissBubbleCard!({
                      turnId: item.turnId,
                      bubbleId: item.bubbleId,
                    })
                : undefined
            }
            onSubmitFeedback={
              coordinator?.onSubmitCardFeedback
                ? (feedback) =>
                    coordinator.onSubmitCardFeedback!({
                      turnId: item.turnId,
                      bubbleId: item.bubbleId,
                      cardTitle: item.card.title,
                      bubbleBody: item.bubbleBody,
                      bubbleReplyTo: item.bubbleReplyTo,
                      activeThreadRootId: coordinator.activeThreadRootId,
                      feedback,
                    })
                : undefined
            }
            onResolved={backToList}
          />
        ),
      };
    });
  }, [bot, coordinator, onJumpToTurn, pendingItems, sourceId, t]);

  return useRegisterInboxSource(sourceId, items, {
    enabled: Boolean(bot),
    replacesDedupeKeys,
  });
}

/**
 * Workspace-level Bot Inbox source: projects pending decision cards and
 * blocked/failed worker tasks across ALL primary and specialist/team Bots
 * from lightweight metadata without mounting off-screen Bot transcripts.
 */
export function BotMetadataInboxSource() {
  const { t } = useTranslation();
  const router = useRouter();
  const pathname = useLocation({ select: (l) => l.pathname });
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const metaReady = useAtomValue(docMetaCacheReadyAtom);
  const { allActiveSessions } = useVisibleSessionMetas();
  const { botWorkItemsByBotId } = useWorkspaceCatalog();
  const { bots } = useWorkspaceBotsCatalog();
  const { currentUserId } = useMySessionScope();
  const liveSessionStatuses = useAtomValue(sessionLiveStatusesAtom);
  const sendStates = useAtomValue(sessionSendStatesAtom);

  const currentRouteTarget = useMemo(
    () => extractActiveSessionIdFromPathname(pathname),
    [pathname]
  );

  const childSessionsByParent = useMemo(() => {
    const map = new Map<string, SessionMeta[]>();
    for (const session of allActiveSessions) {
      if (!session.parentSessionId) continue;
      const list = map.get(session.parentSessionId);
      if (list) list.push(session);
      else map.set(session.parentSessionId, [session]);
    }
    return map;
  }, [allActiveSessions]);

  const items = useMemo<InboxItem[]>(() => {
    if (!currentUserId || !workspaceSlug) return [];

    const sessionsById = new Map<string, SessionMeta>();
    for (const session of allActiveSessions) {
      sessionsById.set(session.id, session);
    }

    const botsByActiveSessionId = new Map<
      string,
      { bot: WorkspaceBot; session: SessionMeta; isOwner: boolean }
    >();
    const botsById = new Map<
      string,
      { bot: WorkspaceBot; session: SessionMeta; isOwner: boolean }
    >();

    for (const bot of bots) {
      if (!canReadWorkspaceBot(bot, currentUserId)) continue;
      const isOwner = canManageWorkspaceBot(bot, currentUserId);
      const session = isOwner
        ? (sessionsById.get(bot.activeSessionId) ?? null)
        : findBotMemberChatSession(allActiveSessions, bot, currentUserId);
      if (!session || session.isArchived) continue;
      const entry = { bot, session, isOwner };
      botsByActiveSessionId.set(session.id, entry);
      botsById.set(bot.id, entry);
    }

    const out: InboxItem[] = [];

    // 1. Metadata-level pending decision cards across all Bots.
    for (const { bot, session: botSession } of botsByActiveSessionId.values()) {
      const pendingDecision = readSessionPendingDecision(botSession);
      if (!pendingDecision) continue;
      const lastReadAt = typeof botSession.lastReadAt === 'number' ? botSession.lastReadAt : 0;
      if (pendingDecision.at <= lastReadAt) continue;

      const isCurrent = currentRouteTarget === bot.id || currentRouteTarget === botSession.id;
      out.push({
        id: `bot-decision-meta:${bot.id}:${pendingDecision.at}`,
        sourceId: 'bot:metadata',
        category: 'bot',
        urgency: 'action',
        dedupeKey: `bot-decision:${bot.id}`,
        priority: 0,
        eyebrow: `${bot.name} · ${t('bot.needsYouIsland.peekEyebrow', 'Needs your call')}`,
        title: pendingDecision.title || botSession.title?.trim() || bot.name,
        timestamp: pendingDecision.at,
        visual: {
          kind: 'avatar',
          src: bot.avatarUrl || coordinatorIdleAvatarUrl,
          cover: Boolean(bot.avatarUrl),
        },
        isCurrentContext: isCurrent,
        suppressedFromPeek: isCurrent,
        onOpen: () => {
          void router.navigate({
            to: '/$workspaceName/bots/$botId',
            params: { workspaceName: workspaceSlug, botId: bot.id },
          });
        },
      });
    }

    // 2. Bot-owned child tasks waiting on permission, user reply, or failed send.
    for (const session of allActiveSessions) {
      if (session.isArchived) continue;
      if (!isSessionInMyScope(session, currentUserId)) continue;

      let ownerBot: { bot: WorkspaceBot; session: SessionMeta } | null = null;
      if (session.openedByBotId && botsById.has(session.openedByBotId)) {
        ownerBot = botsById.get(session.openedByBotId)!;
      } else {
        const directOwnerId = session.openedBySessionId ?? session.parentSessionId;
        if (directOwnerId && botsByActiveSessionId.has(directOwnerId)) {
          ownerBot = botsByActiveSessionId.get(directOwnerId)!;
        } else if (botsByActiveSessionId.size > 0) {
          for (const candidate of botsByActiveSessionId.values()) {
            if (
              isSessionOwnedByBotWorkItems(
                session,
                candidate.session.id,
                candidate.isOwner ? botWorkItemsByBotId?.[candidate.bot.id] : undefined,
                candidate.isOwner ? candidate.bot.id : null
              )
            ) {
              ownerBot = candidate;
              break;
            }
          }
        }
      }

      if (!ownerBot) continue;

      const activity = getEffectiveSessionActivitySummary(
        session,
        childSessionsByParent,
        liveSessionStatuses
      );
      const sendState = sendStates[session.id] ?? null;
      const awaitingUserSince =
        typeof session.awaitingUserSince === 'number' && session.awaitingUserSince > 0
          ? session.awaitingUserSince
          : null;
      const isFailed = sendState === 'failed';
      const isWaitingPermission = activity.isWaitingPermission;

      if (!isFailed && !isWaitingPermission && awaitingUserSince === null) {
        continue;
      }

      const createdAt =
        awaitingUserSince ?? activity.latestMessageAt ?? (Date.parse(session.createdAt) || 0);
      const isViewingTask = currentRouteTarget === session.id;
      const isViewingBot =
        currentRouteTarget === ownerBot.bot.id || currentRouteTarget === ownerBot.session.id;
      const targetBot = ownerBot.bot;
      const isBotMainSession = session.id === ownerBot.session.id;

      out.push({
        id: isFailed
          ? `bot-task-failed:${session.id}`
          : `bot-task-await:${session.id}:${awaitingUserSince ?? 'live'}`,
        sourceId: 'bot:metadata',
        category: 'bot',
        urgency: 'action',
        dedupeKey: `session-attention:${session.id}`,
        priority: 10,
        eyebrow: `${targetBot.name} · ${
          isFailed
            ? t('bot.globalNeedsYouToast.failed', 'Needs attention')
            : t('bot.board.statusPermission', 'Waiting for you to approve a request')
        }`,
        title: session.title?.trim() || t('sessions.untitled', 'Untitled session'),
        timestamp: createdAt,
        visual: {
          kind: 'avatar',
          src: targetBot.avatarUrl || coordinatorIdleAvatarUrl,
          cover: Boolean(targetBot.avatarUrl),
        },
        isCurrentContext: isViewingTask || isViewingBot,
        suppressedFromPeek: isViewingTask,
        onOpen: () => {
          if (isBotMainSession) {
            void router.navigate({
              to: '/$workspaceName/bots/$botId',
              params: { workspaceName: workspaceSlug, botId: targetBot.id },
            });
            return;
          }
          void router.navigate({
            to: '/$workspaceName/sessions/$sessionId',
            params: { workspaceName: workspaceSlug, sessionId: session.id },
          });
        },
      });
    }

    return out;
  }, [
    allActiveSessions,
    botWorkItemsByBotId,
    bots,
    childSessionsByParent,
    currentRouteTarget,
    currentUserId,
    liveSessionStatuses,
    router,
    sendStates,
    t,
    workspaceSlug,
  ]);

  useRegisterInboxSource('bot:metadata', items, { ready: metaReady });
  return null;
}
