import { useEffect, useRef } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { MachineId } from '@lody/shared';
import { useCloudQuery, useCloudQueryState, usePlatformCapability } from '@lody/platform/react';
import { cloudOperations } from '@/lib/cloud-api-operations';
import {
  alwaysOnlineCloudMachineIdsAtom,
  setWorkspaceCloudMachinesAtom,
  workspaceCloudMachinesAtom,
  workspaceCloudMachinesByIdAtom,
  workspaceCloudMachinesStateAtom,
} from '@/atoms/cloud-machines';
import { wakingCloudMachineIdsAtom } from '@/atoms/presence';
import {
  canRunAuthedWorkspaceQuery,
  isAuthedWorkspaceQueryLoading,
} from '@/lib/authed-convex-query';
import {
  createCloudMachineProvisionTrackerState,
  detectCloudMachineProvisionTransitions,
  formatCloudMachineLastError,
} from '@/lib/cloud-machines';
import { toast } from '@/lib/toast';
import { useOptionalAuthenticatedConvex } from './use-authenticated-convex';
import { useResolvedWorkspaceScope } from './use-resolved-workspace-scope';
import { useLegacyWorkspaceQueryStatus } from './use-workspace-feature';

const EMPTY_LIST: readonly never[] = [];

/**
 * Workspace-scoped cloud machine projection. Mounted once per workspace route so
 * ALL workspace members (with or without Developer Mode) see ready cloud machines
 * as always online. Safely no-ops when `cloudAccount` capability is absent or
 * the workspace is encrypted.
 */
export function useWorkspaceCloudMachinesSync(): void {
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

export function useWorkspaceCloudMachineProvisionNotifications(options?: {
  onOpenSettings?: (tab: 'agents' | 'machines', target: { machineId: MachineId }) => void;
}): void {
  const { t } = useTranslation();
  const state = useAtomValue(workspaceCloudMachinesStateAtom);
  const trackerRef = useRef(createCloudMachineProvisionTrackerState());
  const onOpenSettingsRef = useRef(options?.onOpenSettings);
  onOpenSettingsRef.current = options?.onOpenSettings;

  useEffect(() => {
    const transitions = detectCloudMachineProvisionTransitions({
      tracker: trackerRef.current,
      workspaceId: state.workspaceId,
      machines: state.workspaceId ? state.machines : undefined,
    });
    for (const transition of transitions) {
      const machineId = transition.machine.lodyMachineId as MachineId;
      if (transition.kind === 'ready') {
        toast.success(
          t('cloudMachines.notifications.readyTitle', '{{machine}} is ready', {
            machine: transition.machine.displayName,
          }),
          {
            description: t(
              'cloudMachines.notifications.readyDescription',
              'Your cloud machine is ready to use.'
            ),
            action: onOpenSettingsRef.current
              ? {
                  label: t('machinePairing.configureAgents', 'Configure agents'),
                  onClick: () => onOpenSettingsRef.current?.('agents', { machineId }),
                }
              : undefined,
          }
        );
      } else {
        toast.error(
          t('cloudMachines.notifications.failedTitle', '{{machine}} creation failed', {
            machine: transition.machine.displayName,
          }),
          {
            description:
              formatCloudMachineLastError(transition.machine.lastError, t) ??
              t(
                'cloudMachines.notifications.failedDescription',
                'Cloud machine creation failed. Open machine settings to retry.'
              ),
            action: onOpenSettingsRef.current
              ? {
                  label: t('cloudMachines.notifications.viewAndRetry', 'View & retry'),
                  onClick: () => onOpenSettingsRef.current?.('machines', { machineId }),
                }
              : undefined,
          }
        );
      }
    }
  }, [state.machines, state.workspaceId, t]);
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
  const legacyQueryStatus = useLegacyWorkspaceQueryStatus(workspaceId);
  const legacyQueriesEnabled = legacyQueryStatus === 'allowed';
  const convexAuth = useOptionalAuthenticatedConvex();
  const isAuthenticated = convexAuth?.isAuthenticated ?? false;
  const isConvexAuthLoading = convexAuth?.isLoading ?? false;
  const canQuery =
    enabled &&
    legacyQueriesEnabled &&
    cloudAccountAvailable &&
    canRunAuthedWorkspaceQuery(workspaceId, isAuthenticated);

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
