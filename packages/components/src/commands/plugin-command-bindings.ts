import { writeProjectAnnotation } from './project-annotation';
import { type MachineId, type LocalProjectId } from '@lody/shared';
import { getMachineMetaMapAtom } from '../atoms/machines';
import { bindClientSessionCreate } from '../plugins/client-session-create';
import type { CreateSessionRequest } from '@lody/plugin-sdk';
import { useAtomValue, useStore } from 'jotai';
import { userAtom } from '../atoms';
import { workspaceCloudMachinesByIdAtom } from '../atoms/cloud-machines';
import { activeWorkspaceRuntimeAtom } from '../atoms/runtime';
import { useSessionManagementGuard } from '../hooks/use-session-management-guard';
import { executeScheduleCommand } from './schedule-commands';
import { useState } from 'react';
import type { ClientHostBindings, LodyClient } from '@lody/plugin-sdk/client';
import type { SessionId } from '@lody/shared';
import { useSessionActions } from '../hooks/use-session-actions';
import { useEnsureCloudMachineAwake } from '../hooks/use-ensure-cloud-machine-awake';
import { canManagePlaintextPluginMachine } from '../hooks/use-machine-access';
import { useCloudMachineScheduleAlarms } from '../hooks/use-cloud-machine-schedule-alarms';

