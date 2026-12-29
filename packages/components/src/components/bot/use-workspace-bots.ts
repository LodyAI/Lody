import {
  findBotMemberChatSession,
  type SessionMeta,
  type SessionStatus,
  type WorkspaceBot,
} from '@lody/shared';
import { useEffect, useMemo, useState } from 'react';
import {
  resolveBotAvatarUrl,
  useAllWorkspaceBotCollabRequests,
  useWorkspaceBotsCatalog,
} from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import type { SessionSendState } from '@/lib/session-send-status';
import { resolveWorkspaceMemberDisplayName } from './bot-collab-request-send';
import {
  advanceBotUnreadTracker,
  advanceBotUnreadTrackers,
  buildBotTaskBoard,
  countBotNeedsYouTasks,
  EMPTY_BOT_UNREAD_TRACKER,
  resolveBotSidebarBadgeCount,
  type BotUnreadTrackerMap,
  type BotUnreadTrackerState,
} from './bot-task-board-model';
import type { BotNavigationItem } from './bot-navigation-list';
import type { SidebarSpecialistBotItem } from './sidebar-specialist-bots-section';

const NO_CONVERSATIONS: BotNavigationItem['conversations'] = Object.freeze([]);

interface WorkspaceBotsState {
  primaryBot: WorkspaceBot | null;
  primaryBotAvatarUrl: string | null;
  primaryBotSession: SessionMeta | null;
  primaryBotBadgeCount: number;
  specialistBots: WorkspaceBot[];
  specialistBotItems: SidebarSpecialistBotItem[];
  sharedBots: WorkspaceBot[];
  sharedBotItems: SidebarSpecialistBotItem[];
  /** The desktop Bot list; null while `hostedSessions` is not given. */
  navigation: {
    primary: BotNavigationItem | null;
    personal: BotNavigationItem[];
    team: BotNavigationItem[];
  } | null;
}

/**
 * Combines first-class `WorkspaceBot` entities from Workspace Flock with their
 * active underlying `SessionMeta` rows (own `activeSessionId` for owned Bots,
 * per-member chat session for teammates' shared Bots) to compute sidebar lists
 * and unread + Needs-You badges.
 */
