import { useEffect } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { useCloudQuery, useCloudQueryState, usePlatformCapability } from '@lody/platform/react';
import { cloudOperations } from '@/lib/cloud-api-operations';
import {
  alwaysOnlineCloudMachineIdsAtom,
  setWorkspaceCloudMachinesAtom,
  workspaceCloudMachinesAtom,
  workspaceCloudMachinesByIdAtom,
} from '@/atoms/cloud-machines';
import { wakingCloudMachineIdsAtom } from '@/atoms/presence';
import {
  canRunAuthedWorkspaceQuery,
  isAuthedWorkspaceQueryLoading,
} from '@/lib/authed-convex-query';
import { useOptionalAuthenticatedConvex } from './use-authenticated-convex';
import { useResolvedWorkspaceScope } from './use-resolved-workspace-scope';
import { useLegacyWorkspaceQueryStatus } from './use-workspace-feature';
import { useFlushPendingCloudMachineScheduleAlarms } from './use-cloud-machine-schedule-alarms';

const EMPTY_LIST: readonly never[] = [];

/**
 * Workspace-scoped cloud machine projection. Mounted once per workspace route so
 * ALL workspace members (with or without Developer Mode) see ready cloud machines
 * as always online. Safely no-ops when `cloudAccount` capability is absent or
 * the workspace is encrypted.
 */
export function useWorkspaceCloudMachinesSync(): void {
  useFlushPendingCloudMachineScheduleAlarms();
  const { workspaceId, enabled } = useResolvedWorkspaceScope();
  const convexAuth = useOptionalAuthenticatedConvex();
  const isAuthenticated = convexAuth?.isAuthenticated ?? false;
  const legacyQueryStatus = useLegacyWorkspaceQueryStatus(workspaceId);
  const legacyQueriesEnabled = legacyQueryStatus === 'allowed';
  const cloudAccountAvailable = usePlatformCapability('cloudAccount');
  const canQuery =
    enabled &&
    legacyQueriesEnabled &&
    cloudAccountAvailable &&
    canRunAuthedWorkspaceQuery(workspaceId, isAuthenticated);

  const queriedMachines = useCloudQuery(
    cloudOperations.cloudMachines.listReadyForWorkspace,
    canQuery && workspaceId ? { workspaceId } : 'skip'
  );
  const setCloudMachines = useSetAtom(setWorkspaceCloudMachinesAtom);

  useEffect(() => {
    if (!canQuery || !workspaceId) {
      setCloudMachines({ workspaceId: null, machines: EMPTY_LIST });
      return;
    }
    if (queriedMachines === undefined) {
      return;
    }
    setCloudMachines({ workspaceId, machines: queriedMachines });
  }, [canQuery, queriedMachines, setCloudMachines, workspaceId]);
}

export function useWorkspaceCloudMachines() {
  const machines = useAtomValue(workspaceCloudMachinesAtom);
  const machinesById = useAtomValue(workspaceCloudMachinesByIdAtom);
  const alwaysOnlineMachineIds = useAtomValue(alwaysOnlineCloudMachineIdsAtom);
  const wakingMachineIds = useAtomValue(wakingCloudMachineIdsAtom);
  return {
    machines,
    machinesById,
    alwaysOnlineMachineIds,
    wakingMachineIds,
  };
}

export function useCloudMachineDeveloperAccess({
  enabled,
  workspaceId,
}: {
  enabled: boolean;
  workspaceId: string | null | undefined;
}) {
  const cloudAccountAvailable = usePlatformCapability('cloudAccount');
  const convexAuth = useOptionalAuthenticatedConvex();
  const isAuthenticated = convexAuth?.isAuthenticated ?? false;
  const isConvexAuthLoading = convexAuth?.isLoading ?? false;
  const canQuery =
    enabled && cloudAccountAvailable && canRunAuthedWorkspaceQuery(workspaceId, isAuthenticated);

  const { data, error, retry } = useCloudQueryState(
    cloudOperations.cloudMachines.getWorkspaceAccess,
    canQuery && workspaceId ? { workspaceId } : 'skip'
  );

  const isLoading =
    canQuery &&
    isAuthedWorkspaceQueryLoading({
      workspaceId,
      isConvexAuthLoading,
      canQuery,
      queryResult: data,
    }) &&
    error === null;

  return {
    access: canQuery ? data : undefined,
    error: canQuery ? error : null,
    retry,
    isLoading,
    cloudAccountAvailable,
  };
}
