import { useCallback, useEffect, useRef } from 'react';
import { atom, useStore } from 'jotai';
import { useCloudMutation, usePlatformCapability } from '@lody/platform/react';
import type { MachineId, ScheduleRecurrence, ScheduleTrigger } from '@lody/shared';
import {
  workspaceCloudMachinesByIdAtom,
  workspaceCloudMachinesStateAtom,
} from '@/atoms/cloud-machines';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';
import { cloudOperations } from '@/lib/cloud-api-operations';

export const CLOUD_MACHINE_SHORT_SCHEDULE_INTERVAL_MINUTES = 10;
export const CLOUD_MACHINE_SHORT_SCHEDULE_INTERVAL_MS =
  CLOUD_MACHINE_SHORT_SCHEDULE_INTERVAL_MINUTES * 60_000;

const SCHEDULE_ALARM_RETRY_DELAYS_MS = [1_000, 3_000, 9_000] as const;
const SCHEDULE_ALARM_MAX_ATTEMPTS = SCHEDULE_ALARM_RETRY_DELAYS_MS.length + 1;

/**
 * Cloud machines sleep automatically after 5 minutes of idle time, so recurring
 * intervals shorter than 10 minutes effectively keep the machine running continuously.
 */
export function isShortIntervalForCloudRecurrence(
  recurrence: ScheduleRecurrence | null | undefined
): boolean {
  return Boolean(
    recurrence &&
    recurrence.kind === 'minutes' &&
    recurrence.every < CLOUD_MACHINE_SHORT_SCHEDULE_INTERVAL_MINUTES
  );
}

export function isShortIntervalForCloudTrigger(
  trigger: ScheduleTrigger | null | undefined
): boolean {
  return Boolean(
    trigger &&
    trigger.kind === 'interval' &&
    trigger.everyMs < CLOUD_MACHINE_SHORT_SCHEDULE_INTERVAL_MS
  );
}

export type PendingScheduleAlarmOp =
  | {
      kind: 'upsert';
      workspaceId: string;
      lodyMachineId: string;
      scheduleId: string;
      enabled: boolean;
      trigger: ScheduleTrigger;
      activeFrom: number;
    }
  | {
      kind: 'delete';
      workspaceId: string;
      lodyMachineId: string;
      scheduleId: string;
    };

export type ScheduleAlarmSyncEntry = PendingScheduleAlarmOp & {
  revision: number;
  attempt: number;
  nextAttemptAt: number;
  lastError: string | null;
};

export type ScheduleAlarmSyncFailure = {
  key: string;
  reason: 'not_cloud_machine' | 'max_retries_exceeded';
  error: string | null;
  at: number;
};

export type ScheduleAlarmSyncSnapshot = {
  pending: readonly ScheduleAlarmSyncEntry[];
  lastFailure: ScheduleAlarmSyncFailure | null;
};

export type UpsertScheduleAlarmResult =
  | { synced: false }
  | { synced: true; nextWakeAt: number | null };

export type DeleteScheduleAlarmResult = { deleted: boolean };

export type ScheduleAlarmDispatchContext = {
  isCatalogLoadedForWorkspace: (workspaceId: string) => boolean;
  isCloudMachine: (workspaceId: string, lodyMachineId: string) => boolean;
  dispatchUpsert: (
    op: Extract<PendingScheduleAlarmOp, { kind: 'upsert' }>
  ) => Promise<UpsertScheduleAlarmResult>;
  dispatchDelete: (
    op: Extract<PendingScheduleAlarmOp, { kind: 'delete' }>
  ) => Promise<DeleteScheduleAlarmResult>;
};

