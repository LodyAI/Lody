import type { AgentConfigId, BotId, MachineId, McpServerId, SessionId } from './ids';

export const WORKSPACE_BOT_VERSION = 1 as const;
export const DEFAULT_BOT_NAME = 'Lody';
export const DEFAULT_BOT_TONE =
  'Speak naturally and directly like a trusted, peer-level teammate. Match the user’s language and register (in Chinese, default to "你" rather than "您"), and avoid customer-service filler or overly deferential assistant phrasing.';
export const BOT_NAME_MAX_CHARS = 120;
export const BOT_DESCRIPTION_MAX_CHARS = 280;
export const BOT_AVATAR_URL_MAX_CHARS = 24_000;
export const BOT_PENDING_DECISION_TITLE_MAX_CHARS = 80;
export const BOT_PROMPT_MAX_CHARS = 16_000;
export const BOT_LIST_MAX_ITEMS = 64;

export type BotKind = 'primary' | 'specialist';
export type BotVisibility = 'private' | 'workspace';

/**
 * First-class Bot entity stored in Workspace Flock (`['bot', BotId]`).
 *
 * Separating Bot identity, persona, capability defaults, and active conversation
 * pointer from `SessionMeta` lets a Bot keep a stable identity and configuration
 * across "New chat" conversation resets without bloating Workspace Meta.
 */
export type WorkspaceBot = {
  readonly v: 1;
  readonly id: BotId;
  readonly kind: BotKind;
  readonly ownerUserId: string;
  readonly visibility: BotVisibility;
  readonly name: string;
  readonly description?: string;
  readonly avatarUrl?: string;
  /** Current active underlying session hosting this Bot's conversation stream. */
  readonly activeSessionId: SessionId;
  /** Host execution machine and optional agent configuration for this Bot. */
  readonly machineId: MachineId;
  readonly agentConfigId?: AgentConfigId;
  /** User-authored voice/persona; replaces `DEFAULT_BOT_TONE` when set. */
  readonly tone?: string;
  /** User-authored working instructions appended alongside the internal protocol. */
  readonly instructions?: string;
  /** Bot-level default MCP servers; explicit project-level `[]` disables still take precedence. */
  readonly mcpServerIds?: readonly McpServerId[];
  /** Bound skill names loaded into the Bot's instructions. */
  readonly skillNames?: readonly string[];
  readonly isArchived?: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly revision: number;
};

/** Lightweight read projection consumed by Bot UI and prompt builders. */
export type BotProfile = {
  readonly botId?: BotId;
  readonly botKind: BotKind;
  readonly name: string;
  readonly description?: string;
  readonly tone?: string;
  readonly instructions?: string;
  readonly avatarUrl?: string;
  readonly visibility: BotVisibility;
  readonly mcpServerIds?: readonly McpServerId[];
  readonly skillNames?: readonly string[];
};

export const derivePrimaryBotId = (workspaceId: string, ownerUserId: string): BotId =>
  `bot:primary:${workspaceId.trim()}:${ownerUserId.trim()}` as BotId;

export const createSpecialistBotId = (ownerUserId: string, nonce: string): BotId =>
  `bot:specialist:${ownerUserId.trim()}:${nonce.trim()}` as BotId;

const normalizeBoundedText = (raw: unknown, maxChars: number): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars).trimEnd() : trimmed;
};

const normalizeStringList = (raw: unknown, maxCount = BOT_LIST_MAX_ITEMS): string[] | undefined => {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxCount) break;
  }
  return out.length > 0 ? out : undefined;
};

const normalizeFiniteTimestamp = (raw: unknown, fallback = 0): number =>
  typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : fallback;

const normalizeRevision = (raw: unknown): number =>
  typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 ? raw : 1;

