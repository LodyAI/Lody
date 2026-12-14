import type { AcpCapabilityCacheEntry } from './ai';
import type { McpServerId } from './ids';
import { machineSupportsCoordinatorSessions } from './machine-protocol-capabilities';
import type {
  AgentConfigMeta,
  SessionBotConfigDoc,
  SessionBotKind,
  SessionBotVisibility,
  SessionCoordinatorMarker,
  SessionMeta,
} from './schema';

export const DEFAULT_BOT_NAME = 'Lody';
export const DEFAULT_BOT_TONE =
  'Speak naturally and directly like a trusted, peer-level teammate. Match the user’s language and register (in Chinese, default to "你" rather than "您"), and avoid customer-service filler or overly deferential assistant phrasing.';
export const BOT_NAME_MAX_CHARS = 120;
export const BOT_DESCRIPTION_MAX_CHARS = 280;
export const BOT_AVATAR_URL_MAX_CHARS = 24_000;
export const BOT_PENDING_DECISION_TITLE_MAX_CHARS = 80;

export const SESSION_COORDINATOR_MARKER: SessionCoordinatorMarker = { version: 1 };

export const derivePrimaryBotId = (workspaceId: string, ownerUserId: string): string =>
  `bot:primary:${workspaceId.trim()}:${ownerUserId.trim()}`;

export const createSpecialistBotId = (ownerUserId: string, nonce: string): string =>
  `bot:specialist:${ownerUserId.trim()}:${nonce.trim()}`;

export type SessionBotProfile = {
  readonly botId?: string;
  readonly botKind: SessionBotKind;
  readonly name: string;
  readonly description?: string;
  /** User-authored voice/persona; replaces the default Bot voice when set. */
  readonly tone?: string;
  /** User-authored working instructions appended alongside the internal protocol. */
  readonly instructions?: string;
  /** @deprecated Legacy pre-split alias; kept readable when `instructions` is absent. */
  readonly customPrompt?: string;
  readonly avatarUrl?: string;
  readonly visibility: SessionBotVisibility;
  readonly pendingDecisionAt?: number;
  readonly pendingDecisionTitle?: string;
  readonly mcpServerIds?: readonly McpServerId[];
  readonly skillNames?: readonly string[];
};

const normalizeStringList = (raw: unknown, maxCount = 64): string[] | undefined => {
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

const normalizeBoundedText = (raw: unknown, maxChars: number): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars).trimEnd() : trimmed;
};

/**
 * Builds the slim Workspace Meta marker (`SessionMeta.coordinator`).
 * Intentionally excludes heavy/private runtime fields (`customPrompt`, `mcpServerIds`,
 * `skillNames`), which live in `SessionDoc.botConfig`.
 */
export const createSessionCoordinatorMarker = (profile?: {
  botId?: string | null;
  botKind?: SessionBotKind | null;
  name?: string | null;
  description?: string | null;
  avatarUrl?: string | null;
  visibility?: SessionBotVisibility | null;
  pendingDecisionAt?: number | null;
  pendingDecisionTitle?: string | null;
}): SessionCoordinatorMarker => {
  const botId = profile?.botId?.trim();
  const botKind: SessionBotKind = profile?.botKind === 'specialist' ? 'specialist' : 'primary';
  const name = normalizeBoundedText(profile?.name, BOT_NAME_MAX_CHARS) || DEFAULT_BOT_NAME;
  const description = normalizeBoundedText(profile?.description, BOT_DESCRIPTION_MAX_CHARS);
  const rawAvatarUrl = profile?.avatarUrl?.trim();
  const avatarUrl =
    rawAvatarUrl && rawAvatarUrl.length <= BOT_AVATAR_URL_MAX_CHARS ? rawAvatarUrl : undefined;
  const visibility: SessionBotVisibility =
    profile?.visibility === 'workspace' || profile?.visibility === 'private'
      ? profile.visibility
      : botKind === 'specialist'
        ? 'private'
        : 'workspace';
  const pendingDecisionAt =
    typeof profile?.pendingDecisionAt === 'number' &&
    Number.isFinite(profile.pendingDecisionAt) &&
    profile.pendingDecisionAt > 0
      ? profile.pendingDecisionAt
      : undefined;
  const pendingDecisionTitle = pendingDecisionAt
    ? normalizeBoundedText(profile?.pendingDecisionTitle, BOT_PENDING_DECISION_TITLE_MAX_CHARS)
    : undefined;
  return {
    version: 1,
    mode: 'bot',
    ...(botId ? { botId } : {}),
    ...(botKind === 'specialist' ? { botKind } : {}),
    name,
    ...(description ? { description } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
    ...(visibility !== (botKind === 'specialist' ? 'private' : 'workspace') ? { visibility } : {}),
    ...(pendingDecisionAt ? { pendingDecisionAt } : {}),
    ...(pendingDecisionTitle ? { pendingDecisionTitle } : {}),
  };
};

/**
 * Strips heavy fields (such as inline `avatarUrl` and any legacy runtime fields) from a
 * Bot's `SessionMeta.coordinator` before archiving or resetting so Workspace Meta does not
 * accumulate redundant Base64 payloads across archived shells.
 */
export const stripArchivedBotCoordinatorMarker = (
  meta: Pick<SessionMeta, 'coordinator'> | null | undefined
): SessionCoordinatorMarker | undefined => {
  const profile = readSessionBotProfile(meta);
  if (!profile) return undefined;
  return createSessionCoordinatorMarker({
    botId: profile.botId,
    botKind: profile.botKind,
    name: profile.name,
    description: profile.description,
    visibility: profile.visibility,
  });
};

/** Builds the normalized per-Bot runtime config stored in `SessionDoc.botConfig`. */
export const createSessionBotConfigDoc = (config?: {
  tone?: string | null;
  instructions?: string | null;
  customPrompt?: string | null;
  mcpServerIds?: readonly McpServerId[] | null;
  skillNames?: readonly string[] | null;
}): SessionBotConfigDoc => {
  const tone = config?.tone?.trim();
  const instructions = config?.instructions?.trim() || config?.customPrompt?.trim();
  const mcpServerIds = normalizeStringList(config?.mcpServerIds) as McpServerId[] | undefined;
  const skillNames = normalizeStringList(config?.skillNames);
  return {
    ...(tone ? { tone } : {}),
    ...(instructions ? { instructions } : {}),
    ...(mcpServerIds ? { mcpServerIds } : {}),
    ...(skillNames ? { skillNames } : {}),
  };
};

export const readSessionBotConfigDoc = (raw: unknown): SessionBotConfigDoc | undefined => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as {
    tone?: unknown;
    instructions?: unknown;
    customPrompt?: unknown;
    mcpServerIds?: unknown;
    skillNames?: unknown;
  };
  return createSessionBotConfigDoc({
    tone: typeof record.tone === 'string' ? record.tone : undefined,
    instructions: typeof record.instructions === 'string' ? record.instructions : undefined,
    customPrompt: typeof record.customPrompt === 'string' ? record.customPrompt : undefined,
    mcpServerIds: normalizeStringList(record.mcpServerIds) as McpServerId[] | undefined,
    skillNames: normalizeStringList(record.skillNames),
  });
};

