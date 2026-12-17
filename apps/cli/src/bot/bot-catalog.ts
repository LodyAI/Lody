import {
  BOT_COLLAB_REQUEST_RETENTION_LIMIT,
  BOT_TRIGGER_WORK_ITEMS_RETENTION_LIMIT,
  CONNECTOR_PLUGIN_CATALOG,
  canAccessBotSessionForUser,
  deleteWorkspaceBotConnectionFromFlock,
  deleteWorkspaceBotRequestFromFlock,
  deleteWorkspaceBotTriggerFromFlock,
  deleteWorkspaceBotWorkItemFromFlock,
  findWorkspaceBotBySessionId,
  getWorkspaceFlockDocId,
  isBotSession,
  listWorkspaceBots,
  normalizeBotWorkItemsMap,
  readSessionBotContextKind,
  readSessionBotId,
  readSessionBotKind,
  readAllWorkspaceBotRequestsFromFlock,
  readWorkspaceBotConnectionsFromFlock,
  readWorkspaceBotFromFlock,
  readWorkspaceBotRequestsFromFlock,
  readWorkspaceBotTriggersFromFlock,
  readWorkspaceBotWorkItemsFromFlock,
  readWorkspaceFlockRowsFromFlock,
  selectPrunableCollabRequestIds,
  selectPrunableTriggerWorkItemIds,
  toBotProfile,
  verifyWorkspaceBotOwnership,
  writeWorkspaceBotConnectionToFlock,
  writeWorkspaceBotRequestToFlock,
  writeWorkspaceBotTriggerToFlock,
  writeWorkspaceBotWorkItemToFlock,
  type BotCollabRequestDoc,
  type BotConnectionDoc,
  type BotId,
  type BotProfile,
  type BotTriggerDoc,
  type BotWorkItemDoc,
  type McpServerId,
  type SessionMeta,
  type WorkspaceBot,
  type WorkspaceFlockReadableFlock,
  type WorkspaceFlockWritableFlock,
  type WorkspaceId,
} from '@lody/shared';
import { reportIfWasmFault } from '@/lib/loro/wasm-runtime-health';
import type { BotToolsExposure } from '@/mcp/lody-mcp-http-protocol';
import { resolveBotSystemPrompt } from './bot-system-prompt';
import { resolveBotToolsExposureForSession } from './bot-tools-policy';

export type WorkspaceFlockRepoLike = {
  openFlockDoc?: (docId: string) => Promise<{ flock: WorkspaceFlockReadableFlock }>;
};

export type WorkspaceFlockWritableRepoLike = {
  openFlockDoc?: (docId: string) => Promise<{ flock: WorkspaceFlockWritableFlock }>;
};

export interface BotSessionBootstrap {
  readonly systemPrompt?: string;
  readonly exposeBotTools: BotToolsExposure;
  readonly defaultMcpServerIds: readonly McpServerId[];
  readonly bot: WorkspaceBot | null;
  readonly profile: BotProfile | null;
}

const ORDINARY_SESSION_BOOTSTRAP: BotSessionBootstrap = Object.freeze({
  systemPrompt: undefined,
  exposeBotTools: 'none',
  defaultMcpServerIds: [],
  bot: null,
  profile: null,
});

export type StrictWorkspaceBotReadResult =
  | { readonly ok: true; readonly bot: WorkspaceBot | null }
  | { readonly ok: false; readonly error: unknown };

/** Reads every `WorkspaceBot` entity from the workspace Flock catalog (`['bot', BotId]`). */
export async function readWorkspaceBotsFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined
): Promise<WorkspaceBot[]> {
  if (!workspaceId || typeof repo?.openFlockDoc !== 'function') return [];
  try {
    const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    return listWorkspaceBots(readWorkspaceFlockRowsFromFlock(handle.flock));
  } catch (error) {
    reportIfWasmFault(error);
    return [];
  }
}

/**
 * Fail-closed read of a single `WorkspaceBot` entity by `botId` from Workspace
 * Flock. Distinguishes an absent row from a repository or Flock read error.
 */
