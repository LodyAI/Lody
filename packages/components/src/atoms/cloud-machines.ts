import { atom } from 'jotai';
import type { CloudMachineSummary } from '@lody/cloud-api';
import type { MachineId } from '@lody/shared';
import { isReadyCloudMachineLifecycle } from '@/lib/cloud-machines';

export type WorkspaceCloudMachinesState = {
  workspaceId: string | null;
  machines: readonly CloudMachineSummary[];
};

const EMPTY_CLOUD_MACHINES: readonly CloudMachineSummary[] = [];

const setsEqual = (a: ReadonlySet<MachineId>, b: ReadonlySet<MachineId>): boolean => {
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
};

export const workspaceCloudMachinesStateAtom = atom<WorkspaceCloudMachinesState>({
  workspaceId: null,
  machines: EMPTY_CLOUD_MACHINES,
});

export const workspaceCloudMachinesAtom = atom<readonly CloudMachineSummary[]>(
  (get) => get(workspaceCloudMachinesStateAtom).machines
);

export const workspaceCloudMachinesByIdAtom = atom<ReadonlyMap<MachineId, CloudMachineSummary>>(
  (get) => {
    const map = new Map<MachineId, CloudMachineSummary>();
    for (const machine of get(workspaceCloudMachinesAtom)) {
      map.set(machine.lodyMachineId as MachineId, machine);
    }
    return map;
  }
);

export const cloudMachineIdsByWorkspaceAtom = atom<ReadonlyMap<string, ReadonlySet<MachineId>>>(
  new Map()
);

export const setWorkspaceCloudMachinesAtom = atom(
  null,
  (get, set, next: WorkspaceCloudMachinesState) => {
    set(workspaceCloudMachinesStateAtom, next);
    if (next.workspaceId) {
      const nextMap = new Map(get(cloudMachineIdsByWorkspaceAtom));
      nextMap.set(
        next.workspaceId,
        new Set(next.machines.map((machine) => machine.lodyMachineId as MachineId))
      );
      set(cloudMachineIdsByWorkspaceAtom, nextMap);
    }
  }
);

let _prevAlwaysOnlineCloudMachineIds: ReadonlySet<MachineId> = new Set();
export const alwaysOnlineCloudMachineIdsAtom = atom<ReadonlySet<MachineId>>((get) => {
  const next = new Set<MachineId>();
  for (const machine of get(workspaceCloudMachinesAtom)) {
    if (isReadyCloudMachineLifecycle(machine.lifecycleState)) {
      next.add(machine.lodyMachineId as MachineId);
    }
  }
  if (setsEqual(next, _prevAlwaysOnlineCloudMachineIds)) {
    return _prevAlwaysOnlineCloudMachineIds;
  }
  _prevAlwaysOnlineCloudMachineIds = next;
  return next;
});

/**
 * Raw client-tracked waking machine ids (set on ensureAwake / cleared on timeout or error).
 * Consumers read `wakingCloudMachineIdsAtom` (from `atoms/presence.ts`) which automatically
 * filters out machines whose real Loro presence heartbeat is already online.
 */
export const rawWakingCloudMachineIdsAtom = atom<ReadonlySet<MachineId>>(new Set<MachineId>());

export const addWakingCloudMachineIdAtom = atom(null, (get, set, machineId: MachineId) => {
  const current = get(rawWakingCloudMachineIdsAtom);
  if (current.has(machineId)) return;
  const next = new Set(current);
  next.add(machineId);
  set(rawWakingCloudMachineIdsAtom, next);
});

export const removeWakingCloudMachineIdAtom = atom(null, (get, set, machineId: MachineId) => {
  const current = get(rawWakingCloudMachineIdsAtom);
  if (!current.has(machineId)) return;
  const next = new Set(current);
  next.delete(machineId);
  set(rawWakingCloudMachineIdsAtom, next);
});
