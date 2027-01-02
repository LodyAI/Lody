import {
  canManageWorkspaceBot,
  findPrimaryWorkspaceBot,
  findWorkspaceBotBySessionId,
  listAccessibleWorkspaceBots,
  listSharedSpecialistWorkspaceBots,
  listSpecialistWorkspaceBots,
  mergeBotCollabRequests,
  readSessionBotId,
  toBotProfile,
  type BotAvatarRow,
  type BotBoardDoc,
  type BotCollabRequestDoc,
  type BotId,
  type BotProfile,
  type BotTicketDoc,
  type BotWorkItemDoc,
  type SessionId,
  type SessionMeta,
  type WorkspaceBot,
} from '@lody/shared';
import { useAtomValue } from 'jotai';
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useWorkspaceCatalogSelector } from '@/hooks/use-workspace-catalog';
import {
  botAvatarsRoom,
  botBoardsRoom,
  botCollabHistoryRoom,
  botRequestsRoom,
  botTicketsRoom,
  botWorkItemsRoom,
  EMPTY_BOT_AVATAR_ROWS,
  EMPTY_BOT_BOARDS,
  EMPTY_BOT_REQUESTS,
  EMPTY_BOT_REQUESTS_BY_BOT,
  EMPTY_BOT_TICKETS,
  EMPTY_BOT_WORK_ITEMS,
  type BotRoom,
} from '@/lib/bot-flock-rooms';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import {
  writeWorkspaceBot,
  writeWorkspaceBotTicket,
  writeWorkspaceBotWorkItem,
} from '@/lib/workspace-catalog-write';

const subscribeToNothing = () => () => {};

/** Opens `room` while mounted. `null` opens nothing; pass a memoized room. */
function useBotRoom<T>(room: BotRoom<T> | null, empty: T): T {
  const getSnapshot = () => (room ? room.getSnapshot() : empty);
  // Messages are also rendered statically, which reads the second snapshot.
  return useSyncExternalStore(room?.subscribe ?? subscribeToNothing, getSnapshot, getSnapshot);
}

/** Whether `sessionId` is the current user's own Primary Bot conversation. */
export function isOwnPrimaryBotSession(
  bot: WorkspaceBot | null | undefined,
  sessionId: string | null | undefined,
  currentUserId: string | null | undefined
): boolean {
  return Boolean(
    bot &&
    bot.kind === 'primary' &&
    sessionId &&
    sessionId === bot.activeSessionId &&
    currentUserId &&
    canManageWorkspaceBot(bot, currentUserId)
  );
}

/** Resolves a Bot's custom avatar data URL from the lazy `{workspaceId}:ba` room map, matching `avatarRev`. */
export function resolveBotAvatarUrl(
  bot: Pick<WorkspaceBot, 'id' | 'avatarRev' | 'isArchived'> | null | undefined,
  avatarsByBotId: Readonly<Record<string, BotAvatarRow>>
): string | null {
  if (!bot || bot.isArchived || !bot.avatarRev) return null;
  const row = avatarsByBotId[bot.id];
  if (!row || row.rev !== bot.avatarRev) return null;
  return row.dataUrl;
}

/**
 * Lazily subscribes to `{workspaceId}:ba` ONLY when `enabled` is true (i.e. at
 * least one active Bot in the workspace has a custom `avatarRev`). Workspaces
 * without custom Bot avatars open zero bytes for avatars.
 */
export function useWorkspaceBotAvatars(enabled: boolean): Readonly<Record<string, BotAvatarRow>> {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const room = useMemo(
    () => (runtime && enabled ? botAvatarsRoom(runtime) : null),
    [enabled, runtime]
  );
  return useBotRoom(room, EMPTY_BOT_AVATAR_ROWS);
}

type WorkspaceBotsCatalogSnapshot = {
  /** All active Bots visible to the current user (own Bots + workspace-visible Bots). */
  bots: WorkspaceBot[];
  /** Every Bot row stored in the workspace catalog (including archived). */
  allBots: WorkspaceBot[];
  primaryBot: WorkspaceBot | null;
  specialistBots: WorkspaceBot[];
  /** Active workspace-shared specialist Bots created by other team members. */
  sharedBots: WorkspaceBot[];
  /** Lazily loaded custom Bot avatar rows from `{workspaceId}:ba` (empty when no Bot has an `avatarRev`). */
  avatarsByBotId: Readonly<Record<string, BotAvatarRow>>;
  loaded: boolean;
  synced: boolean;
};

