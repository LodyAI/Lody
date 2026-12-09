import {
  MACHINE_PROTOCOL_CAPABILITIES,
  LOCAL_PROJECT_CREATE_DIRECTORY_PROTOCOL_VERSION,
  machineSupportsProtocolCapability,
  type MachineId,
  type MachineViewMeta,
} from '@lody/shared';
import { isSharedWorkspaceCloudMachine } from '@/lib/cloud-machines';
import type { MachineVisibilityAccess } from '@/lib/visible-machine-index';
import type { RemoteDirectoryPickerMachine } from './use-remote-directory-picker';

export function buildAddLocalProjectMachineOptions({
  visibleMachines,
  accessByMachineId,
  onlineMachineIds,
  localMachineId,
  currentUserId,
  workspaceId,
  ownerNameByUserId,
}: {
  visibleMachines: ReadonlyMap<MachineId, MachineViewMeta>;
  accessByMachineId: ReadonlyMap<MachineId, MachineVisibilityAccess>;
  onlineMachineIds: ReadonlySet<MachineId>;
  localMachineId: MachineId | null;
  currentUserId: string | null;
  workspaceId?: string | null;
  ownerNameByUserId: ReadonlyMap<string, string>;
}): RemoteDirectoryPickerMachine[] {
  if (!currentUserId) {
    return [];
  }

  const options: RemoteDirectoryPickerMachine[] = [];

  for (const [machineId, meta] of visibleMachines) {
    const access = accessByMachineId.get(machineId);
    const ownerUserId = access?.ownerUserId ?? meta.ownerUserId ?? null;
    const isSharedWorkspaceMachine = isSharedWorkspaceCloudMachine({
      ownerUserId,
      workspaceId,
      sharedWithTeam: access?.sharedWithTeam,
    });
    options.push({
      id: machineId,
      name: meta.name || machineId,
      online: machineId === localMachineId || onlineMachineIds.has(machineId),
      canAddProjects: ownerUserId === currentUserId || isSharedWorkspaceMachine,
      ...(isSharedWorkspaceMachine ? { isSharedWorkspaceMachine: true } : {}),
      supportsProjectFolderSelection: machineSupportsProtocolCapability(
        meta,
        MACHINE_PROTOCOL_CAPABILITIES.projectFolderSelection,
        1
      ),
      supportsCreateDirectory: machineSupportsProtocolCapability(
        meta,
        MACHINE_PROTOCOL_CAPABILITIES.localProjectCreateDirectory,
        LOCAL_PROJECT_CREATE_DIRECTORY_PROTOCOL_VERSION
      ),
      ownerName: ownerUserId ? (ownerNameByUserId.get(ownerUserId) ?? null) : null,
    });
  }

  options.sort((left, right) => {
    if (left.canAddProjects !== right.canAddProjects) {
      return left.canAddProjects ? -1 : 1;
    }
    if (left.online !== right.online) {
      return left.online ? -1 : 1;
    }
    return left.name.localeCompare(right.name);
  });

  return options;
}