export function createCloudMachineScheduleAlarmCoordinator(options?: {
  now?: () => number;
  retryDelaysMs?: readonly number[];
  onStateChange?: (snapshot: ScheduleAlarmSyncSnapshot) => void;
}) {
  const now = options?.now ?? (() => Date.now());
  const retryDelaysMs = options?.retryDelaysMs ?? SCHEDULE_ALARM_RETRY_DELAYS_MS;
  const maxAttempts = retryDelaysMs.length + 1;
  const entries = new Map<string, ScheduleAlarmSyncEntry>();
  const inFlight = new Set<string>();
  const listeners = new Set<() => void>();
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let nextRevision = 1;
  let lastFailure: ScheduleAlarmSyncFailure | null = null;
  let latestContext: ScheduleAlarmDispatchContext | null = null;

  const entryKey = (
    op: Pick<PendingScheduleAlarmOp, 'workspaceId' | 'lodyMachineId' | 'scheduleId'>
  ) => `${op.workspaceId}:${op.lodyMachineId}:${op.scheduleId}`;

  const snapshot = (): ScheduleAlarmSyncSnapshot => ({
    pending: Array.from(entries.values()),
    lastFailure,
  });

  const emit = () => {
    options?.onStateChange?.(snapshot());
    for (const listener of listeners) {
      listener();
    }
  };

  const scheduleNextRetry = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    const currentNow = now();
    let earliestAt = Infinity;
    for (const entry of entries.values()) {
      if (entry.nextAttemptAt > currentNow && entry.nextAttemptAt < earliestAt) {
        earliestAt = entry.nextAttemptAt;
      }
    }
    if (!Number.isFinite(earliestAt)) return;
    const delayMs = Math.max(0, earliestAt - currentNow);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (latestContext) {
        void flush(latestContext);
      }
    }, delayMs);
  };

  const runEntry = async (entry: ScheduleAlarmSyncEntry, ctx: ScheduleAlarmDispatchContext) => {
    const key = entryKey(entry);
    if (inFlight.has(key)) return;
    inFlight.add(key);
    try {
      if (entry.kind === 'upsert') {
        const result = await ctx.dispatchUpsert(entry);
        if (!result || typeof result !== 'object' || typeof result.synced !== 'boolean') {
          throw new Error('Malformed upsertScheduleAlarm response');
        }
        if (entries.get(key)?.revision !== entry.revision) {
          return;
        }
        if (result.synced) {
          entries.delete(key);
          return;
        }
        lastFailure = {
          key,
          reason: 'not_cloud_machine',
          error: 'Target machine is not an active cloud machine on the server',
          at: now(),
        };
        entries.delete(key);
        console.warn(
          '[cloud-machine-schedule-alarms] Server skipped alarm sync for non-cloud target:',
          {
            workspaceId: entry.workspaceId,
            lodyMachineId: entry.lodyMachineId,
            scheduleId: entry.scheduleId,
          }
        );
        return;
      }

      const result = await ctx.dispatchDelete(entry);
      if (!result || typeof result !== 'object' || typeof result.deleted !== 'boolean') {
        throw new Error('Malformed deleteScheduleAlarm response');
      }
      if (entries.get(key)?.revision === entry.revision) {
        entries.delete(key);
      }
    } catch (error) {
      if (entries.get(key)?.revision !== entry.revision) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      const nextAttempt = entry.attempt + 1;
      if (nextAttempt >= maxAttempts || nextAttempt >= SCHEDULE_ALARM_MAX_ATTEMPTS) {
        lastFailure = {
          key,
          reason: 'max_retries_exceeded',
          error: message,
          at: now(),
        };
        entries.delete(key);
        console.warn('[cloud-machine-schedule-alarms] Alarm sync exhausted bounded retries:', {
          workspaceId: entry.workspaceId,
          lodyMachineId: entry.lodyMachineId,
          scheduleId: entry.scheduleId,
          error: message,
        });
        return;
      }
      const delayMs =
        retryDelaysMs[nextAttempt - 1] ?? retryDelaysMs[retryDelaysMs.length - 1] ?? 1_000;
      entries.set(key, {
        ...entry,
        attempt: nextAttempt,
        nextAttemptAt: now() + delayMs,
        lastError: message,
      });
    } finally {
      inFlight.delete(key);
      emit();
      scheduleNextRetry();
      const latest = entries.get(key);
      if (latest && latest.revision !== entry.revision && latest.nextAttemptAt <= now()) {
        void runEntry(latest, latestContext ?? ctx);
      }
    }
  };

  const flush = async (ctx: ScheduleAlarmDispatchContext): Promise<void> => {
    latestContext = ctx;
    const currentNow = now();
    const runnable: ScheduleAlarmSyncEntry[] = [];
    for (const [key, entry] of entries) {
      if (!ctx.isCatalogLoadedForWorkspace(entry.workspaceId)) {
        continue;
      }
      if (!ctx.isCloudMachine(entry.workspaceId, entry.lodyMachineId)) {
        entries.delete(key);
        emit();
        continue;
      }
      if (inFlight.has(key) || entry.nextAttemptAt > currentNow) {
        continue;
      }
      runnable.push(entry);
    }
    if (runnable.length > 0) {
      await Promise.all(runnable.map((entry) => runEntry(entry, ctx)));
    }
    scheduleNextRetry();
  };

  const enqueue = async (
    op: PendingScheduleAlarmOp,
    ctx: ScheduleAlarmDispatchContext
  ): Promise<void> => {
    latestContext = ctx;
    if (
      ctx.isCatalogLoadedForWorkspace(op.workspaceId) &&
      !ctx.isCloudMachine(op.workspaceId, op.lodyMachineId)
    ) {
      const key = entryKey(op);
      if (entries.delete(key)) {
        emit();
      }
      return;
    }
    const key = entryKey(op);
    entries.set(key, {
      ...op,
      revision: nextRevision++,
      attempt: 0,
      nextAttemptAt: 0,
      lastError: null,
    });
    emit();
    await flush(ctx);
  };

  const resetBackoffForOnlineRecovery = (ctx?: ScheduleAlarmDispatchContext) => {
    if (ctx) {
      latestContext = ctx;
    }
    let changed = false;
    for (const [key, entry] of entries) {
      if (entry.nextAttemptAt > 0) {
        entries.set(key, { ...entry, nextAttemptAt: 0 });
        changed = true;
      }
    }
    if (changed) {
      emit();
    }
    if (latestContext) {
      void flush(latestContext);
    }
  };

  const dispose = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    entries.clear();
    inFlight.clear();
    latestContext = null;
  };

  return {
    enqueue,
    flush,
    resetBackoffForOnlineRecovery,
    getSnapshot: snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose,
  };
}

