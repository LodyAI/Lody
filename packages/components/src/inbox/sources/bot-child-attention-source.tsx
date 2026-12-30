import { useRouter } from '@tanstack/react-router';
import { lazy, Suspense, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import coordinatorIdleAvatarUrl from '../../assets/bot-avatar/idle.png';
import { getEffectiveSessionActivitySummary } from '@/components/sessions/session-list-rows';
import { resolveBotAvatarUrl } from '@/hooks/use-workspace-bots-catalog';
import { isSessionInMyScope } from '@/lib/session-visibility';
import { useRegisterInboxSource } from '../inbox-context';
import type { InboxItem } from '../types';
import { useWorkspaceBotSessionIndex } from './shared';

const LazyOffscreenSessionAttentionDetailView = lazy(() =>
  import('./offscreen-session-attention-detail-view').then((m) => ({
    default: m.OffscreenSessionAttentionDetailView,
  }))
);

export function BotChildAttentionSource() {
  const { t } = useTranslation();
  const router = useRouter();
  const {
    allActiveSessions,
    avatarsByBotId,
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
      if (!isFailed && !isWaitingPermission && awaitingUserSince === null) continue;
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
        sourceId: 'bot:child-attention',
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

  useRegisterInboxSource('bot:child-attention', items, { ready: metaReady });
  return null;
}
