import {
  canManageWorkspaceBot,
  canReadWorkspaceBot,
  findBotMemberChatSession,
  isBotSession,
  isSessionOwnedByBotWorkItems,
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
import { useWorkspaceCatalog } from '@/hooks/use-workspace-catalog';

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
  readonly isOwner: boolean;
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
  const { botWorkItemsByBotId } = useWorkspaceCatalog();
  const { bots } = useWorkspaceBotsCatalog();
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
      if (!currentUserId || !canReadWorkspaceBot(bot, currentUserId)) continue;
      const isOwner = canManageWorkspaceBot(bot, currentUserId);
      const session = isOwner
        ? (sessionsById.get(bot.activeSessionId) ?? null)
        : findBotMemberChatSession(allActiveSessions, bot, currentUserId);
      if (!session) continue;
      const entry: WorkspaceBotSessionEntry = { bot, session, isOwner };
      allBotOwnedSessionIds.add(session.id);
      allBotEntries.push(entry);
      if (!session.isArchived) {
        botsByActiveSessionId.set(session.id, entry);
        botsById.set(bot.id, entry);
      }
    }

    const findByWorkItems = (
      session: SessionMeta,
      candidates: Iterable<WorkspaceBotSessionEntry>
    ): WorkspaceBotSessionEntry | null => {
      for (const candidate of candidates) {
        if (
          isSessionOwnedByBotWorkItems(
            session,
            candidate.session.id,
            candidate.isOwner ? botWorkItemsByBotId?.[candidate.bot.id] : undefined,
            candidate.isOwner ? candidate.bot.id : null
          )
        ) {
          return candidate;
        }
      }
      return null;
    };

    const findOwnerBot = (session: SessionMeta): WorkspaceBotSessionEntry | null => {
      if (session.openedByBotId && botsById.has(session.openedByBotId)) {
        return botsById.get(session.openedByBotId)!;
      }
      const directOwnerId = session.openedBySessionId ?? session.parentSessionId;
      if (directOwnerId && botsByActiveSessionId.has(directOwnerId)) {
        return botsByActiveSessionId.get(directOwnerId)!;
      }
      if (botsByActiveSessionId.size === 0) return null;
      return findByWorkItems(session, botsByActiveSessionId.values());
    };

    const isBotOwnedSession = (session: SessionMeta): boolean => {
      if (isBotSession(session)) return true;
      if (allBotOwnedSessionIds.has(session.id)) return true;
      if (session.openedByBotId && knownBotIds.has(session.openedByBotId)) return true;
      const directOwnerId = session.openedBySessionId ?? session.parentSessionId;
      if (directOwnerId && allBotOwnedSessionIds.has(directOwnerId)) return true;
      return findByWorkItems(session, allBotEntries) !== null;
    };

    return {
      sessionsById,
      botsByActiveSessionId,
      findOwnerBot,
      isBotOwnedSession,
    };
  }, [allActiveSessions, botWorkItemsByBotId, bots, currentUserId]);

  return {
    allActiveSessions,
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
