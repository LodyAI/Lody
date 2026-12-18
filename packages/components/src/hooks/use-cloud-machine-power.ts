import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useCloudAction } from '@lody/platform/react';
import type { MachineId } from '@lody/shared';
import type { SlashHubCloudMachinePower } from '@/components/mentions/slash-hub-types';
import { useEnsureCloudMachineAwake } from '@/hooks/use-ensure-cloud-machine-awake';
import { useRealOnlineMachineIds } from '@/hooks/use-machine-online-status';
import { useResolvedWorkspaceScope } from '@/hooks/use-resolved-workspace-scope';
import { useWorkspaceCloudMachines } from '@/hooks/use-workspace-cloud-machines';
import { cloudOperations } from '@/lib/cloud-api-operations';
import {
  canManageCloudMachinePower,
  mapCloudMachineOperationError,
  resolveCloudMachineDisplayState,
} from '@/lib/cloud-machines';
import { toast } from '@/lib/toast';

export function useCloudMachinePowerActions() {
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
    async (machineId: MachineId) => {
      if (!workspaceId) return;
      try {
        await sleepCloudMachineAction({ workspaceId, lodyMachineId: machineId });
        toast.info(t('slashHub.cloudMachine.sleepTriggered', 'Putting cloud machine to sleep…'));
      } catch (error) {
        toast.error(
          mapCloudMachineOperationError(
            error,
            t('cloudMachines.compute.sleepFailed', 'Could not put cloud machine to sleep.'),
            t
          )
        );
      }
    },
    [sleepCloudMachineAction, t, workspaceId]
  );

  return { wake, sleep };
}

export function useSlashHubCloudMachinePower({
  machineId,
  machineName,
  workspaceRole,
  disabled = false,
}: {
  machineId: MachineId | null | undefined;
  machineName?: string | null;
  workspaceRole: string | null | undefined;
  disabled?: boolean;
}): SlashHubCloudMachinePower | undefined {
  const { machinesById, wakingMachineIds } = useWorkspaceCloudMachines();
  const realOnlineMachineIds = useRealOnlineMachineIds();
  const { wake, sleep } = useCloudMachinePowerActions();
  const canSleep = canManageCloudMachinePower(workspaceRole);
  const summary = !disabled && machineId ? (machinesById.get(machineId) ?? null) : null;

  return useMemo(() => {
    if (!machineId || !summary) return undefined;
    const displayState = resolveCloudMachineDisplayState({
      cloudMachine: summary,
      isRealOnline: realOnlineMachineIds.has(machineId),
      isWaking: wakingMachineIds.has(machineId),
    });
    return {
      machineId,
      machineName: machineName?.trim() || summary.displayName,
      displayState,
      lifecycleState: summary.lifecycleState,
      canSleep,
      onWake: () => wake(machineId),
      onSleep: () => sleep(machineId),
    };
  }, [
    canSleep,
    machineId,
    machineName,
    realOnlineMachineIds,
    sleep,
    summary,
    wake,
    wakingMachineIds,
  ]);
}