/** Reactive first-class Bot catalog backed by Workspace Flock (`['bot', BotId]`). */
export function useWorkspaceBotsCatalog(): WorkspaceBotsCatalogSnapshot {
  const {
    bots: allBots,
    loaded,
    synced,
  } = useWorkspaceCatalogSelector(
    (snapshot) => ({
      bots: snapshot.bots,
      loaded: snapshot.loaded,
      synced: snapshot.synced,
    }),
    (a, b) => a.bots === b.bots && a.loaded === b.loaded && a.synced === b.synced
  );
  const hasCustomAvatar = useMemo(
    () => allBots.some((bot) => !bot.isArchived && Boolean(bot.avatarRev)),
    [allBots]
  );
  const avatarsByBotId = useWorkspaceBotAvatars(hasCustomAvatar);
  const currentUserId = useWorkspaceLocalAccountId();
  return useMemo(
    () => ({
      bots: listAccessibleWorkspaceBots(allBots, currentUserId),
      allBots,
      primaryBot: findPrimaryWorkspaceBot(allBots, currentUserId),
      specialistBots: listSpecialistWorkspaceBots(allBots, currentUserId),
      sharedBots: listSharedSpecialistWorkspaceBots(allBots, currentUserId),
      avatarsByBotId,
      loaded,
      synced,
    }),
    [allBots, avatarsByBotId, currentUserId, loaded, synced]
  );
}

/** Resolves the `WorkspaceBot` owning `session` (by `botId` pointer or `activeSessionId`). */
function resolveWorkspaceBotForSession(
  bots: readonly WorkspaceBot[],
  session: Pick<SessionMeta, 'id' | 'bot'> | null | undefined,
  sessionId?: SessionId | string | null
): WorkspaceBot | null {
  const botId = readSessionBotId(session);
  if (botId) {
    const direct = bots.find((candidate) => candidate.id === botId);
    if (direct) return direct;
  }
  const targetSessionId = session?.id ?? sessionId;
  return findWorkspaceBotBySessionId(bots, targetSessionId);
}

/** Reactive lookup of the `BotProfile` for a given session (or null for non-Bot sessions). */
export function useBotProfileForSession(
  session: Pick<SessionMeta, 'id' | 'bot'> | null | undefined,
  sessionId?: SessionId | string | null
): BotProfile | null {
  const { allBots, avatarsByBotId } = useWorkspaceBotsCatalog();
  return useMemo(() => {
    const bot = resolveWorkspaceBotForSession(allBots, session, sessionId);
    return bot ? toBotProfile(bot, resolveBotAvatarUrl(bot, avatarsByBotId)) : null;
  }, [allBots, avatarsByBotId, session, sessionId]);
}

/** Reactive lookup of a `WorkspaceBot` by `BotId` (also falls back to `activeSessionId`). */
export function useWorkspaceBotById(
  botIdOrSessionId: string | null | undefined
): WorkspaceBot | null {
  const { allBots } = useWorkspaceBotsCatalog();
  return useMemo(() => {
    if (!botIdOrSessionId) return null;
    const byId = allBots.find((bot) => bot.id === botIdOrSessionId);
    if (byId) return byId;
    return findWorkspaceBotBySessionId(allBots, botIdOrSessionId);
  }, [allBots, botIdOrSessionId]);
}

export function useWorkspaceBotActions(): {
  upsert: (bot: WorkspaceBot) => Promise<void>;
} {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const upsert = useCallback(
    async (bot: WorkspaceBot) => {
      if (!runtime) throw new Error('Workspace runtime is unavailable');
      await writeWorkspaceBot(runtime, bot);
    },
    [runtime]
  );
  return { upsert };
}

/**
 * Lazily subscribes to WorkItems owned by `botId` in `{workspaceId}:bot:{botKey}`.
 * Passing `null`/`undefined` opens zero rooms.
 */
export function useWorkspaceBotWorkItems(
  botId: BotId | string | null | undefined
): Readonly<Record<string, BotWorkItemDoc>> {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const targetBotId = (botId?.trim() || null) as BotId | null;
  const room = useMemo(
    () => (runtime && targetBotId ? botWorkItemsRoom(runtime, targetBotId) : null),
    [runtime, targetBotId]
  );
  return useBotRoom(room, EMPTY_BOT_WORK_ITEMS);
}

/**
 * Lazily subscribes to all cross-member Bot collaboration requests in
 * `{workspaceId}:br`. When `enabled` is false, opens zero rooms.
 */