export function useWorkspaceBots({
  enabled,
  allActiveSessions,
  childSessionsByParent,
  currentUserId,
  liveSessionStatuses,
  sendStates,
  hostedSessions = null,
  untitledSession = '',
}: {
  enabled: boolean;
  allActiveSessions: readonly SessionMeta[];
  childSessionsByParent: Map<string, SessionMeta[]>;
  currentUserId: string | null | undefined;
  liveSessionStatuses: ReadonlyMap<string, SessionStatus>;
  sendStates: Readonly<Record<string, SessionSendState>>;
  /** Placement from `useBotHostedSessions`, when the Bot list shows conversations. */
  hostedSessions?: ReadonlyMap<string, string> | null;
  untitledSession?: string;
}): WorkspaceBotsState {
  const botRequestsByBotId = useAllWorkspaceBotCollabRequests(enabled);
  const {
    primaryBot: catalogPrimaryBot,
    specialistBots: catalogSpecialistBots,
    sharedBots: catalogSharedBots,
    avatarsByBotId,
  } = useWorkspaceBotsCatalog();
  const { members } = useWorkspaceMembers();

  const memberNameByUserId = useMemo(() => {
    const map = new Map<string, string>();
    for (const member of members) {
      const label = resolveWorkspaceMemberDisplayName([member], member.userId);
      if (label) map.set(member.userId, label);
    }
    return map;
  }, [members]);

  const primaryBot = enabled ? catalogPrimaryBot : null;
  const specialistBots = useMemo(
    () => (enabled ? catalogSpecialistBots : []),
    [catalogSpecialistBots, enabled]
  );
  const sharedBots = useMemo(
    () => (enabled ? catalogSharedBots : []),
    [catalogSharedBots, enabled]
  );

  const sessionsById = useMemo(() => {
    const map = new Map<string, SessionMeta>();
    for (const session of allActiveSessions) {
      map.set(session.id, session);
    }
    return map;
  }, [allActiveSessions]);

  const primaryBotSession = primaryBot
    ? (sessionsById.get(primaryBot.activeSessionId) ?? null)
    : null;

  const specialistActiveSessions = useMemo(
    () =>
      specialistBots
        .map((bot) => sessionsById.get(bot.activeSessionId))
        .filter((s): s is SessionMeta => s != null),
    [sessionsById, specialistBots]
  );

  const sharedMemberSessionsByBotId = useMemo(() => {
    const map = new Map<string, SessionMeta>();
    for (const bot of sharedBots) {
      const memberSession = findBotMemberChatSession(allActiveSessions, bot, currentUserId);
      if (memberSession) {
        map.set(bot.id, memberSession);
      }
    }
    return map;
  }, [allActiveSessions, currentUserId, sharedBots]);

  const sharedActiveSessions = useMemo(
    () => Array.from(sharedMemberSessionsByBotId.values()),
    [sharedMemberSessionsByBotId]
  );

  const [primaryTracker, setPrimaryTracker] =
    useState<BotUnreadTrackerState>(EMPTY_BOT_UNREAD_TRACKER);
  useEffect(() => {
    setPrimaryTracker((prev) => advanceBotUnreadTracker(prev, primaryBotSession));
  }, [primaryBotSession]);

  const [specialistTrackers, setSpecialistTrackers] = useState<BotUnreadTrackerMap>({});
  useEffect(() => {
    setSpecialistTrackers((prev) => advanceBotUnreadTrackers(prev, specialistActiveSessions));
  }, [specialistActiveSessions]);

  const [sharedTrackers, setSharedTrackers] = useState<BotUnreadTrackerMap>({});
  useEffect(() => {
    setSharedTrackers((prev) => advanceBotUnreadTrackers(prev, sharedActiveSessions));
  }, [sharedActiveSessions]);

  const countPendingCollabRequestsForBot = (botId: string): number => {
    if (!currentUserId) return 0;
    const reqs = botRequestsByBotId[botId];
    if (!reqs) return 0;
    let count = 0;
    for (const req of Object.values(reqs)) {
      if (
        req.toOwnerUserId === currentUserId &&
        (req.status === 'pending' || req.status === 'draft_ready')
      ) {
        count += 1;
      }
    }
    return count;
  };

  const hostedIdsByBotId = useMemo(() => {
    const byBot = new Map<string, Set<string>>();
    for (const [sessionId, botId] of hostedSessions ?? []) {
      const ids = byBot.get(botId);
      if (ids) ids.add(sessionId);
      else byBot.set(botId, new Set([sessionId]));
    }
    return byBot;
  }, [hostedSessions]);

  const primaryNeedsYouBadge = useMemo(
    () =>
      enabled && primaryBot
        ? countBotNeedsYouTasks({
            sessions: allActiveSessions,
            childSessionsByParent,
            botSessionId: primaryBot.activeSessionId,
            botId: primaryBot.id,
            hostedSessionIds: hostedIdsByBotId.get(primaryBot.id),
            workItems: undefined,
            currentUserId,
            liveSessionStatuses,
            sendStates,
          }) + countPendingCollabRequestsForBot(primaryBot.id)
        : 0,
    [
      allActiveSessions,
      botRequestsByBotId,
      childSessionsByParent,
      hostedIdsByBotId,
      currentUserId,
      enabled,
      liveSessionStatuses,
      primaryBot,
      sendStates,
    ]
  );

  const primaryBotBadgeCount = useMemo(
    () =>
      enabled
        ? resolveBotSidebarBadgeCount({
            session: primaryBotSession,
            tracker: primaryTracker,
            needsYouCount: primaryNeedsYouBadge,
          })
        : 0,
    [enabled, primaryBotSession, primaryNeedsYouBadge, primaryTracker]
  );

  const specialistBotItems = useMemo<SidebarSpecialistBotItem[]>(
    () =>
      specialistBots.map((bot) => {
        const activeSession = sessionsById.get(bot.activeSessionId) ?? null;
        const needsYou =
          countBotNeedsYouTasks({
            sessions: allActiveSessions,
            childSessionsByParent,
            botSessionId: bot.activeSessionId,
            botId: bot.id,
            hostedSessionIds: hostedIdsByBotId.get(bot.id),
            workItems: undefined,
            currentUserId,
            liveSessionStatuses,
            sendStates,
          }) + countPendingCollabRequestsForBot(bot.id);
        const badgeCount = resolveBotSidebarBadgeCount({
          session: activeSession,
          tracker: specialistTrackers[bot.activeSessionId] ?? EMPTY_BOT_UNREAD_TRACKER,
          needsYouCount: needsYou,
        });
        return {
          id: bot.id,
          name: bot.name,
          description: bot.description,
          avatarUrl: resolveBotAvatarUrl(bot, avatarsByBotId),
          isPublic: bot.visibility === 'workspace',
          canManage: true,
          badgeCount: badgeCount > 0 ? badgeCount : undefined,
        };
      }),
    [
      allActiveSessions,
      avatarsByBotId,
      botRequestsByBotId,
      childSessionsByParent,
      hostedIdsByBotId,
      currentUserId,
      liveSessionStatuses,
      sendStates,
      sessionsById,
      specialistBots,
      specialistTrackers,
    ]
  );

  const sharedBotItems = useMemo<SidebarSpecialistBotItem[]>(
    () =>
      sharedBots.map((bot) => {
        const memberSession = sharedMemberSessionsByBotId.get(bot.id) ?? null;
        const needsYou = memberSession
          ? countBotNeedsYouTasks({
              sessions: allActiveSessions,
              childSessionsByParent,
              botSessionId: memberSession.id,
              botId: null,
              hostedSessionIds: hostedIdsByBotId.get(bot.id),
              workItems: undefined,
              currentUserId,
              liveSessionStatuses,
              sendStates,
            })
          : 0;
        const badgeCount = memberSession
          ? resolveBotSidebarBadgeCount({
              session: memberSession,
              tracker: sharedTrackers[memberSession.id] ?? EMPTY_BOT_UNREAD_TRACKER,
              needsYouCount: needsYou,
            })
          : 0;
        return {
          id: bot.id,
          name: bot.name,
          description: bot.description,
          avatarUrl: resolveBotAvatarUrl(bot, avatarsByBotId),
          isPublic: true,
          canManage: false,
          ownerLabel: memberNameByUserId.get(bot.ownerUserId),
          badgeCount: badgeCount > 0 ? badgeCount : undefined,
        };
      }),
    [
      allActiveSessions,
      avatarsByBotId,
      childSessionsByParent,
      hostedIdsByBotId,
      currentUserId,
      liveSessionStatuses,
      memberNameByUserId,
      sendStates,
      sharedBots,
      sharedMemberSessionsByBotId,
      sharedTrackers,
    ]
  );

  const conversationsByBotId = useMemo(() => {
    const byBot = new Map<string, BotNavigationItem['conversations']>();
    if (!enabled || !hostedSessions) return byBot;
    const sessionsByBot = new Map<string, SessionMeta[]>();
    for (const session of allActiveSessions) {
      const botId = hostedSessions.get(session.id);
      if (!botId) continue;
      const list = sessionsByBot.get(botId);
      if (list) list.push(session);
      else sessionsByBot.set(botId, [session]);
    }
    for (const [botId, sessions] of sessionsByBot) {
      const board = buildBotTaskBoard({
        sessions,
        childSessionsByParent,
        coordinatorSessionId: null,
        hostedSessionIds: new Set(sessions.map((session) => session.id)),
        currentUserId,
        liveSessionStatuses,
        sendStates,
      });
      byBot.set(
        botId,
        (['needsYou', 'working', 'review', 'accepted'] as const).flatMap((bucket) =>
          board[bucket].flatMap((row) =>
            row.members.map(({ session }) => ({
              id: session.id,
              title: session.title?.trim() || untitledSession,
              bucket,
            }))
          )
        )
      );
    }
    return byBot;
  }, [
    allActiveSessions,
    childSessionsByParent,
    currentUserId,
    enabled,
    hostedSessions,
    liveSessionStatuses,
    sendStates,
    untitledSession,
  ]);

  const navigation = useMemo<WorkspaceBotsState['navigation']>(() => {
    if (!hostedSessions) return null;
    const toItem = (item: SidebarSpecialistBotItem): BotNavigationItem => ({
      id: item.id,
      name: item.name,
      description: item.description,
      avatarUrl: item.avatarUrl,
      ownerLabel: item.ownerLabel,
      canManage: item.canManage,
      badgeCount: item.badgeCount,
      conversations: conversationsByBotId.get(item.id) ?? NO_CONVERSATIONS,
    });
    return {
      primary: primaryBot
        ? toItem({
            id: primaryBot.id,
            name: primaryBot.name,
            description: primaryBot.description,
            avatarUrl: resolveBotAvatarUrl(primaryBot, avatarsByBotId),
            // Its settings open from its own page.
            canManage: false,
            badgeCount: primaryBotBadgeCount > 0 ? primaryBotBadgeCount : undefined,
          })
        : null,
      personal: specialistBotItems.filter((item) => !item.isPublic).map(toItem),
      team: [...specialistBotItems.filter((item) => item.isPublic), ...sharedBotItems].map(toItem),
    };
  }, [
    avatarsByBotId,
    conversationsByBotId,
    hostedSessions,
    primaryBot,
    primaryBotBadgeCount,
    sharedBotItems,
    specialistBotItems,
  ]);

  return {
    navigation,
    primaryBot,
    primaryBotAvatarUrl: resolveBotAvatarUrl(primaryBot, avatarsByBotId),
    primaryBotSession,
    primaryBotBadgeCount,
    specialistBots,
    specialistBotItems,
    sharedBots,
    sharedBotItems,
  };
}
