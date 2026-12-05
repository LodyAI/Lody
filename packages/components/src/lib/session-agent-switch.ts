import {
  isAgentIdentityDifferent,
  isAgentSwitchedEntry,
  machineSupportsSessionAgentSwitch,
  normalizeSessionTurnInputConfig,
  resolveSessionConversationConfig,
  type ACPSessionId,
  type AcpConfigOptionValue,
  type AgentConfigCliType,
  type AgentConfigId,
  type MachineViewMeta,
  type McpServerId,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import type { SessionTurnAgentRoleSelection } from './composer-agent-roles';

export type AgentLockMode = 'unlocked' | 'switch-only' | 'locked';

export type PendingAgentSwitchState = {
  sessionId: SessionId;
  targetAgentConfigId: AgentConfigId;
  revision: number;
};

/**
 * Derive the effective base AgentConfigId for Composer handover controls.
 * Active queued follow-ups win first, then any in-flight promoted turn awaiting
 * handover commit, then committed `SessionMeta`. Paused queue drafts never steer
 * subsequent sends.
 */
export function resolveSessionSwitchBaseAgentConfigId(
  mq: readonly { paused?: unknown; acpSessionConfig?: { agentConfigId?: unknown } | null }[] | null | undefined,
  sessionAgentConfigId: AgentConfigId | undefined,
  inFlightAgentConfigId?: AgentConfigId
): AgentConfigId | undefined {
  if (Array.isArray(mq)) {
    for (let index = mq.length - 1; index >= 0; index -= 1) {
      const item = mq[index];
      if (item?.paused === true) continue;
      const candidate = item?.acpSessionConfig?.agentConfigId;
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate as AgentConfigId;
      }
    }
  }
  if (typeof inFlightAgentConfigId === 'string' && inFlightAgentConfigId.trim().length > 0) {
    return inFlightAgentConfigId;
  }
  return sessionAgentConfigId;
}

/**
 * Check whether stored conversation preferences belong to the effective active agent
 * so failed or canceled switch attempts never bleed another agent's model/mode defaults.
 */
export function doConversationPreferencesMatchAgent(args: {
  isSwitchingAgent: boolean;
  conversationConfig: {
    agentConfigId?: AgentConfigId | null;
    cliType?: AgentConfigCliType | null;
    agentType?: string | null;
  };
  effectiveAgentConfigId?: AgentConfigId;
  effectiveCliType: AgentConfigCliType;
  effectiveAgentType: string;
}): boolean {
  if (args.isSwitchingAgent) return false;
  return !isAgentIdentityDifferent(
    {
      agentConfigId: args.effectiveAgentConfigId,
      cliType: args.effectiveCliType,
      agentType: args.effectiveAgentType,
    },
    args.conversationConfig
  );
}

/**
 * Compute per-turn `agentConfigId`, `resume`, and switch-intent flags for Composer sends,
 * omitting `agentConfigId` when targeting legacy daemons without `sessionAgentSwitch`.
 */
export function resolveTurnInputAgentSwitchFields(args: {
  session: Pick<SessionMeta, 'agentConfigId' | 'cliType' | 'agentType' | 'acpSessionId'>;
  isSwitchingAgent: boolean;
  effectiveAgentConfigId?: AgentConfigId;
  effectiveCliType: AgentConfigCliType;
  effectiveAgentType: string;
  machine: Pick<MachineViewMeta, 'protocolCapabilities'> | null | undefined;
  agentConfigOverride?: {
    agentConfigId?: AgentConfigId;
    cliType: AgentConfigCliType;
    agentType: string;
    resume?: ACPSessionId;
  };
}): {
  agentConfigId?: AgentConfigId;
  cliType: AgentConfigCliType;
  agentType: string;
  resume?: ACPSessionId;
  isTurnSwitchingMeta: boolean;
  includeAgentConfigId: boolean;
} {
  const turnAgentConfigId = args.agentConfigOverride
    ? args.agentConfigOverride.agentConfigId
    : args.effectiveAgentConfigId;
  const turnCliType = args.agentConfigOverride
    ? args.agentConfigOverride.cliType
    : args.effectiveCliType;
  const turnAgentType = args.agentConfigOverride
    ? args.agentConfigOverride.agentType
    : args.effectiveAgentType;
  const isTurnSwitchingMeta =
    !args.agentConfigOverride &&
    (args.isSwitchingAgent ||
      isAgentIdentityDifferent(args.session, {
        agentConfigId: turnAgentConfigId,
        cliType: turnCliType,
        agentType: turnAgentType,
      }));
  const includeAgentConfigId =
    machineSupportsSessionAgentSwitch(args.machine) && Boolean(turnAgentConfigId);
  const resume = args.agentConfigOverride
    ? args.agentConfigOverride.resume
    : isTurnSwitchingMeta
      ? undefined
      : (args.session.acpSessionId ?? undefined);

  return {
    ...(includeAgentConfigId && turnAgentConfigId ? { agentConfigId: turnAgentConfigId } : {}),
    cliType: turnCliType,
    agentType: turnAgentType,
    ...(resume !== undefined ? { resume } : {}),
    isTurnSwitchingMeta,
    includeAgentConfigId,
  };
}

