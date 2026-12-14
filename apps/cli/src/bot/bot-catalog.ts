import {
  deleteWorkspaceBotTriggerFromFlock,
  deleteWorkspaceBotWorkItemFromFlock,
  findWorkspaceBotBySessionId,
  getWorkspaceFlockDocId,
  listWorkspaceBots,
  normalizeCoordinatorWorkItemsMap,
  readSessionBotId,
  readSessionCoordinatorKind,
  readWorkspaceBotTriggersFromFlock,
  readWorkspaceBotWorkItemsFromFlock,
  readWorkspaceFlockRowsFromFlock,
  toBotProfile,
  writeWorkspaceBotTriggerToFlock,
  writeWorkspaceBotWorkItemToFlock,
  type BotId,
  type BotProfile,
  type CoordinatorTriggerDoc,
  type CoordinatorWorkItemDoc,
  type McpServerId,
  type SessionMeta,
  type WorkspaceBot,
  type WorkspaceFlockReadableFlock,
  type WorkspaceFlockWritableFlock,
  type WorkspaceId,
} from '@lody/shared';
import { resolveBotSystemPrompt } from './bot-system-prompt';

export type WorkspaceFlockRepoLike = {
  openFlockDoc?: (docId: string) => Promise<{ flock: WorkspaceFlockReadableFlock }>;
};

export type WorkspaceFlockWritableRepoLike = {
  openFlockDoc?: (docId: string) => Promise<{ flock: WorkspaceFlockWritableFlock }>;
};

export interface BotSessionBootstrap {
  readonly systemPrompt?: string;
  readonly exposeCoordinatorTools: boolean;
  readonly defaultMcpServerIds: readonly McpServerId[];
  readonly bot: WorkspaceBot | null;
  readonly profile: BotProfile | null;
}

const ORDINARY_SESSION_BOOTSTRAP: BotSessionBootstrap = Object.freeze({
  systemPrompt: undefined,
  exposeCoordinatorTools: false,
  defaultMcpServerIds: [],
  bot: null,
  profile: null,
});

/** Reads every `WorkspaceBot` entity from the workspace Flock catalog (`['bot', BotId]`). */
export async function readWorkspaceBotsFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined
): Promise<WorkspaceBot[]> {
  if (!workspaceId || typeof repo?.openFlockDoc !== 'function') return [];
  try {
    const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    return listWorkspaceBots(readWorkspaceFlockRowsFromFlock(handle.flock));
  } catch {
    return [];
  }
}

/** Reads a single `WorkspaceBot` entity by `botId` from Workspace Flock. */
export async function readWorkspaceBotByIdFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  botId: BotId | null | undefined
): Promise<WorkspaceBot | null> {
  if (!botId) return null;
  const bots = await readWorkspaceBotsFromRepo(repo, workspaceId);
  return bots.find((candidate) => candidate.id === botId) ?? null;
}

/** Resolves the first-class `WorkspaceBot` backing `meta` (by `botId` pointer or `activeSessionId`). */
export async function readWorkspaceBotForSession(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  meta: Pick<SessionMeta, 'id' | 'coordinator'> | null | undefined
): Promise<WorkspaceBot | null> {
  if (!meta) return null;
  const bots = await readWorkspaceBotsFromRepo(repo, workspaceId);
  if (bots.length === 0) return null;
  const botId = readSessionBotId(meta);
  if (botId) {
    const direct = bots.find((candidate) => candidate.id === botId);
    if (direct) return direct;
  }
  return findWorkspaceBotBySessionId(bots, meta.id);
}

/** Resolves the owning `BotId` from `SessionMeta.coordinator.botId` or Workspace Flock lookup. */
export async function resolveSessionBotIdFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  meta: Pick<SessionMeta, 'id' | 'coordinator'> | null | undefined
): Promise<BotId | null> {
  const direct = readSessionBotId(meta);
  if (direct) return direct;
  const bot = await readWorkspaceBotForSession(repo, workspaceId, meta);
  return bot?.id ?? null;
}

