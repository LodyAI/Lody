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
  getSessionRoomId,
  getWorkspaceFlockDocId,
  isBotSession,
  isLodyMemoryBinding,
  isSupportedBotAgentConfig,
  listWorkspaceBots,
  normalizeBotRunConfig,
  normalizeBotWorkItemsMap,
  readAllWorkspaceBotRequestsFromFlock,
  readSessionBotContextKind,
  readSessionBotId,
  readSessionBotKind,
  readWorkspaceBotConnectionsFromFlock,
  readWorkspaceBotFromFlock,
  readWorkspaceBotRequestFromFlock,
  readWorkspaceBotRequestsFromFlock,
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
  type BotRunConfig,
  type BotTriggerDoc,
  type BotWorkItemDoc,
  type McpServerId,
  type MemoryBinding,
  type SessionId,
  type SessionMeta,
  type WorkspaceBot,
  type WorkspaceFlockReadableFlock,
  type WorkspaceFlockWritableFlock,
  type WorkspaceId,
} from '@lody/shared';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { getAliveDocMeta } from '@/lib/loro/repo-existence';
import { reportIfWasmFault } from '@/lib/loro/wasm-runtime-health';
import type { BotToolsExposure } from '@/mcp/lody-mcp-http-protocol';
import { resolveBotSystemPrompt, type MemoryPromptBootstrap } from './bot-system-prompt';
import { resolveBotToolsExposureForSession } from './bot-tools-policy';

type WorkspaceFlockRepoLike = {
  openFlockDoc?: (docId: string) => Promise<{ flock: WorkspaceFlockReadableFlock }>;
};

type WorkspaceFlockWritableRepoLike = {
  openFlockDoc?: (docId: string) => Promise<{ flock: WorkspaceFlockWritableFlock }>;
};

export type MemoryBootstrapReader = (
  binding: MemoryBinding,
  requesterUserId: string
) => Promise<MemoryPromptBootstrap | null>;

export interface BotSessionBootstrap {
  readonly systemPrompt?: string;
  readonly exposeBotTools: BotToolsExposure;
  readonly defaultMcpServerIds: readonly McpServerId[];
  readonly defaultMemory?: MemoryBinding;
  readonly bot: WorkspaceBot | null;
  readonly profile: BotProfile | null;
}

const ORDINARY_SESSION_BOOTSTRAP: BotSessionBootstrap = Object.freeze({
  systemPrompt: undefined,
  exposeBotTools: 'none',
  defaultMcpServerIds: [],
  defaultMemory: undefined,
  bot: null,
  profile: null,
});

export type StrictWorkspaceBotReadResult =
  | { readonly ok: true; readonly bot: WorkspaceBot | null }
  | { readonly ok: false; readonly error: unknown };

/** Opens Workspace Flock once for a read, reporting WASM faults and returning `fallback` on error. */
export async function withWorkspaceFlockRead<T>(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  fn: (flock: WorkspaceFlockReadableFlock) => T,
  fallback: T
): Promise<T> {
  if (!workspaceId || typeof repo?.openFlockDoc !== 'function') return fallback;
  try {
    const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    return fn(handle.flock);
  } catch (error) {
    reportIfWasmFault(error);
    return fallback;
  }
}

async function withWorkspaceFlockWrite<T>(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  fn: (flock: WorkspaceFlockWritableFlock) => T,
  onUnavailableOrError?: { readonly fallback: T; readonly catchErrors?: boolean }
): Promise<T> {
  if (typeof repo?.openFlockDoc !== 'function') {
    if (onUnavailableOrError) return onUnavailableOrError.fallback;
    throw new Error('Workspace Flock repository unavailable');
  }
  try {
    const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    return fn(handle.flock);
  } catch (error) {
    if (onUnavailableOrError?.catchErrors) {
      reportIfWasmFault(error);
      return onUnavailableOrError.fallback;
    }
    throw error;
  }
}

