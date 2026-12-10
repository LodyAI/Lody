import type { AcpCapabilityCacheEntry } from './ai';
import type { AgentRoleId, McpServerId } from './ids';
import { machineSupportsCoordinatorSessions } from './machine-protocol-capabilities';
import type {
  AgentConfigMeta,
  SessionBotKind,
  SessionBotVisibility,
  SessionCoordinatorMarker,
  SessionMeta,
} from './schema';

export const DEFAULT_BOT_NAME = 'Lody';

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
  readonly customPrompt?: string;
  readonly avatarUrl?: string;
  readonly visibility: SessionBotVisibility;
  readonly mcpServerIds?: readonly McpServerId[];
  readonly skillNames?: readonly string[];
  readonly defaultWorkerRoleIds?: readonly AgentRoleId[];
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

export const createSessionCoordinatorMarker = (profile?: {
  botId?: string | null;
  botKind?: SessionBotKind | null;
  name?: string | null;
  description?: string | null;
  customPrompt?: string | null;
  avatarUrl?: string | null;
  visibility?: SessionBotVisibility | null;
  mcpServerIds?: readonly McpServerId[] | null;
  skillNames?: readonly string[] | null;
  defaultWorkerRoleIds?: readonly AgentRoleId[] | null;
}): SessionCoordinatorMarker => {
  const botId = profile?.botId?.trim();
  const botKind: SessionBotKind = profile?.botKind === 'specialist' ? 'specialist' : 'primary';
  const name = profile?.name?.trim() || DEFAULT_BOT_NAME;
  const description = profile?.description?.trim();
  const customPrompt = profile?.customPrompt?.trim();
  const avatarUrl = profile?.avatarUrl?.trim();
  const visibility: SessionBotVisibility =
    profile?.visibility === 'workspace' || profile?.visibility === 'private'
      ? profile.visibility
      : botKind === 'specialist'
        ? 'private'
        : 'workspace';
  const mcpServerIds = normalizeStringList(profile?.mcpServerIds) as McpServerId[] | undefined;
  const skillNames = normalizeStringList(profile?.skillNames);
  const defaultWorkerRoleIds = normalizeStringList(profile?.defaultWorkerRoleIds) as
    | AgentRoleId[]
    | undefined;
  return {
    version: 1,
    mode: 'bot',
    ...(botId ? { botId } : {}),
    ...(botKind === 'specialist' ? { botKind } : {}),
    name,
    ...(description ? { description } : {}),
    ...(customPrompt ? { customPrompt } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
    ...(visibility !== (botKind === 'specialist' ? 'private' : 'workspace') ? { visibility } : {}),
    ...(mcpServerIds ? { mcpServerIds } : {}),
    ...(skillNames ? { skillNames } : {}),
    ...(defaultWorkerRoleIds ? { defaultWorkerRoleIds } : {}),
  };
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

export const readSessionBotProfile = (
  meta: Pick<SessionMeta, 'coordinator'> | null | undefined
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
        mcpServerIds?: unknown;
        skillNames?: unknown;
        defaultWorkerRoleIds?: unknown;
      }
    | null
    | undefined;
  const botId =
    typeof marker?.botId === 'string' && marker.botId.trim() ? marker.botId.trim() : undefined;
  const botKind: SessionBotKind = marker?.botKind === 'specialist' ? 'specialist' : 'primary';
  const rawName = typeof marker?.name === 'string' ? marker.name.trim() : '';
  const rawDescription = typeof marker?.description === 'string' ? marker.description.trim() : '';
  const rawPrompt = typeof marker?.customPrompt === 'string' ? marker.customPrompt.trim() : '';
  const rawAvatarUrl = typeof marker?.avatarUrl === 'string' ? marker.avatarUrl.trim() : '';
  const visibility: SessionBotVisibility =
    marker?.visibility === 'workspace' || marker?.visibility === 'private'
      ? marker.visibility
      : botKind === 'specialist'
        ? 'private'
        : 'workspace';
  const mcpServerIds = normalizeStringList(marker?.mcpServerIds) as McpServerId[] | undefined;
  const skillNames = normalizeStringList(marker?.skillNames);
  const defaultWorkerRoleIds = normalizeStringList(marker?.defaultWorkerRoleIds) as
    | AgentRoleId[]
    | undefined;
  return {
    ...(botId ? { botId } : {}),
    botKind,
    name: rawName || DEFAULT_BOT_NAME,
    ...(rawDescription ? { description: rawDescription } : {}),
    ...(rawPrompt ? { customPrompt: rawPrompt } : {}),
    ...(rawAvatarUrl ? { avatarUrl: rawAvatarUrl } : {}),
    visibility,
    ...(mcpServerIds ? { mcpServerIds } : {}),
    ...(skillNames ? { skillNames } : {}),
    ...(defaultWorkerRoleIds ? { defaultWorkerRoleIds } : {}),
  };
};

/** Bot mode runs exclusively on Lody Agent (`builtin:sorbet`). */
export const isLodyAgentConfig = (
  config: Pick<AgentConfigMeta, 'cliType' | 'agentType'> | null | undefined
): boolean => config?.cliType === 'builtin' && config?.agentType === 'sorbet';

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
