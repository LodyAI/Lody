import { useCallback, useEffect, useRef } from 'react';
import { useAtomValue, useStore, type createStore } from 'jotai';
import { useCloudAction, useCloudMutation, usePlatformCapability } from '@lody/platform/react';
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
import { realOnlineMachineIdsAtom } from '@/atoms/presence';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';
import { isCloudMachineWakeable } from '@/lib/cloud-machines';
import {
  observeCloudWake,
  registerCloudWakeReporter,
  type CloudWakeTurn,
} from './use-cloud-wake-milestones';

export const CLOUD_MACHINE_WAKE_COOLDOWN_MS = 5_000;
export const CLOUD_MACHINE_WAKE_TIMEOUT_MS = 90_000;

export type CloudMachineWakeReason = 'send' | 'manual';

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
      reason = 'send',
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

      if (!isReadyCloudMachine) {
        const shouldKeepDeferred =
          current?.kind === 'deferred_send' && lifecycleState === 'updating_spec';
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
  telemetryTurn?: CloudWakeTurn;
  reason?: CloudMachineWakeReason;
  force?: boolean;
  skipIfRealOnline?: boolean;
};

/** Debounced, non-blocking wake trigger for ready cloud machines on explicit user actions. */
export function useEnsureCloudMachineAwake() {
  const store = useStore();
  const cloudAccountAvailable = usePlatformCapability('cloudAccount');
  const ensureAwakeAction = useCloudAction(cloudOperations.cloudMachines.ensureAwake);
  const cloudMachinesById = useAtomValue(workspaceCloudMachinesByIdAtom);

  const cloudAccountAvailableRef = useRef(cloudAccountAvailable);
  cloudAccountAvailableRef.current = cloudAccountAvailable;
  const ensureAwakeActionRef = useRef(ensureAwakeAction);
  ensureAwakeActionRef.current = ensureAwakeAction;
  const cloudMachinesByIdRef = useRef(cloudMachinesById);
  cloudMachinesByIdRef.current = cloudMachinesById;

  return useCallback(
    async (
      machineId: MachineId | string | null | undefined,
      options?: EnsureCloudMachineAwakeOptions
    ): Promise<void> => {
      if (!cloudAccountAvailableRef.current || !machineId) return;
      const workspaceId = store.get(currentWorkspaceIdAtom);
      if (!workspaceId) return;

      const typedMachineId = machineId as MachineId;
      if (options?.skipIfRealOnline && store.get(realOnlineMachineIdsAtom).has(typedMachineId)) {
        return;
      }
      const cloudMachine = cloudMachinesByIdRef.current.get(typedMachineId);
      const isWakeable = isCloudMachineWakeable(cloudMachine);

      await sharedWakeCoordinator.ensureAwake({
        workspaceId,
        machineId: typedMachineId,
        isReadyCloudMachine: isWakeable,
        lifecycleState: cloudMachine?.lifecycleState,
        powerState: cloudMachine?.powerState,
        reason: options?.reason,
        force: options?.force,
        requestEnsureAwake: async () => {
          let observation: ReturnType<typeof observeCloudWake>;
          try {
            observation = observeCloudWake({
              store,
              workspaceId,
              machineId: typedMachineId,
              turn: options?.telemetryTurn,
            });
          } catch {
            // Telemetry must never prevent the actual wake request.
          }
          try {
            const result = await ensureAwakeActionRef.current({
              workspaceId,
              lodyMachineId: typedMachineId,
            });
            try {
              observation?.received(result?.wakeTelemetryReceipt);
            } catch {
              observation?.stop();
            }
          } catch (error) {
            observation?.stop();
            throw error;
          }
        },
        onMarkWaking: (id) => store.set(addWakingCloudMachineIdAtom, id),
        onClearWaking: (id) => store.set(removeWakingCloudMachineIdAtom, id),
      });
    },
    [store]
  );
}

type JotaiStore = ReturnType<typeof createStore>;