type CoordinatorInstance = ReturnType<typeof createCloudMachineScheduleAlarmCoordinator>;

export const cloudMachineScheduleAlarmSyncSnapshotAtom = atom<ScheduleAlarmSyncSnapshot>({
  pending: [],
  lastFailure: null,
});

const storeCoordinators = new WeakMap<object, CoordinatorInstance>();

function getStoreAlarmCoordinator(store: {
  set: (a: typeof cloudMachineScheduleAlarmSyncSnapshotAtom, v: ScheduleAlarmSyncSnapshot) => void;
}): CoordinatorInstance {
  let existing = storeCoordinators.get(store);
  if (!existing) {
    existing = createCloudMachineScheduleAlarmCoordinator({
      onStateChange: (snapshot) => {
        store.set(cloudMachineScheduleAlarmSyncSnapshotAtom, snapshot);
      },
    });
    storeCoordinators.set(store, existing);
  }
  return existing;
}

function useScheduleAlarmDispatchContextRef() {
  const upsertMutation = useCloudMutation(cloudOperations.cloudMachines.upsertScheduleAlarm);
  const deleteMutation = useCloudMutation(cloudOperations.cloudMachines.deleteScheduleAlarm);
  const store = useStore();
  const ctxRef = useRef<ScheduleAlarmDispatchContext | null>(null);
  ctxRef.current = {
    isCatalogLoadedForWorkspace: (workspaceId) =>
      store.get(workspaceCloudMachinesStateAtom).workspaceId === workspaceId,
    isCloudMachine: (workspaceId, lodyMachineId) => {
      const state = store.get(workspaceCloudMachinesStateAtom);
      if (state.workspaceId !== workspaceId) return false;
      return store.get(workspaceCloudMachinesByIdAtom).has(lodyMachineId as MachineId);
    },
    dispatchUpsert: (op) =>
      upsertMutation({
        workspaceId: op.workspaceId,
        lodyMachineId: op.lodyMachineId,
        scheduleId: op.scheduleId,
        enabled: op.enabled,
        trigger: op.trigger,
        activeFrom: op.activeFrom,
      }),
    dispatchDelete: (op) =>
      deleteMutation({
        workspaceId: op.workspaceId,
        lodyMachineId: op.lodyMachineId,
        scheduleId: op.scheduleId,
      }),
  };
  return { store, ctxRef };
}

export function useFlushPendingCloudMachineScheduleAlarms(): void {
  const hasCloudAccount = usePlatformCapability('cloudAccount');
  const { store, ctxRef } = useScheduleAlarmDispatchContextRef();

  useEffect(() => {
    if (!hasCloudAccount) return;
    const coordinator = getStoreAlarmCoordinator(store);
    const flushNow = () => {
      if (ctxRef.current) {
        void coordinator.flush(ctxRef.current);
      }
    };
    flushNow();
    const unsubCatalog = store.sub(workspaceCloudMachinesStateAtom, flushNow);
    const handleOnline = () => {
      if (ctxRef.current) {
        coordinator.resetBackoffForOnlineRecovery(ctxRef.current);
      }
    };
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', handleOnline);
    }
    return () => {
      unsubCatalog();
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('online', handleOnline);
      }
    };
  }, [ctxRef, hasCloudAccount, store]);
}

export function useCloudMachineScheduleAlarms() {
  const hasCloudAccount = usePlatformCapability('cloudAccount');
  const { store, ctxRef } = useScheduleAlarmDispatchContextRef();
  useFlushPendingCloudMachineScheduleAlarms();

  const syncUpsertScheduleAlarm = useCallback(
    async (params: {
      lodyMachineId: string;
      scheduleId: string;
      enabled: boolean;
      trigger: ScheduleTrigger;
      activeFrom: number;
    }): Promise<void> => {
      if (!hasCloudAccount || !ctxRef.current) return;
      const workspaceId = store.get(currentWorkspaceIdAtom);
      if (!workspaceId) return;
      await getStoreAlarmCoordinator(store).enqueue(
        {
          kind: 'upsert',
          workspaceId,
          lodyMachineId: params.lodyMachineId,
          scheduleId: params.scheduleId,
          enabled: params.enabled,
          trigger: params.trigger,
          activeFrom: params.activeFrom,
        },
        ctxRef.current
      );
    },
    [ctxRef, hasCloudAccount, store]
  );

  const syncDeleteScheduleAlarm = useCallback(
    async (params: { lodyMachineId: string; scheduleId: string }): Promise<void> => {
      if (!hasCloudAccount || !ctxRef.current) return;
      const workspaceId = store.get(currentWorkspaceIdAtom);
      if (!workspaceId) return;
      await getStoreAlarmCoordinator(store).enqueue(
        {
          kind: 'delete',
          workspaceId,
          lodyMachineId: params.lodyMachineId,
          scheduleId: params.scheduleId,
        },
        ctxRef.current
      );
    },
    [ctxRef, hasCloudAccount, store]
  );

  return {
    syncUpsertScheduleAlarm,
    syncDeleteScheduleAlarm,
  };
}
