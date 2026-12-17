import type { AcpCapabilityCacheEntry } from './ai';
import type { BotId } from './ids';
import { machineSupportsBotSessions } from './machine-protocol-capabilities';
import type {
  AgentConfigMeta,
  SessionBotContextKind,
  SessionBotMarker,
  SessionMeta,
} from './schema';
export const BOT_PENDING_DECISION_TITLE_MAX_CHARS = 80;
export const SESSION_BOT_MARKER: SessionBotMarker = { version: 1 };

const normalizePendingDecisionTitle = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length > BOT_PENDING_DECISION_TITLE_MAX_CHARS
    ? trimmed.slice(0, BOT_PENDING_DECISION_TITLE_MAX_CHARS).trimEnd()
    : trimmed;
};

/**
 * Builds the ultra-slim Workspace Meta link (`SessionMeta.bot`) that binds
 * a session to its first-class `WorkspaceBot` row in Workspace Flock.
 */
export const createSessionBotMarker = (options?: {
  botId?: BotId | string | null;
  contextKind?: SessionBotContextKind | null;
  contextKey?: string | null;
  pendingDecisionAt?: number | null;
  pendingDecisionTitle?: string | null;
}): SessionBotMarker => {
  const botId = options?.botId?.trim();
  const contextKind =
    options?.contextKind === 'trigger' ||
    options?.contextKind === 'collab_request' ||
    options?.contextKind === 'channel' ||
    options?.contextKind === 'chat'
      ? options.contextKind
      : undefined;
  const contextKey = options?.contextKey?.trim();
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
    ...(contextKind && contextKind !== 'chat' ? { contextKind } : {}),
    ...(contextKey ? { contextKey } : {}),
    ...(pendingDecisionAt ? { pendingDecisionAt } : {}),
    ...(pendingDecisionTitle ? { pendingDecisionTitle } : {}),
  };
};

/**
 * Patches a session's Bot marker while preserving `botId`, `contextKind`, and
 * `contextKey` from `existing`. Passing `null` clears a pending-decision field;
 * `undefined` retains the existing value.
 */
export const patchSessionBotMarker = (
  existing: SessionBotMarker | null | undefined,
  patch: {
    readonly botId?: BotId;
    readonly pendingDecisionAt?: number | null;
    readonly pendingDecisionTitle?: string | null;
  }
): SessionBotMarker =>
  createSessionBotMarker({
    botId: patch.botId !== undefined ? patch.botId : existing?.botId,
    contextKind: existing?.contextKind,
    contextKey: existing?.contextKey,
    pendingDecisionAt:
      patch.pendingDecisionAt === undefined ? existing?.pendingDecisionAt : patch.pendingDecisionAt,
    pendingDecisionTitle:
      patch.pendingDecisionTitle === undefined
        ? existing?.pendingDecisionTitle
        : patch.pendingDecisionTitle,
  });

/** Returns the Bot execution context role (`'chat'`, `'trigger'`, `'collab_request'`, or `'channel'`). */
export const readSessionBotContextKind = (
  meta: Pick<SessionMeta, 'bot'> | null | undefined
): SessionBotContextKind => {
  if (readSessionBotKind(meta) !== 'v1') return 'chat';
  const kind = meta?.bot?.contextKind;
  if (kind === 'trigger' || kind === 'collab_request' || kind === 'channel') return kind;
  return 'chat';
};

/** True when `meta` is an isolated background Bot context (such as a Trigger execution session). */
export const isBotBackgroundContextSession = (
  meta: Pick<SessionMeta, 'bot'> | null | undefined
): boolean => isBotSession(meta) && readSessionBotContextKind(meta) !== 'chat';

/** Extracts the owning `BotId` from a session's Bot marker, if linked to a Bot. */
export const readSessionBotId = (
  meta: Pick<SessionMeta, 'bot'> | null | undefined
): BotId | null => {
  if (readSessionBotKind(meta) !== 'v1') return null;
  const botId = meta?.bot?.botId;
  return typeof botId === 'string' && botId.trim() ? (botId.trim() as BotId) : null;
};

/** Reads the transient pending-decision alert hint from a Bot session's metadata. */
export const readSessionPendingDecision = (
  meta: Pick<SessionMeta, 'bot'> | null | undefined
): { at: number; title?: string } | null => {
  if (readSessionBotKind(meta) !== 'v1') return null;
  const at = meta?.bot?.pendingDecisionAt;
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return null;
  const title = normalizePendingDecisionTitle(meta?.bot?.pendingDecisionTitle);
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
 * How a daemon must treat a conversation's Bot marker.
 *
 * - `none`: an ordinary conversation; nothing about its prompts changes.
 * - `v1`: deliver the Bot system prompt on every ACP session establishment.
 * - `unsupported`: a marker this build does not understand.
 */
export type SessionBotKind = 'none' | 'v1' | 'unsupported';

export const readSessionBotKind = (
  meta: Pick<SessionMeta, 'bot'> | null | undefined
): SessionBotKind => {
  const marker: unknown = meta?.bot;
  if (marker === undefined || marker === null) return 'none';
  if (
    typeof marker === 'object' &&
    (marker as { version?: unknown }).version === SESSION_BOT_MARKER.version
  ) {
    return 'v1';
  }
  return 'unsupported';
};

export const isBotSession = (meta: Pick<SessionMeta, 'bot'> | null | undefined): boolean =>
  readSessionBotKind(meta) !== 'none';

/**
 * Whether an agent configuration may run a Bot conversation: its runtime
 * probe must have reported standard ACP `sessionCapabilities.systemPrompt`.
 */
export const acpCapabilitySupportsBot = (
  capability: Pick<AcpCapabilityCacheEntry, 'systemPrompt'> | null | undefined
): boolean => capability?.systemPrompt === true;

/** Both halves of the Bot gate: the daemon understands the marker and the agent accepts a system prompt. */
export const canStartBotSession = (
  machine: Parameters<typeof machineSupportsBotSessions>[0],
  capability: Pick<AcpCapabilityCacheEntry, 'systemPrompt'> | null | undefined
): boolean => machineSupportsBotSessions(machine) && acpCapabilitySupportsBot(capability);