export async function readWorkspaceBotByIdStrict(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  botId: BotId
): Promise<StrictWorkspaceBotReadResult> {
  if (!workspaceId || typeof repo?.openFlockDoc !== 'function') {
    return { ok: false, error: new Error('Workspace Flock repository unavailable') };
  }
  try {
    const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    return { ok: true, bot: readWorkspaceBotFromFlock(handle.flock, botId) ?? null };
  } catch (error) {
    reportIfWasmFault(error);
    return { ok: false, error };
  }
}

/** Reads a single `WorkspaceBot` entity by `botId` from Workspace Flock. */
export async function readWorkspaceBotByIdFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  botId: BotId | null | undefined
): Promise<WorkspaceBot | null> {
  if (!botId) return null;
  const result = await readWorkspaceBotByIdStrict(repo, workspaceId, botId);
  return result.ok ? result.bot : null;
}

/** Resolves the first-class `WorkspaceBot` backing `meta` (by `botId` pointer or `activeSessionId`). */
export async function readWorkspaceBotForSession(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  meta: Pick<SessionMeta, 'id' | 'bot'> | null | undefined
): Promise<WorkspaceBot | null> {
  if (!meta) return null;
  const botId = readSessionBotId(meta);
  if (botId) {
    const direct = await readWorkspaceBotByIdFromRepo(repo, workspaceId, botId);
    if (direct) return direct;
  }
  const bots = await readWorkspaceBotsFromRepo(repo, workspaceId);
  if (bots.length === 0) return null;
  return findWorkspaceBotBySessionId(bots, meta.id);
}

/** Resolves the owning `BotId` from `SessionMeta.bot.botId` or Workspace Flock lookup. */
export async function resolveSessionBotIdFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  meta: Pick<SessionMeta, 'id' | 'bot'> | null | undefined
): Promise<BotId | null> {
  const direct = readSessionBotId(meta);
  if (direct) return direct;
  const bot = await readWorkspaceBotForSession(repo, workspaceId, meta);
  return bot?.id ?? null;
}

/** Reads all `BotWorkItemDoc` entries owned by `botId` from Workspace Flock. */
export async function readBotWorkItemsFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  botId: BotId | null | undefined
): Promise<Record<string, BotWorkItemDoc>> {
  if (!workspaceId || !botId || typeof repo?.openFlockDoc !== 'function') return {};
  try {
    const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    return readWorkspaceBotWorkItemsFromFlock(handle.flock, botId);
  } catch (error) {
    reportIfWasmFault(error);
    return {};
  }
}

/**
 * Reads the effective WorkItem map for a Bot session.
 *
 * For the Bot's owner, authoritative Bot-level WorkItems from Workspace Flock
 * (`['botWorkItem', botId, workItemId]`) overlay session-local entries so
 * WorkItems survive Bot conversation resets. For a teammate chatting in their
 * own per-member session of a shared Specialist Bot, returns ONLY their own
 * session-local WorkItems so the owner's private WorkItems never leak.
 */
export async function readMergedBotWorkItems(args: {
  repo: WorkspaceFlockRepoLike | null | undefined;
  workspaceId: WorkspaceId | null | undefined;
  meta: Pick<SessionMeta, 'id' | 'userId' | 'bot'> | null | undefined;
  sessionWorkItems?: unknown;
}): Promise<Record<string, BotWorkItemDoc>> {
  const legacyMap = normalizeBotWorkItemsMap(args.sessionWorkItems);
  const bot = await readWorkspaceBotForSession(args.repo, args.workspaceId, args.meta);
  if (bot && args.meta?.userId && bot.ownerUserId !== args.meta.userId) {
    return legacyMap;
  }
  const botId = bot?.id ?? readSessionBotId(args.meta);
  if (!botId) return legacyMap;
  const flockMap = await readBotWorkItemsFromRepo(args.repo, args.workspaceId, botId);
  if (Object.keys(flockMap).length === 0) return legacyMap;
  return { ...legacyMap, ...flockMap };
}

