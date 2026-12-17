import { useCallback, useContext, useMemo } from 'react';
import { useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { CloudApi } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import type { ScheduleRecurrence, ScheduleTrigger } from '@lody/shared';
import { workspaceCloudMachinesByIdAtom } from '@/atoms/cloud-machines';
import { workspaceContentModeAtom } from '@/atoms/workspace-content-mode';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { isHostedCloudMachineTarget } from '@/lib/cloud-machines';
import {
  cloudPlatformApi,
  useCloudPlatformClient,
  useHasConvexClient,
} from '../providers/cloud-platform-api';

export const CLOUD_MACHINE_SHORT_SCHEDULE_INTERVAL_MINUTES = 10;
export const CLOUD_MACHINE_SHORT_SCHEDULE_INTERVAL_MS =
  CLOUD_MACHINE_SHORT_SCHEDULE_INTERVAL_MINUTES * 60_000;

export class CloudMachineScheduleAlarmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CloudMachineScheduleAlarmError';
  }
}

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

function isWorkspaceEncryptedInStore(
  store: {
    get: (a: typeof workspaceContentModeAtom) => ReturnType<typeof workspaceContentModeAtom.read>;
  },
  workspaceId: string
): boolean {
  const mode = store.get(workspaceContentModeAtom);
  return Boolean(
    mode &&
    mode.workspaceId === workspaceId &&
    mode.descriptor &&
    'contentMode' in mode.descriptor &&
    mode.descriptor.contentMode === 'e2ee'
  );
}

const noopUseMutation: CloudApi['useMutation'] = () => () =>
  Promise.reject(new Error('Cloud mutation unavailable'));

