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

type WakeMachineState =
  | { kind: 'deferred_send' }
  | {
      kind: 'waking';
      startedAtMs: number;
      inFlight: Promise<void>;
      timeoutTimer: ReturnType<typeof setTimeout> | null;
      cooldownCleared: boolean;
    }
  | {
      kind: 'cooldown';
      untilMs: number;
      timeoutTimer: ReturnType<typeof setTimeout> | null;
      cleanupTimer: ReturnType<typeof setTimeout> | null;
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
  const states = new Map<string, WakeMachineState>();
  const lastObservedPowerStates = new Map<string, CloudMachinePowerState>();

  const clearStateTimers = (state: WakeMachineState | undefined) => {
    if (!state) return;
    if ((state.kind === 'waking' || state.kind === 'cooldown') && state.timeoutTimer) {
      clearTimeout(state.timeoutTimer);
      state.timeoutTimer = null;
    }
    if (state.kind === 'cooldown' && state.cleanupTimer) {
      clearTimeout(state.cleanupTimer);
      state.cleanupTimer = null;
    }
  };

  const transitionToCooldown = (
    key: string,
    untilMs: number,
    inheritedTimeoutTimer: ReturnType<typeof setTimeout> | null
  ) => {
    const remainingCooldownMs = Math.max(0, untilMs - now());
    if (remainingCooldownMs === 0 && inheritedTimeoutTimer === null) {
      states.delete(key);
      return;
    }
    const cooldownState: Extract<WakeMachineState, { kind: 'cooldown' }> = {
      kind: 'cooldown',
      untilMs: remainingCooldownMs > 0 ? untilMs : 0,
      timeoutTimer: inheritedTimeoutTimer,
      cleanupTimer: null,
    };
    if (remainingCooldownMs > 0) {
      cooldownState.cleanupTimer = setTimeout(() => {
        if (states.get(key) !== cooldownState) return;
        cooldownState.cleanupTimer = null;
        if (cooldownState.timeoutTimer === null) {
          states.delete(key);
        }
      }, remainingCooldownMs);
    }
    states.set(key, cooldownState);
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
      const current = states.get(key);
      if (current?.kind === 'cooldown') {
        if (current.cleanupTimer) {
          clearTimeout(current.cleanupTimer);
          current.cleanupTimer = null;
        }
        if (current.timeoutTimer === null) {
          states.delete(key);
        } else {
          current.untilMs = 0;
        }
      } else if (current?.kind === 'waking') {
        current.cooldownCleared = true;
      }
    }
  };

  const consumePendingSendWakes = (
    workspaceId: string,
    machinesById: ReadonlyMap<MachineId, Pick<CloudMachineSummary, 'lifecycleState'>>
  ): MachineId[] => {
    const prefix = `${workspaceId}:`;
    const readyMachineIds: MachineId[] = [];
    for (const [key, state] of [...states.entries()]) {
      if (state.kind !== 'deferred_send' || !key.startsWith(prefix)) continue;
      const machineId = key.slice(prefix.length) as MachineId;
      const machine = machinesById.get(machineId);
      if (!machine) {
        states.delete(key);
        continue;
      }
      if (isCloudMachineWakeable(machine)) {
        states.delete(key);
        readyMachineIds.push(machineId);
      } else if (machine.lifecycleState !== 'updating_spec') {
        states.delete(key);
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

      const current = states.get(key);
      const isForced = force || reason === 'manual';
      const isExplicitSend = reason === 'send';
      const explicitlySleeping = powerState === 'asleep' || powerState === 'stopping';
      const skipAlreadyOnline = !isForced && !isExplicitSend && isRealOnline && !explicitlySleeping;

      if (!isReadyCloudMachine || skipAlreadyOnline) {
        const shouldKeepDeferred =
          current?.kind === 'deferred_send' &&
          lifecycleState === 'updating_spec' &&
          !skipAlreadyOnline;
        clearStateTimers(current);
        if (isExplicitSend && lifecycleState === 'updating_spec') {
          states.set(key, { kind: 'deferred_send' });
        } else if (!shouldKeepDeferred) {
          states.delete(key);
        }
        onClearWaking(machineId);
        return;
      }

      if (current?.kind === 'waking') {
        if (isForced) {
          return current.inFlight;
        }
        return current.inFlight.catch(() => {});
      }

      const currentTime = now();
      if (!isForced && current?.kind === 'cooldown' && currentTime < current.untilMs) {
        return;
      }

      clearStateTimers(current);
      onMarkWaking(machineId);

      const wakingState: Extract<WakeMachineState, { kind: 'waking' }> = {
        kind: 'waking',
        startedAtMs: currentTime,
        inFlight: Promise.resolve(),
        timeoutTimer: null,
        cooldownCleared: false,
      };
      const ownTimeoutTimer = setTimeout(() => {
        const active = states.get(key);
        if (active === wakingState) {
          active.timeoutTimer = null;
          onClearWaking(machineId);
        } else if (active?.kind === 'cooldown' && active.timeoutTimer === ownTimeoutTimer) {
          active.timeoutTimer = null;
          onClearWaking(machineId);
          if (now() >= active.untilMs) {
            clearStateTimers(active);
            states.delete(key);
          }
        }
      }, timeoutMs);
      wakingState.timeoutTimer = ownTimeoutTimer;
      states.set(key, wakingState);

      const rawPromise = (async () => {
        try {
          await requestEnsureAwake();
        } catch (error) {
          if (states.get(key) === wakingState) {
            clearStateTimers(wakingState);
            onClearWaking(machineId);
            transitionToCooldown(
              key,
              wakingState.cooldownCleared ? 0 : wakingState.startedAtMs + cooldownMs,
              null
            );
          } else {
            clearStateTimers(wakingState);
          }
          throw error;
        }
        if (states.get(key) === wakingState) {
          transitionToCooldown(
            key,
            wakingState.cooldownCleared ? 0 : wakingState.startedAtMs + cooldownMs,
            wakingState.timeoutTimer
          );
        }
      })();

      wakingState.inFlight = rawPromise;
      if (isForced) {
        return rawPromise;
      }
      return rawPromise.catch((error) => {
        console.warn('Cloud machine auto-wake failed', { workspaceId, machineId, error });
      });
    },
    reset: () => {
      for (const state of states.values()) {
        clearStateTimers(state);
      }
      states.clear();
      lastObservedPowerStates.clear();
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
