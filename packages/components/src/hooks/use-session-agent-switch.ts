import { useCallback, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import {
  areConcreteAgentIdentitiesEqual,
  isAgentIdentityDifferent,
  machineSupportsSessionAgentSwitch,
  type AcpCommandSummary,
  type AgentConfigId,
  type AgentConfigMeta,
  type SessionAgentIdentity,
  type SessionConversationConfig,
  type SessionId,
  type SessionMeta,
  type SessionTurnInputConfig,
} from '@lody/shared';
import { getAgentConfigsByMachineAtomFamily } from '@/atoms/agents';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import type { AgentSelection } from '@/components/shared/agent-selector';
import { useLatestRef } from '@/hooks/use-latest-ref';
import { useStableCallback } from '@/hooks/use-stable-callback';
import type { QueuedMessageEditState } from '@/components/sessions/message-queue/queued-message-edit';
import type { AcpSessionConfigPreferences } from '@/lib/acp-session-config-selection';
import { readAgentStartDefaults } from '@/lib/local-storage-cache';
import {
  resolveSessionSwitchBaseAgentConfigId,
  resolveTurnInputAgentSwitchFields,
  type ComposerAgentState,
  type SessionAgentTarget,
  type SessionTurnAgentOverride,
  type TurnSendAgentPlan,
} from '@/lib/session-agent-switch';

type PendingAgentSwitchState = {
  readonly sessionId: SessionId;
  readonly targetAgentConfigId: AgentConfigId;
  readonly revision: number;
};

const EMPTY_CONFIG_PREFERENCES: AcpSessionConfigPreferences = {
  modeId: undefined,
  modelId: undefined,
  configOptionValues: undefined,
};

function toSessionAgentIdentity(config: AgentConfigMeta): SessionAgentIdentity {
  return {
    agentConfigId: config.id,
    cliType: config.cliType,
    agentType: config.agentType,
  };
}

export function useSessionAgentSwitch(args: {
  session: Pick<
    SessionMeta,
    'id' | 'machineId' | 'agentConfigId' | 'cliType' | 'agentType' | 'acpSessionId' | 'isArchived'
  >;
  pendingSendAgentConfigId?: AgentConfigId;
  mq:
    | readonly { paused?: unknown; acpSessionConfig?: { agentConfigId?: unknown } | null }[]
    | null
    | undefined;
  inFlightHistoryAgentConfigId?: AgentConfigId;
  hasPendingConfig: boolean;
  conversationConfig: Pick<
    SessionTurnInputConfig,
    'agentConfigId' | 'cliType' | 'agentType' | 'modeId' | 'modelId' | 'configOptionValues'
  >;
  sessionRuntimeConfig: SessionConversationConfig | null;
  sessionRuntimeAvailableCommands?: AcpCommandSummary[];
  isEmptyConversation: boolean;
  isChildSession: boolean;
  hasRuntime: boolean;
  onUpdateEmptyChildAgent: (config: AgentConfigMeta) => void;
}) {
  const {
    session,
    pendingSendAgentConfigId,
    mq,
    inFlightHistoryAgentConfigId,
    hasPendingConfig,
    conversationConfig,
    sessionRuntimeConfig,
    sessionRuntimeAvailableCommands,
    isEmptyConversation,
    isChildSession,
    hasRuntime,
  } = args;

  const sessionMachine = useAtomValue(getMachineMetaByIdAtomFamily(session.machineId));
  const machineAgentConfigs = useAtomValue(getAgentConfigsByMachineAtomFamily(session.machineId));
  const stableUpdateEmptyChildAgent = useStableCallback(args.onUpdateEmptyChildAgent);

  const pendingRevisionRef = useRef(0);
  const [trackedSessionId, setTrackedSessionId] = useState(session.id);
  const [pendingState, setPendingState] = useState<PendingAgentSwitchState | null>(null);
  if (trackedSessionId !== session.id) {
    setTrackedSessionId(session.id);
    if (pendingState !== null) setPendingState(null);
  }

  const baseAgentConfigId = useMemo(
    () =>
      resolveSessionSwitchBaseAgentConfigId({
        pendingSendAgentConfigId,
        mq,
        inFlightHistoryAgentConfigId,
        sessionAgentConfigId: session.agentConfigId,
      }),
    [inFlightHistoryAgentConfigId, mq, pendingSendAgentConfigId, session.agentConfigId]
  );

  const baseAgentConfig = useMemo(
    () =>
      baseAgentConfigId
        ? (machineAgentConfigs.find((config) => config.id === baseAgentConfigId) ?? null)
        : null,
    [baseAgentConfigId, machineAgentConfigs]
  );

  const committedAgentConfig = useMemo(
    () =>
      session.agentConfigId
        ? machineAgentConfigs.find((config) => config.id === session.agentConfigId)
        : undefined,
    [machineAgentConfigs, session.agentConfigId]
  );

  const baseCliType = baseAgentConfig?.cliType ?? session.cliType;
  const baseAgentType = baseAgentConfig?.agentType ?? session.agentType;

  const canSwitchAgent = Boolean(
    !isEmptyConversation &&
    session.isArchived !== true &&
    session.machineId &&
    machineSupportsSessionAgentSwitch(sessionMachine) &&
    machineAgentConfigs.length > 1
  );

  const pendingTargetConfig = useMemo(() => {
    if (pendingState?.sessionId !== session.id) return null;
    const target = machineAgentConfigs.find(
      (config) => config.id === pendingState.targetAgentConfigId
    );
    if (!target) return null;
    if (
      areConcreteAgentIdentitiesEqual(toSessionAgentIdentity(target), {
        agentConfigId: baseAgentConfigId,
        cliType: baseCliType,
        agentType: baseAgentType,
      })
    ) {
      return null;
    }
    return target;
  }, [
    baseAgentConfigId,
    baseAgentType,
    baseCliType,
    machineAgentConfigs,
    pendingState,
    session.id,
  ]);

  const isSwitchingAgent = pendingTargetConfig !== null;
  const activeAgentConfigId = pendingTargetConfig?.id ?? baseAgentConfigId;
  const activeAgentConfig = pendingTargetConfig ?? baseAgentConfig ?? undefined;
  const activeCliType = pendingTargetConfig?.cliType ?? baseCliType;
  const activeAgentType = pendingTargetConfig?.agentType ?? baseAgentType;

  const activeTarget = useMemo<SessionAgentTarget>(
    () => ({
      agentConfigId: activeAgentConfigId,
      agentConfig: activeAgentConfig,
      cliType: activeCliType,
      agentType: activeAgentType,
    }),
    [activeAgentConfig, activeAgentConfigId, activeAgentType, activeCliType]
  );

  const switchesCommittedAgent =
    isSwitchingAgent ||
    isAgentIdentityDifferent({
      base: session,
      candidate: {
        agentConfigId: activeAgentConfigId,
        cliType: activeCliType,
        agentType: activeAgentType,
      },
    });

  const preferences = useMemo<AcpSessionConfigPreferences>(() => {
    const hasConversationConfig =
      conversationConfig.agentConfigId !== undefined ||
      conversationConfig.cliType !== undefined ||
      conversationConfig.agentType !== undefined ||
      conversationConfig.modeId !== undefined ||
      conversationConfig.modelId !== undefined ||
      conversationConfig.configOptionValues !== undefined;
    const matchesActive =
      !isSwitchingAgent &&
      (!isEmptyConversation || hasConversationConfig) &&
      !isAgentIdentityDifferent({
        base: {
          agentConfigId: activeAgentConfigId,
          cliType: activeCliType,
          agentType: activeAgentType,
        },
        candidate: conversationConfig,
      });
    if (matchesActive) {
      return {
        modeId: conversationConfig.modeId,
        modelId: conversationConfig.modelId,
        configOptionValues: conversationConfig.configOptionValues,
      };
    }
    return readAgentStartDefaults(activeAgentConfig) ?? EMPTY_CONFIG_PREFERENCES;
  }, [
    activeAgentConfig,
    activeAgentConfigId,
    activeAgentType,
    activeCliType,
    conversationConfig,
    isEmptyConversation,
    isSwitchingAgent,
  ]);

  const clearPendingSwitch = useCallback(() => {
    setPendingState((current) => (current?.sessionId === session.id ? null : current));
  }, [session.id]);

  const selectAgentConfig = useCallback(
    (selection: AgentSelection) => {
      if (!hasRuntime) return;
      const config = machineAgentConfigs.find((item) => item.id === selection.agentId);
      if (!config) return;
      if (isEmptyConversation && isChildSession) {
        clearPendingSwitch();
        stableUpdateEmptyChildAgent(config);
        return;
      }
      if (!canSwitchAgent) return;
      if (
        areConcreteAgentIdentitiesEqual(toSessionAgentIdentity(config), {
          agentConfigId: baseAgentConfigId,
          cliType: baseCliType,
          agentType: baseAgentType,
        })
      ) {
        clearPendingSwitch();
        return;
      }
      pendingRevisionRef.current += 1;
      setPendingState({
        sessionId: session.id,
        targetAgentConfigId: config.id,
        revision: pendingRevisionRef.current,
      });
    },
    [
      baseAgentConfigId,
      baseAgentType,
      baseCliType,
      canSwitchAgent,
      clearPendingSwitch,
      hasRuntime,
      isChildSession,
      isEmptyConversation,
      machineAgentConfigs,
      session.id,
      stableUpdateEmptyChildAgent,
    ]
  );

  const latestRef = useLatestRef({
    session,
    pendingState,
    sessionMachine,
    isSwitchingAgent,
    activeTarget,
  });

  const prepareTurnSend = useCallback(
    (override?: SessionTurnAgentOverride): TurnSendAgentPlan => {
      const current = latestRef.current;
      const resolved = resolveTurnInputAgentSwitchFields({
        session: current.session,
        isSwitchingAgent: current.isSwitchingAgent,
        effectiveAgentConfigId: current.activeTarget.agentConfigId,
        effectiveCliType: current.activeTarget.cliType,
        effectiveAgentType: current.activeTarget.agentType,
        machine: current.sessionMachine,
        agentConfigOverride: override,
      });
      if (override) {
        return { kind: 'pinned-override', fields: resolved.fields };
      }
      const sessionId = current.session.id;
      const stagedRevision =
        current.pendingState?.sessionId === sessionId ? current.pendingState.revision : null;
      return {
        kind: 'composer-turn',
        fields: resolved.fields,
        switchesCommittedAgent: resolved.switchesCommittedAgent,
        onAccepted: () => {
          if (stagedRevision === null) return;
          setPendingState((state) =>
            state?.sessionId === sessionId && state.revision === stagedRevision ? null : state
          );
        },
      };
    },
    [latestRef]
  );

  const pendingSwitchNotice = useMemo(
    () =>
      isSwitchingAgent && pendingTargetConfig
        ? { toName: pendingTargetConfig.name, onRevert: clearPendingSwitch }
        : null,
    [clearPendingSwitch, isSwitchingAgent, pendingTargetConfig]
  );

  const resolveTarget = useCallback(
    (queuedEdit?: QueuedMessageEditState): SessionAgentTarget => {
      if (!queuedEdit) return activeTarget;
      const agentConfigId =
        queuedEdit.original.acpSessionConfig?.agentConfigId ?? session.agentConfigId;
      return {
        agentConfigId,
        agentConfig: agentConfigId
          ? machineAgentConfigs.find((config) => config.id === agentConfigId)
          : undefined,
        cliType: queuedEdit.original.acpSessionConfig?.cliType ?? session.cliType,
        agentType: queuedEdit.original.acpSessionConfig?.agentType ?? session.agentType,
      };
    },
    [activeTarget, machineAgentConfigs, session.agentConfigId, session.agentType, session.cliType]
  );

  const resolveComposerAgent = useCallback(
    (queuedEdit?: QueuedMessageEditState): ComposerAgentState => {
      const target = resolveTarget(queuedEdit);
      if (queuedEdit) {
        return { target, mode: { kind: 'locked' } };
      }
      if (isEmptyConversation) {
        return {
          target,
          mode: {
            kind: 'unlocked',
            onSelectAgent: hasRuntime && isChildSession ? selectAgentConfig : undefined,
          },
        };
      }
      if (canSwitchAgent && hasRuntime) {
        return {
          target,
          mode: {
            kind: 'switch-only',
            onSelectAgent: selectAgentConfig,
            pendingSwitch: pendingSwitchNotice,
          },
        };
      }
      return { target, mode: { kind: 'locked' } };
    },
    [
      canSwitchAgent,
      hasRuntime,
      isChildSession,
      isEmptyConversation,
      pendingSwitchNotice,
      resolveTarget,
      selectAgentConfig,
    ]
  );

  return {
    activeTarget,
    committedAgentConfig,
    machineAgentConfigs,
    isSwitchingAgent,
    switchesCommittedAgent,
    preferences,
    runtimePreferences: hasPendingConfig || switchesCommittedAgent ? null : sessionRuntimeConfig,
    sessionCommands: switchesCommittedAgent ? undefined : sessionRuntimeAvailableCommands,
    prepareTurnSend,
    resolveTarget,
    resolveComposerAgent,
  };
}
