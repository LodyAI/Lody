import {
  getMachineRoomId,
  getServerNow,
  machineSupportsSchedulesProtocol,
  type MachineId,
  type ScheduleTrigger,
} from '@lody/shared';
import { scheduleCommandInputs as inputs } from '@lody/shared/commands/host-commands';
import {
  isWorkspaceServicePrincipalForWorkspace,
  machineSupportsManagedCloudSchedules,
} from '../lib/cloud-machines';
import type { WorkspaceRuntime } from '../atoms/runtime';

export async function executeScheduleCommand(
  runtime: WorkspaceRuntime,
  id: keyof typeof inputs,
  input: unknown,
  machineId: string,
  projectId: string | undefined,
  actor: string,
  check: () => void,
  hooks?: {
    isCloudMachine?: boolean;
    beforeEnabledChanged?: (info: {
      lodyMachineId: string;
      machineOwnerUserId?: string | null;
      scheduleId: string;
      enabled: boolean;
      trigger: ScheduleTrigger;
      activeFrom: number;
    }) => Promise<boolean>;
    rollbackEnabledChanged?: (info: {
      lodyMachineId: string;
      machineOwnerUserId?: string | null;
      scheduleId: string;
      enabled: boolean;
      trigger: ScheduleTrigger;
      activeFrom: number;
    }) => Promise<unknown>;
    onRunNow?: (lodyMachineId: string) => void;
  }
) {
  await runtime.waitForContentAdmission?.();
  check();
  const args = inputs[id].parse(input);
  const enabled =
    id === 'scheduleSetEnabled' ? inputs.scheduleSetEnabled.parse(input).enabled : undefined;
  const { ScheduleRepository } = await import('@lody/shared/schedule-repository');
  const repository = new ScheduleRepository(runtime.repo, runtime.workspaceId, {
    protectedContent: runtime.contentMode === 'e2ee',
    signDeclaration: runtime.signScheduleDeclaration,
  });
  return runtime.withScheduleStore(args.scheduleId, async () => {
    const doc = await repository.read(args.scheduleId),
      def = doc?.definition;
    if (
      !def ||
      def.ownerId !== actor ||
      def.machineId !== machineId ||
      (projectId !== undefined &&
        projectId !==
          (def.project?.kind === 'local'
            ? def.project.localProjectId
            : def.project?.kind === 'github'
              ? def.project.repoFullName
              : def.project?.kind === 'gitlab'
                ? def.project.remoteRepo.repoPath
                : undefined))
    )
      throw Object.assign(Error('Schedule outside member installation'), { code: 'forbidden' });
    if (doc?.message || (id === 'scheduleRunNow' && def.trigger.kind === 'manual'))
      throw Error('Operation unavailable for schedule');
    const machineDoc = await runtime.repo.getDocMeta(getMachineRoomId(machineId as MachineId));
    const machineMeta = machineDoc?.meta as
      | (Parameters<typeof machineSupportsSchedulesProtocol>[0] & { ownerUserId?: string })
      | undefined;
    const isCloud =
      Boolean(hooks?.isCloudMachine) ||
      isWorkspaceServicePrincipalForWorkspace(machineMeta?.ownerUserId, runtime.workspaceId);
    if (id === 'scheduleRunNow' || enabled === true) {
      if (
        !machineSupportsSchedulesProtocol(machineMeta) ||
        (isCloud && !machineSupportsManagedCloudSchedules(machineMeta))
      )
        throw Error('Machine schedule protocol unavailable');
    }
    check();
    const now = getServerNow();
    const base = { scheduleId: args.scheduleId, actorId: actor, now };
    if (enabled !== undefined) {
      const nextActiveFrom = enabled ? now : def.activeFrom;
      const didSyncAlarm = hooks?.beforeEnabledChanged
        ? await hooks.beforeEnabledChanged({
            lodyMachineId: def.machineId,
            machineOwnerUserId: machineMeta?.ownerUserId,
            scheduleId: args.scheduleId,
            enabled,
            trigger: def.trigger,
            activeFrom: nextActiveFrom,
          })
        : false;
      try {
        await repository.setEnabled({
          ...base,
          enabled,
          activationId: crypto.randomUUID(),
          requestId: crypto.randomUUID(),
        });
      } catch (err) {
        if (didSyncAlarm && hooks?.rollbackEnabledChanged) {
          void hooks
            .rollbackEnabledChanged({
              lodyMachineId: def.machineId,
              machineOwnerUserId: machineMeta?.ownerUserId,
              scheduleId: args.scheduleId,
              enabled: def.enabled,
              trigger: def.trigger,
              activeFrom: def.activeFrom,
            })
            .catch(() => {});
        }
        throw err;
      }
      return undefined;
    }
    hooks?.onRunNow?.(def.machineId);
    await repository.requestRun({ ...base, manualRunId: crypto.randomUUID() });
    return {};
  });
}