/** Reads all `CoordinatorWorkItemDoc` entries owned by `botId` from Workspace Flock. */
export async function readBotWorkItemsFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  botId: BotId | null | undefined
): Promise<Record<string, CoordinatorWorkItemDoc>> {
  if (!workspaceId || !botId || typeof repo?.openFlockDoc !== 'function') return {};
  try {
    const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    return readWorkspaceBotWorkItemsFromFlock(handle.flock, botId);
  } catch {
    return {};
  }
}

/**
 * Reads the effective WorkItem map for a coordinator / Bot session.
 *
 * When `meta` is associated with a `botId`, authoritative Bot-level WorkItems
 * from Workspace Flock (`['botWorkItem', botId, workItemId]`) overlay any
 * session-local legacy entries so WorkItems survive Bot conversation resets.
 */
export async function readMergedCoordinatorWorkItems(args: {
  repo: WorkspaceFlockRepoLike | null | undefined;
  workspaceId: WorkspaceId | null | undefined;
  meta: Pick<SessionMeta, 'id' | 'coordinator'> | null | undefined;
  sessionWorkItems?: unknown;
}): Promise<Record<string, CoordinatorWorkItemDoc>> {
  const legacyMap = normalizeCoordinatorWorkItemsMap(args.sessionWorkItems);
  const botId = await resolveSessionBotIdFromRepo(args.repo, args.workspaceId, args.meta);
  if (!botId) return legacyMap;
  const flockMap = await readBotWorkItemsFromRepo(args.repo, args.workspaceId, botId);
  if (Object.keys(flockMap).length === 0) return legacyMap;
  return { ...legacyMap, ...flockMap };
}

/** Atomically upserts one Bot-owned WorkItem in Workspace Flock (`['botWorkItem', botId, workItemId]`). */
export async function upsertBotWorkItemInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  workItemId: string,
  updater: (existing: CoordinatorWorkItemDoc | undefined) => CoordinatorWorkItemDoc
): Promise<CoordinatorWorkItemDoc> {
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
  } catch {
    return false;
  }
}

/** Reads all Bot-owned trigger projections from Workspace Flock (`['botTrigger', botId, triggerId]`). */
export async function readBotTriggersFromRepo(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  botId: BotId | null | undefined
): Promise<Record<string, CoordinatorTriggerDoc>> {
  if (!workspaceId || !botId || typeof repo?.openFlockDoc !== 'function') return {};
  try {
    const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    return readWorkspaceBotTriggersFromFlock(handle.flock, botId);
  } catch {
    return {};
  }
}

/** Projects one Bot-owned trigger into Workspace Flock (`['botTrigger', botId, triggerId]`). */
export async function writeBotTriggerInRepo(
  repo: WorkspaceFlockWritableRepoLike | null | undefined,
  workspaceId: WorkspaceId,
  botId: BotId,
  trigger: CoordinatorTriggerDoc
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
  } catch {
    return false;
  }
}

/**
 * Resolves the generic ACP session bootstrap parameters (`systemPrompt`,
 * `exposeCoordinatorTools`, Bot default MCP servers) for any session.
 *
 * Ordinary sessions return immediately without touching Workspace Flock;
 * unsupported coordinator versions throw `[COORDINATOR_UNSUPPORTED]`.
 */
export async function resolveBotSessionBootstrap(
  repo: WorkspaceFlockRepoLike | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  meta: Pick<SessionMeta, 'id' | 'coordinator'> | null | undefined
): Promise<BotSessionBootstrap> {
  const coordinatorKind = readSessionCoordinatorKind(meta);
  if (coordinatorKind === 'none') {
    return ORDINARY_SESSION_BOOTSTRAP;
  }
  if (coordinatorKind === 'unsupported') {
    // Throws the canonical `[COORDINATOR_UNSUPPORTED]` error.
    resolveBotSystemPrompt('unsupported', null);
  }
  const bot = await readWorkspaceBotForSession(repo, workspaceId, meta);
  const profile = bot ? toBotProfile(bot) : null;
  return {
    systemPrompt: resolveBotSystemPrompt('v1', profile),
    exposeCoordinatorTools: true,
    defaultMcpServerIds: profile?.mcpServerIds ? [...profile.mcpServerIds] : [],
    bot,
    profile,
  };
}