async function pruneWorkspaceFlockEntries<TMap>(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  maxRetained: number,
  ops: {
    read: (flock: WorkspaceFlockWritableFlock, botId: BotId) => TMap;
    select: (current: TMap, maxRetained: number) => readonly string[];
    remove: (flock: WorkspaceFlockWritableFlock, botId: BotId, id: string) => boolean;
  }
): Promise<string[]> {
  return withWorkspaceFlockWrite(
    repo,
    workspaceId,
    (flock) =>
      ops.select(ops.read(flock, botId), maxRetained).filter((id) => ops.remove(flock, botId, id)),
    { fallback: [], catchErrors: true }
  );
}

/** Resolves the `WorkspaceBot` backing `meta` from an already-open Workspace Flock handle. */
export function readWorkspaceBotForSessionFromFlock(
  flock: WorkspaceFlockReadableFlock,
  meta: Pick<SessionMeta, 'id' | 'bot'> | null | undefined
): WorkspaceBot | null {
  if (!meta) return null;
  const botId = readSessionBotId(meta);
  if (botId) {
    const direct = readWorkspaceBotFromFlock(flock, botId);
    if (direct) return direct;
  }
  const bots = listWorkspaceBots(readWorkspaceFlockRowsFromFlock(flock));
  return bots.length > 0 ? findWorkspaceBotBySessionId(bots, meta.id) : null;
}

/** Reads every `WorkspaceBot` entity from the workspace Flock catalog (`['bot', BotId]`). */
export async function readWorkspaceBotsFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined
): Promise<WorkspaceBot[]> {
  return await withWorkspaceFlockRead(
    repo,
    workspaceId,
    (flock) => listWorkspaceBots(readWorkspaceFlockRowsFromFlock(flock)),
    []
  );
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
  return await withWorkspaceFlockRead(
    repo,
    workspaceId,
    (flock) => readWorkspaceBotForSessionFromFlock(flock, meta),
    null
  );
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
  if (!botId) return {};
  return await withWorkspaceFlockRead(
    repo,
    workspaceId,
    (flock) => readWorkspaceBotWorkItemsFromFlock(flock, botId),
    {}
  );
}

/**
 * Reads the effective WorkItem map for a Bot session.
 *
 * For a teammate chatting in their own per-member session of a shared
 * Specialist Bot, returns ONLY their session-local `SessionDoc.workItems` so
 * the owner's private WorkItems never leak. For the Bot's owner, returns
 * strictly Workspace Flock WorkItems (`['botWorkItem', botId, workItemId]`).
 * Falls back to `sessionWorkItems` only when no `botId` can be resolved
 * (legacy `botId`-less sessions/harnesses).
 */
export async function readMergedBotWorkItems(args: {
  repo: WorkspaceFlockRepoLike | null | undefined;
  workspaceId: WorkspaceId | null | undefined;
  meta: Pick<SessionMeta, 'id' | 'userId' | 'bot'> | null | undefined;
  sessionWorkItems?: unknown;
}): Promise<Record<string, BotWorkItemDoc>> {
  const readSessionItems = () => normalizeBotWorkItemsMap(args.sessionWorkItems);
  if (!args.meta) return readSessionItems();
  const explicitBotId = readSessionBotId(args.meta);
  return await withWorkspaceFlockRead(
    args.repo,
    args.workspaceId,
    (flock) => {
      const bot = readWorkspaceBotForSessionFromFlock(flock, args.meta);
      const isSharedMemberSession = Boolean(
        bot && args.meta?.userId && bot.ownerUserId !== args.meta.userId
      );
      if (isSharedMemberSession) return readSessionItems();
      const botId = bot?.id ?? explicitBotId;
      return botId ? readWorkspaceBotWorkItemsFromFlock(flock, botId) : readSessionItems();
    },
    explicitBotId ? {} : readSessionItems()
  );
}

