import { isSensitiveAgentRoleConfigOptionKey } from './agent-role';
import {
  isModelScopedSessionDefaultConfigId,
  type ModelScopedSessionDefaultConfigId,
} from './agent-session-defaults';
import type { AcpConfigOptionValue } from './ai';
import {
  isPlainRecord,
  normalizeBoundedText,
  normalizeNonNegativeTimestamp,
} from './bot-normalize';
import type { AgentConfigId, BotId, MachineId, McpServerId, SessionId, WorkspaceId } from './ids';
import { MemoryBindingSchema, type MemoryBinding } from './memory-provider';
import type { SessionMeta } from './schema';
import { normalizeMcpServerIdSelection } from './workspace-mcp';
import { isBotBackgroundContextSession, isBotSession, readSessionBotId } from './bot-session';

export const WORKSPACE_BOT_VERSION = 1 as const;
export const DEFAULT_BOT_NAME = 'Lody';
export const BOT_NAME_MAX_CHARS = 120;
export const BOT_DESCRIPTION_MAX_CHARS = 280;
export const BOT_AVATAR_URL_MAX_CHARS = 24_000;
export const BOT_AVATAR_REV_MAX_CHARS = 64;
export const BOT_LIST_MAX_ITEMS = 64;
export const BOT_RUN_CONFIG_MODEL_ID_MAX_CHARS = 240;
export const BOT_RUN_CONFIG_OPTION_VALUE_MAX_CHARS = 120;
export const BOT_RUN_CONFIG_MAX_OPTIONS = 16;
export const BOT_UNPROMPTED_MSG_CAP_MIN = 1;
export const BOT_UNPROMPTED_MSG_CAP_DEFAULT = 3;
export const BOT_UNPROMPTED_MSG_CAP_MAX = 5;

export const resolveBotUnpromptedMessageCap = (
  bot?: Pick<WorkspaceBot, 'maxUnpromptedMessages'> | null
): number => {
  const raw = bot?.maxUnpromptedMessages;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return BOT_UNPROMPTED_MSG_CAP_DEFAULT;
  return Math.min(
    BOT_UNPROMPTED_MSG_CAP_MAX,
    Math.max(BOT_UNPROMPTED_MSG_CAP_MIN, Math.floor(raw))
  );
};

type BotKind = 'primary' | 'specialist';
export type BotVisibility = 'private' | 'workspace';

/** Model-scoped option keys permitted in `WorkspaceBot.runConfig.configOptionValues`. */
export type BotRunConfigOptionKey = ModelScopedSessionDefaultConfigId;

export type BotRunConfigOptionValues = Readonly<
  Partial<Record<BotRunConfigOptionKey, AcpConfigOptionValue>>
>;

/**
 * Non-empty Bot-level model and thinking configuration shared across every Bot
 * surface (main chat, Feishu/IM channels, GitHub/Schedule triggers, and
 * collaboration requests). Stored directly on `WorkspaceBot` in Workspace Flock
 * so switching model or thinking effort takes effect immediately across every
 * channel without sending a message in main chat first. Omit `runConfig`
 * (`undefined`) to inherit the bound Lody Agent's defaults.
 */
export type BotRunConfig =
  | {
      readonly modelId: string;
      readonly configOptionValues?: BotRunConfigOptionValues;
    }
  | {
      readonly modelId?: undefined;
      readonly configOptionValues: BotRunConfigOptionValues;
    };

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
  /**
   * Short revision token pointing to this Bot's custom avatar blob in the lazy
   * `{workspaceId}:ba` Flock (`['avatar', botId]`). Inline base64 data URLs
   * never enter Workspace Flock; cleared automatically when `isArchived` is true.
   */
  readonly avatarRev?: string;
  /** Current active underlying session hosting this Bot's conversation stream. */
  readonly activeSessionId: SessionId;
  /** Host execution machine and optional agent configuration for this Bot. */
  readonly machineId: MachineId;
  readonly agentConfigId?: AgentConfigId;
  /** Optional Bot-level model & thinking overrides shared across all surfaces/channels. */
  readonly runConfig?: BotRunConfig;
  /** Optional mounted memory binding (at most one per Bot). */
  readonly memory?: MemoryBinding;
  /** Bot-level default MCP servers; explicit project-level `[]` disables still take precedence. */
  readonly mcpServerIds?: readonly McpServerId[];
  /** Bound skill names loaded into the Bot's instructions. */
  readonly skillNames?: readonly string[];
  /** Per-turn outbound cap for background/unprompted wakes (1..5, default 3). */
  readonly maxUnpromptedMessages?: number;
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
  readonly memory?: MemoryBinding;
  readonly runConfig?: BotRunConfig;
  readonly avatarUrl?: string;
  readonly visibility: BotVisibility;
  readonly mcpServerIds?: readonly McpServerId[];
  readonly skillNames?: readonly string[];
};

