import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import type { LodyMachinePresenceResources, MachineId } from '@lody/shared';
import { localMachineIdAtom } from '@/atoms/local-probe';
import {
  machineOnlineStatusAtomFamily,
  machinePresenceResourcesAtomFamily,
  onlineMachineIdsAtom,
  realOnlineMachineIdsAtom,
  type MachineOnlineStatus,
} from '@/atoms/presence';

/**
 * Machine liveness from the ephemeral presence channel — the single source of
 * truth for online/offline UI. 'unknown' means this client's presence
 * subscription is not synced, so UI must not claim the machine is offline.
 */
export function useMachineOnlineStatus(
  machineId: MachineId | null | undefined
): MachineOnlineStatus {
  return useAtomValue(machineOnlineStatusAtomFamily(machineId ?? undefined));
}

/** Effective online machine ids for UI display (includes ready cloud machines). */
export function useOnlineMachineIds(): ReadonlySet<MachineId> {
  return useAtomValue(onlineMachineIdsAtom);
}

/** Online machine ids including the locally probed desktop daemon. */
export function useEffectiveOnlineMachineIds(): ReadonlySet<MachineId> {
  const localMachineId = useAtomValue(localMachineIdAtom);
  const onlineMachineIds = useOnlineMachineIds();
  return useMemo(() => {
    if (!localMachineId || onlineMachineIds.has(localMachineId)) return onlineMachineIds;
    const next = new Set(onlineMachineIds);
    next.add(localMachineId);
    return next;
  }, [localMachineId, onlineMachineIds]);
}

/** Machine ids with a fresh ephemeral Loro presence heartbeat (daemon actually reachable). */
export function useRealOnlineMachineIds(): ReadonlySet<MachineId> {
  return useAtomValue(realOnlineMachineIdsAtom);
}

/** Live presence resource telemetry for a single machine, when recently reported. */
export function useMachinePresenceResources(
  machineId: MachineId | null | undefined
): LodyMachinePresenceResources | undefined {
  return useAtomValue(machinePresenceResourcesAtomFamily(machineId ?? undefined));
}