export function useAllWorkspaceBotCollabRequests(
  enabled = true
): Readonly<Record<string, Readonly<Record<string, BotCollabRequestDoc>>>> {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const room = useMemo(
    () => (runtime && enabled ? botRequestsRoom(runtime) : null),
    [enabled, runtime]
  );
  return useBotRoom(room, EMPTY_BOT_REQUESTS_BY_BOT);
}

/** Reactive collaboration requests targeting `botId` in `{workspaceId}:br`. */
export function useWorkspaceBotCollabRequests(
  botId: BotId | string | null | undefined
): Readonly<Record<string, BotCollabRequestDoc>> {
  const requestsByBot = useAllWorkspaceBotCollabRequests(Boolean(botId));
  return (botId ? requestsByBot[botId] : undefined) ?? EMPTY_BOT_REQUESTS;
}

/** The current user's own copy of settled requests, kept after the shared rows expire. */
export function useSavedBotCollabRequests(): Readonly<Record<string, BotCollabRequestDoc>> {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const { primaryBot } = useWorkspaceBotsCatalog();
  const primaryBotId = primaryBot?.id ?? null;
  const room = useMemo(
    () => (runtime && primaryBotId ? botCollabHistoryRoom(runtime, primaryBotId) : null),
    [primaryBotId, runtime]
  );
  return useBotRoom(room, EMPTY_BOT_REQUESTS);
}

/** Every request the current user can still read: shared rows, then their saved copies. */
export function useBotCollabRequestsWithHistory(): BotCollabRequestDoc[] {
  const requestsByBot = useAllWorkspaceBotCollabRequests();
  const saved = useSavedBotCollabRequests();
  return useMemo(
    () =>
      mergeBotCollabRequests(
        Object.values(requestsByBot).flatMap((rows) => Object.values(rows)),
        Object.values(saved)
      ),
    [requestsByBot, saved]
  );
}

/** One request by `(toBotId, requestId)`, from the shared row or the user's saved copy. */
export function useWorkspaceBotCollabRequest(
  toBotId: BotId | string | null | undefined,
  requestId: string | null | undefined
): BotCollabRequestDoc | null {
  const requests = useWorkspaceBotCollabRequests(toBotId);
  const saved = useSavedBotCollabRequests();
  if (!requestId) return null;
  return requests[requestId] ?? saved[requestId] ?? null;
}

export function useWorkspaceBotWorkItemActions(): {
  upsert: (botId: BotId, workItem: BotWorkItemDoc) => Promise<void>;
} {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const upsert = useCallback(
    async (botId: BotId, workItem: BotWorkItemDoc) => {
      if (!runtime) throw new Error('Workspace runtime is unavailable');
      await writeWorkspaceBotWorkItem(runtime, botId, workItem);
    },
    [runtime]
  );
  return { upsert };
}

/**
 * Lazily subscribes to task boards owned by `botId` in `{workspaceId}:bot:{botKey}`.
 * Passing `null`/`undefined` opens zero rooms.
 */
export function useWorkspaceBotBoards(
  botId: BotId | string | null | undefined
): Readonly<Record<string, BotBoardDoc>> {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const targetBotId = (botId?.trim() || null) as BotId | null;
  const room = useMemo(
    () => (runtime && targetBotId ? botBoardsRoom(runtime, targetBotId) : null),
    [runtime, targetBotId]
  );
  return useBotRoom(room, EMPTY_BOT_BOARDS);
}

/**
 * Lazily subscribes to task-board tickets owned by `botId` in `{workspaceId}:bot:{botKey}`.
 * Passing `null`/`undefined` opens zero rooms.
 */
export function useWorkspaceBotTickets(
  botId: BotId | string | null | undefined
): Readonly<Record<string, BotTicketDoc>> {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const targetBotId = (botId?.trim() || null) as BotId | null;
  const room = useMemo(
    () => (runtime && targetBotId ? botTicketsRoom(runtime, targetBotId) : null),
    [runtime, targetBotId]
  );
  return useBotRoom(room, EMPTY_BOT_TICKETS);
}

export function useWorkspaceBotTicketActions(): {
  upsert: (botId: BotId, ticket: BotTicketDoc) => Promise<void>;
} {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const upsert = useCallback(
    async (botId: BotId, ticket: BotTicketDoc) => {
      if (!runtime) throw new Error('Workspace runtime is unavailable');
      await writeWorkspaceBotTicket(runtime, botId, ticket);
    },
    [runtime]
  );
  return { upsert };
}