export const normalizeWorkspaceBot = (raw: unknown): WorkspaceBot | undefined => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (r.v !== 1) return undefined;

  const id = typeof r.id === 'string' ? r.id.trim() : '';
  const ownerUserId = typeof r.ownerUserId === 'string' ? r.ownerUserId.trim() : '';
  const activeSessionId = typeof r.activeSessionId === 'string' ? r.activeSessionId.trim() : '';
  const machineId = typeof r.machineId === 'string' ? r.machineId.trim() : '';
  if (!id || !ownerUserId || !activeSessionId || !machineId) return undefined;

  const kind: BotKind = r.kind === 'specialist' ? 'specialist' : 'primary';
  const visibility: BotVisibility =
    r.visibility === 'workspace' || r.visibility === 'private'
      ? r.visibility
      : kind === 'specialist'
        ? 'private'
        : 'workspace';
  const name = normalizeBoundedText(r.name, BOT_NAME_MAX_CHARS) || DEFAULT_BOT_NAME;
  const description = normalizeBoundedText(r.description, BOT_DESCRIPTION_MAX_CHARS);
  const rawAvatarUrl = typeof r.avatarUrl === 'string' ? r.avatarUrl.trim() : '';
  const avatarUrl =
    rawAvatarUrl && rawAvatarUrl.length <= BOT_AVATAR_URL_MAX_CHARS ? rawAvatarUrl : undefined;
  const agentConfigId =
    typeof r.agentConfigId === 'string' && r.agentConfigId.trim()
      ? (r.agentConfigId.trim() as AgentConfigId)
      : undefined;
  const tone = normalizeBoundedText(r.tone, BOT_PROMPT_MAX_CHARS);
  const instructions = normalizeBoundedText(r.instructions, BOT_PROMPT_MAX_CHARS);
  const mcpServerIds = normalizeStringList(r.mcpServerIds) as McpServerId[] | undefined;
  const skillNames = normalizeStringList(r.skillNames);
  const isArchived = r.isArchived === true ? true : undefined;
  const createdAt = normalizeFiniteTimestamp(r.createdAt, 0);
  const updatedAt = normalizeFiniteTimestamp(r.updatedAt, createdAt);
  const revision = normalizeRevision(r.revision);

  return {
    v: 1,
    id: id as BotId,
    kind,
    ownerUserId,
    visibility,
    name,
    ...(description ? { description } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
    activeSessionId: activeSessionId as SessionId,
    machineId: machineId as MachineId,
    ...(agentConfigId ? { agentConfigId } : {}),
    ...(tone ? { tone } : {}),
    ...(instructions ? { instructions } : {}),
    ...(mcpServerIds ? { mcpServerIds } : {}),
    ...(skillNames ? { skillNames } : {}),
    ...(isArchived ? { isArchived } : {}),
    createdAt,
    updatedAt,
    revision,
  };
};

export const serializeWorkspaceBotRow = (bot: WorkspaceBot): WorkspaceBot => {
  const normalized = normalizeWorkspaceBot(bot);
  if (!normalized) {
    throw new Error(`Invalid WorkspaceBot row: ${String((bot as { id?: unknown })?.id ?? '')}`);
  }
  return normalized;
};

/** Whether `currentUserId` is allowed to discover and read this Bot in the workspace catalog. */
export const canReadWorkspaceBot = (
  bot: Pick<WorkspaceBot, 'ownerUserId' | 'visibility' | 'isArchived'>,
  currentUserId: string | null | undefined
): boolean => {
  if (bot.isArchived === true) return false;
  if (bot.visibility === 'workspace') return true;
  return Boolean(currentUserId && bot.ownerUserId === currentUserId);
};

/** Only a Bot's owner may edit, reset, or archive it. */
export const canManageWorkspaceBot = (
  bot: Pick<WorkspaceBot, 'ownerUserId'>,
  currentUserId: string | null | undefined
): boolean => Boolean(currentUserId && bot.ownerUserId === currentUserId);

/** Lists active Bots readable by `currentUserId` (own Bots + workspace-visible Bots). */
export const listAccessibleWorkspaceBots = (
  bots: readonly WorkspaceBot[],
  currentUserId: string | null | undefined
): WorkspaceBot[] => bots.filter((bot) => canReadWorkspaceBot(bot, currentUserId));

/** Finds the active primary Bot owned by `currentUserId`. */
export const findPrimaryWorkspaceBot = (
  bots: readonly WorkspaceBot[],
  currentUserId: string | null | undefined
): WorkspaceBot | null => {
  if (!currentUserId) return null;
  let best: WorkspaceBot | null = null;
  for (const bot of bots) {
    if (bot.isArchived === true || bot.kind !== 'primary' || bot.ownerUserId !== currentUserId) {
      continue;
    }
    if (!best || bot.updatedAt > best.updatedAt) {
      best = bot;
    }
  }
  return best;
};

/** Lists active specialist Bots owned by `currentUserId`, ordered by creation time then name. */
export const listSpecialistWorkspaceBots = (
  bots: readonly WorkspaceBot[],
  currentUserId: string | null | undefined
): WorkspaceBot[] => {
  if (!currentUserId) return [];
  return bots
    .filter(
      (bot) =>
        bot.isArchived !== true && bot.kind === 'specialist' && bot.ownerUserId === currentUserId
    )
    .sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name));
};

/** Finds the active Bot currently backed by `sessionId` (if any). */
export const findWorkspaceBotBySessionId = (
  bots: readonly WorkspaceBot[],
  sessionId: SessionId | string | null | undefined
): WorkspaceBot | null => {
  if (!sessionId) return null;
  for (const bot of bots) {
    if (bot.isArchived === true) continue;
    if (bot.activeSessionId === sessionId) return bot;
  }
  return null;
};

/** Projects a `WorkspaceBot` into a `BotProfile` for UI and system-prompt consumers. */
export const toBotProfile = (bot: WorkspaceBot): BotProfile => ({
  botId: bot.id,
  botKind: bot.kind,
  name: bot.name,
  ...(bot.description ? { description: bot.description } : {}),
  ...(bot.tone ? { tone: bot.tone } : {}),
  ...(bot.instructions ? { instructions: bot.instructions } : {}),
  ...(bot.avatarUrl ? { avatarUrl: bot.avatarUrl } : {}),
  visibility: bot.visibility,
  ...(bot.mcpServerIds ? { mcpServerIds: bot.mcpServerIds } : {}),
  ...(bot.skillNames ? { skillNames: bot.skillNames } : {}),
});