/**
 * Clear pending switch state only if it still matches the exact session and revision
 * captured before an async send/upload started.
 */
export function reconcilePendingAgentSwitchOnSendSettled(
  current: PendingAgentSwitchState | null,
  sessionId: SessionId,
  stagedRevision: number | null
): PendingAgentSwitchState | null {
  if (stagedRevision === null) return current;
  return current?.sessionId === sessionId && current.revision === stagedRevision ? null : current;
}

type CapacityRetrySourceEntry = {
  id: string;
  role: string;
  inputConfig?: unknown;
  items?: readonly ({ type: string; name?: unknown; meta?: unknown } | null | undefined)[];
};

function findLatestCapacityFailureIndex(
  history: readonly (CapacityRetrySourceEntry | null | undefined)[] | null | undefined
): number {
  if (!history) return -1;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index];
    if (!entry) continue;
    if (entry.role === 'user') return -1;
    for (const item of entry.items ?? []) {
      if (item?.type !== 'system_notice' || item.name !== 'chat_failed') continue;
      const reason = (item.meta as { reason?: unknown } | undefined)?.reason;
      return reason === 'acp_provider_overloaded' ? index : -1;
    }
  }
  return -1;
}

/**
 * Freeze committed-agent execution and run config for capacity auto-retry directly from
 * the triggering failed turn lineage before `agent_switched`, ignoring paused queue rows
 * and staged composer switches.
 */
export function resolveCapacityRetryRunConfig(args: {
  session: Pick<SessionMeta, 'agentConfigId' | 'cliType' | 'agentType' | 'acpSessionId'>;
  history: readonly (CapacityRetrySourceEntry | null | undefined)[] | null | undefined;
}): {
  agentConfigOverride: {
    agentConfigId?: AgentConfigId;
    cliType: AgentConfigCliType;
    agentType: string;
    resume?: ACPSessionId;
  };
  modeIdOverride: string | null;
  modelIdOverride: string | null;
  configOptionValuesOverride: Record<string, AcpConfigOptionValue>;
  agentRole: SessionTurnAgentRoleSelection;
  mcpServerIds?: readonly McpServerId[];
} {
  const { session, history } = args;
  const noticeIndex = findLatestCapacityFailureIndex(history);
  const matchingReversed: { id: string; role: string; inputConfig?: unknown }[] = [];
  if (noticeIndex > 0 && history) {
    for (let index = noticeIndex - 1; index >= 0; index -= 1) {
      const entry = history[index];
      if (!entry) continue;
      if (isAgentSwitchedEntry(entry)) break;
      if (entry.role !== 'user') continue;
      const candidate = normalizeSessionTurnInputConfig(entry.inputConfig);
      if (isAgentIdentityDifferent(session, candidate ?? {})) continue;
      matchingReversed.push(entry);
    }
  }
  const matchingTurns = matchingReversed.reverse();
  const frozen = matchingTurns.length > 0 ? resolveSessionConversationConfig(matchingTurns, []) : {};
  const agentRole: SessionTurnAgentRoleSelection =
    frozen.agentRoleId && typeof frozen.agentRoleRevision === 'number'
      ? {
          agentRoleId: frozen.agentRoleId,
          agentRoleRevision: frozen.agentRoleRevision,
          ...(frozen.memory !== undefined ? { memory: frozen.memory } : {}),
          ...(frozen.agentRoleSnapshot !== undefined
            ? { agentRoleSnapshot: frozen.agentRoleSnapshot }
            : {}),
        }
      : null;

  return {
    agentConfigOverride: {
      agentConfigId: session.agentConfigId,
      cliType: session.cliType,
      agentType: session.agentType,
      resume: session.acpSessionId ?? undefined,
    },
    modeIdOverride: frozen.modeId ?? null,
    modelIdOverride: frozen.modelId ?? null,
    configOptionValuesOverride: frozen.configOptionValues ? { ...frozen.configOptionValues } : {},
    agentRole,
    ...(frozen.mcpServerIds !== undefined ? { mcpServerIds: [...frozen.mcpServerIds] } : {}),
  };
}
