import {
  isAgentIdentityDifferent,
  machineSupportsSessionAgentSwitch,
  type ACPSessionId,
  type AgentConfigCliType,
  type AgentConfigId,
  type AgentConfigMeta,
  type MachineViewMeta,
  type SessionAgentIdentity,
  type SessionMeta,
} from '@lody/shared';
import type { AgentSelection } from '@/components/shared/agent-selector';

export type AgentLockMode = 'unlocked' | 'switch-only' | 'locked';

export type SessionAgentTarget = {
  readonly agentConfigId?: AgentConfigId;
  readonly agentConfig?: AgentConfigMeta;
  readonly cliType: AgentConfigCliType;
  readonly agentType: string;
};

export type PendingSwitchNotice = {
  readonly toName: string;
  readonly onRevert: () => void;
};

export type ComposerAgentMode =
  | { readonly kind: 'unlocked'; readonly onSelectAgent?: (selection: AgentSelection) => void }
  | {
      readonly kind: 'switch-only';
      readonly onSelectAgent: (selection: AgentSelection) => void;
      readonly pendingSwitch: PendingSwitchNotice | null;
    }
  | { readonly kind: 'locked' };

export type ComposerAgentState = {
  readonly target: SessionAgentTarget;
  readonly mode: ComposerAgentMode;
};

export type SessionTurnAgentOverride = SessionAgentIdentity & {
  readonly resume?: ACPSessionId;
};

export type TurnAgentFields = {
  readonly agentConfigId?: AgentConfigId;
  readonly cliType: AgentConfigCliType;
  readonly agentType: string;
  readonly resume?: ACPSessionId;
};

export type TurnSendAgentPlan =
  | { readonly kind: 'pinned-override'; readonly fields: TurnAgentFields }
  | {
      readonly kind: 'composer-turn';
      readonly fields: TurnAgentFields;
      readonly switchesCommittedAgent: boolean;
      readonly onAccepted: () => void;
    };

export function resolveRunConfigAgentLock(args: {
  readonly agentLockMode: AgentLockMode;
  readonly hasChangeHandler: boolean;
  readonly optionCount: number;
}): { readonly agentLocked: boolean; readonly presetLocked: boolean } {
  return {
    agentLocked:
      args.agentLockMode === 'locked' || !args.hasChangeHandler || args.optionCount === 0,
    presetLocked: args.agentLockMode !== 'unlocked',
  };
}

/**
 * Derive the effective base AgentConfigId for Composer handover controls in
 * strict causal order: pending held send > active queue > in-flight history >
 * committed `SessionMeta`. Paused queue drafts never steer subsequent sends.
 */
export function resolveSessionSwitchBaseAgentConfigId(args: {
  readonly pendingSendAgentConfigId?: AgentConfigId;
  readonly mq:
    | readonly { paused?: unknown; acpSessionConfig?: { agentConfigId?: unknown } | null }[]
    | null
    | undefined;
  readonly inFlightHistoryAgentConfigId?: AgentConfigId;
  readonly sessionAgentConfigId: AgentConfigId | undefined;
}): AgentConfigId | undefined {
  if (
    typeof args.pendingSendAgentConfigId === 'string' &&
    args.pendingSendAgentConfigId.trim().length > 0
  ) {
    return args.pendingSendAgentConfigId;
  }
  if (Array.isArray(args.mq)) {
    for (let index = args.mq.length - 1; index >= 0; index -= 1) {
      const item = args.mq[index];
      if (item?.paused === true) continue;
      const candidate = item?.acpSessionConfig?.agentConfigId;
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate as AgentConfigId;
      }
    }
  }
  if (
    typeof args.inFlightHistoryAgentConfigId === 'string' &&
    args.inFlightHistoryAgentConfigId.trim().length > 0
  ) {
    return args.inFlightHistoryAgentConfigId;
  }
  return args.sessionAgentConfigId;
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
  agentConfigOverride?: SessionTurnAgentOverride;
}): {
  fields: TurnAgentFields;
  switchesCommittedAgent: boolean;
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
  const switchesCommittedAgent =
    !args.agentConfigOverride &&
    (args.isSwitchingAgent ||
      isAgentIdentityDifferent({
        base: args.session,
        candidate: {
          agentConfigId: turnAgentConfigId,
          cliType: turnCliType,
          agentType: turnAgentType,
        },
      }));
  const includeAgentConfigId =
    machineSupportsSessionAgentSwitch(args.machine) && Boolean(turnAgentConfigId);
  const resume = args.agentConfigOverride
    ? args.agentConfigOverride.resume
    : switchesCommittedAgent
      ? undefined
      : (args.session.acpSessionId ?? undefined);

  return {
    fields: {
      ...(includeAgentConfigId && turnAgentConfigId ? { agentConfigId: turnAgentConfigId } : {}),
      cliType: turnCliType,
      agentType: turnAgentType,
      ...(resume !== undefined ? { resume } : {}),
    },
    switchesCommittedAgent,
  };
}
