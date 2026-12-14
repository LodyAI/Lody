import {
  readSessionBotProfile,
  type SessionBotProfile,
  type SessionMeta,
  type SessionStatus,
} from '@lody/shared';
import { useEffect, useMemo, useState } from 'react';
import type { SessionSendState } from '@/lib/session-send-status';
import {
  advanceBotUnreadTracker,
  advanceBotUnreadTrackers,
  countBotNeedsYouTasks,
  EMPTY_BOT_UNREAD_TRACKER,
  findWorkspaceBotSession,
  listWorkspaceSpecialistBotSessions,
  resolveBotSidebarBadgeCount,
  type BotUnreadTrackerMap,
  type BotUnreadTrackerState,
} from './project-board-model';
import type { SidebarSpecialistBotItem } from './sidebar-specialist-bots-section';

export interface WorkspaceBotsState {
  primaryBotSession: SessionMeta | null;
  primaryBotProfile: SessionBotProfile | null;
  primaryBotBadgeCount: number;
  specialistBotSessions: SessionMeta[];
  specialistBotItems: SidebarSpecialistBotItem[];
}

/**
 * Discovers the current user's primary Bot and specialist Bots in the workspace
 * and computes their unread + Needs-You sidebar badges outside the generic
 * session sidebar.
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
  const primaryBotSession = useMemo(
    () => (enabled ? findWorkspaceBotSession(allActiveSessions, currentUserId) : null),
    [allActiveSessions, currentUserId, enabled]
  );

  const primaryBotProfile = useMemo(
    () => (primaryBotSession ? readSessionBotProfile(primaryBotSession) : null),
    [primaryBotSession]
  );

  const specialistBotSessions = useMemo(
    () => (enabled ? listWorkspaceSpecialistBotSessions(allActiveSessions, currentUserId) : []),
    [allActiveSessions, currentUserId, enabled]
  );

  const [primaryTracker, setPrimaryTracker] =
    useState<BotUnreadTrackerState>(EMPTY_BOT_UNREAD_TRACKER);
  useEffect(() => {
    setPrimaryTracker((prev) => advanceBotUnreadTracker(prev, primaryBotSession));
  }, [primaryBotSession]);

  const [specialistTrackers, setSpecialistTrackers] = useState<BotUnreadTrackerMap>({});
  useEffect(() => {
    setSpecialistTrackers((prev) => advanceBotUnreadTrackers(prev, specialistBotSessions));
  }, [specialistBotSessions]);

  const primaryNeedsYouBadge = useMemo(
    () =>
      enabled
        ? countBotNeedsYouTasks({
            sessions: allActiveSessions,
            childSessionsByParent,
            botSessionId: primaryBotSession?.id ?? null,
            currentUserId,
            liveSessionStatuses,
            sendStates,
          })
        : 0,
    [
      allActiveSessions,
      childSessionsByParent,
      currentUserId,
      enabled,
      liveSessionStatuses,
      primaryBotSession?.id,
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
      specialistBotSessions.map((session) => {
        const profile = readSessionBotProfile(session);
        const needsYou = countBotNeedsYouTasks({
          sessions: allActiveSessions,
          childSessionsByParent,
          botSessionId: session.id,
          currentUserId,
          liveSessionStatuses,
          sendStates,
        });
        const badgeCount = resolveBotSidebarBadgeCount({
          session,
          tracker: specialistTrackers[session.id] ?? EMPTY_BOT_UNREAD_TRACKER,
          needsYouCount: needsYou,
        });
        return {
          id: session.id,
          name: profile?.name ?? session.title ?? 'Bot',
          description: profile?.description,
          avatarUrl: profile?.avatarUrl ?? null,
          isPublic: profile?.visibility === 'workspace',
          badgeCount: badgeCount > 0 ? badgeCount : undefined,
        };
      }),
    [
      allActiveSessions,
      childSessionsByParent,
      currentUserId,
      liveSessionStatuses,
      sendStates,
      specialistBotSessions,
      specialistTrackers,
    ]
  );

  return {
    primaryBotSession,
    primaryBotProfile,
    primaryBotBadgeCount,
    specialistBotSessions,
    specialistBotItems,
  };
}
