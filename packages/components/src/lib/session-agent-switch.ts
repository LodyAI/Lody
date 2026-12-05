import {
  isAgentIdentityDifferent,
  machineSupportsSessionAgentSwitch,
  type ACPSessionId,
  type AgentConfigCliType,
  type AgentConfigId,
  type MachineViewMeta,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';

export type AgentLockMode = 'unlocked' | 'switch-only' | 'locked';

export type PendingAgentSwitchState = {
  sessionId: SessionId;
  targetAgentConfigId: AgentConfigId;
  revision: number;
};

/**
 * Derive the effective base AgentConfigId for Composer handover controls.
 * Only queued follow-ups or committed `SessionMeta` define the active baseline.
 */
export function resolveSessionSwitchBaseAgentConfigId(
  mq: readonly { acpSessionConfig?: { agentConfigId?: unknown } | null }[] | null | undefined,
  sessionAgentConfigId: AgentConfigId | undefined
): AgentConfigId | undefined {
  if (Array.isArray(mq)) {
    for (let index = mq.length - 1; index >= 0; index -= 1) {
      const candidate = mq[index]?.acpSessionConfig?.agentConfigId;
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate as AgentConfigId;
      }
    }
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
  const includeAgentConfigId = args.agentConfigOverride
    ? Boolean(turnAgentConfigId)
    : machineSupportsSessionAgentSwitch(args.machine) && Boolean(turnAgentConfigId);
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