/**
 * Authoritative CLI-side visibility and ownership gate evaluated on every Bot turn
 * (`session/create` and `session/chat`, warm or cold). Throws `[BOT_ACCESS_REVOKED]`
 * immediately when a shared Specialist Bot has been switched back to private or
 * archived, or when a non-owner attempts to post into the owner's private Bot session.
 */
export async function assertBotSessionExecutionAccess(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  meta: Pick<SessionMeta, 'id' | 'userId' | 'bot'> | null | undefined,
  requesterUserId: string | null | undefined
): Promise<void> {
  if (!meta || !isBotSession(meta)) return;
  const botId = readSessionBotId(meta);
  let bot: WorkspaceBot | null;
  if (botId) {
    const read = await readWorkspaceBotByIdStrict(repo, workspaceId, botId);
    if (!read.ok) {
      throw new Error(
        '[BOT_ACCESS_REVOKED] Unable to verify Bot access from the workspace catalog.'
      );
    }
    bot = read.bot;
    if (!bot) {
      throw new Error('[BOT_ACCESS_REVOKED] This Bot is no longer present in the workspace.');
    }
    if (!verifyWorkspaceBotOwnership(bot, workspaceId)) {
      throw new Error('[BOT_ACCESS_REVOKED] Bot ownership verification failed.');
    }
  } else {
    bot = await readWorkspaceBotForSession(repo, workspaceId, meta);
    if (bot && !verifyWorkspaceBotOwnership(bot, workspaceId)) {
      throw new Error('[BOT_ACCESS_REVOKED] Bot ownership verification failed.');
    }
  }
  const verdict = canAccessBotSessionForUser(bot, meta, requesterUserId);
  if (verdict.allowed) return;
  switch (verdict.reason) {
    case 'bot_archived':
      throw new Error('[BOT_ACCESS_REVOKED] This Bot has been archived by its owner.');
    case 'bot_private':
      throw new Error(
        '[BOT_ACCESS_REVOKED] This Bot is now private and no longer shared with the workspace.'
      );
    case 'bot_owner_only':
      throw new Error(
        '[BOT_ACCESS_REVOKED] Only the Bot owner can run turns in this Bot conversation.'
      );
  }
}

/** Atomically upserts one Bot-owned WorkItem in Workspace Flock (`['botWorkItem', botId, workItemId]`). */
export async function upsertBotWorkItemInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  workItemId: string,
  updater: (existing: BotWorkItemDoc | undefined) => BotWorkItemDoc
): Promise<BotWorkItemDoc> {
  if (typeof repo?.openFlockDoc !== 'function') {
    throw new Error('Workspace Flock repository unavailable');
  }
  const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
  const current = readWorkspaceBotWorkItemsFromFlock(handle.flock, botId);
  const next = updater(current[workItemId]);
  writeWorkspaceBotWorkItemToFlock(handle.flock, botId, next);
  return next;
}

/** Deletes one Bot-owned WorkItem from Workspace Flock. */
export async function deleteBotWorkItemInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  workItemId: string
): Promise<boolean> {
  if (typeof repo?.openFlockDoc !== 'function') return false;
  try {
    const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    return deleteWorkspaceBotWorkItemFromFlock(handle.flock, botId, workItemId);
  } catch (error) {
    reportIfWasmFault(error);
    return false;
  }
}

/**
 * Prunes the oldest settled (`done`, accepted, or archived) `origin === 'trigger'`
 * WorkItems for `botId` in Workspace Flock beyond `maxRetained` so recurring
 * connectors never bloat the shared workspace catalog.
 */
export async function pruneCompletedTriggerWorkItemsInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  maxRetained: number = BOT_TRIGGER_WORK_ITEMS_RETENTION_LIMIT
): Promise<string[]> {
  if (typeof repo?.openFlockDoc !== 'function') return [];
  try {
    const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    const current = readWorkspaceBotWorkItemsFromFlock(handle.flock, botId);
    const toDelete = selectPrunableTriggerWorkItemIds(current, maxRetained);
    if (toDelete.length === 0) return [];
    const deleted: string[] = [];
    for (const workItemId of toDelete) {
      if (deleteWorkspaceBotWorkItemFromFlock(handle.flock, botId, workItemId)) {
        deleted.push(workItemId);
      }
    }
    return deleted;
  } catch (error) {
    reportIfWasmFault(error);
    return [];
  }
}

