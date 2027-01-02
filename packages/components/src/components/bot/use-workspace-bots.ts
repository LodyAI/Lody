import {
  canAccessBotSessionForUser,
  canDirectChatWorkspaceBot,
  isSharedTeamBot,
  listColleaguePrimaryWorkspaceBots,
  projectBotAttentionSummary,
  readSessionBotTurnState,
  resolveBotChildSessionScopeForUser,
  type BotCollabRequestDoc,
  type SessionMeta,
  type SessionStatus,
  type WorkspaceBot,
} from '@lody/shared';
import { useEffect, useMemo, useState } from 'react';
import { useBotInboxCards } from '@/hooks/use-bot-inbox-cards';
import {
  resolveBotAvatarUrl,
  useAllWorkspaceBotCollabRequests,
  useWorkspaceBotsCatalog,
} from '@/hooks/use-workspace-bots-catalog';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useVisibleLocalProjectsFromMachineIndex } from '@/hooks/use-visible-local-projects';
import type { SessionSendState } from '@/lib/session-send-status';
import { resolveWorkspaceMemberDisplayName } from './bot-collab-request-send';
import {
  advanceBotUnreadTrackers,
  buildBotTaskBoard,
  collectBotNeedsYouTaskSessionIds,
  EMPTY_BOT_UNREAD_TRACKER,
  resolveBotSidebarBadgeCount,
  resolveBotTaskOrigin,
  type BotUnreadTrackerMap,
} from './bot-task-board-model';
import type { BotNavigationItem } from './bot-navigation-list';
import type { SidebarSpecialistBotItem } from './sidebar-specialist-bots-section';

const NO_CONVERSATIONS: BotNavigationItem['conversations'] = Object.freeze([]);

function collectPendingCollabRequestIdsForBot(
  requestsByBotId: Readonly<Record<string, Readonly<Record<string, BotCollabRequestDoc>>>>,
  botId: string,
  currentUserId: string | null | undefined
): string[] {
  if (!currentUserId) return [];
  const reqs = requestsByBotId[botId];
  if (!reqs) return [];
  const ids: string[] = [];
  for (const req of Object.values(reqs)) {
    if (
      req.toOwnerUserId === currentUserId &&
      (req.status === 'pending' || req.status === 'draft_ready')
    ) {
      ids.push(req.id);
    }
  }
  return ids;
}

interface WorkspaceBotsState {
  primaryBot: WorkspaceBot | null;
  primaryBotAvatarUrl: string | null;
  primaryBotBadgeCount: number;
  specialistBots: WorkspaceBot[];
  specialistBotItems: SidebarSpecialistBotItem[];
  sharedBotItems: SidebarSpecialistBotItem[];
  /** Colleagues' Primary Bots, named after the person. */
  colleagueBotItems: SidebarSpecialistBotItem[];
  /** The desktop Bot list; null while `hostedSessions` is not given. */
  navigation: {
    primary: BotNavigationItem | null;
    personal: BotNavigationItem[];
    team: BotNavigationItem[];
    colleagues: BotNavigationItem[];
  } | null;
}

