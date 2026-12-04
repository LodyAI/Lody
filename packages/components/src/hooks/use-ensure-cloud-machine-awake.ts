import { useCallback, useEffect, useRef } from 'react';
import { useAtomValue, useStore } from 'jotai';
import { useCloudAction, usePlatformCapability } from '@lody/platform/react';
import type { CloudMachinePowerState } from '@lody/cloud-api';
import type { MachineId } from '@lody/shared';
import { cloudOperations } from '@/lib/cloud-api-operations';
import {
  addWakingCloudMachineIdAtom,
  removeWakingCloudMachineIdAtom,
  workspaceCloudMachinesByIdAtom,
} from '@/atoms/cloud-machines';
import { useRealOnlineMachineIds } from '@/hooks/use-machine-online-status';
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
    powerState?: CloudMachinePowerState;
    isRealOnline: boolean;
    force?: boolean;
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
      powerState,
      isRealOnline,
      force = false,
      requestEnsureAwake,
      onMarkWaking,
      onClearWaking,
    }) => {
      const key = `${workspaceId}:${machineId}`;
      const existing = entries.get(key);
      const explicitlySleeping = powerState === 'asleep' || powerState === 'stopping';
      const skipAlreadyOnline = !force && isRealOnline && !explicitlySleeping;

      if (!isReadyCloudMachine || skipAlreadyOnline) {
        if (existing) {
          clearEntryTimer(existing);
          entries.delete(key);
        }
        onClearWaking(machineId);
        return;
      }

      if (existing?.inFlight) {
        if (force) {
          return existing.inFlight;
        }
        return existing.inFlight.catch(() => {});
      }

      const currentTime = now();
      if (!force && existing && currentTime - existing.lastRequestedAtMs < cooldownMs) {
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

      const rawPromise = (async () => {
        try {
          await requestEnsureAwake();
        } catch (error) {
          clearEntryTimer(entry);
          onClearWaking(machineId);
          throw error;
        } finally {
          if (entries.get(key) === entry) {
            entry.inFlight = null;
          }
        }
      })();

      entry.inFlight = rawPromise;
      if (force) {
        return rawPromise;
      }
      return rawPromise.catch((error) => {
        console.warn('Cloud machine auto-wake failed', { workspaceId, machineId, error });
      });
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

export type EnsureCloudMachineAwakeOptions = {
  force?: boolean;
};

/** Debounced, non-blocking wake trigger for ready Tonbo cloud machines. */
export function useEnsureCloudMachineAwake() {
  const store = useStore();
  const cloudAccountAvailable = usePlatformCapability('cloudAccount');
  const ensureAwakeAction = useCloudAction(cloudOperations.cloudMachines.ensureAwake);
  const cloudMachinesById = useAtomValue(workspaceCloudMachinesByIdAtom);
  const realOnlineMachineIds = useRealOnlineMachineIds();

  const cloudAccountAvailableRef = useRef(cloudAccountAvailable);
  cloudAccountAvailableRef.current = cloudAccountAvailable;
  const ensureAwakeActionRef = useRef(ensureAwakeAction);
  ensureAwakeActionRef.current = ensureAwakeAction;
  const cloudMachinesByIdRef = useRef(cloudMachinesById);
  cloudMachinesByIdRef.current = cloudMachinesById;
  const realOnlineMachineIdsRef = useRef(realOnlineMachineIds);
  realOnlineMachineIdsRef.current = realOnlineMachineIds;

  return useCallback(
    async (
      machineId: MachineId | string | null | undefined,
      options?: EnsureCloudMachineAwakeOptions
    ): Promise<void> => {
      if (!cloudAccountAvailableRef.current || !machineId) return;
      const workspaceId = store.get(currentWorkspaceIdAtom);
      if (!workspaceId) return;

      const typedMachineId = machineId as MachineId;
      const cloudMachine = cloudMachinesByIdRef.current.get(typedMachineId);
      const isReadyCloudMachine = Boolean(
        cloudMachine && isReadyCloudMachineLifecycle(cloudMachine.lifecycleState)
      );
      const isRealOnline = realOnlineMachineIdsRef.current.has(typedMachineId);

      await sharedWakeCoordinator.ensureAwake({
        workspaceId,
        machineId: typedMachineId,
        isReadyCloudMachine,
        powerState: cloudMachine?.powerState,
        isRealOnline,
        force: options?.force,
        requestEnsureAwake: () =>
          ensureAwakeActionRef.current({
            workspaceId,
            lodyMachineId: typedMachineId,
          }),
        onMarkWaking: (id) => store.set(addWakingCloudMachineIdAtom, id),
        onClearWaking: (id) => store.set(removeWakingCloudMachineIdAtom, id),
      });
    },
    [store]
  );
}

/** Wakes a cloud machine only on user intent changes or initial catalog load, never on heartbeat expiry. */
export function useAutoWakeCloudMachineOnIntent({
  intentKey,
  machineId,
  enabled = true,
}: {
  intentKey: string | null | undefined;
  machineId: MachineId | string | null | undefined;
  enabled?: boolean;
}): void {
  const ensureCloudMachineAwake = useEnsureCloudMachineAwake();
  const cloudMachinesById = useAtomValue(workspaceCloudMachinesByIdAtom);
  const typedMachineId = machineId ? (machineId as MachineId) : null;
  const cloudMachine = typedMachineId ? cloudMachinesById.get(typedMachineId) : undefined;
  const isReadyCloudMachine = Boolean(
    cloudMachine && isReadyCloudMachineLifecycle(cloudMachine.lifecycleState)
  );
  const lastWokenIntentKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const resolvedKey = enabled && typedMachineId && intentKey ? intentKey : null;
    if (!resolvedKey) {
      lastWokenIntentKeyRef.current = null;
      return;
    }
    if (lastWokenIntentKeyRef.current === resolvedKey) {
      return;
    }
    if (!isReadyCloudMachine) {
      lastWokenIntentKeyRef.current = null;
      return;
    }
    lastWokenIntentKeyRef.current = resolvedKey;
    void ensureCloudMachineAwake(typedMachineId);
  }, [enabled, ensureCloudMachineAwake, intentKey, isReadyCloudMachine, typedMachineId]);
}
