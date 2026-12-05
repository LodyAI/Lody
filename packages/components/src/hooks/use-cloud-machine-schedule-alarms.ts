import { useCallback } from 'react';
import { useStore } from 'jotai';
import { useCloudMutation, usePlatformCapability } from '@lody/platform/react';
import type { MachineId, ScheduleRecurrence, ScheduleTrigger } from '@lody/shared';
import { workspaceCloudMachinesByIdAtom } from '@/atoms/cloud-machines';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';
import { cloudOperations } from '@/lib/cloud-api-operations';

export const CLOUD_MACHINE_SHORT_SCHEDULE_INTERVAL_MINUTES = 10;
export const CLOUD_MACHINE_SHORT_SCHEDULE_INTERVAL_MS =
  CLOUD_MACHINE_SHORT_SCHEDULE_INTERVAL_MINUTES * 60_000;

/**
 * Cloud machines sleep automatically after 5 minutes of idle time, so recurring
 * intervals shorter than 10 minutes effectively keep the machine running continuously.
 */
export function isShortIntervalForCloudRecurrence(
  recurrence: ScheduleRecurrence | null | undefined
): boolean {
  return Boolean(
    recurrence &&
    recurrence.kind === 'minutes' &&
    recurrence.every < CLOUD_MACHINE_SHORT_SCHEDULE_INTERVAL_MINUTES
  );
}

export function isShortIntervalForCloudTrigger(
  trigger: ScheduleTrigger | null | undefined
): boolean {
  return Boolean(
    trigger &&
    trigger.kind === 'interval' &&
    trigger.everyMs < CLOUD_MACHINE_SHORT_SCHEDULE_INTERVAL_MS
  );
}

export function useCloudMachineScheduleAlarms() {
  const hasCloudAccount = usePlatformCapability('cloudAccount');
  const upsertMutation = useCloudMutation(cloudOperations.cloudMachines.upsertScheduleAlarm);
  const deleteMutation = useCloudMutation(cloudOperations.cloudMachines.deleteScheduleAlarm);
  const store = useStore();

  const syncUpsertScheduleAlarm = useCallback(
    async (params: {
      lodyMachineId: string;
      scheduleId: string;
      enabled: boolean;
      trigger: ScheduleTrigger;
      activeFrom: number;
    }): Promise<void> => {
      if (!hasCloudAccount) return;
      const workspaceId = store.get(currentWorkspaceIdAtom);
      if (!workspaceId) return;
      if (!store.get(workspaceCloudMachinesByIdAtom).has(params.lodyMachineId as MachineId)) return;
      try {
        await upsertMutation({
          workspaceId,
          lodyMachineId: params.lodyMachineId,
          scheduleId: params.scheduleId,
          enabled: params.enabled,
          trigger: params.trigger,
          activeFrom: params.activeFrom,
        });
      } catch (error) {
        console.warn('[cloud-machine-schedule-alarms] Failed to sync alarm:', error);
      }
    },
    [hasCloudAccount, store, upsertMutation]
  );

  const syncDeleteScheduleAlarm = useCallback(
    async (params: { lodyMachineId: string; scheduleId: string }): Promise<void> => {
      if (!hasCloudAccount) return;
      const workspaceId = store.get(currentWorkspaceIdAtom);
      if (!workspaceId) return;
      if (!store.get(workspaceCloudMachinesByIdAtom).has(params.lodyMachineId as MachineId)) return;
      try {
        await deleteMutation({
          workspaceId,
          lodyMachineId: params.lodyMachineId,
          scheduleId: params.scheduleId,
        });
      } catch (error) {
        console.warn('[cloud-machine-schedule-alarms] Failed to delete alarm:', error);
      }
    },
    [deleteMutation, hasCloudAccount, store]
  );

  return {
    syncUpsertScheduleAlarm,
    syncDeleteScheduleAlarm,
  };
}