/** Reads all Bot-owned trigger projections from Workspace Flock (`['botTrigger', botId, triggerId]`). */
export async function readBotTriggersFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  botId: BotId | null | undefined
): Promise<Record<string, BotTriggerDoc>> {
  if (!workspaceId || !botId || typeof repo?.openFlockDoc !== 'function') return {};
  try {
    const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    return readWorkspaceBotTriggersFromFlock(handle.flock, botId);
  } catch (error) {
    reportIfWasmFault(error);
    return {};
  }
}

/** Projects one Bot-owned trigger into Workspace Flock (`['botTrigger', botId, triggerId]`). */
export async function writeBotTriggerInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  trigger: BotTriggerDoc
): Promise<boolean> {
  if (typeof repo?.openFlockDoc !== 'function') return false;
  const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
  return writeWorkspaceBotTriggerToFlock(handle.flock, botId, trigger);
}

/** Removes one Bot-owned trigger projection from Workspace Flock. */
export async function deleteBotTriggerInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  triggerId: string
): Promise<boolean> {
  if (typeof repo?.openFlockDoc !== 'function') return false;
  try {
    const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    return deleteWorkspaceBotTriggerFromFlock(handle.flock, botId, triggerId);
  } catch (error) {
    reportIfWasmFault(error);
    return false;
  }
}

/** Reads all Bot-owned persistent connection projections from Workspace Flock (`['botConnection', botId, connectionId]`). */
export async function readBotConnectionsFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  botId: BotId | null | undefined
): Promise<Record<string, BotConnectionDoc>> {
  if (!workspaceId || !botId || typeof repo?.openFlockDoc !== 'function') return {};
  try {
    const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    return readWorkspaceBotConnectionsFromFlock(handle.flock, botId);
  } catch (error) {
    reportIfWasmFault(error);
    return {};
  }
}

/** Projects one non-sensitive Bot connection summary into Workspace Flock (`['botConnection', botId, connectionId]`). */
export async function writeBotConnectionInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  connection: BotConnectionDoc
): Promise<boolean> {
  if (typeof repo?.openFlockDoc !== 'function') return false;
  const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
  return writeWorkspaceBotConnectionToFlock(handle.flock, botId, connection);
}

/** Removes one Bot connection projection from Workspace Flock. */
export async function deleteBotConnectionInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  connectionId: string
): Promise<boolean> {
  if (typeof repo?.openFlockDoc !== 'function') return false;
  try {
    const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    return deleteWorkspaceBotConnectionFromFlock(handle.flock, botId, connectionId);
  } catch (error) {
    reportIfWasmFault(error);
    return false;
  }
}

/** Reads all collaboration requests across every Bot from Workspace Flock (`['botRequest', ...]`). */
export async function readAllBotCollabRequestsFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined
): Promise<BotCollabRequestDoc[]> {
  if (!workspaceId || typeof repo?.openFlockDoc !== 'function') return [];
  try {
    const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    return readAllWorkspaceBotRequestsFromFlock(handle.flock);
  } catch (error) {
    reportIfWasmFault(error);
    return [];
  }
}

/** Reads all collaboration requests targeting `botId` from Workspace Flock (`['botRequest', botId, requestId]`). */
export async function readBotCollabRequestsFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  botId: BotId | null | undefined
): Promise<Record<string, BotCollabRequestDoc>> {
  if (!workspaceId || !botId || typeof repo?.openFlockDoc !== 'function') return {};
  try {
    const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    return readWorkspaceBotRequestsFromFlock(handle.flock, botId);
  } catch (error) {
    reportIfWasmFault(error);
    return {};
  }
}

/** Reads a single collaboration request by `(botId, requestId)` from Workspace Flock. */
export async function readBotCollabRequestByIdFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  botId: BotId | null | undefined,
  requestId: string | null | undefined
): Promise<BotCollabRequestDoc | null> {
  if (!botId || !requestId) return null;
  const all = await readBotCollabRequestsFromRepo(repo, workspaceId, botId);
  return all[requestId] ?? null;
}

