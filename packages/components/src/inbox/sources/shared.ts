import {
  canDirectChatWorkspaceBot,
  isBotSession,
  isSessionOwnedByBotWorkItems,
  resolveBotChildSessionScopeForUser,
  type BotChildSessionScope,
  type SessionMeta,
  type WorkspaceBot,
} from '@lody/shared';
import { useLocation } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import { useMemo } from 'react';
import { currentWorkspaceSlugAtom } from '@/atoms';
import { docMetaCacheReadyAtom } from '@/atoms/doc-meta';
import { sessionLiveStatusesAtom } from '@/atoms/presence';
import { sessionSendStatesAtom } from '@/atoms/session-send-status';
import { useMySessionScope, useVisibleSessionMetas } from '@/hooks/use-visible-session-metas';
import { useWorkspaceBotsCatalog } from '@/hooks/use-workspace-bots-catalog';

/** Extracts the active session or Bot ID from a workspace route pathname. */
export function extractActiveSessionIdFromPathname(pathname: string): string | null {
  const sessionMatch = pathname.match(/\/sessions\/([^/?#]+)/);
  if (sessionMatch?.[1]) return decodeURIComponent(sessionMatch[1]);
  const botMatch = pathname.match(/\/bots\/([^/?#]+)/);
  if (botMatch?.[1] && botMatch[1] !== 'new') return decodeURIComponent(botMatch[1]);
  return null;
}

/** Returns the first non-empty Markdown line with inline formatting markers stripped. */
export function firstMarkdownLine(raw: string, maxChars?: number): string {
  const first =
    raw
      .split('\n')
      .map((line) => line.replace(/[*_`#>]/g, '').trim())
      .find(Boolean) ?? '';
  if (maxChars !== undefined && first.length > maxChars) {
    return `${first.slice(0, maxChars).trimEnd()}…`;
  }
  return first;
}

export type WorkspaceBotSessionEntry = {
  readonly bot: WorkspaceBot;
  readonly session: SessionMeta;
  readonly childScope: BotChildSessionScope;
};

/**
 * Shared workspace-level session & Bot ownership index used by Inbox sources so
 * route targeting, parent-child grouping, and Bot ownership lookup stay in sync
 * and are memoized independently of high-frequency presence/send-state updates.
 */
export function useWorkspaceBotSessionIndex() {
  const pathname = useLocation({ select: (l) => l.pathname });
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const metaReady = useAtomValue(docMetaCacheReadyAtom);
  const { allActiveSessions } = useVisibleSessionMetas();
  const { bots, avatarsByBotId } = useWorkspaceBotsCatalog();
  const { currentUserId } = useMySessionScope();
  const liveSessionStatuses = useAtomValue(sessionLiveStatusesAtom);
  const sendStates = useAtomValue(sessionSendStatesAtom);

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

  const botIndex = useMemo(() => {
    const sessionsById = new Map<string, SessionMeta>();
    for (const session of allActiveSessions) {
      sessionsById.set(session.id, session);
    }

    const botsByActiveSessionId = new Map<string, WorkspaceBotSessionEntry>();
    const botsById = new Map<string, WorkspaceBotSessionEntry>();
    const allBotOwnedSessionIds = new Set<string>();
    const allBotEntries: WorkspaceBotSessionEntry[] = [];
    const knownBotIds = new Set<string>();

    for (const bot of bots) {
      knownBotIds.add(bot.id);
      if (!currentUserId || !canDirectChatWorkspaceBot(bot, currentUserId)) continue;
      const session = sessionsById.get(bot.activeSessionId) ?? null;
      if (!session) continue;
      const entry: WorkspaceBotSessionEntry = {
        bot,
        session,
        childScope: resolveBotChildSessionScopeForUser(bot, currentUserId),
      };
      allBotOwnedSessionIds.add(session.id);
      allBotEntries.push(entry);
      if (!session.isArchived) {
        botsByActiveSessionId.set(session.id, entry);
        botsById.set(bot.id, entry);
      }
    }

    const findByBotSession = (
      session: SessionMeta,
      candidates: Iterable<WorkspaceBotSessionEntry>
    ): WorkspaceBotSessionEntry | null => {
      for (const candidate of candidates) {
        if (
          isSessionOwnedByBotWorkItems(session, candidate.session.id, undefined, candidate.bot.id)
        ) {
          return candidate;
        }
      }
      return null;
    };

    const findOwnerBot = (session: SessionMeta): WorkspaceBotSessionEntry | null => {
      // Bot-native contexts (main chats, triggers, channels, collab requests) are never worker tasks.
      if (isBotSession(session)) return null;
      if (session.openedByBotId && botsById.has(session.openedByBotId)) {
        return botsById.get(session.openedByBotId)!;
      }
      const directOwnerId = session.openedBySessionId ?? session.parentSessionId;
      if (directOwnerId && botsByActiveSessionId.has(directOwnerId)) {
        return botsByActiveSessionId.get(directOwnerId)!;
      }
      if (botsByActiveSessionId.size === 0) return null;
      return findByBotSession(session, botsByActiveSessionId.values());
    };

    const isBotOwnedSession = (session: SessionMeta): boolean => {
      if (isBotSession(session)) return true;
      if (allBotOwnedSessionIds.has(session.id)) return true;
      if (session.openedByBotId && knownBotIds.has(session.openedByBotId)) return true;
      const directOwnerId = session.openedBySessionId ?? session.parentSessionId;
      if (directOwnerId && allBotOwnedSessionIds.has(directOwnerId)) return true;
      return findByBotSession(session, allBotEntries) !== null;
    };

    return {
      sessionsById,
      botsByActiveSessionId,
      findOwnerBot,
      isBotOwnedSession,
    };
  }, [allActiveSessions, bots, currentUserId]);

  return {
    allActiveSessions,
    avatarsByBotId,
    childSessionsByParent,
    currentRouteTarget,
    currentUserId,
    liveSessionStatuses,
    metaReady,
    sendStates,
    workspaceSlug,
    ...botIndex,
  };
}

export function resolveSessionAttentionState(
  session: Pick<SessionMeta, 'id' | 'awaitingUserSince' | 'createdAt'>,
  activity: { readonly isWaitingPermission: boolean; readonly latestMessageAt?: number },
  sendState: string | null
): {
  readonly awaitingUserSince: number | null;
  readonly isFailed: boolean;
  readonly isWaitingPermission: boolean;
  readonly needsAttention: boolean;
  readonly createdAt: number;
} {
  const awaitingUserSince =
    typeof session.awaitingUserSince === 'number' && session.awaitingUserSince > 0
      ? session.awaitingUserSince
      : null;
  const isFailed = sendState === 'failed';
  const isWaitingPermission = activity.isWaitingPermission;
  return {
    awaitingUserSince,
    isFailed,
    isWaitingPermission,
    needsAttention: isFailed || isWaitingPermission || awaitingUserSince !== null,
    createdAt:
      awaitingUserSince ?? activity.latestMessageAt ?? (Date.parse(session.createdAt) || 0),
  };
}
