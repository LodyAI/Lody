import {
  canManageWorkspaceBot,
  canReadWorkspaceBot,
  findBotMemberChatSession,
  isSessionOwnedByBotWorkItems,
  resolveProjectRepoLabel,
  type SessionMeta,
  type WorkspaceBot,
} from '@lody/shared';
import { useLocation, useRouter } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { currentWorkspaceSlugAtom } from '@/atoms';
import { docMetaCacheReadyAtom } from '@/atoms/doc-meta';
import { sessionLiveStatusesAtom } from '@/atoms/presence';
import { sessionSendStatesAtom } from '@/atoms/session-send-status';
import { extractActiveSessionIdFromPathname } from '@/components/bot/global-needs-you-toast';
import { getEffectiveSessionActivitySummary } from '@/components/sessions/session-list-rows';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useMySessionScope, useVisibleSessionMetas } from '@/hooks/use-visible-session-metas';
import { useWorkspaceBotsCatalog } from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceCatalog } from '@/hooks/use-workspace-catalog';
import { isSessionInMyScope } from '@/lib/session-visibility';
import { useRegisterInboxSource } from '../inbox-context';
import type { InboxItem } from '../types';

const MAX_UNREAD_SESSION_NOTICES = 20;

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
  const pathname = useLocation({ select: (l) => l.pathname });
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const metaReady = useAtomValue(docMetaCacheReadyAtom);
  const { allActiveSessions } = useVisibleSessionMetas();
  const { botWorkItemsByBotId } = useWorkspaceCatalog();
  const { bots } = useWorkspaceBotsCatalog();
  const { currentUserId } = useMySessionScope();
  const liveSessionStatuses = useAtomValue(sessionLiveStatusesAtom);
  const sendStates = useAtomValue(sessionSendStatesAtom);
  const { markSessionRead } = useSessionActions();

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

    const botOwnedSessionIds = new Set<string>();
    const botCandidates: Array<{ bot: WorkspaceBot; session: SessionMeta; isOwner: boolean }> = [];
    for (const bot of bots) {
      if (!canReadWorkspaceBot(bot, currentUserId)) continue;
      const isOwner = canManageWorkspaceBot(bot, currentUserId);
      const session = isOwner
        ? (sessionsById.get(bot.activeSessionId) ?? null)
        : findBotMemberChatSession(allActiveSessions, bot, currentUserId);
      if (!session) continue;
      botOwnedSessionIds.add(session.id);
      botCandidates.push({ bot, session, isOwner });
    }

    const isBotOwnedSession = (session: SessionMeta): boolean => {
      if (botOwnedSessionIds.has(session.id)) return true;
      if (session.openedByBotId && bots.some((b) => b.id === session.openedByBotId)) return true;
      const directOwnerId = session.openedBySessionId ?? session.parentSessionId;
      if (directOwnerId && botOwnedSessionIds.has(directOwnerId)) return true;
      for (const candidate of botCandidates) {
        if (
          isSessionOwnedByBotWorkItems(
            session,
            candidate.session.id,
            candidate.isOwner ? botWorkItemsByBotId?.[candidate.bot.id] : undefined,
            candidate.isOwner ? candidate.bot.id : null
          )
        ) {
          return true;
        }
      }
      return false;
    };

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
    botWorkItemsByBotId,
    bots,
    childSessionsByParent,
    currentRouteTarget,
    currentUserId,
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