/** Writes one collaboration request row into Workspace Flock (`['botRequest', botId, requestId]`). */
export async function writeBotCollabRequestInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  request: BotCollabRequestDoc
): Promise<boolean> {
  if (typeof repo?.openFlockDoc !== 'function') return false;
  const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
  return writeWorkspaceBotRequestToFlock(handle.flock, botId, request);
}

/** Prunes oldest settled collaboration requests for `botId` beyond `maxRetained`. */
export async function pruneSettledCollabRequestsInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  maxRetained: number = BOT_COLLAB_REQUEST_RETENTION_LIMIT
): Promise<string[]> {
  if (typeof repo?.openFlockDoc !== 'function') return [];
  try {
    const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    const current = readWorkspaceBotRequestsFromFlock(handle.flock, botId);
    const toDelete = selectPrunableCollabRequestIds(current, maxRetained);
    if (toDelete.length === 0) return [];
    const deleted: string[] = [];
    for (const requestId of toDelete) {
      if (deleteWorkspaceBotRequestFromFlock(handle.flock, botId, requestId)) {
        deleted.push(requestId);
      }
    }
    return deleted;
  } catch (error) {
    reportIfWasmFault(error);
    return [];
  }
}

/**
 * Resolves the generic ACP session bootstrap parameters (`systemPrompt`,
 * `exposeBotTools`, Bot default MCP servers) for any session.
 *
 * Ordinary sessions return immediately without touching Workspace Flock;
 * unsupported Bot versions throw `[BOT_SESSION_UNSUPPORTED]`.
 */
export async function resolveBotSessionBootstrap(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  meta: Pick<SessionMeta, 'id' | 'userId' | 'bot'> | null | undefined
): Promise<BotSessionBootstrap> {
  const botKind = readSessionBotKind(meta);
  if (botKind === 'none') {
    return ORDINARY_SESSION_BOOTSTRAP;
  }
  if (botKind === 'unsupported') {
    // Throws the canonical `[BOT_SESSION_UNSUPPORTED]` error.
    resolveBotSystemPrompt('unsupported', null);
  }
  const botId = readSessionBotId(meta);
  let bot: WorkspaceBot | null = null;
  if (botId) {
    const read = await readWorkspaceBotByIdStrict(repo, workspaceId, botId);
    if (read.ok && read.bot && verifyWorkspaceBotOwnership(read.bot, workspaceId)) {
      bot = read.bot;
    }
  } else {
    const candidate = await readWorkspaceBotForSession(repo, workspaceId, meta);
    if (candidate && verifyWorkspaceBotOwnership(candidate, workspaceId)) {
      bot = candidate;
    }
  }
  const profile = bot ? toBotProfile(bot) : null;
  const contextKind = readSessionBotContextKind(meta);
  const botConnections = bot ? await readBotConnectionsFromRepo(repo, workspaceId, bot.id) : {};
  const connectedChannels = [
    ...new Set(
      Object.values(botConnections).flatMap((conn) => {
        if (!conn.enabled) return [];
        const manifest = CONNECTOR_PLUGIN_CATALOG.find((item) => item.id === conn.pluginId);
        if (manifest && !manifest.capabilities.includes('channel')) return [];
        return [manifest?.defaultTitle || conn.pluginId];
      })
    ),
  ];
  return {
    systemPrompt: resolveBotSystemPrompt('v1', profile, {
      contextKind,
      ...(connectedChannels.length > 0 ? { connectedChannels } : {}),
    }),
    exposeBotTools: resolveBotToolsExposureForSession(meta, bot, meta?.userId),
    // Isolated cross-member requests never auto-mount arbitrary owner write MCP servers.
    defaultMcpServerIds:
      contextKind === 'collab_request'
        ? []
        : profile?.mcpServerIds
          ? [...profile.mcpServerIds]
          : [],
    bot,
    profile,
  };
}
