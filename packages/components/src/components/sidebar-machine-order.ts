import type { MachineId, MachineViewMeta } from '@lody/shared';
import {
  resolveMachineAccess,
  type MachineAccessVisibilityRow,
  type WorkspaceSecurityContext,
} from '@/lib/machine-access';

type SidebarMachine = Pick<MachineViewMeta, 'id' | 'name' | 'ownerUserId'>;

export function compareSidebarMachineOrder(
  left: SidebarMachine,
  right: SidebarMachine,
  lastKnownLocalMachineId: MachineId | null,
  currentUserId: string | null,
  options?: {
    readonly security?: WorkspaceSecurityContext;
    readonly accessByMachineId?: ReadonlyMap<MachineId, MachineAccessVisibilityRow>;
  }
): number {
  const byLocal =
    Number(right.id === lastKnownLocalMachineId) - Number(left.id === lastKnownLocalMachineId);
  const security = options?.security ?? { mode: 'unverified' };
  const isTeammate = (machine: SidebarMachine) =>
    resolveMachineAccess({
      machineId: machine.id,
      machineOwnerUserId: machine.ownerUserId,
      currentUserId,
      localMachineId: lastKnownLocalMachineId,
      security,
      shareEvidence: {
        kind: 'visibility_row',
        access: options?.accessByMachineId?.get(machine.id),
      },
    }).isTeammateForGrouping;
  const byOwner = Number(isTeammate(left)) - Number(isTeammate(right));
  return (
    byLocal || byOwner || left.name.localeCompare(right.name) || left.id.localeCompare(right.id)
  );
}
