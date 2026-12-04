import { useCallback, useEffect, useRef } from 'react';
import { useAtomValue, useStore } from 'jotai';
import { useCloudAction, usePlatformCapability } from '@lody/platform/react';
import type {
  CloudMachineLifecycleState,
  CloudMachinePowerState,
  CloudMachineSummary,
} from '@lody/cloud-api';
import type { MachineId } from '@lody/shared';
import { cloudOperations } from '@/lib/cloud-api-operations';
import {
  addWakingCloudMachineIdAtom,
  removeWakingCloudMachineIdAtom,
  workspaceCloudMachinesByIdAtom,
} from '@/atoms/cloud-machines';
import { useRealOnlineMachineIds } from '@/hooks/use-machine-online-status';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';
import { isCloudMachineWakeable } from '@/lib/cloud-machines';

export const CLOUD_MACHINE_WAKE_COOLDOWN_MS = 5_000;
export const CLOUD_MACHINE_WAKE_TIMEOUT_MS = 90_000;

export type CloudMachineWakeReason = 'intent' | 'send' | 'manual';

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
    lifecycleState?: CloudMachineLifecycleState | string | null;
    powerState?: CloudMachinePowerState;
    isRealOnline: boolean;
    reason?: CloudMachineWakeReason;
    force?: boolean;
    requestEnsureAwake: () => Promise<unknown>;
    onMarkWaking: (machineId: MachineId) => void;
    onClearWaking: (machineId: MachineId) => void;
  }) => Promise<void>;
  notePowerState: (
    workspaceId: string,
    machineId: MachineId,
    powerState: CloudMachinePowerState | undefined
  ) => void;
  consumePendingSendWakes: (
    workspaceId: string,
    machinesById: ReadonlyMap<MachineId, Pick<CloudMachineSummary, 'lifecycleState'>>
  ) => MachineId[];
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
  const lastObservedPowerStates = new Map<string, CloudMachinePowerState>();
  const pendingSendWakeKeys = new Set<string>();

  const clearEntryTimer = (entry: WakeEntry) => {
    if (entry.timeoutTimer !== null) {
      clearTimeout(entry.timeoutTimer);
      entry.timeoutTimer = null;
    }
  };

  const notePowerState = (
    workspaceId: string,
    machineId: MachineId,
    powerState: CloudMachinePowerState | undefined
  ) => {
    if (!powerState) return;
    const key = `${workspaceId}:${machineId}`;
    const prior = lastObservedPowerStates.get(key);
    lastObservedPowerStates.set(key, powerState);
    if (prior !== powerState && (powerState === 'asleep' || powerState === 'stopping')) {
      const existing = entries.get(key);
      if (existing) {
        if (!existing.inFlight && existing.timeoutTimer === null) {
          entries.delete(key);
        } else {
          existing.lastRequestedAtMs = 0;
        }
      }
    }
  };

  const consumePendingSendWakes = (
    workspaceId: string,
    machinesById: ReadonlyMap<MachineId, Pick<CloudMachineSummary, 'lifecycleState'>>
  ): MachineId[] => {
    const prefix = `${workspaceId}:`;
    const readyMachineIds: MachineId[] = [];
    for (const key of [...pendingSendWakeKeys]) {
      if (!key.startsWith(prefix)) continue;
      const machineId = key.slice(prefix.length) as MachineId;
      const machine = machinesById.get(machineId);
      if (!machine) {
        pendingSendWakeKeys.delete(key);
        continue;
      }
      if (isCloudMachineWakeable(machine)) {
        pendingSendWakeKeys.delete(key);
        readyMachineIds.push(machineId);
      } else if (machine.lifecycleState !== 'updating_spec') {
        pendingSendWakeKeys.delete(key);
      }
    }
    return readyMachineIds;
  };

  return {
    notePowerState,
    consumePendingSendWakes,
    ensureAwake: async ({
      workspaceId,
      machineId,
      isReadyCloudMachine,
      lifecycleState,
      powerState,
      isRealOnline,
      reason = 'intent',
      force = false,
      requestEnsureAwake,
      onMarkWaking,
      onClearWaking,
    }) => {
      const key = `${workspaceId}:${machineId}`;
      notePowerState(workspaceId, machineId, powerState);

      const existing = entries.get(key);
      const isForced = force || reason === 'manual';
      const isExplicitSend = reason === 'send';
      const explicitlySleeping = powerState === 'asleep' || powerState === 'stopping';
      const skipAlreadyOnline = !isForced && !isExplicitSend && isRealOnline && !explicitlySleeping;

      if (!isReadyCloudMachine || skipAlreadyOnline) {
        if (isExplicitSend && lifecycleState === 'updating_spec') {
          pendingSendWakeKeys.add(key);
        } else if (lifecycleState !== 'updating_spec' || skipAlreadyOnline) {
          pendingSendWakeKeys.delete(key);
        }
        if (existing) {
          clearEntryTimer(existing);
          entries.delete(key);
        }
        onClearWaking(machineId);
        return;
      }

      pendingSendWakeKeys.delete(key);

      if (existing?.inFlight) {
        if (isForced) {
          return existing.inFlight;
        }
        return existing.inFlight.catch(() => {});
      }

      const currentTime = now();
      if (!isForced && existing && currentTime - existing.lastRequestedAtMs < cooldownMs) {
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
      if (isForced) {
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
      lastObservedPowerStates.clear();
      pendingSendWakeKeys.clear();
    },
  };
}

const sharedWakeCoordinator = createCloudMachineWakeCoordinator();

export type EnsureCloudMachineAwakeOptions = {
  reason?: CloudMachineWakeReason;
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
      const isWakeable = isCloudMachineWakeable(cloudMachine);
      const isRealOnline = realOnlineMachineIdsRef.current.has(typedMachineId);

      await sharedWakeCoordinator.ensureAwake({
        workspaceId,
        machineId: typedMachineId,
        isReadyCloudMachine: isWakeable,
        lifecycleState: cloudMachine?.lifecycleState,
        powerState: cloudMachine?.powerState,
        isRealOnline,
        reason: options?.reason,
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

/** Workspace-level host hook that resets wake cooldowns on sleep transitions and flushes deferred send wakes once ready. */
export function useFlushPendingCloudMachineSendWakes(): void {
  const cloudAccountAvailable = usePlatformCapability('cloudAccount');
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const cloudMachinesById = useAtomValue(workspaceCloudMachinesByIdAtom);
  const ensureAwake = useEnsureCloudMachineAwake();

  useEffect(() => {
    if (!workspaceId) return;
    for (const machine of cloudMachinesById.values()) {
      sharedWakeCoordinator.notePowerState(
        workspaceId,
        machine.lodyMachineId as MachineId,
        machine.powerState
      );
    }
    if (!cloudAccountAvailable) return;
    for (const readyMachineId of sharedWakeCoordinator.consumePendingSendWakes(
      workspaceId,
      cloudMachinesById
    )) {
      void ensureAwake(readyMachineId, { reason: 'send' });
    }
  }, [cloudAccountAvailable, cloudMachinesById, ensureAwake, workspaceId]);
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
  const isWakeable = isCloudMachineWakeable(cloudMachine);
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
    if (!isWakeable) {
      lastWokenIntentKeyRef.current = null;
      return;
    }
    lastWokenIntentKeyRef.current = resolvedKey;
    void ensureCloudMachineAwake(typedMachineId, { reason: 'intent' });
  }, [enabled, ensureCloudMachineAwake, intentKey, isWakeable, typedMachineId]);
}
