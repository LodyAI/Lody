import { useCallback } from 'react';
import { useStore } from 'jotai';
import { useCloudAction, usePlatformCapability } from '@lody/platform/react';
import type { MachineId } from '@lody/shared';
import { cloudOperations } from '@/lib/cloud-api-operations';
import {
  addWakingCloudMachineIdAtom,
  removeWakingCloudMachineIdAtom,
  workspaceCloudMachinesByIdAtom,
} from '@/atoms/cloud-machines';
import { realOnlineMachineIdsAtom } from '@/atoms/presence';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';
import { isReadyCloudMachineLifecycle } from '@/lib/cloud-machines';

export const CLOUD_MACHINE_WAKE_COOLDOWN_MS = 5_000;
export const CLOUD_MACHINE_WAKE_TIMEOUT_MS = 90_000;

type WakeEntry = {
  lastRequestedAtMs: number;
  inFlight: Promise<void> | null;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
};

export type CloudMachineWakeCoordinator = {
  ensureAwake: (args: {
    workspaceId: string;
    machineId: MachineId;
    isReadyCloudMachine: boolean;
    isRealOnline: boolean;
    requestEnsureAwake: () => Promise<unknown>;
    onMarkWaking: (machineId: MachineId) => void;
    onClearWaking: (machineId: MachineId) => void;
  }) => Promise<void>;
  reset: () => void;
};

export function createCloudMachineWakeCoordinator(options?: {
  cooldownMs?: number;
  timeoutMs?: number;
  now?: () => number;
}): CloudMachineWakeCoordinator {
  const cooldownMs = options?.cooldownMs ?? CLOUD_MACHINE_WAKE_COOLDOWN_MS;
  const timeoutMs = options?.timeoutMs ?? CLOUD_MACHINE_WAKE_TIMEOUT_MS;
  const now = options?.now ?? (() => Date.now());
  const entries = new Map<string, WakeEntry>();

  const clearEntryTimer = (entry: WakeEntry) => {
    if (entry.timeoutTimer !== null) {
      clearTimeout(entry.timeoutTimer);
      entry.timeoutTimer = null;
    }
  };

  return {
    ensureAwake: async ({
      workspaceId,
      machineId,
      isReadyCloudMachine,
      isRealOnline,
      requestEnsureAwake,
      onMarkWaking,
      onClearWaking,
    }) => {
      const key = `${workspaceId}:${machineId}`;
      const existing = entries.get(key);

      if (!isReadyCloudMachine || isRealOnline) {
        if (existing) {
          clearEntryTimer(existing);
          entries.delete(key);
        }
        onClearWaking(machineId);
        return;
      }

      if (existing?.inFlight) {
        return existing.inFlight;
      }

      const currentTime = now();
      if (existing && currentTime - existing.lastRequestedAtMs < cooldownMs) {
        return;
      }

      const entry: WakeEntry = existing ?? {
        lastRequestedAtMs: currentTime,
        inFlight: null,
        timeoutTimer: null,
      };
      entry.lastRequestedAtMs = currentTime;
      clearEntryTimer(entry);
      entries.set(key, entry);

      onMarkWaking(machineId);
      entry.timeoutTimer = setTimeout(() => {
        entry.timeoutTimer = null;
        onClearWaking(machineId);
      }, timeoutMs);

      const promise = (async () => {
        try {
          await requestEnsureAwake();
        } catch (error) {
          clearEntryTimer(entry);
          onClearWaking(machineId);
          console.warn('Cloud machine auto-wake failed', { workspaceId, machineId, error });
        } finally {
          if (entries.get(key) === entry) {
            entry.inFlight = null;
          }
        }
      })();

      entry.inFlight = promise;
      return promise;
    },
    reset: () => {
      for (const entry of entries.values()) {
        clearEntryTimer(entry);
      }
      entries.clear();
    },
  };
}

const sharedWakeCoordinator = createCloudMachineWakeCoordinator();

/**
 * Debounced, non-blocking helper to wake a ready Tonbo cloud machine when a
 * member selects it, opens an existing session on it, or sends a message to it.
 */
export function useEnsureCloudMachineAwake() {
  const store = useStore();
  const cloudAccountAvailable = usePlatformCapability('cloudAccount');
  const ensureAwakeAction = useCloudAction(cloudOperations.cloudMachines.ensureAwake);

  return useCallback(
    async (machineId: MachineId | string | null | undefined): Promise<void> => {
      if (!cloudAccountAvailable || !machineId) return;
      const workspaceId = store.get(currentWorkspaceIdAtom);
      if (!workspaceId) return;

      const typedMachineId = machineId as MachineId;
      const cloudMachine = store.get(workspaceCloudMachinesByIdAtom).get(typedMachineId);
      const isReadyCloudMachine = Boolean(
        cloudMachine && isReadyCloudMachineLifecycle(cloudMachine.lifecycleState)
      );
      const isRealOnline = store.get(realOnlineMachineIdsAtom).has(typedMachineId);

      await sharedWakeCoordinator.ensureAwake({
        workspaceId,
        machineId: typedMachineId,
        isReadyCloudMachine,
        isRealOnline,
        requestEnsureAwake: () =>
          ensureAwakeAction({
            workspaceId,
            lodyMachineId: typedMachineId,
          }),
        onMarkWaking: (id) => store.set(addWakingCloudMachineIdAtom, id),
        onClearWaking: (id) => store.set(removeWakingCloudMachineIdAtom, id),
      });
    },
    [cloudAccountAvailable, ensureAwakeAction, store]
  );
}
