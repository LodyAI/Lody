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
  countBotNeedsYouTasks,
  EMPTY_BOT_UNREAD_TRACKER,
  resolveBotSidebarBadgeCount,
  type BotUnreadTrackerMap,
  type BotUnreadTrackerState,
} from './bot-task-board-model';
import type { SidebarSpecialistBotItem } from './sidebar-specialist-bots-section';

interface WorkspaceBotsState {
  primaryBot: WorkspaceBot | null;
  primaryBotAvatarUrl: string | null;
  primaryBotSession: SessionMeta | null;
  primaryBotBadgeCount: number;
  specialistBots: WorkspaceBot[];
  specialistBotItems: SidebarSpecialistBotItem[];
  sharedBots: WorkspaceBot[];
  sharedBotItems: SidebarSpecialistBotItem[];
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
}: {
  enabled: boolean;
  allActiveSessions: readonly SessionMeta[];
  childSessionsByParent: Map<string, SessionMeta[]>;
  currentUserId: string | null | undefined;
  liveSessionStatuses: ReadonlyMap<string, SessionStatus>;
  sendStates: Readonly<Record<string, SessionSendState>>;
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

  const primaryNeedsYouBadge = useMemo(
    () =>
      enabled && primaryBot
        ? countBotNeedsYouTasks({
            sessions: allActiveSessions,
            childSessionsByParent,
            botSessionId: primaryBot.activeSessionId,
            botId: primaryBot.id,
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
      currentUserId,
      liveSessionStatuses,
      memberNameByUserId,
      sendStates,
      sharedBots,
      sharedMemberSessionsByBotId,
      sharedTrackers,
    ]
  );

  return {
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