/** Reads the effective WorkItem map for a session from alive metadata and Workspace Flock. */
export async function readBotWorkItemsForSession(
  manager: Pick<LoroDocumentManager, 'repo' | 'getOrCreateSessionDoc'>,
  workspaceId: WorkspaceId,
  sessionId: SessionId
): Promise<Record<string, BotWorkItemDoc>> {
  const [meta, doc] = await Promise.all([
    getAliveDocMeta<SessionMeta>(manager, getSessionRoomId(sessionId)).catch(() => undefined),
    manager.getOrCreateSessionDoc(sessionId),
  ]);
  const state = await doc.getDocState();
  return await readMergedBotWorkItems({
    repo: manager.repo,
    workspaceId,
    meta,
    sessionWorkItems: state?.workItems,
  });
}

/**
 * Checks whether a Bot session's runtime agent is permitted to execute.
 *
 * Production Bots run strictly on Lody Agent (`builtin:sorbet`). Unpackaged
 * desktop E2E runs (`LODY_E2E=1`) additionally allow the deterministic local
 * ScriptedAcpServer (`cliType: 'custom'`, `agentType: 'custom-e2e-*'`) seeded
 * through `window.__LODY_E2E_BRIDGE__.seedBot`.
 */
export function isBotRuntimeAgentAllowed(
  agent: Pick<SessionMeta, 'cliType' | 'agentType'> | null | undefined
): boolean {
  if (isSupportedBotAgentConfig(agent)) return true;
  return (
    process.env.LODY_E2E === '1' &&
    agent?.cliType === 'custom' &&
    typeof agent.agentType === 'string' &&
    agent.agentType.startsWith('custom-e2e-')
  );
}

/**
 * Enforces that Bot sessions execute strictly on Lody Agent (`builtin:sorbet`).
 * Ordinary non-Bot sessions are unaffected.
 */
export function assertBotSupportedAgent(
  meta: Pick<SessionMeta, 'bot'> | null | undefined,
  agent: Pick<SessionMeta, 'cliType' | 'agentType'> | null | undefined
): void {
  if (!meta || !isBotSession(meta)) return;
  if (!isBotRuntimeAgentAllowed(agent)) {
    throw new Error(
      '[BOT_AGENT_UNSUPPORTED] Bots only run on Lody Agent. Start a new chat or update this Bot to Lody Agent.'
    );
  }
}

/**
 * Fills omitted model/thinking fields on a Bot turn run-config from
 * `WorkspaceBot.runConfig` without overriding explicit turn values or bleeding
 * model-scoped options onto a different explicitly requested model.
 */
export function applyBotRunConfigDefaults<
  T extends {
    modelId?: string;
    configOptionValues?: Record<string, string | boolean>;
  },
>(config: T, rawBotRunConfig: BotRunConfig | undefined): T {
  const botRunConfig = normalizeBotRunConfig(rawBotRunConfig);
  if (!botRunConfig) return config;
  const explicitModelId =
    config.modelId ??
    (typeof config.configOptionValues?.model === 'string'
      ? config.configOptionValues.model
      : undefined);
  const modelId = explicitModelId ?? botRunConfig.modelId;
  const matchesBotModel =
    !botRunConfig.modelId || !explicitModelId || explicitModelId === botRunConfig.modelId;
  const mergedOptions =
    matchesBotModel && botRunConfig.configOptionValues
      ? {
          ...botRunConfig.configOptionValues,
          ...(config.configOptionValues ?? {}),
        }
      : config.configOptionValues;
  return {
    ...config,
    ...(config.modelId || !modelId ? {} : { modelId }),
    ...(mergedOptions && Object.keys(mergedOptions).length > 0
      ? { configOptionValues: mergedOptions }
      : {}),
  };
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
  return await withWorkspaceFlockWrite(repo, workspaceId, (flock) => {
    const current = readWorkspaceBotWorkItemsFromFlock(flock, botId);
    const next = updater(current[workItemId]);
    writeWorkspaceBotWorkItemToFlock(flock, botId, next);
    return next;
  });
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
  return await pruneWorkspaceFlockEntries(repo, workspaceId, botId, maxRetained, {
    read: readWorkspaceBotWorkItemsFromFlock,
    select: selectPrunableTriggerWorkItemIds,
    remove: deleteWorkspaceBotWorkItemFromFlock,
  });
}