export const derivePrimaryBotId = (workspaceId: string, ownerUserId: string): BotId =>
  `bot:primary:${workspaceId.trim()}:${ownerUserId.trim()}` as BotId;

export const createSpecialistBotId = (ownerUserId: string, nonce: string): BotId =>
  `bot:specialist:${ownerUserId.trim()}:${nonce.trim()}` as BotId;

type ParsedWorkspaceBotIdOwnership =
  | { readonly kind: 'primary'; readonly workspaceId: string; readonly ownerUserId: string }
  | { readonly kind: 'specialist'; readonly ownerUserId: string };

/**
 * Extracts deterministic owner provenance from a structured `BotId` so senders and
 * receivers do not blindly trust mutable `ownerUserId` fields in Workspace Flock.
 */
const parseWorkspaceBotOwnerFromId = (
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

declare const VERIFIED_WORKSPACE_BOT: unique symbol;
export type VerifiedWorkspaceBot = WorkspaceBot & { readonly [VERIFIED_WORKSPACE_BOT]: true };
export type VerifiedSpecialistBot = VerifiedWorkspaceBot & { readonly kind: 'specialist' };

export function verifyWorkspaceBot(
  bot: WorkspaceBot | null | undefined,
  workspaceId: WorkspaceId
): VerifiedWorkspaceBot | null {
  return bot && workspaceId && verifyWorkspaceBotOwnership(bot, workspaceId)
    ? (bot as VerifiedWorkspaceBot)
    : null;
}

export function isVerifiedSpecialistBot(
  bot: VerifiedWorkspaceBot | null | undefined
): bot is VerifiedSpecialistBot {
  return Boolean(bot && bot.kind === 'specialist');
}

/**
 * Resolves an active, ownership-verified Bot managed by `userId`.
 * Fails closed when `workspaceId`, `userId`, or `botId` is absent, archived,
 * unverified, or owned by another user.
 */
export function findManagedActiveWorkspaceBot(
  bots: readonly WorkspaceBot[],
  botId: string | null | undefined,
  workspaceId: WorkspaceId | null | undefined,
  userId: string | null | undefined
): VerifiedWorkspaceBot | null {
  const normalizedId = botId?.trim();
  if (!normalizedId || !workspaceId || !userId) return null;
  const found = bots.find((entry) => entry.id === normalizedId);
  if (!found || found.isArchived) return null;
  const verified = verifyWorkspaceBot(found, workspaceId);
  if (!verified || !canManageWorkspaceBot(verified, userId)) return null;
  return verified;
}

export const normalizeBotSkillNames = (
  raw: unknown,
  maxCount = BOT_LIST_MAX_ITEMS
): string[] | undefined => normalizeStringList(raw, maxCount);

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

const normalizeRevision = (raw: unknown): number =>
  typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 ? raw : 1;

/**
 * Config option keys permitted in `WorkspaceBot.runConfig.configOptionValues`.
 *
 * Restricts persisted Bot overrides strictly to non-sensitive model-scoped
 * controls (thinking/reasoning effort and model speed), never permission, plan,
 * interaction modes, or secret-shaped keys.
 */
export const isBotRunConfigOptionKey = (key: string): key is BotRunConfigOptionKey => {
  const trimmed = key.trim();
  if (!trimmed || isSensitiveAgentRoleConfigOptionKey(trimmed)) return false;
  return isModelScopedSessionDefaultConfigId(trimmed);
};

export const normalizeBotRunConfig = (raw: unknown): BotRunConfig | undefined => {
  if (!isPlainRecord(raw)) return undefined;
  const rawModelId = typeof raw.modelId === 'string' ? raw.modelId.trim() : '';
  const modelId =
    rawModelId.length > 0 && rawModelId.length <= BOT_RUN_CONFIG_MODEL_ID_MAX_CHARS
      ? rawModelId
      : undefined;
  let configOptionValues: Partial<Record<BotRunConfigOptionKey, AcpConfigOptionValue>> | undefined;
  if (isPlainRecord(raw.configOptionValues)) {
    const normalized: Partial<Record<BotRunConfigOptionKey, AcpConfigOptionValue>> = {};
    for (const [key, value] of Object.entries(raw.configOptionValues)) {
      const trimmedKey = key.trim();
      if (!isBotRunConfigOptionKey(trimmedKey)) continue;
      if (typeof value === 'boolean') {
        normalized[trimmedKey] = value;
      } else if (typeof value === 'string') {
        const trimmedVal = value.trim();
        if (trimmedVal.length > 0 && trimmedVal.length <= BOT_RUN_CONFIG_OPTION_VALUE_MAX_CHARS) {
          normalized[trimmedKey] = trimmedVal;
        }
      }
    }
    if (Object.keys(normalized).length > 0) {
      configOptionValues = normalized;
    }
  }
  if (modelId) {
    return configOptionValues ? { modelId, configOptionValues } : { modelId };
  }
  if (configOptionValues) {
    return { configOptionValues };
  }
  return undefined;
};

export const areBotRunConfigsEqual = (
  a: BotRunConfig | undefined,
  b: BotRunConfig | undefined
): boolean => {
  const normA = normalizeBotRunConfig(a);
  const normB = normalizeBotRunConfig(b);
  if (normA === normB) return true;
  if (!normA || !normB) return false;
  if (normA.modelId !== normB.modelId) return false;
  const entriesA = Object.entries(normA.configOptionValues ?? {});
  const entriesB = Object.entries(normB.configOptionValues ?? {});
  if (entriesA.length !== entriesB.length) return false;
  for (const [key, value] of entriesA) {
    if (normB.configOptionValues?.[key as BotRunConfigOptionKey] !== value) return false;
  }
  return true;
};

export type BotRunConfigUpdate =
  | { readonly type: 'model'; readonly modelId: string | null }
  | {
      readonly type: 'configOption';
      readonly configId: BotRunConfigOptionKey;
      readonly value: AcpConfigOptionValue;
      readonly resolvedModelId?: string | null;
    };

/**
 * Pure reducer for Bot-level model and thinking quick-switch mutations.
 *
 * Switching models clears prior model-scoped options (`thought_level`,
 * `fast-mode`, etc.) so the outgoing model's controls never leak onto the new
 * model; changing a thinking or speed option pins the active `resolvedModelId`
 * alongside it so the option remains paired with the model it was chosen for.
 */
export const updateBotRunConfig = (
  current: BotRunConfig | undefined,
  update: BotRunConfigUpdate
): BotRunConfig | undefined => {
  const normalizedCurrent = normalizeBotRunConfig(current);
  if (update.type === 'model') {
    const nextModelId = update.modelId?.trim() || undefined;
    if (!nextModelId) {
      return undefined;
    }
    if (normalizedCurrent?.modelId === nextModelId) {
      return normalizedCurrent;
    }
    return { modelId: nextModelId };
  }
  const configId = update.configId.trim();
  if (!isBotRunConfigOptionKey(configId)) {
    return normalizedCurrent;
  }
  const pinnedModelId = normalizedCurrent?.modelId ?? update.resolvedModelId?.trim() ?? undefined;
  return normalizeBotRunConfig({
    ...(pinnedModelId ? { modelId: pinnedModelId } : {}),
    configOptionValues: {
      ...(normalizedCurrent?.configOptionValues ?? {}),
      [configId]: update.value,
    },
  });
};

export const normalizeWorkspaceBot = (raw: unknown): WorkspaceBot | undefined => {
  if (!isPlainRecord(raw)) return undefined;
  if (raw.v !== WORKSPACE_BOT_VERSION) return undefined;

  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const ownerUserId = typeof raw.ownerUserId === 'string' ? raw.ownerUserId.trim() : '';
  const activeSessionId = typeof raw.activeSessionId === 'string' ? raw.activeSessionId.trim() : '';
  const machineId = typeof raw.machineId === 'string' ? raw.machineId.trim() : '';
  if (!id || !ownerUserId || !activeSessionId || !machineId) return undefined;

  const kind: BotKind = raw.kind === 'specialist' ? 'specialist' : 'primary';
  const visibility: BotVisibility =
    raw.visibility === 'workspace' || raw.visibility === 'private'
      ? raw.visibility
      : kind === 'specialist'
        ? 'private'
        : 'workspace';
  const name = normalizeBoundedText(raw.name, BOT_NAME_MAX_CHARS) || DEFAULT_BOT_NAME;
  const description = normalizeBoundedText(raw.description, BOT_DESCRIPTION_MAX_CHARS);
  const isArchived = raw.isArchived === true ? true : undefined;
  const avatarRev = isArchived
    ? undefined
    : normalizeBoundedText(raw.avatarRev, BOT_AVATAR_REV_MAX_CHARS);
  const agentConfigId =
    typeof raw.agentConfigId === 'string' && raw.agentConfigId.trim()
      ? (raw.agentConfigId.trim() as AgentConfigId)
      : undefined;
  const runConfig = normalizeBotRunConfig(raw.runConfig);
  const parsedMemory =
    raw.memory !== undefined ? MemoryBindingSchema.safeParse(raw.memory) : undefined;
  const memory = parsedMemory?.success ? parsedMemory.data : undefined;
  const mcpServerIds = normalizeMcpServerIdSelection(raw.mcpServerIds);
  const skillNames = normalizeStringList(raw.skillNames);
  const maxUnpromptedMessages =
    typeof raw.maxUnpromptedMessages === 'number' && Number.isFinite(raw.maxUnpromptedMessages)
      ? Math.min(
          BOT_UNPROMPTED_MSG_CAP_MAX,
          Math.max(BOT_UNPROMPTED_MSG_CAP_MIN, Math.floor(raw.maxUnpromptedMessages))
        )
      : undefined;
  const createdAt = normalizeNonNegativeTimestamp(raw.createdAt, 0);
  const updatedAt = normalizeNonNegativeTimestamp(raw.updatedAt, createdAt);
  const revision = normalizeRevision(raw.revision);

  return {
    v: WORKSPACE_BOT_VERSION,
    id: id as BotId,
    kind,
    ownerUserId,
    visibility,
    name,
    ...(description ? { description } : {}),
    ...(avatarRev ? { avatarRev } : {}),
    activeSessionId: activeSessionId as SessionId,
    machineId: machineId as MachineId,
    ...(agentConfigId ? { agentConfigId } : {}),
    ...(runConfig ? { runConfig } : {}),
    ...(memory ? { memory } : {}),
    ...(mcpServerIds !== undefined ? { mcpServerIds } : {}),
    ...(skillNames ? { skillNames } : {}),
    ...(maxUnpromptedMessages !== undefined ? { maxUnpromptedMessages } : {}),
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

/** True when `bot` is an active workspace-shared Specialist Bot (Team Bot). */
export const isSharedTeamBot = <T extends Pick<WorkspaceBot, 'kind' | 'visibility' | 'isArchived'>>(
  bot: T | null | undefined
): bot is T & { readonly kind: 'specialist'; readonly visibility: 'workspace' } =>
  Boolean(
    bot && bot.isArchived !== true && bot.kind === 'specialist' && bot.visibility === 'workspace'
  );

/**
 * True when `meta` is the single shared interactive thread (`bot.activeSessionId`,
 * non-background) of an active workspace-shared Team Bot.
 */
export const isSharedTeamBotThread = (
  bot:
    | Pick<WorkspaceBot, 'kind' | 'visibility' | 'isArchived' | 'activeSessionId'>
    | null
    | undefined,
  meta: Pick<SessionMeta, 'id' | 'bot'> | null | undefined
): boolean =>
  Boolean(
    meta &&
    isSharedTeamBot(bot) &&
    !isBotBackgroundContextSession(meta) &&
    meta.id === bot.activeSessionId
  );

/** True when `bot` is an active Primary Bot owned by `userId`. */
export const isOwnedActivePrimaryBot = <
  T extends Pick<WorkspaceBot, 'kind' | 'ownerUserId' | 'isArchived'>,
>(
  bot: T | null | undefined,
  userId: string | null | undefined
): bot is T & { readonly kind: 'primary' } =>
  Boolean(
    bot && bot.isArchived !== true && bot.kind === 'primary' && userId && bot.ownerUserId === userId
  );

/**
 * Resolves the `BotId` whose per-Bot state Flock holds WorkItems for `meta`,
 * or `null` to fall back to legacy session-local `sessionWorkItems`.
 *
 * Every active Bot thread (including a shared Team Bot thread across all team
 * members) and every owner-owned context maps to `{workspaceId}:bot:{botKey}`;
 * only legacy non-active non-owner sessions or `botId`-less sessions return `null`.
 */
export const resolveBotWorkItemsFlockBotId = (
  bot: Pick<WorkspaceBot, 'id' | 'ownerUserId' | 'activeSessionId'> | null | undefined,
  meta: Pick<SessionMeta, 'id' | 'userId' | 'bot'> | null | undefined
): BotId | null => {
  if (!meta) return null;
  if (bot) {
    const isLegacyNonActiveMemberSession =
      meta.id !== bot.activeSessionId && Boolean(meta.userId) && bot.ownerUserId !== meta.userId;
    return isLegacyNonActiveMemberSession ? null : bot.id;
  }
  return readSessionBotId(meta);
};

/** Discriminated child-session visibility policy for a Bot coordinator surface. */
export type BotChildSessionScope =
  | { readonly kind: 'owner_only'; readonly ownerUserId: string | null | undefined }
  | { readonly kind: 'team_shared' };

/**
 * Derives child-session visibility for a CLI coordinator session:
 * - Active shared Team Bot threads include child sessions opened for any teammate.
 * - All other Bot sessions stay restricted to `coordinatorMeta.userId`.
 */
export const resolveBotChildSessionScope = (
  bot:
    | Pick<WorkspaceBot, 'kind' | 'visibility' | 'isArchived' | 'activeSessionId'>
    | null
    | undefined,
  coordinatorMeta: Pick<SessionMeta, 'id' | 'userId' | 'bot'>
): BotChildSessionScope | null => {
  if (isSharedTeamBotThread(bot, coordinatorMeta)) {
    return { kind: 'team_shared' };
  }
  const ownerUserId = coordinatorMeta.userId?.trim();
  return ownerUserId ? { kind: 'owner_only', ownerUserId } : null;
};

/**
 * Derives child-session visibility for a UI Bot surface (Task Board, sidebar,
 * Inbox) given the target Bot and current viewer.
 */
export const resolveBotChildSessionScopeForUser = (
  bot: Pick<WorkspaceBot, 'kind' | 'visibility' | 'isArchived'> | null | undefined,
  currentUserId: string | null | undefined
): BotChildSessionScope =>
  isSharedTeamBot(bot)
    ? { kind: 'team_shared' }
    : { kind: 'owner_only', ownerUserId: currentUserId };

/** True when `child` falls within a coordinator's resolved child-session scope. */
export const isChildSessionInBotScope = (
  child: Pick<SessionMeta, 'userId'>,
  scope: BotChildSessionScope
): boolean =>
  scope.kind === 'team_shared' ||
  (Boolean(scope.ownerUserId) && child.userId === scope.ownerUserId);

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
  return isSharedTeamBot(bot);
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
 * Composer scope for `@` Bot mentions:
 * - `'none'`: Bot mentions disabled.
 * - `'direct'`: own Bots (Primary + Specialist) and workspace-shared Team Bots
 *   (no colleagues' private Primary Bots). Used in ordinary Sessions and
 *   non-primary Bot chats.
 * - `'all'`: adds colleagues' Primary Bots (for owner Primary Bot chats where
 *   `lody_bot_request` and direct `@Colleague` routing are available).
 */
export type BotMentionScope = 'none' | 'direct' | 'all';

/**
 * Lists active Bots that `currentUserId` can `@` mention from a composer.
 * Private Specialist Bots belonging to other members are never returned.
 */
export const listMentionableWorkspaceBots = (
  bots: readonly WorkspaceBot[],
  currentUserId: string | null | undefined,
  options?: {
    excludeBotId?: BotId | null;
    includeOwnPrimary?: boolean;
    includeColleaguePrimary?: boolean;
  }
): WorkspaceBot[] => {
  if (!currentUserId) return [];
  const excluded = options?.excludeBotId ?? null;
  const includeOwnPrimary = options?.includeOwnPrimary ?? false;
  const includeColleaguePrimary = options?.includeColleaguePrimary ?? true;
  const ownPrimary = includeOwnPrimary ? findPrimaryWorkspaceBot(bots, currentUserId) : null;
  const colleaguesPrimary = includeColleaguePrimary
    ? listColleaguePrimaryWorkspaceBots(bots, currentUserId)
    : [];
  const sharedSpecialists = listSharedSpecialistWorkspaceBots(bots, currentUserId);
  const ownSpecialists = listSpecialistWorkspaceBots(bots, currentUserId);
  const ordered = includeColleaguePrimary
    ? [
        ...colleaguesPrimary,
        ...(ownPrimary ? [ownPrimary] : []),
        ...sharedSpecialists,
        ...ownSpecialists,
      ]
    : [...(ownPrimary ? [ownPrimary] : []), ...ownSpecialists, ...sharedSpecialists];
  const seen = new Set<BotId>();
  const out: WorkspaceBot[] = [];
  for (const bot of ordered) {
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
    .filter((bot) => isSharedTeamBot(bot) && bot.ownerUserId !== currentUserId)
    .sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name));
};

type BotSessionAccessDenialReason = 'bot_archived' | 'bot_private' | 'bot_owner_only';

type BotSessionAccessVerdict =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: BotSessionAccessDenialReason };

/**
 * Authoritative visibility & ownership check for running a turn inside a Bot session.
 *
 * - Owners can always run turns in their non-archived Bots.
 * - Teammates may run turns in the shared active conversation thread
 *   (`meta.id === bot.activeSessionId`) of another member's active `specialist`
 *   Bot whose `visibility === 'workspace'`.
 * - Background Bot contexts (`trigger`, `collab_request`, `channel`), colleague
 *   Primary Bots, and non-active sessions stay owner-only.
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
  if (!requesterUserId || !isSharedTeamBotThread(bot, meta)) {
    return { allowed: false, reason: 'bot_owner_only' };
  }
  return { allowed: true };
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
export const toBotProfile = (bot: WorkspaceBot, avatarUrl?: string | null): BotProfile => {
  const resolvedAvatarUrl =
    !bot.isArchived && typeof avatarUrl === 'string' && avatarUrl.trim()
      ? avatarUrl.trim()
      : undefined;
  return {
    botId: bot.id,
    botKind: bot.kind,
    name: bot.name,
    ...(bot.description ? { description: bot.description } : {}),
    ...(bot.memory ? { memory: bot.memory } : {}),
    ...(bot.runConfig ? { runConfig: bot.runConfig } : {}),
    ...(resolvedAvatarUrl ? { avatarUrl: resolvedAvatarUrl } : {}),
    visibility: bot.visibility,
    ...(bot.mcpServerIds ? { mcpServerIds: bot.mcpServerIds } : {}),
    ...(bot.skillNames ? { skillNames: bot.skillNames } : {}),
  };
};
