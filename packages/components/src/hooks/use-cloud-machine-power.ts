import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { CloudMachineSummary } from '@lody/cloud-api';
import { useCloudAction } from '@lody/platform/react';
import type { MachineId } from '@lody/shared';
import type { SlashHubCloudMachinePower } from '@/components/mentions/slash-hub-types';
import { useEnsureCloudMachineAwake } from '@/hooks/use-ensure-cloud-machine-awake';
import { useResolvedWorkspaceScope } from '@/hooks/use-resolved-workspace-scope';
import { cloudOperations } from '@/lib/cloud-api-operations';
import {
  canManageCloudMachinePower,
  mapCloudMachineOperationError,
  resolveCloudMachineDisplayState,
  type CloudMachineDisplayState,
} from '@/lib/cloud-machines';
import { toast } from '@/lib/toast';

const inFlightSleepByKey = new Map<string, Promise<void>>();

export type CloudMachinePowerActions = {
  wake: (machineId: MachineId) => Promise<void>;
  sleep: (machineId: MachineId) => Promise<void>;
};

export function useCloudMachinePowerActions(): CloudMachinePowerActions {
  const { t } = useTranslation();
  const { workspaceId } = useResolvedWorkspaceScope();
  const ensureCloudMachineAwake = useEnsureCloudMachineAwake();
  const sleepCloudMachineAction = useCloudAction(cloudOperations.cloudMachines.sleep);

  const wake = useCallback(
    async (machineId: MachineId) => {
      try {
        await ensureCloudMachineAwake(machineId, { reason: 'manual', force: true });
      } catch (error) {
        toast.error(
          mapCloudMachineOperationError(
            error,
            t('cloudMachines.compute.wakeFailed', 'Could not wake cloud machine.'),
            t
          )
        );
      }
    },
    [ensureCloudMachineAwake, t]
  );

  const sleep = useCallback(
    (machineId: MachineId): Promise<void> => {
      if (!workspaceId) return Promise.resolve();
      const key = `${workspaceId}:${machineId}`;
      const existing = inFlightSleepByKey.get(key);
      if (existing) return existing;

      const task = (async () => {
        try {
          await sleepCloudMachineAction({ workspaceId, lodyMachineId: machineId });
          toast.info(
            t('slashHub.cloudMachine.sleepTriggered', 'Putting cloud machine to sleep…')
          );
        } catch (error) {
          toast.error(
            mapCloudMachineOperationError(
              error,
              t('cloudMachines.compute.sleepFailed', 'Could not put cloud machine to sleep.'),
              t
            )
          );
        }
      })().finally(() => {
        if (inFlightSleepByKey.get(key) === task) {
          inFlightSleepByKey.delete(key);
        }
      });

      inFlightSleepByKey.set(key, task);
      return task;
    },
    [sleepCloudMachineAction, t, workspaceId]
  );

  return useMemo(() => ({ wake, sleep }), [sleep, wake]);
}

export function buildSlashHubCloudMachinePower({
  machineId,
  machineName,
  cloudMachine,
  displayState,
  isRealOnline,
  isWaking,
  workspaceRole,
  powerActions,
  disabled = false,
}: {
  machineId: MachineId | null | undefined;
  machineName?: string | null;
  cloudMachine: CloudMachineSummary | null | undefined;
  displayState?: CloudMachineDisplayState | null;
  isRealOnline?: boolean;
  isWaking?: boolean;
  workspaceRole: string | null | undefined;
  powerActions: CloudMachinePowerActions;
  disabled?: boolean;
}): SlashHubCloudMachinePower | undefined {
  if (disabled || !machineId || !cloudMachine) return undefined;
  const resolvedDisplayState =
    displayState ??
    resolveCloudMachineDisplayState({
      cloudMachine,
      isRealOnline: Boolean(isRealOnline),
      isWaking: Boolean(isWaking),
    });
  const base = {
    machineId,
    machineName: machineName?.trim() || cloudMachine.displayName,
    displayState: resolvedDisplayState,
    lifecycleState: cloudMachine.lifecycleState,
    onWake: () => powerActions.wake(machineId),
  };
  if (canManageCloudMachinePower(workspaceRole)) {
    return {
      ...base,
      canSleep: true,
      onSleep: () => powerActions.sleep(machineId),
    };
  }
  return {
    ...base,
    canSleep: false,
  };
}