/**
 * Combines first-class `WorkspaceBot` entities from Workspace Flock with their
 * active underlying `SessionMeta` rows (`activeSessionId` for both owned Bots
 * and team-shared Bots) to compute sidebar lists and unread + Needs-You badges.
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
  const { cards: botInboxCards } = useBotInboxCards({ enabled });
  const {
    allBots,
    primaryBot: catalogPrimaryBot,
    specialistBots: catalogSpecialistBots,
    sharedBots: catalogSharedBots,
    avatarsByBotId,
  } = useWorkspaceBotsCatalog();
  const { members } = useWorkspaceMembers();
  const visibleMachineIndex = useVisibleMachineMetas({ includeMachineFlock: false });
  const { projects: visibleLocalProjects } =
    useVisibleLocalProjectsFromMachineIndex(visibleMachineIndex);

  const machineNamesById = useMemo(() => {
    const map = new Map<string, string>();
    for (const [machineId, meta] of visibleMachineIndex.machines) {
      const name = meta.name?.trim();
      if (name) map.set(machineId, name);
    }
    return map;
  }, [visibleMachineIndex.machines]);

  const localProjectNamesByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const [key, entry] of visibleLocalProjects) {
      const name = entry.project.name?.trim();
      if (name) map.set(key, name);
    }
    return map;
  }, [visibleLocalProjects]);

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

  const sessionsById = useMemo(
    () => new Map(allActiveSessions.map((session) => [session.id, session] as const)),
    [allActiveSessions]
  );

  const allBotSessions = useMemo(() => {
    const bots = [...(primaryBot ? [primaryBot] : []), ...specialistBots, ...sharedBots];
    return bots
      .map((bot) => sessionsById.get(bot.activeSessionId))
      .filter((s): s is SessionMeta => s != null);
  }, [primaryBot, sessionsById, sharedBots, specialistBots]);

  const botsById = useMemo(() => {
    const map = new Map<string, WorkspaceBot>();
    if (primaryBot) map.set(primaryBot.id, primaryBot);
    for (const bot of specialistBots) map.set(bot.id, bot);
    for (const bot of sharedBots) map.set(bot.id, bot);
    return map;
  }, [primaryBot, sharedBots, specialistBots]);

  const [unreadTrackers, setUnreadTrackers] = useState<BotUnreadTrackerMap>({});
  useEffect(() => {
    setUnreadTrackers((prev) => advanceBotUnreadTrackers(prev, allBotSessions));
  }, [allBotSessions]);

  const hostedIdsByBotId = useMemo(() => {
    const byBot = new Map<string, Set<string>>();
    for (const [sessionId, botId] of hostedSessions ?? []) {
      const ids = byBot.get(botId);
      if (ids) ids.add(sessionId);
      else byBot.set(botId, new Set([sessionId]));
    }
    return byBot;
  }, [hostedSessions]);

  const primaryBotBadgeCount = useMemo(() => {
    if (!enabled || !primaryBot) return 0;
    const blockedChildSessionIds = collectBotNeedsYouTaskSessionIds({
      sessions: allActiveSessions,
      childSessionsByParent,
      botSessionId: primaryBot.activeSessionId,
      botId: primaryBot.id,
      hostedSessionIds: hostedIdsByBotId.get(primaryBot.id),
      workItems: undefined,
      sessionScope: resolveBotChildSessionScopeForUser(primaryBot, currentUserId),
      liveSessionStatuses,
      sendStates,
    });
    const pendingCollabRequestIds = collectPendingCollabRequestIdsForBot(
      botRequestsByBotId,
      primaryBot.id,
      currentUserId
    );
    const attention = projectBotAttentionSummary({
      botId: primaryBot.id,
      forUserId: currentUserId,
      inboxCards: Object.values(botInboxCards),
      blockedChildSessionIds,
      pendingCollabRequestIds,
    });
    return resolveBotSidebarBadgeCount({
      session: sessionsById.get(primaryBot.activeSessionId) ?? null,
      tracker: unreadTrackers[primaryBot.activeSessionId] ?? EMPTY_BOT_UNREAD_TRACKER,
      needsYouCount: attention.totalNeedsYou,
    });
  }, [
    allActiveSessions,
    botInboxCards,
    botRequestsByBotId,
    childSessionsByParent,
    currentUserId,
    enabled,
    hostedIdsByBotId,
    liveSessionStatuses,
    primaryBot,
    sendStates,
    sessionsById,
    unreadTrackers,
  ]);

  const { specialistBotItems, sharedBotItems } = useMemo(() => {
    const toSidebarItem = (bot: WorkspaceBot, canManage: boolean): SidebarSpecialistBotItem => {
      const blockedChildSessionIds = collectBotNeedsYouTaskSessionIds({
        sessions: allActiveSessions,
        childSessionsByParent,
        botSessionId: bot.activeSessionId,
        botId: bot.id,
        hostedSessionIds: hostedIdsByBotId.get(bot.id),
        workItems: undefined,
        sessionScope: resolveBotChildSessionScopeForUser(bot, currentUserId),
        liveSessionStatuses,
        sendStates,
      });
      const pendingCollabRequestIds = canManage
        ? collectPendingCollabRequestIdsForBot(botRequestsByBotId, bot.id, currentUserId)
        : [];
      const attention = projectBotAttentionSummary({
        botId: bot.id,
        forUserId: currentUserId,
        inboxCards: canManage ? Object.values(botInboxCards) : undefined,
        blockedChildSessionIds,
        pendingCollabRequestIds,
      });
      const badgeCount = resolveBotSidebarBadgeCount({
        session: sessionsById.get(bot.activeSessionId) ?? null,
        tracker: unreadTrackers[bot.activeSessionId] ?? EMPTY_BOT_UNREAD_TRACKER,
        needsYouCount: attention.totalNeedsYou,
      });
      return {
        id: bot.id,
        name: bot.name,
        description: bot.description,
        avatarUrl: resolveBotAvatarUrl(bot, avatarsByBotId),
        isPublic: isSharedTeamBot(bot),
        canManage,
        ...(!canManage ? { ownerLabel: memberNameByUserId.get(bot.ownerUserId) } : {}),
        badgeCount: badgeCount > 0 ? badgeCount : undefined,
      };
    };
    return {
      specialistBotItems: specialistBots.map((bot) => toSidebarItem(bot, true)),
      sharedBotItems: sharedBots.map((bot) => toSidebarItem(bot, false)),
    };
  }, [
    allActiveSessions,
    avatarsByBotId,
    botInboxCards,
    botRequestsByBotId,
    childSessionsByParent,
    currentUserId,
    hostedIdsByBotId,
    liveSessionStatuses,
    memberNameByUserId,
    sendStates,
    sessionsById,
    sharedBots,
    specialistBots,
    unreadTrackers,
  ]);

  const colleagueBotItems = useMemo(
    () =>
      enabled
        ? listColleaguePrimaryWorkspaceBots(allBots, currentUserId).map(
            (bot): SidebarSpecialistBotItem => ({
              id: bot.id,
              name: memberNameByUserId.get(bot.ownerUserId) ?? bot.name,
              description: bot.description,
              avatarUrl: resolveBotAvatarUrl(bot, avatarsByBotId),
              canManage: false,
            })
          )
        : [],
    [allBots, avatarsByBotId, currentUserId, enabled, memberNameByUserId]
  );

  /** The latest text exchanged with each colleague, by their Bot id. */
  const colleaguePreviews = useMemo(() => {
    const byBot = new Map<string, NonNullable<BotNavigationItem['preview']>>();
    if (!currentUserId || !hostedSessions) return byBot;
    const botIdByOwner = new Map(
      listColleaguePrimaryWorkspaceBots(allBots, currentUserId).map((bot) => [
        bot.ownerUserId,
        bot.id,
      ])
    );
    for (const rows of Object.values(botRequestsByBotId)) {
      for (const request of Object.values(rows)) {
        const outgoing = request.fromUserId === currentUserId;
        if (!outgoing && request.toOwnerUserId !== currentUserId) continue;
        const botId = botIdByOwner.get(outgoing ? request.toOwnerUserId : request.fromUserId);
        if (!botId) continue;
        const { at, text } =
          request.status === 'completed' && request.replyText
            ? { at: request.completedAt, text: request.replyText }
            : { at: request.createdAt, text: request.prompt };
        const latest = byBot.get(botId);
        if (!latest || at > latest.at) byBot.set(botId, { at, text });
      }
    }
    return byBot;
  }, [allBots, botRequestsByBotId, currentUserId, hostedSessions]);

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
        sessionScope: resolveBotChildSessionScopeForUser(botsById.get(botId), currentUserId),
        liveSessionStatuses,
        sendStates,
        machineNamesById,
        localProjectNamesByKey,
      });
      byBot.set(
        botId,
        (['needsYou', 'working', 'accepted'] as const).flatMap((bucket) =>
          board[bucket].flatMap((row) =>
            row.members.map(({ session, latestMessageAt }) => {
              const origin =
                resolveBotTaskOrigin(session, { machineNamesById, localProjectNamesByKey }) ??
                row.origin ??
                null;
              return {
                id: session.id,
                title: session.title?.trim() || untitledSession,
                bucket,
                latestMessageAt,
                ...(origin
                  ? {
                      groupKey: `${origin.kind}:${origin.label}`,
                      groupLabel: origin.label,
                      groupKind: origin.kind,
                    }
                  : {}),
              };
            })
          )
        )
      );
    }
    return byBot;
  }, [
    allActiveSessions,
    botsById,
    childSessionsByParent,
    currentUserId,
    enabled,
    hostedSessions,
    liveSessionStatuses,
    localProjectNamesByKey,
    machineNamesById,
    sendStates,
    untitledSession,
  ]);

  const navigation = useMemo<WorkspaceBotsState['navigation']>(() => {
    if (!hostedSessions) return null;
    const toItem = (item: SidebarSpecialistBotItem): BotNavigationItem => {
      const bot = botsById.get(item.id);
      const session = bot && sessionsById.get(bot.activeSessionId);
      const previewSessionId =
        bot &&
        session &&
        canDirectChatWorkspaceBot(bot, currentUserId) &&
        canAccessBotSessionForUser(bot, session, currentUserId).allowed
          ? session.id
          : undefined;
      const activeMeta = bot?.activeSessionId
        ? allActiveSessions.find((s) => s.id === bot.activeSessionId)
        : undefined;
      const botTurn = activeMeta ? readSessionBotTurnState(activeMeta) : null;
      return {
        previewSessionId,
        id: item.id,
        name: item.name,
        description: item.description,
        avatarUrl: item.avatarUrl,
        ownerLabel: item.ownerLabel,
        canManage: item.canManage,
        badgeCount: item.badgeCount,
        ...(botTurn?.turnState ? { turnState: botTurn.turnState } : {}),
        ...(botTurn?.userActionRequired ? { userActionRequired: botTurn.userActionRequired } : {}),
        conversations: conversationsByBotId.get(item.id) ?? NO_CONVERSATIONS,
      };
    };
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
      colleagues: colleagueBotItems.map((item) => ({
        ...toItem(item),
        preview: colleaguePreviews.get(item.id),
      })),
    };
  }, [
    allActiveSessions,
    avatarsByBotId,
    botsById,
    colleagueBotItems,
    colleaguePreviews,
    conversationsByBotId,
    currentUserId,
    sessionsById,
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
    primaryBotBadgeCount,
    specialistBots,
    specialistBotItems,
    sharedBotItems,
    colleagueBotItems,
  };
}