/**
 * Standalone workspace Bot conversation (either the user's primary Bot or a
 * specialist Bot). Legacy project-bound or pre-onboarding coordinator sessions
 * intentionally do not match.
 */
export const isStandaloneBotSession = (
  meta: Pick<SessionMeta, 'coordinator' | 'project' | 'repoFullName'> | null | undefined
): boolean => {
  if (readSessionCoordinatorKind(meta) !== 'v1') return false;
  if (meta?.project || meta?.repoFullName?.trim()) return false;
  const marker = meta?.coordinator as { mode?: unknown } | null | undefined;
  return marker?.mode === 'bot';
};

export const isPrimaryBotSession = (
  meta: Pick<SessionMeta, 'coordinator' | 'project' | 'repoFullName'> | null | undefined
): boolean => isStandaloneBotSession(meta) && readSessionBotProfile(meta)?.botKind === 'primary';

export const isSpecialistBotSession = (
  meta: Pick<SessionMeta, 'coordinator' | 'project' | 'repoFullName'> | null | undefined
): boolean => isStandaloneBotSession(meta) && readSessionBotProfile(meta)?.botKind === 'specialist';

/**
 * Reads a Bot's merged profile from slim Workspace Meta (`meta.coordinator`) overlaid
 * with the authoritative per-Bot `SessionDoc.botConfig` when provided.
 *
 * When `botConfig` is omitted (e.g. sidebar listings or pre-decoupling sessions), any
 * legacy runtime fields present on `meta.coordinator` remain readable as a fallback.
 * When `botConfig` is present (even if `{}`), it is authoritative and never resurrects
 * stale legacy fields from `meta.coordinator`.
 */