/** Projects one Bot-owned trigger into Workspace Flock (`['botTrigger', botId, triggerId]`). */
export function writeBotTriggerInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  trigger: BotTriggerDoc
): Promise<boolean> {
  return withWorkspaceFlockWrite(
    repo,
    workspaceId,
    (flock) => writeWorkspaceBotTriggerToFlock(flock, botId, trigger),
    { fallback: false }
  );
}

/** Removes one Bot-owned trigger projection from Workspace Flock. */
export function deleteBotTriggerInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  triggerId: string
): Promise<boolean> {
  return withWorkspaceFlockWrite(
    repo,
    workspaceId,
    (flock) => deleteWorkspaceBotTriggerFromFlock(flock, botId, triggerId),
    { fallback: false, catchErrors: true }
  );
}

/** Projects one non-sensitive Bot connection summary into Workspace Flock (`['botConnection', botId, connectionId]`). */
export function writeBotConnectionInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  connection: BotConnectionDoc
): Promise<boolean> {
  return withWorkspaceFlockWrite(
    repo,
    workspaceId,
    (flock) => writeWorkspaceBotConnectionToFlock(flock, botId, connection),
    { fallback: false }
  );
}

/** Removes one Bot connection projection from Workspace Flock. */
export function deleteBotConnectionInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  connectionId: string
): Promise<boolean> {
  return withWorkspaceFlockWrite(
    repo,
    workspaceId,
    (flock) => deleteWorkspaceBotConnectionFromFlock(flock, botId, connectionId),
    { fallback: false, catchErrors: true }
  );
}

/** Reads all collaboration requests across every Bot from Workspace Flock (`['botRequest', ...]`). */
export async function readAllBotCollabRequestsFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined
): Promise<BotCollabRequestDoc[]> {
  return await withWorkspaceFlockRead(repo, workspaceId, readAllWorkspaceBotRequestsFromFlock, []);
}

/** Reads all collaboration requests targeting `botId` from Workspace Flock (`['botRequest', botId, requestId]`). */
export async function readBotCollabRequestsFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  botId: BotId | null | undefined
): Promise<Record<string, BotCollabRequestDoc>> {
  if (!botId) return {};
  return await withWorkspaceFlockRead(
    repo,
    workspaceId,
    (flock) => readWorkspaceBotRequestsFromFlock(flock, botId),
    {}
  );
}

/** Reads a single collaboration request by `(botId, requestId)` from Workspace Flock. */
export async function readBotCollabRequestByIdFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  botId: BotId | null | undefined,
  requestId: string | null | undefined
): Promise<BotCollabRequestDoc | null> {
  if (!botId || !requestId) return null;
  return await withWorkspaceFlockRead(
    repo,
    workspaceId,
    (flock) => readWorkspaceBotRequestFromFlock(flock, botId, requestId) ?? null,
    null
  );
}

/** Writes one collaboration request row into Workspace Flock (`['botRequest', botId, requestId]`). */
export function writeBotCollabRequestInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  request: BotCollabRequestDoc
): Promise<boolean> {
  return withWorkspaceFlockWrite(
    repo,
    workspaceId,
    (flock) => writeWorkspaceBotRequestToFlock(flock, botId, request),
    { fallback: false }
  );
}

/** Prunes oldest settled collaboration requests for `botId` beyond `maxRetained`. */
export async function pruneSettledCollabRequestsInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  maxRetained: number = BOT_COLLAB_REQUEST_RETENTION_LIMIT
): Promise<string[]> {
  return await pruneWorkspaceFlockEntries(repo, workspaceId, botId, maxRetained, {
    read: readWorkspaceBotRequestsFromFlock,
    select: selectPrunableCollabRequestIds,
    remove: deleteWorkspaceBotRequestFromFlock,
  });
}

