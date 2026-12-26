import { readSessionPendingDecision, type WorkspaceBot } from '@lody/shared';
import { useRouter } from '@tanstack/react-router';
import { lazy, Suspense, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import coordinatorIdleAvatarUrl from '../../assets/bot-avatar/idle.png';
import type { PendingBotDecisionItem } from '@/components/bot/bot-action-engine';
import { useBotConversation } from '@/components/bot/bot-conversation';
import { getEffectiveSessionActivitySummary } from '@/components/sessions/session-list-rows';
import {
  resolveBotAvatarUrl,
  useWorkspaceBotsCatalog,
} from '@/hooks/use-workspace-bots-catalog';
import { isSessionInMyScope } from '@/lib/session-visibility';
import { useRegisterInboxSource } from '../inbox-context';
import type { InboxItem } from '../types';
import { firstMarkdownLine, useWorkspaceBotSessionIndex } from './shared';

const LazyActiveBotDecisionDetailView = lazy(() =>
  import('./bot-decision-detail-view').then((m) => ({ default: m.ActiveBotDecisionDetailView }))
);

const LazyOffscreenBotDecisionDetailView = lazy(() =>
  import('./offscreen-bot-decision-detail-view').then((m) => ({
    default: m.OffscreenBotDecisionDetailView,
  }))
);

const LazyOffscreenSessionAttentionDetailView = lazy(() =>
  import('./offscreen-session-attention-detail-view').then((m) => ({
    default: m.OffscreenSessionAttentionDetailView,
  }))
);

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
  const { avatarsByBotId } = useWorkspaceBotsCatalog();

  const sourceId = bot ? `bot:active-decisions:${bot.id}` : 'bot:active-decisions:none';
  const replacesDedupeKeys = useMemo(() => (bot ? [`bot-decision:${bot.id}`] : undefined), [bot]);

  const items = useMemo<InboxItem[]>(() => {
    if (!bot) return [];
    const customAvatarUrl = resolveBotAvatarUrl(bot, avatarsByBotId);
    const botAvatar = customAvatarUrl || coordinatorIdleAvatarUrl;
    const eyebrowBase = `${bot.name} · ${t('bot.needsYouIsland.peekEyebrow', 'Needs your call')}`;

    return pendingItems.map((item) => {
      const linkedTask = item.card.linkedTasks[0];
      const taskTitle =
        linkedTask?.workItemTitle?.trim() || linkedTask?.session?.title?.trim() || null;
      const summaryLine = firstMarkdownLine(item.bubbleBody) || item.card.title;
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
        title: taskTitle ?? summaryLine,
        subtitle: taskTitle ? summaryLine : undefined,
        timestamp,
        visual: {
          kind: 'avatar',
          src: botAvatar,
          cover: Boolean(customAvatarUrl),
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
        detailTitle: taskTitle ?? item.card.title,
        renderDetail: ({ backToList }) => (
          <Suspense fallback={null}>
            <LazyActiveBotDecisionDetailView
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
          </Suspense>
        ),
      };
    });
  }, [avatarsByBotId, bot, coordinator, onJumpToTurn, pendingItems, sourceId, t]);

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
  const {
    allActiveSessions,
    avatarsByBotId,
    botsByActiveSessionId,
    childSessionsByParent,
    currentRouteTarget,
    currentUserId,
    findOwnerBot,
    liveSessionStatuses,
    metaReady,
    sendStates,
    workspaceSlug,
  } = useWorkspaceBotSessionIndex();

  const items = useMemo<InboxItem[]>(() => {
    if (!currentUserId || !workspaceSlug) return [];

    const out: InboxItem[] = [];

    // 1. Metadata-level pending decision cards across all Bots.
    for (const { bot, session: botSession } of botsByActiveSessionId.values()) {
      const pendingDecision = readSessionPendingDecision(botSession);
      if (!pendingDecision) continue;
      const lastReadAt = typeof botSession.lastReadAt === 'number' ? botSession.lastReadAt : 0;
      if (pendingDecision.at <= lastReadAt) continue;

      const isCurrent = currentRouteTarget === bot.id || currentRouteTarget === botSession.id;
      const decisionTitle = pendingDecision.title || botSession.title?.trim() || bot.name;
      const openBot = () => {
        void router.navigate({
          to: '/$workspaceName/bots/$botId',
          params: { workspaceName: workspaceSlug, botId: bot.id },
        });
      };
      const customBotAvatar = resolveBotAvatarUrl(bot, avatarsByBotId);
      out.push({
        id: `bot-decision-meta:${bot.id}:${pendingDecision.at}`,
        sourceId: 'bot:metadata',
        category: 'bot',
        urgency: 'action',
        dedupeKey: `bot-decision:${bot.id}`,
        priority: 0,
        eyebrow: `${bot.name} · ${t('bot.needsYouIsland.peekEyebrow', 'Needs your call')}`,
        title: decisionTitle,
        timestamp: pendingDecision.at,
        visual: {
          kind: 'avatar',
          src: customBotAvatar || coordinatorIdleAvatarUrl,
          cover: Boolean(customBotAvatar),
        },
        isCurrentContext: isCurrent,
        suppressedFromPeek: isCurrent,
        onOpen: openBot,
        detailTitle: decisionTitle,
        renderDetail: ({ backToList, close }) => (
          <Suspense fallback={null}>
            <LazyOffscreenBotDecisionDetailView
              bot={bot}
              session={botSession}
              pendingDecisionAt={pendingDecision.at}
              workspaceSlug={workspaceSlug}
              onOpenBot={() => {
                close();
                openBot();
              }}
              onDone={backToList}
              onClose={close}
            />
          </Suspense>
        ),
      });
    }

    // 2. Bot-owned child tasks waiting on permission, user reply, or failed send.
    for (const session of allActiveSessions) {
      if (session.isArchived) continue;
      if (!isSessionInMyScope(session, currentUserId)) continue;

      const ownerBot = findOwnerBot(session);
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

      const openTarget = () => {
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
      };

      const targetBotAvatar = resolveBotAvatarUrl(targetBot, avatarsByBotId);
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
          src: targetBotAvatar || coordinatorIdleAvatarUrl,
          cover: Boolean(targetBotAvatar),
        },
        isCurrentContext: isViewingTask || isViewingBot,
        suppressedFromPeek: isViewingTask,
        onOpen: openTarget,
        ...(!isFailed
          ? {
              renderDetail: ({ close }) => (
                <Suspense fallback={null}>
                  <LazyOffscreenSessionAttentionDetailView
                    session={session}
                    onOpenSession={() => {
                      close();
                      openTarget();
                    }}
                  />
                </Suspense>
              ),
            }
          : {}),
      });
    }

    return out;
  }, [
    allActiveSessions,
    avatarsByBotId,
    botsByActiveSessionId,
    childSessionsByParent,
    currentRouteTarget,
    currentUserId,
    findOwnerBot,
    liveSessionStatuses,
    router,
    sendStates,
    t,
    workspaceSlug,
  ]);

  useRegisterInboxSource('bot:metadata', items, { ready: metaReady });
  return null;
}
