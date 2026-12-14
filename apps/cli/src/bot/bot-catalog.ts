import {
  findWorkspaceBotBySessionId,
  getWorkspaceFlockDocId,
  listWorkspaceBots,
  readSessionBotId,
  readSessionCoordinatorKind,
  readWorkspaceFlockRowsFromFlock,
  toBotProfile,
  type BotProfile,
  type McpServerId,
  type SessionMeta,
  type WorkspaceBot,
  type WorkspaceFlockReadableFlock,
  type WorkspaceId,
} from '@lody/shared';
import { resolveBotSystemPrompt } from './bot-system-prompt';

export type WorkspaceFlockRepoLike = {
  openFlockDoc?: (docId: string) => Promise<{ flock: WorkspaceFlockReadableFlock }>;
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
