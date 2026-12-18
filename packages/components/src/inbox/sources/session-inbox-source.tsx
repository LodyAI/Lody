import { resolveProjectRepoLabel, type SessionMeta } from '@lody/shared';
import { useRouter } from '@tanstack/react-router';
import { lazy, Suspense, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { getEffectiveSessionActivitySummary } from '@/components/sessions/session-list-rows';
import { useSessionActions } from '@/hooks/use-session-actions';
import { isSessionInMyScope } from '@/lib/session-visibility';
import { useRegisterInboxSource } from '../inbox-context';
import type { InboxItem } from '../types';
import { useWorkspaceBotSessionIndex } from './shared';

const MAX_UNREAD_SESSION_NOTICES = 20;

const LazyOffscreenSessionAttentionDetailView = lazy(() =>
  import('./offscreen-session-attention-detail-view').then((m) => ({
    default: m.OffscreenSessionAttentionDetailView,
  }))
);

/**
 * Workspace-level Inbox source for ordinary (non-Bot) Sessions:
 * - Action tier (`urgency: 'action'`): permission requests, awaiting user input,
 *   and failed sends.
 * - Notice tier (`urgency: 'notice'`): completed root conversations with unread
 *   replies, with one-click Mark read directly in the Inbox.
 */
export function SessionInboxSource() {
  const { t } = useTranslation();
  const router = useRouter();
  const {
    allActiveSessions,
    childSessionsByParent,
    currentRouteTarget,
    currentUserId,
    isBotOwnedSession,
    liveSessionStatuses,
    metaReady,
    sendStates,
    workspaceSlug,
  } = useWorkspaceBotSessionIndex();
  const { markSessionRead } = useSessionActions();

  const items = useMemo<InboxItem[]>(() => {
    if (!currentUserId || !workspaceSlug) return [];

    const actionOut: InboxItem[] = [];
    const unreadNotices: InboxItem[] = [];

    for (const session of allActiveSessions) {
      if (session.isArchived) continue;
      if (!isSessionInMyScope(session, currentUserId)) continue;
      if (isBotOwnedSession(session)) continue;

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
      const isViewingSession = currentRouteTarget === session.id;
      const repoLabel = resolveProjectRepoLabel(session.project, session.repoFullName);
      const projectTail =
        typeof repoLabel === 'string' && repoLabel.trim()
          ? repoLabel.trim().split('/').pop()
          : undefined;
      const openSession = () => {
        void router.navigate({
          to: '/$workspaceName/sessions/$sessionId',
          params: { workspaceName: workspaceSlug, sessionId: session.id },
        });
      };

      if (isFailed || isWaitingPermission || awaitingUserSince !== null) {
        const createdAt =
          awaitingUserSince ?? activity.latestMessageAt ?? (Date.parse(session.createdAt) || 0);
        const statusLabel = isFailed
          ? t('bot.globalNeedsYouToast.failed', 'Needs attention')
          : t('bot.board.statusPermission', 'Waiting for you to approve a request');

        actionOut.push({
          id: isFailed
            ? `session-failed:${session.id}`
            : `session-await:${session.id}:${awaitingUserSince ?? 'live'}`,
          sourceId: 'session:attention',
          category: 'session',
          urgency: 'action',
          dedupeKey: `session-attention:${session.id}`,
          priority: 0,
          eyebrow: projectTail ? `${projectTail} · ${statusLabel}` : statusLabel,
          title: session.title?.trim() || t('sessions.untitled', 'Untitled session'),
          timestamp: createdAt,
          visual: {
            kind: 'icon',
            icon: isFailed ? 'alert' : 'hand',
            tone: isFailed ? 'danger' : 'warning',
          },
          isCurrentContext: isViewingSession,
          suppressedFromPeek: isViewingSession,
          onOpen: openSession,
          ...(!isFailed
            ? {
                renderDetail: ({ close }) => (
                  <Suspense fallback={null}>
                    <LazyOffscreenSessionAttentionDetailView
                      session={session}
                      onOpenSession={() => {
                        close();
                        openSession();
                      }}
                    />
                  </Suspense>
                ),
              }
            : {}),
        });
        continue;
      }

      // Notice tier: completed root conversations with unread replies.
      const extra = session as SessionMeta & { agentManaged?: unknown };
      if (
        session.parentSessionId ||
        session.isTabClosed ||
        isViewingSession ||
        activity.isWorking ||
        !activity.hasUnreadMessages ||
        extra.agentManaged === true
      ) {
        continue;
      }

      const latestAt = activity.latestMessageAt ?? (Date.parse(session.createdAt) || 0);
      const unreadEyebrow = t('inbox.session.unreadEyebrow', 'Unread reply');
      unreadNotices.push({
        id: `session-unread:${session.id}:${latestAt}`,
        sourceId: 'session:attention',
        category: 'session',
        urgency: 'notice',
        eyebrow: projectTail ? `${projectTail} · ${unreadEyebrow}` : unreadEyebrow,
        title: session.title?.trim() || t('sessions.untitled', 'Untitled session'),
        badge: t('inbox.session.unreadBadge', 'Unread'),
        timestamp: latestAt,
        visual: {
          kind: 'icon',
          icon: 'message',
          tone: 'accent',
        },
        actions: [
          {
            id: 'mark-read',
            label: t('inbox.session.markRead', 'Mark read'),
            tone: 'ghost',
            onExecute: () => markSessionRead(session.id, activity.latestMessageAt),
          },
        ],
        onOpen: openSession,
      });
    }

    unreadNotices.sort((a, b) => b.timestamp - a.timestamp || a.id.localeCompare(b.id));
    return [...actionOut, ...unreadNotices.slice(0, MAX_UNREAD_SESSION_NOTICES)];
  }, [
    allActiveSessions,
    childSessionsByParent,
    currentRouteTarget,
    currentUserId,
    isBotOwnedSession,
    liveSessionStatuses,
    markSessionRead,
    router,
    sendStates,
    t,
    workspaceSlug,
  ]);

  useRegisterInboxSource('session:attention', items, { ready: metaReady });
  return null;
}
