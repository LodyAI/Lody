import {
  findPrimaryWorkspaceBot,
  findWorkspaceBotBySessionId,
  listAccessibleWorkspaceBots,
  listSharedSpecialistWorkspaceBots,
  listSpecialistWorkspaceBots,
  readSessionBotId,
  toBotProfile,
  type BotCollabRequestDoc,
  type BotConnectionDoc,
  type BotId,
  type BotProfile,
  type BotTriggerDoc,
  type BotWorkItemDoc,
  type SessionId,
  type SessionMeta,
  type WorkspaceBot,
} from '@lody/shared';
import { useAtomValue } from 'jotai';
import { useCallback, useMemo } from 'react';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useWorkspaceCatalog } from '@/hooks/use-workspace-catalog';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import {
  deleteWorkspaceBot,
  deleteWorkspaceBotWorkItem,
  writeWorkspaceBot,
  writeWorkspaceBotWorkItem,
} from '@/lib/workspace-catalog-write';

export type WorkspaceBotsCatalogSnapshot = {
  /** All active Bots visible to the current user (own Bots + workspace-visible Bots). */
  bots: WorkspaceBot[];
  /** Every Bot row stored in the workspace catalog (including archived). */
  allBots: WorkspaceBot[];
  primaryBot: WorkspaceBot | null;
  specialistBots: WorkspaceBot[];
  /** Active workspace-shared specialist Bots created by other team members. */
  sharedBots: WorkspaceBot[];
  loaded: boolean;
  synced: boolean;
};

/** Reactive first-class Bot catalog backed by Workspace Flock (`['bot', BotId]`). */
export function useWorkspaceBotsCatalog(): WorkspaceBotsCatalogSnapshot {
  const { bots: allBots, loaded, synced } = useWorkspaceCatalog();
  const currentUserId = useWorkspaceLocalAccountId();
  return useMemo(
    () => ({
      bots: listAccessibleWorkspaceBots(allBots, currentUserId),
      allBots,
      primaryBot: findPrimaryWorkspaceBot(allBots, currentUserId),
      specialistBots: listSpecialistWorkspaceBots(allBots, currentUserId),
      sharedBots: listSharedSpecialistWorkspaceBots(allBots, currentUserId),
      loaded,
      synced,
    }),
    [allBots, currentUserId, loaded, synced]
  );
}

/** Resolves the `WorkspaceBot` owning `session` (by `botId` pointer or `activeSessionId`). */
export function resolveWorkspaceBotForSession(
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
  const { allBots } = useWorkspaceBotsCatalog();
  return useMemo(() => {
    const bot = resolveWorkspaceBotForSession(allBots, session, sessionId);
    return bot ? toBotProfile(bot) : null;
  }, [allBots, session, sessionId]);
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
  remove: (id: BotId) => Promise<void>;
} {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const upsert = useCallback(
    async (bot: WorkspaceBot) => {
      if (!runtime) throw new Error('Workspace runtime is unavailable');
      await writeWorkspaceBot(runtime, bot);
    },
    [runtime]
  );
  const remove = useCallback(
    async (id: BotId) => {
      if (!runtime) throw new Error('Workspace runtime is unavailable');
      await deleteWorkspaceBot(runtime, id);
    },
    [runtime]
  );
  return { upsert, remove };
}

const EMPTY_BOT_WORK_ITEMS: Readonly<Record<string, BotWorkItemDoc>> = Object.freeze({});
const EMPTY_BOT_TRIGGERS: Readonly<Record<string, BotTriggerDoc>> = Object.freeze({});
const EMPTY_BOT_CONNECTIONS: Readonly<Record<string, BotConnectionDoc>> = Object.freeze({});
const EMPTY_BOT_REQUESTS: Readonly<Record<string, BotCollabRequestDoc>> = Object.freeze({});

/** Reactive WorkItems owned by `botId` in Workspace Flock (`['botWorkItem', botId, workItemId]`). */
export function useWorkspaceBotWorkItems(
  botId: BotId | string | null | undefined
): Readonly<Record<string, BotWorkItemDoc>> {
  const { botWorkItemsByBotId } = useWorkspaceCatalog();
  return (botId ? botWorkItemsByBotId[botId] : undefined) ?? EMPTY_BOT_WORK_ITEMS;
}

/** Reactive trigger projections owned by `botId` in Workspace Flock (`['botTrigger', botId, triggerId]`). */
export function useWorkspaceBotTriggers(
  botId: BotId | string | null | undefined
): Readonly<Record<string, BotTriggerDoc>> {
  const { botTriggersByBotId } = useWorkspaceCatalog();
  return (botId ? botTriggersByBotId[botId] : undefined) ?? EMPTY_BOT_TRIGGERS;
}

/** Reactive persistent connection projections owned by `botId` in Workspace Flock (`['botConnection', botId, connectionId]`). */
export function useWorkspaceBotConnections(
  botId: BotId | string | null | undefined
): Readonly<Record<string, BotConnectionDoc>> {
  const { botConnectionsByBotId } = useWorkspaceCatalog();
  return (botId ? botConnectionsByBotId[botId] : undefined) ?? EMPTY_BOT_CONNECTIONS;
}

/** Reactive collaboration requests targeting `botId` in Workspace Flock (`['botRequest', botId, requestId]`). */
export function useWorkspaceBotCollabRequests(
  botId: BotId | string | null | undefined
): Readonly<Record<string, BotCollabRequestDoc>> {
  const { botRequestsByBotId } = useWorkspaceCatalog();
  return (botId ? botRequestsByBotId[botId] : undefined) ?? EMPTY_BOT_REQUESTS;
}

/** Reactive single collaboration request lookup by `(toBotId, requestId)`. */
export function useWorkspaceBotCollabRequest(
  toBotId: BotId | string | null | undefined,
  requestId: string | null | undefined
): BotCollabRequestDoc | null {
  const requests = useWorkspaceBotCollabRequests(toBotId);
  return (requestId ? requests[requestId] : undefined) ?? null;
}

/**
 * All incoming active collaboration requests awaiting the current user's action
 * (`pending` approval or `draft_ready` send confirmation), newest first.
 */
export function usePendingIncomingBotCollabRequests(): BotCollabRequestDoc[] {
  const { botRequestsByBotId } = useWorkspaceCatalog();
  const currentUserId = useWorkspaceLocalAccountId();
  return useMemo(() => {
    if (!currentUserId) return [];
    const out: BotCollabRequestDoc[] = [];
    for (const requests of Object.values(botRequestsByBotId)) {
      for (const req of Object.values(requests)) {
        if (req.toOwnerUserId !== currentUserId) continue;
        if (req.status === 'pending' || req.status === 'draft_ready') {
          out.push(req);
        }
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
  }, [botRequestsByBotId, currentUserId]);
}

export function useWorkspaceBotWorkItemActions(): {
  upsert: (botId: BotId, workItem: BotWorkItemDoc) => Promise<void>;
  remove: (botId: BotId, workItemId: string) => Promise<void>;
} {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const upsert = useCallback(
    async (botId: BotId, workItem: BotWorkItemDoc) => {
      if (!runtime) throw new Error('Workspace runtime is unavailable');
      await writeWorkspaceBotWorkItem(runtime, botId, workItem);
    },
    [runtime]
  );
  const remove = useCallback(
    async (botId: BotId, workItemId: string) => {
      if (!runtime) throw new Error('Workspace runtime is unavailable');
      await deleteWorkspaceBotWorkItem(runtime, botId, workItemId);
    },
    [runtime]
  );
  return { upsert, remove };
}
