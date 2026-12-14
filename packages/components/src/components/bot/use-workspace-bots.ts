import type { SessionMeta, SessionStatus, WorkspaceBot } from '@lody/shared';
import { useEffect, useMemo, useState } from 'react';
import { useWorkspaceCatalog } from '@/hooks/use-workspace-catalog';
import { useWorkspaceBotsCatalog } from '@/hooks/use-workspace-bots-catalog';
import type { SessionSendState } from '@/lib/session-send-status';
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

export interface WorkspaceBotsState {
  primaryBot: WorkspaceBot | null;
  primaryBotSession: SessionMeta | null;
  primaryBotBadgeCount: number;
  specialistBots: WorkspaceBot[];
  specialistBotItems: SidebarSpecialistBotItem[];
}

/**
 * Combines first-class `WorkspaceBot` entities from Workspace Flock with their
 * active underlying `SessionMeta` rows to compute unread + Needs-You sidebar badges.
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
  const { botWorkItemsByBotId } = useWorkspaceCatalog();
  const { primaryBot: catalogPrimaryBot, specialistBots: catalogSpecialistBots } =
    useWorkspaceBotsCatalog();

  const primaryBot = enabled ? catalogPrimaryBot : null;
  const specialistBots = useMemo(
    () => (enabled ? catalogSpecialistBots : []),
    [catalogSpecialistBots, enabled]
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

  const [primaryTracker, setPrimaryTracker] =
    useState<BotUnreadTrackerState>(EMPTY_BOT_UNREAD_TRACKER);
  useEffect(() => {
    setPrimaryTracker((prev) => advanceBotUnreadTracker(prev, primaryBotSession));
  }, [primaryBotSession]);

  const [specialistTrackers, setSpecialistTrackers] = useState<BotUnreadTrackerMap>({});
  useEffect(() => {
    setSpecialistTrackers((prev) => advanceBotUnreadTrackers(prev, specialistActiveSessions));
  }, [specialistActiveSessions]);

  const primaryNeedsYouBadge = useMemo(
    () =>
      enabled && primaryBot
        ? countBotNeedsYouTasks({
            sessions: allActiveSessions,
            childSessionsByParent,
            botSessionId: primaryBot.activeSessionId,
            botId: primaryBot.id,
            workItems: botWorkItemsByBotId[primaryBot.id],
            currentUserId,
            liveSessionStatuses,
            sendStates,
          })
        : 0,
    [
      allActiveSessions,
      botWorkItemsByBotId,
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
        const needsYou = countBotNeedsYouTasks({
          sessions: allActiveSessions,
          childSessionsByParent,
          botSessionId: bot.activeSessionId,
          botId: bot.id,
          workItems: botWorkItemsByBotId[bot.id],
          currentUserId,
          liveSessionStatuses,
          sendStates,
        });
        const badgeCount = resolveBotSidebarBadgeCount({
          session: activeSession,
          tracker: specialistTrackers[bot.activeSessionId] ?? EMPTY_BOT_UNREAD_TRACKER,
          needsYouCount: needsYou,
        });
        return {
          id: bot.id,
          name: bot.name,
          description: bot.description,
          avatarUrl: bot.avatarUrl ?? null,
          isPublic: bot.visibility === 'workspace',
          badgeCount: badgeCount > 0 ? badgeCount : undefined,
        };
      }),
    [
      allActiveSessions,
      botWorkItemsByBotId,
      childSessionsByParent,
      currentUserId,
      liveSessionStatuses,
      sendStates,
      sessionsById,
      specialistBots,
      specialistTrackers,
    ]
  );

  return {
    primaryBot,
    primaryBotSession,
    primaryBotBadgeCount,
    specialistBots,
    specialistBotItems,
  };
}
