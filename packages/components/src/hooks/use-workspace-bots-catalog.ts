import {
  findPrimaryWorkspaceBot,
  findWorkspaceBotBySessionId,
  listAccessibleWorkspaceBots,
  listSharedSpecialistWorkspaceBots,
  listSpecialistWorkspaceBots,
  mergeBotCollabRequests,
  readSessionBotId,
  toBotProfile,
  type BotAvatarRow,
  type BotCollabRequestDoc,
  type BotId,
  type BotProfile,
  type BotWorkItemDoc,
  type SessionId,
  type SessionMeta,
  type WorkspaceBot,
} from '@lody/shared';
import { useAtomValue } from 'jotai';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { useWorkspaceCatalogSelector } from '@/hooks/use-workspace-catalog';
import {
  acquireBotAvatarsRoom,
  acquireBotCollabHistoryRoom,
  acquireBotRequestsRoom,
  acquireBotWorkItemsRoom,
  EMPTY_BOT_AVATAR_ROWS,
  EMPTY_BOT_REQUESTS,
  EMPTY_BOT_REQUESTS_BY_BOT,
  EMPTY_BOT_WORK_ITEMS,
  peekBotAvatarsRoom,
  peekBotCollabHistoryRoom,
  peekBotRequestsRoom,
  peekBotWorkItemsRoom,
} from '@/lib/bot-flock-rooms';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { writeWorkspaceBot, writeWorkspaceBotWorkItem } from '@/lib/workspace-catalog-write';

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
  const [state, setState] = useState<{
    runtime: WorkspaceRuntime | null;
    avatars: Readonly<Record<string, BotAvatarRow>>;
  }>(() => ({
    runtime,
    avatars: (enabled ? peekBotAvatarsRoom(runtime) : null) ?? EMPTY_BOT_AVATAR_ROWS,
  }));

  useEffect(() => {
    if (!runtime || !enabled) {
      setState((prev) =>
        prev.runtime === null && prev.avatars === EMPTY_BOT_AVATAR_ROWS
          ? prev
          : { runtime: null, avatars: EMPTY_BOT_AVATAR_ROWS }
      );
      return undefined;
    }
    const lease = acquireBotAvatarsRoom(runtime, (avatars) => setState({ runtime, avatars }));
    setState((prev) =>
      prev.runtime === runtime && prev.avatars === lease.snapshot
        ? prev
        : { runtime, avatars: lease.snapshot }
    );
    return lease.release;
  }, [enabled, runtime]);

  if (!runtime || !enabled) return EMPTY_BOT_AVATAR_ROWS;
  return state.runtime === runtime
    ? state.avatars
    : (peekBotAvatarsRoom(runtime) ?? EMPTY_BOT_AVATAR_ROWS);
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
  const [state, setState] = useState<{
    runtime: WorkspaceRuntime | null;
    botId: BotId | null;
    items: Readonly<Record<string, BotWorkItemDoc>>;
  }>(() => ({
    runtime,
    botId: targetBotId,
    items: peekBotWorkItemsRoom(runtime, targetBotId) ?? EMPTY_BOT_WORK_ITEMS,
  }));

  useEffect(() => {
    if (!runtime || !targetBotId) {
      setState((prev) =>
        prev.runtime === null && prev.botId === null && prev.items === EMPTY_BOT_WORK_ITEMS
          ? prev
          : { runtime: null, botId: null, items: EMPTY_BOT_WORK_ITEMS }
      );
      return undefined;
    }
    const lease = acquireBotWorkItemsRoom(runtime, targetBotId, (items) =>
      setState({ runtime, botId: targetBotId, items })
    );
    setState((prev) =>
      prev.runtime === runtime && prev.botId === targetBotId && prev.items === lease.snapshot
        ? prev
        : { runtime, botId: targetBotId, items: lease.snapshot }
    );
    return lease.release;
  }, [runtime, targetBotId]);

  if (!runtime || !targetBotId) return EMPTY_BOT_WORK_ITEMS;
  return state.runtime === runtime && state.botId === targetBotId
    ? state.items
    : (peekBotWorkItemsRoom(runtime, targetBotId) ?? EMPTY_BOT_WORK_ITEMS);
}

/**
 * Lazily subscribes to all cross-member Bot collaboration requests in
 * `{workspaceId}:br`. When `enabled` is false, opens zero rooms.
 */
export function useAllWorkspaceBotCollabRequests(
  enabled = true
): Readonly<Record<string, Readonly<Record<string, BotCollabRequestDoc>>>> {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const [state, setState] = useState<{
    runtime: WorkspaceRuntime | null;
    requestsByBot: Readonly<Record<string, Readonly<Record<string, BotCollabRequestDoc>>>>;
  }>(() => ({
    runtime,
    requestsByBot: (enabled ? peekBotRequestsRoom(runtime) : null) ?? EMPTY_BOT_REQUESTS_BY_BOT,
  }));

  useEffect(() => {
    if (!runtime || !enabled) {
      setState((prev) =>
        prev.runtime === null && prev.requestsByBot === EMPTY_BOT_REQUESTS_BY_BOT
          ? prev
          : { runtime: null, requestsByBot: EMPTY_BOT_REQUESTS_BY_BOT }
      );
      return undefined;
    }
    const lease = acquireBotRequestsRoom(runtime, (requestsByBot) =>
      setState({ runtime, requestsByBot })
    );
    setState((prev) =>
      prev.runtime === runtime && prev.requestsByBot === lease.snapshot
        ? prev
        : { runtime, requestsByBot: lease.snapshot }
    );
    return lease.release;
  }, [enabled, runtime]);

  if (!runtime || !enabled) return EMPTY_BOT_REQUESTS_BY_BOT;
  return state.runtime === runtime
    ? state.requestsByBot
    : (peekBotRequestsRoom(runtime) ?? EMPTY_BOT_REQUESTS_BY_BOT);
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
  const [state, setState] = useState<{
    runtime: WorkspaceRuntime;
    botId: BotId;
    history: Readonly<Record<string, BotCollabRequestDoc>>;
  } | null>(null);

  useEffect(() => {
    if (!runtime || !primaryBotId) return undefined;
    const lease = acquireBotCollabHistoryRoom(runtime, primaryBotId, (history) =>
      setState((prev) =>
        prev?.runtime === runtime && prev.botId === primaryBotId && prev.history === history
          ? prev
          : { runtime, botId: primaryBotId, history }
      )
    );
    setState({ runtime, botId: primaryBotId, history: lease.snapshot });
    return lease.release;
  }, [primaryBotId, runtime]);

  return state && state.runtime === runtime && state.botId === primaryBotId
    ? state.history
    : (peekBotCollabHistoryRoom(runtime, primaryBotId) ?? EMPTY_BOT_REQUESTS);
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
