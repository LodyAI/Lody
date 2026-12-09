import { useAtomValue } from 'jotai';
import type { MachineId } from '@lody/shared';
import {
  machineOnlineStatusAtomFamily,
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

/** Machine ids with a fresh ephemeral Loro presence heartbeat (daemon actually reachable). */
export function useRealOnlineMachineIds(): ReadonlySet<MachineId> {
  return useAtomValue(realOnlineMachineIdsAtom);
}