export function useCloudMachineScheduleAlarms() {
  const platform = useContext(PlatformContext);
  const hasConvexClient = useHasConvexClient();
  const cloudClient = useCloudPlatformClient();
  const hasCloudAccount = Boolean(platform?.capabilities.has('cloudAccount'));
  const hasCustomCloudMutation = Boolean(
    hasCloudAccount &&
    platform?.cloudApi &&
    platform.cloudApi.useMutation !== cloudPlatformApi.useMutation
  );
  const useCustomMutation = hasCustomCloudMutation
    ? platform!.cloudApi!.useMutation
    : noopUseMutation;
  const customUpsertMutation = useCustomMutation(cloudOperations.cloudMachines.upsertScheduleAlarm);
  const customDeleteMutation = useCustomMutation(cloudOperations.cloudMachines.deleteScheduleAlarm);
  const canInvokeCloudMutation =
    hasCloudAccount && Boolean(platform?.cloudApi) && (hasCustomCloudMutation || hasConvexClient);
  const upsertMutation = useMemo(() => {
    if (!canInvokeCloudMutation) return null;
    if (hasCustomCloudMutation) return customUpsertMutation;
    return (args: Parameters<typeof customUpsertMutation>[0]) =>
      cloudClient.mutation(cloudOperations.cloudMachines.upsertScheduleAlarm, args);
  }, [canInvokeCloudMutation, cloudClient, customUpsertMutation, hasCustomCloudMutation]);
  const deleteMutation = useMemo(() => {
    if (!canInvokeCloudMutation) return null;
    if (hasCustomCloudMutation) return customDeleteMutation;
    return (args: Parameters<typeof customDeleteMutation>[0]) =>
      cloudClient.mutation(cloudOperations.cloudMachines.deleteScheduleAlarm, args);
  }, [canInvokeCloudMutation, cloudClient, customDeleteMutation, hasCustomCloudMutation]);
  const store = useStore();
  const { t } = useTranslation();

  const isTargetCloudMachine = useCallback(
    (params: {
      workspaceId: string;
      lodyMachineId: string;
      machineOwnerUserId?: string | null;
      isEncryptedWorkspace?: boolean;
    }): boolean => {
      if (!params.workspaceId || params.isEncryptedWorkspace) {
        return false;
      }
      if (isWorkspaceEncryptedInStore(store as never, params.workspaceId)) {
        return false;
      }
      return isHostedCloudMachineTarget({
        machine: {
          id: params.lodyMachineId,
          ownerUserId: params.machineOwnerUserId,
        },
        workspaceId: params.workspaceId,
        cloudMachinesById: store.get(workspaceCloudMachinesByIdAtom),
      });
    },
    [store]
  );

  const assertOnlineWithCloudAccount = useCallback(() => {
    if ((typeof navigator !== 'undefined' && navigator.onLine === false) || !hasCloudAccount) {
      throw new CloudMachineScheduleAlarmError(
        t(
          'cloudMachines.schedules.offlineRequired',
          'Connect to the internet before saving or updating a Cloud Machine schedule.'
        )
      );
    }
    if (!upsertMutation || !deleteMutation) {
      throw new CloudMachineScheduleAlarmError(
        t(
          'cloudMachines.schedules.syncFailed',
          'Could not sync the Cloud Machine schedule alarm. Check your connection and try again.'
        )
      );
    }
  }, [deleteMutation, hasCloudAccount, t, upsertMutation]);

  const ensureCloudAlarmSyncReady = useCallback(
    (params: {
      workspaceId: string;
      isEncryptedWorkspace?: boolean;
      targets: ReadonlyArray<{ lodyMachineId: string; machineOwnerUserId?: string | null }>;
    }): boolean => {
      const hasCloudTarget = params.targets.some((target) =>
        isTargetCloudMachine({
          workspaceId: params.workspaceId,
          isEncryptedWorkspace: params.isEncryptedWorkspace,
          lodyMachineId: target.lodyMachineId,
          machineOwnerUserId: target.machineOwnerUserId,
        })
      );
      if (!hasCloudTarget) {
        return false;
      }
      assertOnlineWithCloudAccount();
      return true;
    },
    [assertOnlineWithCloudAccount, isTargetCloudMachine]
  );

  const syncUpsertScheduleAlarm = useCallback(
    async (params: {
      workspaceId: string;
      isEncryptedWorkspace?: boolean;
      lodyMachineId: string;
      machineOwnerUserId?: string | null;
      scheduleId: string;
      enabled: boolean;
      trigger: ScheduleTrigger;
      activeFrom: number;
    }): Promise<boolean> => {
      if (!isTargetCloudMachine(params)) {
        return false;
      }
      assertOnlineWithCloudAccount();
      let result: unknown;
      try {
        result = await upsertMutation!({
          workspaceId: params.workspaceId,
          lodyMachineId: params.lodyMachineId,
          scheduleId: params.scheduleId,
          enabled: params.enabled,
          trigger: params.trigger,
          activeFrom: params.activeFrom,
        });
      } catch {
        throw new CloudMachineScheduleAlarmError(
          t(
            'cloudMachines.schedules.syncFailed',
            'Could not sync the Cloud Machine schedule alarm. Check your connection and try again.'
          )
        );
      }
      if (
        !result ||
        typeof result !== 'object' ||
        (result as { synced?: unknown }).synced !== true
      ) {
        throw new CloudMachineScheduleAlarmError(
          t(
            'cloudMachines.schedules.syncFailed',
            'Could not sync the Cloud Machine schedule alarm. Check your connection and try again.'
          )
        );
      }
      return true;
    },
    [assertOnlineWithCloudAccount, isTargetCloudMachine, t, upsertMutation]
  );

  const syncDeleteScheduleAlarm = useCallback(
    async (params: {
      workspaceId: string;
      isEncryptedWorkspace?: boolean;
      lodyMachineId: string;
      machineOwnerUserId?: string | null;
      scheduleId: string;
    }): Promise<boolean> => {
      if (!isTargetCloudMachine(params)) {
        return false;
      }
      assertOnlineWithCloudAccount();
      let result: unknown;
      try {
        result = await deleteMutation!({
          workspaceId: params.workspaceId,
          lodyMachineId: params.lodyMachineId,
          scheduleId: params.scheduleId,
        });
      } catch {
        throw new CloudMachineScheduleAlarmError(
          t(
            'cloudMachines.schedules.syncFailed',
            'Could not sync the Cloud Machine schedule alarm. Check your connection and try again.'
          )
        );
      }
      if (
        !result ||
        typeof result !== 'object' ||
        typeof (result as { deleted?: unknown }).deleted !== 'boolean'
      ) {
        throw new CloudMachineScheduleAlarmError(
          t(
            'cloudMachines.schedules.syncFailed',
            'Could not sync the Cloud Machine schedule alarm. Check your connection and try again.'
          )
        );
      }
      return true;
    },
    [assertOnlineWithCloudAccount, deleteMutation, isTargetCloudMachine, t]
  );

  return {
    syncUpsertScheduleAlarm,
    syncDeleteScheduleAlarm,
    ensureCloudAlarmSyncReady,
  };
}
