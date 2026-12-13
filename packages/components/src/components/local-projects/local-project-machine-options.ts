import type { TFunction } from 'i18next';
import {
  MACHINE_PROTOCOL_CAPABILITIES,
  LOCAL_PROJECT_CREATE_DIRECTORY_PROTOCOL_VERSION,
  machineSupportsProtocolCapability,
  type MachineId,
  type MachineViewMeta,
} from '@lody/shared';
import { resolveMachineAccess, type WorkspaceSecurityContext } from '@/lib/machine-access';
import type { MachineVisibilityAccess } from '@/lib/visible-machine-index';
import {
  canAddProjectsToPickerMachine,
  type RemoteDirectoryPickerMachine,
  type RemoteDirectoryPickerMachineOwnership,
} from './use-remote-directory-picker';

export function buildAddLocalProjectMachineOptions({
  visibleMachines,
  accessByMachineId,
  onlineMachineIds,
  localMachineId,
  localAgentOffMachineId = null,
  currentUserId,
  security,
  ownerNameByUserId,
}: {
  visibleMachines: ReadonlyMap<MachineId, MachineViewMeta>;
  accessByMachineId: ReadonlyMap<MachineId, MachineVisibilityAccess>;
  onlineMachineIds: ReadonlySet<MachineId>;
  localMachineId: MachineId | null;
  /** This computer's machine while the desktop's Run local agent is off. */
  localAgentOffMachineId?: MachineId | null;
  currentUserId: string | null;
  security: WorkspaceSecurityContext;
  ownerNameByUserId: ReadonlyMap<string, string>;
}): RemoteDirectoryPickerMachine[] {
  if (!currentUserId) {
    return [];
  }

  const options: RemoteDirectoryPickerMachine[] = [];

  for (const [machineId, meta] of visibleMachines) {
    const resolved = resolveMachineAccess({
      machineId,
      machineOwnerUserId: meta.ownerUserId,
      currentUserId,
      localMachineId,
      security,
      shareEvidence: {
        kind: 'visibility_row',
        access: accessByMachineId.get(machineId),
      },
    });
    const ownership: RemoteDirectoryPickerMachineOwnership =
      resolved.kind === 'own_personal'
        ? { kind: 'own' }
        : resolved.kind === 'workspace_cloud_shared'
          ? { kind: 'workspace_cloud' }
          : {
              kind: 'teammate',
              ownerName: resolved.ownerUserId
                ? (ownerNameByUserId.get(resolved.ownerUserId) ?? null)
                : null,
            };
    const online = machineId === localMachineId || onlineMachineIds.has(machineId);
    options.push({
      id: machineId,
      name: meta.name || machineId,
      online,
      ownership,
      ...(machineId === localAgentOffMachineId && ownership.kind === 'own' && !online
        ? { localAgentOff: true }
        : {}),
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
    });
  }

  options.sort((left, right) => {
    const leftAddable = canAddProjectsToPickerMachine(left);
    const rightAddable = canAddProjectsToPickerMachine(right);
    if (leftAddable !== rightAddable) {
      return leftAddable ? -1 : 1;
    }
    if (left.online !== right.online) {
      return left.online ? -1 : 1;
    }
    return left.name.localeCompare(right.name);
  });

  return options;
}

export function formatLocalProjectMachineSubtitle(
  machine: Pick<RemoteDirectoryPickerMachine, 'ownership'>,
  t: TFunction
): string {
  switch (machine.ownership.kind) {
    case 'workspace_cloud':
      return t('localProjects.add.workspaceCloudMachine', 'Workspace cloud machine');
    case 'own':
      return t('localProjects.add.yourMachine', 'Your machine');
    case 'teammate':
      return machine.ownership.ownerName
        ? t('localProjects.add.ownedBy', 'Owned by {{owner}}', {
            owner: machine.ownership.ownerName,
          })
        : t('localProjects.add.ownedByWorkspaceMember', 'Owned by another workspace member');
  }
}
