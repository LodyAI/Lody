import { useCallback, useMemo, useRef, useState } from 'react';
import {
  machineSupportsSessionAgentSwitch,
  type AgentConfigId,
  type AgentConfigMeta,
  type SessionMeta,
} from '@lody/shared';
import type { AgentSelection } from '@/components/shared/agent-selector';
import { useResolvedMachineMeta } from '@/hooks/use-resolved-machine-meta';
import {
  reconcilePendingAgentSwitchOnSendSettled,
  resolveSessionSwitchBaseAgentConfigId,
  type PendingAgentSwitchState,
} from '@/lib/session-agent-switch';

export function useSessionAgentSwitch(args: {
  session: Pick<
    SessionMeta,
    'id' | 'machineId' | 'agentConfigId' | 'cliType' | 'agentType' | 'isArchived'
  >;
  agentConfigs: readonly AgentConfigMeta[];
  mq:
    | readonly { paused?: unknown; acpSessionConfig?: { agentConfigId?: unknown } | null }[]
    | null
    | undefined;
  inFlightAgentConfigId?: AgentConfigId;
  isEmptyConversation: boolean;
  isChildSession: boolean;
  hasRuntime: boolean;
  onUpdateEmptyChildAgent: (config: AgentConfigMeta) => void;
}) {
  const {
    session,
    agentConfigs,
    mq,
    inFlightAgentConfigId,
    isEmptyConversation,
    isChildSession,
    hasRuntime,
    onUpdateEmptyChildAgent,
  } = args;

  const { machine: sessionMachine } = useResolvedMachineMeta(session.machineId);

  const availableMachineAgentConfigs = useMemo(
    () =>
      session.machineId
        ? agentConfigs.filter((config) => config.machineId === session.machineId)
        : [],
    [agentConfigs, session.machineId]
  );

  const committedAgentConfig = useMemo(
    () =>
      session.agentConfigId
        ? (agentConfigs.find((config) => config.id === session.agentConfigId) ?? null)
        : null,
    [agentConfigs, session.agentConfigId]
  );

  const baseAgentConfigId = useMemo(
    () => resolveSessionSwitchBaseAgentConfigId(mq, session.agentConfigId, inFlightAgentConfigId),
    [inFlightAgentConfigId, mq, session.agentConfigId]
  );

  const baseAgentConfig = useMemo(
    () =>
      baseAgentConfigId
        ? (agentConfigs.find((config) => config.id === baseAgentConfigId) ?? null)
        : null,
    [agentConfigs, baseAgentConfigId]
  );

  const baseCliType = baseAgentConfig?.cliType ?? session.cliType;
  const baseAgentType = baseAgentConfig?.agentType ?? session.agentType;

  const canSwitchAgent = Boolean(
    !isEmptyConversation &&
      session.isArchived !== true &&
      session.machineId &&
      machineSupportsSessionAgentSwitch(sessionMachine) &&
      availableMachineAgentConfigs.length > 1
  );

  const pendingRevisionRef = useRef(0);
  const [pendingState, setPendingState] = useState<PendingAgentSwitchState | null>(null);

  const pendingTargetConfig = useMemo(() => {
    if (pendingState?.sessionId !== session.id) return null;
    const target = availableMachineAgentConfigs.find(
      (config) => config.id === pendingState.targetAgentConfigId
    );
    if (!target) return null;
    if (
      target.id === baseAgentConfigId &&
      target.cliType === baseCliType &&
      target.agentType === baseAgentType
    ) {
      return null;
    }
    return target;
  }, [
    availableMachineAgentConfigs,
    baseAgentConfigId,
    baseAgentType,
    baseCliType,
    pendingState,
    session.id,
  ]);

  const isSwitchingAgent = pendingTargetConfig !== null;
  const activeAgentConfigId = pendingTargetConfig?.id ?? baseAgentConfigId;
  const activeAgentConfig = pendingTargetConfig ?? baseAgentConfig ?? undefined;
  const activeCliType = pendingTargetConfig?.cliType ?? baseCliType;
  const activeAgentType = pendingTargetConfig?.agentType ?? baseAgentType;

  const clearPendingSwitch = useCallback(() => {
    setPendingState((current) => (current?.sessionId === session.id ? null : current));
  }, [session.id]);

  const selectAgentConfig = useCallback(
    (selection: AgentSelection) => {
      if (!hasRuntime) return;
      const config = agentConfigs.find(
        (item) =>
          item.id === selection.agentId &&
          (!session.machineId || item.machineId === session.machineId)
      );
      if (!config) return;
      if (isEmptyConversation && isChildSession) {
        clearPendingSwitch();
        onUpdateEmptyChildAgent(config);
        return;
      }
      if (!canSwitchAgent) return;
      if (
        config.id === baseAgentConfigId &&
        config.cliType === baseCliType &&
        config.agentType === baseAgentType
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
      agentConfigs,
      baseAgentConfigId,
      baseAgentType,
      baseCliType,
      canSwitchAgent,
      clearPendingSwitch,
      hasRuntime,
      isChildSession,
      isEmptyConversation,
      onUpdateEmptyChildAgent,
      session.id,
      session.machineId,
    ]
  );

  const captureStagedRevision = useCallback(
    (): number | null =>
      pendingState?.sessionId === session.id ? pendingState.revision : null,
    [pendingState, session.id]
  );

  const reconcileOnSendSettled = useCallback(
    (stagedRevision: number | null) => {
      setPendingState((current) =>
        reconcilePendingAgentSwitchOnSendSettled(current, session.id, stagedRevision)
      );
    },
    [session.id]
  );

  const pendingSwitchNotice = useMemo(
    () =>
      isSwitchingAgent && pendingTargetConfig
        ? {
            fromName: baseAgentConfig?.name ?? baseAgentType,
            toName: pendingTargetConfig.name,
            onRevert: clearPendingSwitch,
          }
        : null,
    [baseAgentConfig?.name, baseAgentType, clearPendingSwitch, isSwitchingAgent, pendingTargetConfig]
  );

  return {
    availableMachineAgentConfigs,
    committedAgentConfig,
    baseAgentConfigId,
    baseAgentConfig,
    baseCliType,
    baseAgentType,
    canSwitchAgent,
    isSwitchingAgent,
    active: {
      agentConfigId: activeAgentConfigId,
      agentConfig: activeAgentConfig,
      cliType: activeCliType,
      agentType: activeAgentType,
    },
    pendingSwitchNotice,
    selectAgentConfig,
    captureStagedRevision,
    reconcileOnSendSettled,
  };
}