export const readSessionBotProfile = (
  meta: Pick<SessionMeta, 'coordinator'> | null | undefined,
  botConfig?: unknown
): SessionBotProfile | null => {
  if (readSessionCoordinatorKind(meta) !== 'v1') return null;
  const marker = meta?.coordinator as
    | {
        botId?: unknown;
        botKind?: unknown;
        name?: unknown;
        description?: unknown;
        customPrompt?: unknown;
        avatarUrl?: unknown;
        visibility?: unknown;
        pendingDecisionAt?: unknown;
        pendingDecisionTitle?: unknown;
        mcpServerIds?: unknown;
        skillNames?: unknown;
      }
    | null
    | undefined;
  const botId =
    typeof marker?.botId === 'string' && marker.botId.trim() ? marker.botId.trim() : undefined;
  const botKind: SessionBotKind = marker?.botKind === 'specialist' ? 'specialist' : 'primary';
  const rawName = normalizeBoundedText(marker?.name, BOT_NAME_MAX_CHARS);
  const rawDescription = normalizeBoundedText(marker?.description, BOT_DESCRIPTION_MAX_CHARS);
  const rawAvatarUrl = typeof marker?.avatarUrl === 'string' ? marker.avatarUrl.trim() : '';
  const visibility: SessionBotVisibility =
    marker?.visibility === 'workspace' || marker?.visibility === 'private'
      ? marker.visibility
      : botKind === 'specialist'
        ? 'private'
        : 'workspace';
  const pendingDecisionAt =
    typeof marker?.pendingDecisionAt === 'number' &&
    Number.isFinite(marker.pendingDecisionAt) &&
    marker.pendingDecisionAt > 0
      ? marker.pendingDecisionAt
      : undefined;
  const pendingDecisionTitle = pendingDecisionAt
    ? normalizeBoundedText(marker?.pendingDecisionTitle, BOT_PENDING_DECISION_TITLE_MAX_CHARS)
    : undefined;
  const parsedDocConfig = readSessionBotConfigDoc(botConfig);
  const tone = parsedDocConfig?.tone;
  const instructions =
    parsedDocConfig !== undefined
      ? parsedDocConfig.instructions
      : typeof marker?.customPrompt === 'string' && marker.customPrompt.trim()
        ? marker.customPrompt.trim()
        : undefined;
  const mcpServerIds =
    parsedDocConfig !== undefined
      ? parsedDocConfig.mcpServerIds
      : (normalizeStringList(marker?.mcpServerIds) as McpServerId[] | undefined);
  const skillNames =
    parsedDocConfig !== undefined
      ? parsedDocConfig.skillNames
      : normalizeStringList(marker?.skillNames);
  return {
    ...(botId ? { botId } : {}),
    botKind,
    name: rawName || DEFAULT_BOT_NAME,
    ...(rawDescription ? { description: rawDescription } : {}),
    ...(tone ? { tone } : {}),
    ...(instructions ? { instructions, customPrompt: instructions } : {}),
    ...(rawAvatarUrl ? { avatarUrl: rawAvatarUrl } : {}),
    visibility,
    ...(pendingDecisionAt ? { pendingDecisionAt } : {}),
    ...(pendingDecisionTitle ? { pendingDecisionTitle } : {}),
    ...(mcpServerIds ? { mcpServerIds } : {}),
    ...(skillNames ? { skillNames } : {}),
  };
};

/** Lody Agent (`builtin:sorbet`). */
export const isLodyAgentConfig = (
  config: Pick<AgentConfigMeta, 'cliType' | 'agentType'> | null | undefined
): boolean => config?.cliType === 'builtin' && config?.agentType === 'sorbet';

/** Builtin Agent providers supported as Bot hosts (`builtin:sorbet` and `builtin:pi`). */
export const isSupportedBotAgentConfig = (
  config: Pick<AgentConfigMeta, 'cliType' | 'agentType'> | null | undefined
): boolean =>
  config?.cliType === 'builtin' && (config.agentType === 'sorbet' || config.agentType === 'pi');

/** Human-readable provider label for a Bot-capable builtin agent configuration. */
export const getBotAgentProviderLabel = (
  config: Pick<AgentConfigMeta, 'agentType'> | null | undefined
): string => {
  if (config?.agentType === 'sorbet') return 'Lody Agent';
  if (config?.agentType === 'pi') return 'Pi';
  return config?.agentType ?? 'Agent';
};

/**
 * How a daemon must treat a conversation's coordinator marker.
 *
 * - `none`: an ordinary conversation; nothing about its prompts changes.
 * - `v1`: deliver the coordinator system prompt on every ACP session establishment.
 * - `unsupported`: a marker this build does not understand. Running it as an
 *   ordinary conversation would drop the coordinator's instructions, so execution
 *   must refuse instead.
 */
export type SessionCoordinatorKind = 'none' | 'v1' | 'unsupported';

export const readSessionCoordinatorKind = (
  meta: Pick<SessionMeta, 'coordinator'> | null | undefined
): SessionCoordinatorKind => {
  const marker: unknown = meta?.coordinator;
  if (marker === undefined || marker === null) return 'none';
  if (
    typeof marker === 'object' &&
    (marker as { version?: unknown }).version === SESSION_COORDINATOR_MARKER.version
  ) {
    return 'v1';
  }
  return 'unsupported';
};

export const isCoordinatorSession = (
  meta: Pick<SessionMeta, 'coordinator'> | null | undefined
): boolean => readSessionCoordinatorKind(meta) !== 'none';

/**
 * Whether an agent configuration may run a coordinator conversation: its runtime
 * probe must have reported standard ACP `sessionCapabilities.systemPrompt`.
 * Unknown (no probe yet, or a probe from a build that did not record the field)
 * counts as unsupported; there is no fallback that sends the prompt as user text.
 */
export const acpCapabilitySupportsCoordinator = (
  capability: Pick<AcpCapabilityCacheEntry, 'systemPrompt'> | null | undefined
): boolean => capability?.systemPrompt === true;

/** Both halves of the coordinator gate: the daemon understands the marker and the agent accepts a system prompt. */
export const canStartCoordinatorSession = (
  machine: Parameters<typeof machineSupportsCoordinatorSessions>[0],
  capability: Pick<AcpCapabilityCacheEntry, 'systemPrompt'> | null | undefined
): boolean =>
  machineSupportsCoordinatorSessions(machine) && acpCapabilitySupportsCoordinator(capability);
