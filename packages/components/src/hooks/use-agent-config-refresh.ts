import { useCallback } from 'react';
import { useAtomValue } from 'jotai';
import type { AgentConfigMeta } from '@lody/shared';
import { getMachineMetaByIdAtomFamily } from '@/atoms';
import { useMachineOnlineStatus } from '@/hooks/use-machine-online-status';
import { useRefreshMachineAcpCapabilities } from '@/hooks/use-refresh-machine-acp-capabilities';
import {
  useProviderRefresh,
  type ProviderRefreshHandler,
} from '@/components/settings/use-provider-refresh';

/**
 * Refreshes the models and modes of the Provider a composer has selected,
 * through the same machine read and feedback as Settings. `available` is false
 * when there is nothing a refresh could reach: no Provider, one that still needs
 * its owner's review, or a machine presence reports offline.
 */
export function useAgentConfigRefresh(config: AgentConfigMeta | null | undefined) {
  const refreshCapabilities = useRefreshMachineAcpCapabilities();
  const machine = useAtomValue(getMachineMetaByIdAtomFamily(config?.machineId));
  const online = useMachineOnlineStatus(config?.machineId) === 'online';
  const onRefresh = useCallback<ProviderRefreshHandler>(
    (target, options) =>
      refreshCapabilities({
        machineId: target.machineId,
        configId: target.id,
        runtimeOverrides: target.runtimeOverrides,
        readModelOptions: true,
        onModelOptionsProgress: options?.onModelOptionsProgress,
        onBinaryProgress: options?.onBinaryProgress,
      }),
    [refreshCapabilities]
  );
  const state = useProviderRefresh({ config, machine, onRefresh });
  return { ...state, available: !!config && !config.needsReview && online };
}
