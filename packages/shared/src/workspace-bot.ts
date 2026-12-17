import type { AgentConfigId, BotId, MachineId, McpServerId, SessionId } from './ids';
import type { SessionMeta } from './schema';
import { normalizeMcpServerIdSelection } from './workspace-mcp';
import {
  BOT_PENDING_DECISION_TITLE_MAX_CHARS,
  isBotBackgroundContextSession,
  isBotSession,
  readSessionBotId,
} from './bot-session';

export { BOT_PENDING_DECISION_TITLE_MAX_CHARS };
export const WORKSPACE_BOT_VERSION = 1 as const;
export const DEFAULT_BOT_NAME = 'Lody';
export const DEFAULT_BOT_TONE =
  'Speak naturally and directly like a trusted, peer-level teammate. Match the user’s language and register (in Chinese, default to "你" rather than "您"), and avoid customer-service filler or overly deferential assistant phrasing.';
export const BOT_NAME_MAX_CHARS = 120;
export const BOT_DESCRIPTION_MAX_CHARS = 280;
export const BOT_AVATAR_URL_MAX_CHARS = 24_000;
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

export type ParsedWorkspaceBotIdOwnership =
  | { readonly kind: 'primary'; readonly workspaceId: string; readonly ownerUserId: string }
  | { readonly kind: 'specialist'; readonly ownerUserId: string };

/**
 * Extracts deterministic owner provenance from a structured `BotId` so senders and
 * receivers do not blindly trust mutable `ownerUserId` fields in Workspace Flock.
 */
export const parseWorkspaceBotOwnerFromId = (
  botId: string | null | undefined
): ParsedWorkspaceBotIdOwnership | null => {
  if (typeof botId !== 'string') return null;
  const trimmed = botId.trim();
  if (trimmed.startsWith('bot:primary:')) {
    const rest = trimmed.slice('bot:primary:'.length);
    const sep = rest.indexOf(':');
    if (sep <= 0 || sep >= rest.length - 1) return null;
    const workspaceId = rest.slice(0, sep).trim();
    const ownerUserId = rest.slice(sep + 1).trim();
    if (!workspaceId || !ownerUserId) return null;
    return { kind: 'primary', workspaceId, ownerUserId };
  }
  if (trimmed.startsWith('bot:specialist:')) {
    const rest = trimmed.slice('bot:specialist:'.length);
    const sep = rest.lastIndexOf(':');
    if (sep <= 0 || sep >= rest.length - 1) return null;
    const ownerUserId = rest.slice(0, sep).trim();
    const nonce = rest.slice(sep + 1).trim();
    if (!ownerUserId || !nonce) return null;
    return { kind: 'specialist', ownerUserId };
  }
  return null;
};

/**
 * Verifies that a Workspace Flock `WorkspaceBot` row's `id`, `kind`, and `ownerUserId`
 * are internally consistent (and for primary Bots, match the current `workspaceId`).
 */
export const verifyWorkspaceBotOwnership = (
  bot: Pick<WorkspaceBot, 'id' | 'kind' | 'ownerUserId'> | null | undefined,
  workspaceId?: string | null
): boolean => {
  if (!bot) return false;
  const parsed = parseWorkspaceBotOwnerFromId(bot.id);
  if (!parsed) return false;
  if (parsed.kind !== bot.kind) return false;
  if (parsed.ownerUserId !== bot.ownerUserId) return false;
  if (parsed.kind === 'primary' && workspaceId && parsed.workspaceId !== workspaceId.trim()) {
    return false;
  }
  return true;
};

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
  if (r.v !== WORKSPACE_BOT_VERSION) return undefined;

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
  const mcpServerIds = normalizeMcpServerIdSelection(r.mcpServerIds);
  const skillNames = normalizeStringList(r.skillNames);
  const isArchived = r.isArchived === true ? true : undefined;
  const createdAt = normalizeFiniteTimestamp(r.createdAt, 0);
  const updatedAt = normalizeFiniteTimestamp(r.updatedAt, createdAt);
  const revision = normalizeRevision(r.revision);

  return {
    v: WORKSPACE_BOT_VERSION,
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
    ...(mcpServerIds !== undefined ? { mcpServerIds } : {}),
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

/**
 * Whether `currentUserId` is allowed to open and directly chat with this Bot.
 *
 * - Owners can always chat directly with their own non-archived Bots.
 * - Teammates can chat directly ONLY with workspace-shared Specialist Bots.
 * - Teammates can discover and `@`-request another member's Primary Bot, but
 *   can NEVER open a direct chat with it.
 */
export const canDirectChatWorkspaceBot = (
  bot: Pick<WorkspaceBot, 'kind' | 'ownerUserId' | 'visibility' | 'isArchived'>,
  currentUserId: string | null | undefined
): boolean => {
  if (bot.isArchived === true) return false;
  if (currentUserId && bot.ownerUserId === currentUserId) return true;
  return bot.kind === 'specialist' && bot.visibility === 'workspace';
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

/**
 * Lists active Primary Bots belonging to OTHER workspace members that `currentUserId`
 * may discover and reach via `@` mention requests (never direct chat).
 */
export const listColleaguePrimaryWorkspaceBots = (
  bots: readonly WorkspaceBot[],
  currentUserId: string | null | undefined
): WorkspaceBot[] => {
  if (!currentUserId) return [];
  return bots
    .filter(
      (bot) =>
        bot.isArchived !== true &&
        bot.kind === 'primary' &&
        bot.visibility === 'workspace' &&
        bot.ownerUserId !== currentUserId
    )
    .sort((a, b) => a.name.localeCompare(b.name) || a.ownerUserId.localeCompare(b.ownerUserId));
};

/**
 * Lists every active Bot that `currentUserId` can `@` mention from a composer:
 * colleagues' Primary Bots, colleagues' Shared Team Bots, and own Specialist Bots.
 * Private Specialist Bots belonging to other members are never returned.
 */
export const listMentionableWorkspaceBots = (
  bots: readonly WorkspaceBot[],
  currentUserId: string | null | undefined,
  options?: { excludeBotId?: BotId | null }
): WorkspaceBot[] => {
  if (!currentUserId) return [];
  const excluded = options?.excludeBotId ?? null;
  const colleaguesPrimary = listColleaguePrimaryWorkspaceBots(bots, currentUserId);
  const sharedSpecialists = listSharedSpecialistWorkspaceBots(bots, currentUserId);
  const ownSpecialists = listSpecialistWorkspaceBots(bots, currentUserId);
  const seen = new Set<BotId>();
  const out: WorkspaceBot[] = [];
  for (const bot of [...colleaguesPrimary, ...sharedSpecialists, ...ownSpecialists]) {
    if (excluded && bot.id === excluded) continue;
    if (seen.has(bot.id)) continue;
    seen.add(bot.id);
    out.push(bot);
  }
  return out;
};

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

/**
 * Lists active workspace-shared specialist Bots created by OTHER members
 * (`visibility === 'workspace'`, `ownerUserId !== currentUserId`), ordered by creation time then name.
 */
export const listSharedSpecialistWorkspaceBots = (
  bots: readonly WorkspaceBot[],
  currentUserId: string | null | undefined
): WorkspaceBot[] => {
  if (!currentUserId) return [];
  return bots
    .filter(
      (bot) =>
        bot.isArchived !== true &&
        bot.kind === 'specialist' &&
        bot.visibility === 'workspace' &&
        bot.ownerUserId !== currentUserId
    )
    .sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name));
};

