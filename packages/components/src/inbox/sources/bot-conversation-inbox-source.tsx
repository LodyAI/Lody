import { isBotSession, readSessionBotContextKind, readSessionBotId } from '@lody/shared';
import { useRouter } from '@tanstack/react-router';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import coordinatorIdleAvatarUrl from '../../assets/bot-avatar/idle.png';
import { getEffectiveSessionActivitySummary } from '@/components/sessions/session-list-rows';
import { useSessionActions } from '@/hooks/use-session-actions';
import { resolveBotAvatarUrl, useWorkspaceBotsCatalog } from '@/hooks/use-workspace-bots-catalog';
import { isSessionInMyScope } from '@/lib/session-visibility';
import { useRegisterInboxSource } from '../inbox-context';
import type { InboxItem } from '../types';
import { useWorkspaceBotSessionIndex } from './shared';

/**
 * Notice-tier Inbox coverage for Bot conversations (main chat and hidden
 * channel contexts) that have unread replies. Action cards and child attention
 * stay in their own higher-priority sources.
 */
export function BotConversationInboxSource() {
  const { t } = useTranslation();
  const router = useRouter();
  const {
    allActiveSessions,
    botsByActiveSessionId,
    childSessionsByParent,
    currentRouteTarget,
    currentUserId,
    liveSessionStatuses,
    metaReady,
    workspaceSlug,
  } = useWorkspaceBotSessionIndex();
  const { allBots, avatarsByBotId } = useWorkspaceBotsCatalog();
  const { markSessionRead } = useSessionActions();

  const items = useMemo<InboxItem[]>(() => {
    if (!currentUserId || !workspaceSlug) return [];
    const out: InboxItem[] = [];
    for (const session of allActiveSessions) {
      if (session.isArchived) continue;
      if (!isSessionInMyScope(session, currentUserId)) continue;
      if (!isBotSession(session)) continue;
      const contextKind = readSessionBotContextKind(session);
      if (contextKind !== 'chat' && contextKind !== 'channel') continue;
      if (session.parentSessionId) continue;
      const activity = getEffectiveSessionActivitySummary(
        session,
        childSessionsByParent,
        liveSessionStatuses
      );
      if (activity.isWorking || !activity.hasUnreadMessages) continue;
      const bot =
        botsByActiveSessionId.get(session.id)?.bot ??
        allBots.find((candidate) => candidate.id === readSessionBotId(session));
      if (!bot) continue;
      const latestAt = activity.latestMessageAt ?? (Date.parse(session.createdAt) || 0);
      const isCurrent = currentRouteTarget === session.id || currentRouteTarget === bot.id;
      const customAvatar = resolveBotAvatarUrl(bot, avatarsByBotId);
      const open = () => {
        void router.navigate({
          to: '/$workspaceName/bots/$botId',
          params: { workspaceName: workspaceSlug, botId: bot.id },
        });
      };
      out.push({
        id: `bot-conversation-unread:${session.id}:${latestAt}`,
        sourceId: 'bot:conversations',
        category: 'bot',
        urgency: 'notice',
        dedupeKey: `bot-conversation-unread:${session.id}`,
        eyebrow: `${bot.name} · ${t('inbox.session.unreadEyebrow', 'Unread reply')}`,
        title: session.title?.trim() || bot.name,
        badge: t('inbox.session.unreadBadge', 'Unread'),
        timestamp: latestAt,
        visual: {
          kind: 'avatar',
          src: customAvatar || coordinatorIdleAvatarUrl,
          cover: Boolean(customAvatar),
        },
        isCurrentContext: isCurrent,
        suppressedFromPeek: isCurrent,
        actions: [
          {
            id: 'mark-read',
            label: t('inbox.session.markRead', 'Mark read'),
            tone: 'ghost',
            onExecute: () => markSessionRead(session.id, activity.latestMessageAt),
          },
        ],
        onOpen: open,
      });
    }
    return out.sort((a, b) => b.timestamp - a.timestamp || a.id.localeCompare(b.id)).slice(0, 20);
  }, [
    allActiveSessions,
    allBots,
    avatarsByBotId,
    botsByActiveSessionId,
    childSessionsByParent,
    currentRouteTarget,
    currentUserId,
    liveSessionStatuses,
    markSessionRead,
    router,
    t,
    workspaceSlug,
  ]);

  useRegisterInboxSource('bot:conversations', items, { ready: metaReady });
  return null;
}
