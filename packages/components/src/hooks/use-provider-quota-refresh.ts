import { useEffect, useMemo } from 'react';
import { useAtomValue } from 'jotai';
import type { AgentConfigId, MachineId } from '@lody/shared';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { realOnlineMachineIdsAtom } from '@/atoms/presence';

/** Visible consumers share the workspace transport and daemon's Provider request owner. */
export function useProviderQuotaRefresh(
  machineId: MachineId | null | undefined,
  configId: AgentConfigId | null | undefined,
  enabled: boolean
): (() => Promise<boolean>) | undefined {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const online = useAtomValue(realOnlineMachineIdsAtom);
  const isOnline = !!machineId && online.has(machineId);
  const requestRefresh = runtime?.requestProviderRateLimitsRefresh;
  const refresh = useMemo(
    () =>
      enabled && isOnline && machineId && configId && requestRefresh
        ? () => requestRefresh(machineId, configId)
        : undefined,
    [enabled, isOnline, machineId, configId, requestRefresh]
  );
  useEffect(() => {
    if (!refresh) return undefined;
    const visibleRefresh = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    visibleRefresh();
    document.addEventListener('visibilitychange', visibleRefresh);
    return () => document.removeEventListener('visibilitychange', visibleRefresh);
  }, [refresh]);
  return refresh;
}