export type BotSessionAccessDenialReason = 'bot_archived' | 'bot_private' | 'bot_owner_only';

export type BotSessionAccessVerdict =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: BotSessionAccessDenialReason };

/**
 * Authoritative visibility & ownership check for running a turn inside a Bot session.
 *
 * - Owners can always run turns in their non-archived Bots.
 * - Teammates may only run turns inside their OWN dedicated per-member chat session
 *   for another member's active `specialist` Bot whose `visibility === 'workspace'`.
 * - If the owner switches the Bot back to `private` or archives it, subsequent turns
 *   immediately evaluate to `{ allowed: false }`.
 */
export const canAccessBotSessionForUser = (
  bot: Pick<
    WorkspaceBot,
    'id' | 'kind' | 'ownerUserId' | 'visibility' | 'activeSessionId' | 'isArchived'
  > | null,
  meta: Pick<SessionMeta, 'id' | 'userId' | 'bot'> | null | undefined,
  requesterUserId: string | null | undefined
): BotSessionAccessVerdict => {
  if (!meta || !isBotSession(meta)) return { allowed: true };
  if (!bot) {
    if (meta.userId && (!requesterUserId || meta.userId !== requesterUserId)) {
      return { allowed: false, reason: 'bot_private' };
    }
    return { allowed: true };
  }
  if (bot.isArchived === true) {
    return { allowed: false, reason: 'bot_archived' };
  }
  if (requesterUserId && bot.ownerUserId === requesterUserId) {
    return { allowed: true };
  }
  if (bot.visibility !== 'workspace') {
    return { allowed: false, reason: 'bot_private' };
  }
  if (bot.kind !== 'specialist') {
    return { allowed: false, reason: 'bot_owner_only' };
  }
  if (meta.id === bot.activeSessionId) {
    return { allowed: false, reason: 'bot_owner_only' };
  }
  if (isBotBackgroundContextSession(meta)) {
    return { allowed: false, reason: 'bot_owner_only' };
  }
  if (!requesterUserId || !meta.userId || meta.userId !== requesterUserId) {
    return { allowed: false, reason: 'bot_owner_only' };
  }
  return { allowed: true };
};

const sessionActivityTimestamp = (
  session: Pick<SessionMeta, 'lastMessageAt' | 'createdAt'>
): number => {
  if (typeof session.lastMessageAt === 'number' && Number.isFinite(session.lastMessageAt)) {
    return session.lastMessageAt;
  }
  const created = session.createdAt ? Date.parse(session.createdAt) : 0;
  return Number.isFinite(created) ? created : 0;
};

/**
 * Resolves the active chat session for `userId` talking to `bot`:
 * - For the Bot's owner: returns `bot.activeSessionId` if present and active.
 * - For another workspace member: returns their newest active dedicated member chat
 *   session bound to `bot.id` (never the owner's `activeSessionId` or background trigger contexts).
 */
export const findBotMemberChatSession = <T extends SessionMeta>(
  sessions: readonly T[],
  bot: Pick<WorkspaceBot, 'id' | 'ownerUserId' | 'activeSessionId'>,
  userId: string | null | undefined
): T | null => {
  if (!userId) return null;
  if (bot.ownerUserId === userId) {
    return (
      sessions.find((session) => !session.isArchived && session.id === bot.activeSessionId) ?? null
    );
  }
  let best: T | null = null;
  let bestTs = -1;
  for (const session of sessions) {
    if (session.isArchived) continue;
    if (session.id === bot.activeSessionId) continue;
    if (session.userId !== userId) continue;
    if (readSessionBotId(session) !== bot.id) continue;
    if (isBotBackgroundContextSession(session)) continue;
    const ts = sessionActivityTimestamp(session);
    if (!best || ts > bestTs) {
      best = session;
      bestTs = ts;
    }
  }
  return best;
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
