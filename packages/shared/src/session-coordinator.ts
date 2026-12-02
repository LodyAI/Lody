import type { AcpCapabilityCacheEntry } from './ai';
import { machineSupportsCoordinatorSessions } from './machine-protocol-capabilities';
import type { AgentConfigMeta, SessionCoordinatorMarker, SessionMeta } from './schema';

export const DEFAULT_BOT_NAME = 'Lody';

export const SESSION_COORDINATOR_MARKER: SessionCoordinatorMarker = { version: 1 };

export type SessionBotProfile = {
  readonly name: string;
  readonly customPrompt?: string;
  readonly avatarUrl?: string;
};

export const createSessionCoordinatorMarker = (profile?: {
  name?: string | null;
  customPrompt?: string | null;
  avatarUrl?: string | null;
}): SessionCoordinatorMarker => {
  const name = profile?.name?.trim() || DEFAULT_BOT_NAME;
  const customPrompt = profile?.customPrompt?.trim();
  const avatarUrl = profile?.avatarUrl?.trim();
  return {
    version: 1,
    mode: 'bot',
    name,
    ...(customPrompt ? { customPrompt } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
  };
};

/**
 * Standalone workspace Bot conversation created through Bot onboarding. Legacy
 * project-bound or pre-onboarding coordinator sessions intentionally do not
 * match so existing users enter Bot onboarding cleanly.
 */
export const isStandaloneBotSession = (
  meta: Pick<SessionMeta, 'coordinator' | 'project' | 'repoFullName'> | null | undefined
): boolean => {
  if (readSessionCoordinatorKind(meta) !== 'v1') return false;
  if (meta?.project || meta?.repoFullName?.trim()) return false;
  const marker = meta?.coordinator as { mode?: unknown } | null | undefined;
  return marker?.mode === 'bot';
};

export const readSessionBotProfile = (
  meta: Pick<SessionMeta, 'coordinator'> | null | undefined
): SessionBotProfile | null => {
  if (readSessionCoordinatorKind(meta) !== 'v1') return null;
  const marker = meta?.coordinator as
    | { name?: unknown; customPrompt?: unknown; avatarUrl?: unknown }
    | null
    | undefined;
  const rawName = typeof marker?.name === 'string' ? marker.name.trim() : '';
  const rawPrompt = typeof marker?.customPrompt === 'string' ? marker.customPrompt.trim() : '';
  const rawAvatarUrl = typeof marker?.avatarUrl === 'string' ? marker.avatarUrl.trim() : '';
  return {
    name: rawName || DEFAULT_BOT_NAME,
    ...(rawPrompt ? { customPrompt: rawPrompt } : {}),
    ...(rawAvatarUrl ? { avatarUrl: rawAvatarUrl } : {}),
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
