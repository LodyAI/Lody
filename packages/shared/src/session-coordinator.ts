import type { AcpCapabilityCacheEntry } from './ai';
import type { BotId } from './ids';
import { machineSupportsCoordinatorSessions } from './machine-protocol-capabilities';
import type { AgentConfigMeta, SessionCoordinatorMarker, SessionMeta } from './schema';
import { BOT_PENDING_DECISION_TITLE_MAX_CHARS } from './workspace-bot';

export const SESSION_COORDINATOR_MARKER: SessionCoordinatorMarker = { version: 1 };

const normalizePendingDecisionTitle = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length > BOT_PENDING_DECISION_TITLE_MAX_CHARS
    ? trimmed.slice(0, BOT_PENDING_DECISION_TITLE_MAX_CHARS).trimEnd()
    : trimmed;
};

/**
 * Builds the ultra-slim Workspace Meta link (`SessionMeta.coordinator`) that binds
 * a session to its first-class `WorkspaceBot` row in Workspace Flock.
 */
export const createSessionCoordinatorMarker = (options?: {
  botId?: BotId | string | null;
  pendingDecisionAt?: number | null;
  pendingDecisionTitle?: string | null;
}): SessionCoordinatorMarker => {
  const botId = options?.botId?.trim();
  const pendingDecisionAt =
    typeof options?.pendingDecisionAt === 'number' &&
    Number.isFinite(options.pendingDecisionAt) &&
    options.pendingDecisionAt > 0
      ? options.pendingDecisionAt
      : undefined;
  const pendingDecisionTitle = pendingDecisionAt
    ? normalizePendingDecisionTitle(options?.pendingDecisionTitle)
    : undefined;
  return {
    version: 1,
    ...(botId ? { botId: botId as BotId } : {}),
    ...(pendingDecisionAt ? { pendingDecisionAt } : {}),
    ...(pendingDecisionTitle ? { pendingDecisionTitle } : {}),
  };
};

/** Extracts the owning `BotId` from a session's coordinator marker, if linked to a Bot. */
export const readSessionBotId = (
  meta: Pick<SessionMeta, 'coordinator'> | null | undefined
): BotId | null => {
  if (readSessionCoordinatorKind(meta) !== 'v1') return null;
  const botId = meta?.coordinator?.botId;
  return typeof botId === 'string' && botId.trim() ? (botId.trim() as BotId) : null;
};

/** Reads the transient pending-decision alert hint from a Bot session's metadata. */
export const readSessionPendingDecision = (
  meta: Pick<SessionMeta, 'coordinator'> | null | undefined
): { at: number; title?: string } | null => {
  if (readSessionCoordinatorKind(meta) !== 'v1') return null;
  const at = meta?.coordinator?.pendingDecisionAt;
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return null;
  const title = normalizePendingDecisionTitle(meta?.coordinator?.pendingDecisionTitle);
  return { at, ...(title ? { title } : {}) };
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
 * - `v1`: deliver the Bot/coordinator system prompt on every ACP session establishment.
 * - `unsupported`: a marker this build does not understand.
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