export type CloudMachineRequestReadiness =
  | { ok: true }
  | { ok: false; reason: 'wake_failed' | 'wake_timeout' };

/** Resolves true once `machineId` has a fresh presence heartbeat, false at the deadline. */
function waitForRealOnlineMachine(
  store: JotaiStore,
  machineId: MachineId,
  timeoutMs: number
): Promise<boolean> {
  return new Promise((resolve) => {
    if (store.get(realOnlineMachineIdsAtom).has(machineId)) {
      resolve(true);
      return;
    }
    let unsubscribe = () => {};
    const finish = (online: boolean) => {
      clearTimeout(timer);
      unsubscribe();
      resolve(online);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    unsubscribe = store.sub(realOnlineMachineIdsAtom, () => {
      if (store.get(realOnlineMachineIdsAtom).has(machineId)) finish(true);
    });
  });
}

/**
 * Readies a machine for a request that needs its daemon now. A ready cloud machine
 * still shows online while asleep, but its daemon serves no RPC and its request
 * stream may have expired, so wake it and wait for a fresh heartbeat. Any other
 * machine passes through and the request reports its own availability.
 */
export async function prepareCloudMachineForRequest(args: {
  store: JotaiStore;
  machineId: MachineId;
  cloudAccountAvailable: boolean;
  cloudMachine: Pick<CloudMachineSummary, 'lifecycleState'> | undefined;
  wake: () => Promise<void>;
  /** Called once, only when the machine has to be woken, so the caller can say so. */
  onWaking?: () => void;
  timeoutMs?: number;
}): Promise<CloudMachineRequestReadiness> {
  if (!args.cloudAccountAvailable || !isCloudMachineWakeable(args.cloudMachine)) {
    return { ok: true };
  }
  if (args.store.get(realOnlineMachineIdsAtom).has(args.machineId)) return { ok: true };
  args.onWaking?.();
  try {
    await args.wake();
  } catch {
    return { ok: false, reason: 'wake_failed' };
  }
  const online = await waitForRealOnlineMachine(
    args.store,
    args.machineId,
    args.timeoutMs ?? CLOUD_MACHINE_WAKE_TIMEOUT_MS
  );
  return online ? { ok: true } : { ok: false, reason: 'wake_timeout' };
}

/** `prepareCloudMachineForRequest` bound to the current workspace's cloud machines. */
export function usePrepareCloudMachineForRequest() {
  const store = useStore();
  const ensureAwake = useEnsureCloudMachineAwake();
  const cloudAccountAvailable = usePlatformCapability('cloudAccount');
  const cloudMachinesById = useAtomValue(workspaceCloudMachinesByIdAtom);
  const cloudAccountAvailableRef = useRef(cloudAccountAvailable);
  cloudAccountAvailableRef.current = cloudAccountAvailable;
  const cloudMachinesByIdRef = useRef(cloudMachinesById);
  cloudMachinesByIdRef.current = cloudMachinesById;

  return useCallback(
    (machineId: MachineId, options?: { onWaking?: () => void }) =>
      prepareCloudMachineForRequest({
        store,
        machineId,
        cloudAccountAvailable: cloudAccountAvailableRef.current,
        cloudMachine: cloudMachinesByIdRef.current.get(machineId),
        // Manual: surface a refused wake rather than waiting out the deadline.
        wake: () => ensureAwake(machineId, { reason: 'manual' }),
        onWaking: options?.onWaking,
      }),
    [ensureAwake, store]
  );
}

/** Workspace-level host hook that resets wake cooldowns on sleep transitions and flushes deferred send wakes once ready. */
export function useFlushPendingCloudMachineSendWakes(): void {
  const store = useStore();
  const report = useCloudMutation(cloudOperations.cloudMachines.reportWakeClientMilestone);
  const reportRef = useRef(report);
  reportRef.current = report;
  useEffect(() => registerCloudWakeReporter(store, (entry) => reportRef.current(entry)), [store]);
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