export function usePluginCommandBindings(
  workspaceId: string,
  originMachineId: string,
  signal: AbortSignal,
  permissions: readonly string[],
  resolveMachine: (
    machineId: string
  ) => import('../plugins/client-host-provider').ClientCatalogInstallation,
  pluginId?: string,
  caller?: {
    sourceKey: import('../plugins/client-host-provider').ClientCatalogInstallation['sourceKey'];
    isActive: () => boolean;
  }
): Pick<LodyClient, 'execute'> & Pick<ClientHostBindings, 'useLodyCommand'> {
  const { executePluginSessionCommand } = useSessionActions();
  const ensureCloudMachineAwake = useEnsureCloudMachineAwake();
  const { syncUpsertScheduleAlarm } = useCloudMachineScheduleAlarms();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom),
    store = useStore(),
    guard = useSessionManagementGuard(runtime);
  const execute: LodyClient['execute'] = async (target, command, ...args) => {
    signal.throwIfAborted();
    if (target.workspaceId !== workspaceId)
      throw Object.assign(Error('Workspace mismatch'), { code: 'forbidden' });
    const machineId = 'machineId' in target ? target.machineId : originMachineId;
    const needsMachineInstallation =
      command.id === 'sessionCreate' || caller?.sourceKey !== 'workspace';
    const destination = needsMachineInstallation ? resolveMachine(machineId) : undefined;
    const stillCurrent = () => {
      signal.throwIfAborted();
      if (caller && !caller.isActive()) throw Error('Target plugin changed');
      if (destination && resolveMachine(machineId).digest !== destination.digest)
        throw Error('Target plugin changed');
    };
    stillCurrent();
    const permission =
      command.id === 'sessionRespondInteraction'
        ? 'sessions.approve'
        : [
              'sessionCreate',
              'sessionSend',
              'sessionStop',
              'sessionArchive',
              'sessionRestore',
              'sessionFork',
            ].includes(command.id)
          ? 'sessions.write'
          : undefined;
    if (
      permission &&
      (!permissions.includes(permission) ||
        (destination && !destination.dev.manifest.permissions?.includes(permission)))
    )
      throw Object.assign(Error('Undeclared plugin permission'), { code: 'forbidden' });
    if (command.id === 'projectSetAnnotation') {
      const machine = machineId as MachineId;
      const actor = store.get(userAtom)?.id;
      const check = () => {
        stillCurrent();
        const ownerUserId = store.get(getMachineMetaMapAtom).get(machine)?.ownerUserId;
        const canManageProject =
          runtime?.contentMode === 'e2ee'
            ? ownerUserId === actor
            : canManagePlaintextPluginMachine({
                store,
                runtime,
                machineId: machine,
                currentUserId: actor,
              });
        if (
          !runtime ||
          !actor ||
          !pluginId ||
          command.kind !== 'lody-command' ||
          command.scope !== 'project' ||
          target.workspaceId !== workspaceId ||
          runtime.workspaceId !== workspaceId ||
          !('machineId' in target) ||
          target.machineId !== machine ||
          store.get(activeWorkspaceRuntimeAtom) !== runtime ||
          store.get(userAtom)?.id !== actor ||
          !canManageProject
        )
          throw Error('Project annotation forbidden');
      };
      check();
      if (
        !runtime ||
        !pluginId ||
        !('projectId' in target) ||
        !target.projectId ||
        'sessionId' in target
      )
        throw Error('Invalid project target');
      await guard([]);
      check();
      await writeProjectAnnotation(
        runtime,
        machine,
        target.projectId as LocalProjectId,
        pluginId,
        args[0],
        check
      );
      return undefined as never;
    }
    if (command.id === 'sessionCreate') {
      const userId = store.get(userAtom)?.id;
      const check = () => {
        stillCurrent();
        if (
          !userId ||
          !runtime ||
          store.get(activeWorkspaceRuntimeAtom) !== runtime ||
          store.get(userAtom)?.id !== userId
        )
          throw Error('Plugin session create forbidden');
      };
      check();
      if (command.kind !== 'lody-command' || !('machineId' in target) || 'sessionId' in target)
        throw Error('Invalid create target');
      await guard([]);
      check();
      return (await bindClientSessionCreate(
        runtime,
        userId,
        workspaceId,
        machineId,
        signal,
        destination?.reserveSession,
        check
      )(target, args[0] as CreateSessionRequest)) as never;
    }
    if (command.id === 'scheduleSetEnabled' || command.id === 'scheduleRunNow') {
      const actor = store.get(userAtom)?.id;
      const check = () => {
        stillCurrent();
        if (
          !runtime ||
          !actor ||
          store.get(userAtom)?.id !== actor ||
          store.get(activeWorkspaceRuntimeAtom) !== runtime ||
          runtime.workspaceId !== workspaceId ||
          target.workspaceId !== workspaceId ||
          ('machineId' in target && target.machineId !== machineId) ||
          'sessionId' in target ||
          command.kind !== 'lody-command'
        )
          throw Object.assign(Error('Invalid schedule command target'), { code: 'forbidden' });
      };
      check();
      await guard([]);
      check();
      const savedWorkspaceId = runtime!.workspaceId;
      const isEncrypted = runtime!.contentMode === 'e2ee';
      const isCloudMachine = store.get(workspaceCloudMachinesByIdAtom).has(machineId as MachineId);
      return (await executeScheduleCommand(
        runtime!,
        command.id,
        args[0],
        machineId,
        'projectId' in target ? target.projectId : undefined,
        actor!,
        check,
        {
          isCloudMachine,
          beforeEnabledChanged: async (info) => {
            if (isEncrypted) return false;
            return await syncUpsertScheduleAlarm({
              workspaceId: savedWorkspaceId,
              isEncryptedWorkspace: false,
              ...info,
            });
          },
          rollbackEnabledChanged: async (info) => {
            if (isEncrypted) return false;
            return await syncUpsertScheduleAlarm({
              workspaceId: savedWorkspaceId,
              isEncryptedWorkspace: false,
              ...info,
            });
          },
          onRunNow: (targetMachineId) => {
            void ensureCloudMachineAwake(targetMachineId, { reason: 'send' });
          },
        }
      )) as never;
    }
    if (
      !('sessionId' in target) ||
      target.workspaceId !== workspaceId ||
      target.machineId !== machineId ||
      command.scope !== 'session' ||
      command.kind !== 'lody-command'
    )
      throw Object.assign(Error('Invalid session command target'), { code: 'forbidden' });
    const result = await executePluginSessionCommand(
      workspaceId,
      machineId,
      target.sessionId as SessionId,
      command.id,
      args[0],
      signal,
      pluginId
    );
    return result as never;
  };
  return {
    execute,
    useLodyCommand(target, command) {
      const [active, setActive] = useState(0);
      return {
        pending: active > 0,
        mutate: async (input) => {
          setActive((n) => n + 1);
          try {
            return await execute(target, command, input);
          } finally {
            setActive((n) => n - 1);
          }
        },
      };
    },
  };
}