/** Resolves the effective memory binding for a session turn, scoping Lody Memory to Bots only. */
export function resolveEffectiveTurnMemoryBinding(options: {
  readonly isBot: boolean;
  readonly isCollabRequest: boolean;
  readonly explicitMemory: MemoryBinding | undefined;
  readonly defaultMemory: MemoryBinding | undefined;
}): MemoryBinding | undefined {
  if (options.isCollabRequest) {
    return isLodyMemoryBinding(options.defaultMemory) ? options.defaultMemory : undefined;
  }
  if (
    options.explicitMemory !== undefined &&
    (options.isBot || !isLodyMemoryBinding(options.explicitMemory))
  ) {
    return options.explicitMemory;
  }
  return options.defaultMemory;
}

/**
 * Resolves the generic ACP session bootstrap parameters (`systemPrompt`,
 * `exposeBotTools`, Bot default MCP servers, and default memory binding) for any session.
 *
 * Ordinary sessions return immediately without touching Workspace Flock;
 * unsupported Bot versions throw `[BOT_SESSION_UNSUPPORTED]`.
 */
export async function resolveBotSessionBootstrap(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  meta: Pick<SessionMeta, 'id' | 'userId' | 'bot'> | null | undefined,
  options?: {
    readonly readMemoryBootstrap?: MemoryBootstrapReader;
    readonly requesterUserId?: string;
    readonly explicitMemory?: MemoryBinding;
  }
): Promise<BotSessionBootstrap> {
  const botKind = readSessionBotKind(meta);
  if (botKind === 'none') {
    return ORDINARY_SESSION_BOOTSTRAP;
  }
  if (botKind === 'unsupported') {
    resolveBotSystemPrompt('unsupported', null);
  }
  const botId = readSessionBotId(meta);
  const contextKind = readSessionBotContextKind(meta);
  const isCollabRequest = contextKind === 'collab_request';
  const includeChannels = !isCollabRequest && contextKind !== 'channel';
  const { bot, botConnections } = await withWorkspaceFlockRead<{
    bot: WorkspaceBot | null;
    botConnections: Record<string, BotConnectionDoc>;
  }>(
    repo,
    workspaceId,
    (flock) => {
      const candidate = botId
        ? (readWorkspaceBotFromFlock(flock, botId) ?? null)
        : readWorkspaceBotForSessionFromFlock(flock, meta);
      const verified =
        candidate && verifyWorkspaceBotOwnership(candidate, workspaceId) ? candidate : null;
      let connections: Record<string, BotConnectionDoc> = {};
      if (verified && includeChannels) {
        try {
          connections = readWorkspaceBotConnectionsFromFlock(flock, verified.id);
        } catch (error) {
          reportIfWasmFault(error);
        }
      }
      return { bot: verified, botConnections: connections };
    },
    { bot: null, botConnections: {} }
  );
  const profile = bot ? toBotProfile(bot) : null;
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
  const defaultMemory = isCollabRequest
    ? isLodyMemoryBinding(bot?.memory)
      ? bot.memory
      : undefined
    : bot?.memory;
  const effectiveMemory = resolveEffectiveTurnMemoryBinding({
    isBot: true,
    isCollabRequest,
    explicitMemory: options?.explicitMemory,
    defaultMemory,
  });
  const effectiveRequester = options?.requesterUserId?.trim() || meta?.userId?.trim() || '';
  let memoryBootstrap: MemoryPromptBootstrap | null = null;
  if (options?.readMemoryBootstrap && isLodyMemoryBinding(effectiveMemory) && effectiveRequester) {
    try {
      memoryBootstrap = await options.readMemoryBootstrap(effectiveMemory, effectiveRequester);
    } catch (error) {
      reportIfWasmFault(error);
      memoryBootstrap = null;
    }
  }
  return {
    systemPrompt: resolveBotSystemPrompt('v1', profile, {
      contextKind,
      ...(connectedChannels.length > 0 ? { connectedChannels } : {}),
      memoryBootstrap,
      hasMountedMemory: memoryBootstrap !== null,
    }),
    exposeBotTools: resolveBotToolsExposureForSession(meta, bot, meta?.userId),
    defaultMcpServerIds: isCollabRequest
      ? []
      : profile?.mcpServerIds
        ? [...profile.mcpServerIds]
        : [],
    defaultMemory,
    bot,
    profile,
  };
}
