import { getBuiltinAgentByAgentType, type AcpCapabilityCacheEntry } from './ai';
import { normalizeBoundedText } from './bot-normalize';
import type { AgentConfigId, BotId, MachineId } from './ids';
import { machineSupportsBotSessions } from './machine-protocol-capabilities';
import type {
  AgentConfigMeta,
  SessionBotContextKind,
  SessionBotMarker,
  SessionBotTurnState,
  SessionMeta,
  SessionToCreate,
} from './schema';
const BOT_USER_ACTION_REQUIRED_MAX_CHARS = 60;

/**
 * Builds the ultra-slim Workspace Meta link (`SessionMeta.bot`) that binds
 * a session to its first-class `WorkspaceBot` row in Workspace Flock.
 */
export const createSessionBotMarker = (options?: {
  botId?: BotId | string | null;
  contextKind?: SessionBotContextKind | null;
  contextKey?: string | null;
  turnState?: SessionBotTurnState | null;
  userActionRequired?: string | null;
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
  const turnState =
    options?.turnState === 'working' ||
    options?.turnState === 'blocked' ||
    options?.turnState === 'sleeping'
      ? options.turnState
      : undefined;
  const userActionRequired = normalizeBoundedText(
    options?.userActionRequired,
    BOT_USER_ACTION_REQUIRED_MAX_CHARS,
    { collapseWhitespace: true }
  );
  return {
    version: 1,
    ...(botId ? { botId: botId as BotId } : {}),
    ...(contextKind && contextKind !== 'chat' ? { contextKind } : {}),
    ...(contextKey ? { contextKey } : {}),
    ...(turnState ? { turnState } : {}),
    ...(userActionRequired ? { userActionRequired } : {}),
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
    readonly turnState?: SessionBotTurnState | null;
    readonly userActionRequired?: string | null;
  }
): SessionBotMarker =>
  createSessionBotMarker({
    botId: patch.botId !== undefined ? patch.botId : existing?.botId,
    contextKind: existing?.contextKind,
    contextKey: existing?.contextKey,
    turnState: patch.turnState === undefined ? existing?.turnState : patch.turnState,
    userActionRequired:
      patch.userActionRequired === undefined
        ? existing?.userActionRequired
        : patch.userActionRequired,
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

/** A Bot card renders separately. A bubble needs text or an attachment, even in raw history. */
export function hasBotBubbleBody(message: Record<string, unknown>): boolean {
  return (
    (typeof message.body === 'string' && message.body.trim().length > 0) ||
    (Array.isArray(message.images) && message.images.length > 0) ||
    (Array.isArray(message.files) && message.files.length > 0)
  );
}

/** Extracts the owning `BotId` from a session's Bot marker, if linked to a Bot. */
export const readSessionBotId = (
  meta: Pick<SessionMeta, 'bot'> | null | undefined
): BotId | null => {
  if (readSessionBotKind(meta) !== 'v1') return null;
  const botId = meta?.bot?.botId;
  return typeof botId === 'string' && botId.trim() ? (botId.trim() as BotId) : null;
};

export const readSessionBotTurnState = (
  meta: Pick<SessionMeta, 'bot'> | null | undefined
): { readonly turnState?: SessionBotTurnState; readonly userActionRequired?: string } | null => {
  if (readSessionBotKind(meta) !== 'v1') return null;
  const turnState =
    meta?.bot?.turnState === 'working' ||
    meta?.bot?.turnState === 'blocked' ||
    meta?.bot?.turnState === 'sleeping'
      ? meta.bot.turnState
      : undefined;
  const userActionRequired = normalizeBoundedText(
    meta?.bot?.userActionRequired,
    BOT_USER_ACTION_REQUIRED_MAX_CHARS,
    { collapseWhitespace: true }
  );
  return {
    ...(turnState ? { turnState } : {}),
    ...(userActionRequired ? { userActionRequired } : {}),
  };
};

/** Agent ID / type prefixes minted by the unpackaged desktop E2E bridge (`seedCustomAgent`). */
export const E2E_SCRIPTED_BOT_AGENT_ID_PREFIX = 'e2e-' as const;
export const E2E_SCRIPTED_BOT_AGENT_TYPE_PREFIX =
  `custom-${E2E_SCRIPTED_BOT_AGENT_ID_PREFIX}` as const;

/**
 * Shipped builtin ACP adapters known to advertise standard ACP
 * `sessionCapabilities.systemPrompt` (`append` mode). Runtime probes are
 * authoritative whenever present (`capability.systemPrompt === true | false`).
 */
export const KNOWN_BOT_SYSTEM_PROMPT_BUILTIN_AGENTS: ReadonlySet<string> = new Set([
  'sorbet',
  'claude',
  'codex',
  'deepseek',
  'kimi',
  'pi',
  'grok',
  'devin',
  'minimax',
  'antigravity',
]);

/**
 * Whether an agent configuration is permitted as a Bot host.
 *
 * Any ACP agent that supports `sessionCapabilities.systemPrompt` is supported:
 * - When a runtime capability probe is supplied, `capability.systemPrompt` is
 *   authoritative (`true` allows any builtin/custom agent; `false` rejects it).
 * - Before a runtime probe is cached, known `systemPrompt`-capable builtin
 *   adapters and custom ACP adapters (excluding un-opted-in `custom-e2e-*`
 *   test harnesses) are allowed; `AgentClient` enforces
 *   `[ACP_SYSTEM_PROMPT_UNSUPPORTED]` at startup if the upstream agent rejects
 *   `systemPrompt`.
 */
export const isSupportedBotAgentConfig = (
  config: Partial<Pick<AgentConfigMeta, 'cliType' | 'agentType'>> | null | undefined,
  options?: {
    readonly allowE2eScripted?: boolean;
    readonly capability?: Pick<AcpCapabilityCacheEntry, 'systemPrompt'> | null;
  }
): boolean => {
  if (!config?.cliType || typeof config.agentType !== 'string' || !config.agentType.trim()) {
    return false;
  }
  if (
    config.cliType === 'custom' &&
    config.agentType.startsWith(E2E_SCRIPTED_BOT_AGENT_TYPE_PREFIX)
  ) {
    return options?.allowE2eScripted === true;
  }
  if (options?.capability?.systemPrompt === true) return true;
  if (options?.capability?.systemPrompt === false) return false;
  if (config.cliType === 'builtin') {
    return KNOWN_BOT_SYSTEM_PROMPT_BUILTIN_AGENTS.has(config.agentType);
  }
  return config.cliType === 'custom';
};

/**
 * Resolves the authoritative Bot agent configuration on `machineId` in a single pass.
 *
 * When a bound `agentConfigId` exists on that machine but is unsupported (for
 * example its runtime probe reported `systemPrompt: false`), it is explicitly
 * dropped instead of carried forward via `fallbackAgentConfigId`. Fallback
 * selection prefers Lody Agent (`builtin:sorbet`) when present, then any other
 * supported ACP agent on the machine.
 */
export function selectBotAgentConfig(
  configs: readonly AgentConfigMeta[],
  target: {
    readonly machineId?: MachineId | null;
    readonly agentConfigId?: AgentConfigId | null;
  },
  options?: {
    readonly allowE2eScripted?: boolean;
    readonly capabilitiesByConfigId?: Readonly<
      Record<string, Pick<AcpCapabilityCacheEntry, 'systemPrompt'> | undefined>
    >;
  }
): {
  readonly agentConfig: AgentConfigMeta | undefined;
  readonly fallbackAgentConfigId: AgentConfigId | undefined;
} {
  const onMachine = target.machineId
    ? configs.filter((cfg) => cfg.machineId === target.machineId)
    : configs;
  const check = (cfg: AgentConfigMeta): boolean =>
    isSupportedBotAgentConfig(cfg, {
      allowE2eScripted: options?.allowE2eScripted,
      capability: options?.capabilitiesByConfigId?.[cfg.id],
    });
  let rejectedBoundId = false;
  if (target.agentConfigId) {
    const exact = onMachine.find((cfg) => cfg.id === target.agentConfigId);
    if (exact) {
      if (check(exact)) {
        return { agentConfig: exact, fallbackAgentConfigId: exact.id };
      }
      rejectedBoundId = true;
    }
  }
  const fallbackSorbet = onMachine.find(
    (cfg) => cfg.cliType === 'builtin' && cfg.agentType === 'sorbet' && check(cfg)
  );
  if (fallbackSorbet) {
    return { agentConfig: fallbackSorbet, fallbackAgentConfigId: fallbackSorbet.id };
  }
  const fallbackAny = onMachine.find(check);
  if (fallbackAny) {
    return { agentConfig: fallbackAny, fallbackAgentConfigId: fallbackAny.id };
  }
  return {
    agentConfig: undefined,
    fallbackAgentConfigId: rejectedBoundId ? undefined : (target.agentConfigId ?? undefined),
  };
}

/** Projects a resolved Bot agent config into the shared launch/metadata fields for a Bot session. */
export function buildBotSessionAgentFields(
  agentConfig?: AgentConfigMeta | null,
  fallbackAgentConfigId?: AgentConfigId
): Pick<
  SessionToCreate,
  'agentConfigId' | 'cliType' | 'agentType' | 'customAcp' | 'runtimeOverrides' | 'env'
> {
  const agentConfigId = agentConfig?.id ?? fallbackAgentConfigId;
  return {
    ...(agentConfigId ? { agentConfigId } : {}),
    cliType: agentConfig?.cliType ?? 'builtin',
    agentType: agentConfig?.agentType ?? 'sorbet',
    ...(agentConfig?.customAcp ? { customAcp: agentConfig.customAcp } : {}),
    ...(agentConfig?.runtimeOverrides ? { runtimeOverrides: agentConfig.runtimeOverrides } : {}),
    ...(agentConfig?.env ? { env: agentConfig.env } : {}),
  };
}

/** Human-readable provider label for a Bot-capable builtin agent configuration. */
export const getBotAgentProviderLabel = (
  config: Pick<AgentConfigMeta, 'agentType'> | null | undefined
): string => {
  const agentType = config?.agentType;
  return (
    (agentType ? getBuiltinAgentByAgentType(agentType)?.displayName : undefined) ??
    agentType ??
    'Agent'
  );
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
  if (typeof marker === 'object' && (marker as { version?: unknown }).version === 1) {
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
const acpCapabilitySupportsBot = (
  capability: Pick<AcpCapabilityCacheEntry, 'systemPrompt'> | null | undefined
): boolean => capability?.systemPrompt === true;

/** Both halves of the Bot gate: the daemon understands the marker and the agent accepts a system prompt. */
export const canStartBotSession = (
  machine: Parameters<typeof machineSupportsBotSessions>[0],
  capability: Pick<AcpCapabilityCacheEntry, 'systemPrompt'> | null | undefined
): boolean => machineSupportsBotSessions(machine) && acpCapabilitySupportsBot(capability);
