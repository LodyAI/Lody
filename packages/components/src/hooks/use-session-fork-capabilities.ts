import { useCallback } from 'react';
import { useAtomValue } from 'jotai';
import { getAgentConfigsByMachineAtomFamily } from '@/atoms/agents';
import { useMachineFlockAgentConfigsForMachineIds } from '@/hooks/use-machine-flock-agent-configs';
import {
  getAcpCapabilityCacheKey,
  getAcpCapabilityCacheEntryAuthority,
  isManagedRemoteProject,
  isWorktreeBackedForkSource,
  machineSupportsSessionForkNewSession,
  resolveForkableAcpOrigin,
  type MachineProtocolCapabilityCarrier,
  type MachineViewMeta,
  type MachineId,
  type SessionMeta,
} from '@lody/shared';

export function useSessionForkCapabilities(
  machineId: MachineId | null | undefined,
  capabilities: MachineViewMeta['acpCapabilities'],
  machine?: MachineProtocolCapabilityCarrier | null
) {
  useMachineFlockAgentConfigsForMachineIds([machineId]);
  const configs = useAtomValue(getAgentConfigsByMachineAtomFamily(machineId ?? undefined));
  const canForkSession = useCallback(
    (target: SessionMeta): boolean => {
      if (target.isArchived || !target.agentConfigId || !resolveForkableAcpOrigin(target))
        return false;
      const config = configs.find(
        (candidate) =>
          candidate.id === target.agentConfigId &&
          candidate.machineId === target.machineId &&
          candidate.cliType === target.cliType &&
          candidate.agentType === target.agentType
      );
      if (!config) return false;
      const capability = capabilities?.[getAcpCapabilityCacheKey(target.agentConfigId)];
      return (
        getAcpCapabilityCacheEntryAuthority(capability, config.runtimeOverrides) ===
          'authoritative' && capability?.sessionFork === true
      );
    },
    [capabilities, configs]
  );
  const canForkSessionToWorktree = useCallback(
    (target: SessionMeta): boolean => {
      if (
        !target.agentConfigId ||
        !resolveForkableAcpOrigin(target) ||
        !target.project ||
        (target.project.kind !== 'local' && !isManagedRemoteProject(target.project))
      ) {
        return false;
      }
      const config = configs.find(
        (candidate) =>
          candidate.id === target.agentConfigId &&
          candidate.machineId === target.machineId &&
          candidate.cliType === target.cliType &&
          candidate.agentType === target.agentType
      );
      if (!config) return false;
      const capability = capabilities?.[getAcpCapabilityCacheKey(target.agentConfigId)];
      return (
        getAcpCapabilityCacheEntryAuthority(capability, config.runtimeOverrides) ===
          'authoritative' && capability?.sessionForkWorktree === true
      );
    },
    [capabilities, configs]
  );
  const canForkSessionToNewSession = useCallback(
    (target: SessionMeta, rootSession?: SessionMeta | null): boolean => {
      if (!machineSupportsSessionForkNewSession(machine)) return false;
      if (!canForkSession(target)) return false;
      if (target.parentSessionId && !rootSession) return false;
      if (
        isWorktreeBackedForkSource(target) ||
        isWorktreeBackedForkSource(rootSession ?? undefined)
      ) {
        return false;
      }
      return true;
    },
    [canForkSession, machine]
  );
  return { canForkSession, canForkSessionToWorktree, canForkSessionToNewSession };
}
