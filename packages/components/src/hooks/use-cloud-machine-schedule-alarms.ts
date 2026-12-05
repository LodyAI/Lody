import { useCallback, useContext, useEffect, useRef } from 'react';
import { atom, useStore } from 'jotai';
import { PlatformContext } from '@lody/platform/react';
import type { MachineId, ScheduleRecurrence, ScheduleTrigger } from '@lody/shared';
import {
  cloudMachineIdsByWorkspaceAtom,
  workspaceCloudMachinesByIdAtom,
  workspaceCloudMachinesStateAtom,
  type WorkspaceCloudMachinesState,
} from '@/atoms/cloud-machines';
import { cloudOperations } from '@/lib/cloud-api-operations';

export const CLOUD_MACHINE_SHORT_SCHEDULE_INTERVAL_MINUTES = 10;
export const CLOUD_MACHINE_SHORT_SCHEDULE_INTERVAL_MS =
  CLOUD_MACHINE_SHORT_SCHEDULE_INTERVAL_MINUTES * 60_000;
export const CLOUD_MACHINE_PENDING_ALARM_STORAGE_KEY = 'lody:cloud-machine-pending-schedule-alarms';

const SCHEDULE_ALARM_RETRY_DELAYS_MS = [1_000, 3_000, 9_000] as const;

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
  awaitingReconnect: boolean;
  cloudTargetConfirmed: boolean;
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

export type ScheduleAlarmStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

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

type PersistedAlarmRecord = PendingScheduleAlarmOp & {
  cloudTargetConfirmed?: boolean;
  lastError?: string | null;
};

function isValidPersistedAlarmRecord(raw: unknown): raw is PersistedAlarmRecord {
  if (typeof raw !== 'object' || raw === null) return false;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.workspaceId !== 'string' ||
    record.workspaceId.length === 0 ||
    typeof record.lodyMachineId !== 'string' ||
    record.lodyMachineId.length === 0 ||
    typeof record.scheduleId !== 'string' ||
    record.scheduleId.length === 0
  ) {
    return false;
  }
  if (record.kind === 'delete') {
    return true;
  }
  if (record.kind === 'upsert') {
    return (
      typeof record.enabled === 'boolean' &&
      typeof record.trigger === 'object' &&
      record.trigger !== null &&
      typeof record.activeFrom === 'number' &&
      Number.isFinite(record.activeFrom)
    );
  }
  return false;
}

function getBrowserLocalStorage(): ScheduleAlarmStorage | null {
  if (typeof window === 'undefined' || !('localStorage' in window)) return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function createCloudMachineScheduleAlarmCoordinator(options?: {
  now?: () => number;
  retryDelaysMs?: readonly number[];
  storage?: ScheduleAlarmStorage | null;
  onStateChange?: (snapshot: ScheduleAlarmSyncSnapshot) => void;
}) {
  const now = options?.now ?? (() => Date.now());
  const retryDelaysMs = options?.retryDelaysMs ?? SCHEDULE_ALARM_RETRY_DELAYS_MS;
  const maxAttempts = retryDelaysMs.length + 1;
  const storage = options?.storage === undefined ? null : options.storage;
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

  if (storage) {
    try {
      const raw = storage.getItem(CLOUD_MACHINE_PENDING_ALARM_STORAGE_KEY);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (!isValidPersistedAlarmRecord(item)) continue;
            const key = entryKey(item);
            entries.set(key, {
              ...(item.kind === 'upsert'
                ? {
                    kind: 'upsert' as const,
                    workspaceId: item.workspaceId,
                    lodyMachineId: item.lodyMachineId,
                    scheduleId: item.scheduleId,
                    enabled: item.enabled,
                    trigger: item.trigger,
                    activeFrom: item.activeFrom,
                  }
                : {
                    kind: 'delete' as const,
                    workspaceId: item.workspaceId,
                    lodyMachineId: item.lodyMachineId,
                    scheduleId: item.scheduleId,
                  }),
              revision: nextRevision++,
              attempt: 0,
              nextAttemptAt: 0,
              awaitingReconnect: false,
              cloudTargetConfirmed: Boolean(item.cloudTargetConfirmed),
              lastError: typeof item.lastError === 'string' ? item.lastError : null,
            });
          }
        }
      }
    } catch {
      entries.clear();
    }
  }

  const persist = () => {
    if (!storage) return;
    try {
      if (entries.size === 0) {
        storage.removeItem(CLOUD_MACHINE_PENDING_ALARM_STORAGE_KEY);
        return;
      }
      const serialized: PersistedAlarmRecord[] = Array.from(entries.values()).map((entry) =>
        entry.kind === 'upsert'
          ? {
              kind: 'upsert',
              workspaceId: entry.workspaceId,
              lodyMachineId: entry.lodyMachineId,
              scheduleId: entry.scheduleId,
              enabled: entry.enabled,
              trigger: entry.trigger,
              activeFrom: entry.activeFrom,
              cloudTargetConfirmed: entry.cloudTargetConfirmed,
              lastError: entry.lastError,
            }
          : {
              kind: 'delete',
              workspaceId: entry.workspaceId,
              lodyMachineId: entry.lodyMachineId,
              scheduleId: entry.scheduleId,
              cloudTargetConfirmed: entry.cloudTargetConfirmed,
              lastError: entry.lastError,
            }
      );
      storage.setItem(CLOUD_MACHINE_PENDING_ALARM_STORAGE_KEY, JSON.stringify(serialized));
    } catch {
      return;
    }
  };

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
      if (
        !entry.awaitingReconnect &&
        Number.isFinite(entry.nextAttemptAt) &&
        entry.nextAttemptAt > currentNow &&
        entry.nextAttemptAt < earliestAt
      ) {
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
          persist();
          return;
        }
        lastFailure = {
          key,
          reason: 'not_cloud_machine',
          error: 'Target machine is not an active cloud machine on the server',
          at: now(),
        };
        entries.delete(key);
        persist();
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
        persist();
      }
    } catch (error) {
      if (entries.get(key)?.revision !== entry.revision) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      const nextAttempt = entry.attempt + 1;
      if (nextAttempt >= maxAttempts) {
        lastFailure = {
          key,
          reason: 'max_retries_exceeded',
          error: message,
          at: now(),
        };
        entries.set(key, {
          ...entry,
          attempt: nextAttempt,
          nextAttemptAt: Number.POSITIVE_INFINITY,
          awaitingReconnect: true,
          lastError: message,
        });
        persist();
        console.warn(
          '[cloud-machine-schedule-alarms] Alarm sync awaiting reconnect after bounded retries:',
          {
            workspaceId: entry.workspaceId,
            lodyMachineId: entry.lodyMachineId,
            scheduleId: entry.scheduleId,
            error: message,
          }
        );
        return;
      }
      const delayMs =
        retryDelaysMs[nextAttempt - 1] ?? retryDelaysMs[retryDelaysMs.length - 1] ?? 1_000;
      entries.set(key, {
        ...entry,
        attempt: nextAttempt,
        nextAttemptAt: now() + delayMs,
        awaitingReconnect: false,
        lastError: message,
      });
      persist();
    } finally {
      inFlight.delete(key);
      emit();
      scheduleNextRetry();
      const latest = entries.get(key);
      if (
        latest &&
        latest.revision !== entry.revision &&
        !latest.awaitingReconnect &&
        latest.nextAttemptAt <= now()
      ) {
        void runEntry(latest, latestContext ?? ctx);
      }
    }
  };

  const flush = async (ctx: ScheduleAlarmDispatchContext): Promise<void> => {
    latestContext = ctx;
    const currentNow = now();
    const runnable: ScheduleAlarmSyncEntry[] = [];
    let catalogConfirmedChanged = false;
    for (const [key, entry] of entries) {
      const catalogLoaded = ctx.isCatalogLoadedForWorkspace(entry.workspaceId);
      if (catalogLoaded) {
        if (!ctx.isCloudMachine(entry.workspaceId, entry.lodyMachineId)) {
          entries.delete(key);
          persist();
          emit();
          continue;
        }
        if (!entry.cloudTargetConfirmed) {
          const confirmedEntry = { ...entry, cloudTargetConfirmed: true };
          entries.set(key, confirmedEntry);
          catalogConfirmedChanged = true;
          if (
            !inFlight.has(key) &&
            !confirmedEntry.awaitingReconnect &&
            confirmedEntry.nextAttemptAt <= currentNow
          ) {
            runnable.push(confirmedEntry);
          }
          continue;
        }
      } else if (!entry.cloudTargetConfirmed) {
        continue;
      }
      if (inFlight.has(key) || entry.awaitingReconnect || entry.nextAttemptAt > currentNow) {
        continue;
      }
      runnable.push(entry);
    }
    if (catalogConfirmedChanged) {
      persist();
      emit();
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
    const catalogLoaded = ctx.isCatalogLoadedForWorkspace(op.workspaceId);
    if (catalogLoaded && !ctx.isCloudMachine(op.workspaceId, op.lodyMachineId)) {
      const key = entryKey(op);
      if (entries.delete(key)) {
        persist();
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
      awaitingReconnect: false,
      cloudTargetConfirmed: catalogLoaded,
      lastError: null,
    });
    persist();
    emit();
    await flush(ctx);
  };

  const resetBackoffForOnlineRecovery = (ctx?: ScheduleAlarmDispatchContext) => {
    if (ctx) {
      latestContext = ctx;
    }
    let changed = false;
    for (const [key, entry] of entries) {
      if (entry.awaitingReconnect || entry.nextAttemptAt > 0) {
        entries.set(key, {
          ...entry,
          attempt: 0,
          nextAttemptAt: 0,
          awaitingReconnect: false,
        });
        changed = true;
      }
    }
    if (changed) {
      persist();
      emit();
    }
    if (latestContext) {
      void flush(latestContext);
    }
  };

  const wakeForWorkspaceCatalog = (workspaceId: string, ctx: ScheduleAlarmDispatchContext) => {
    latestContext = ctx;
    let changed = false;
    for (const [key, entry] of entries) {
      if (entry.workspaceId === workspaceId && entry.awaitingReconnect) {
        entries.set(key, {
          ...entry,
          attempt: 0,
          nextAttemptAt: 0,
          awaitingReconnect: false,
        });
        changed = true;
      }
    }
    if (changed) {
      persist();
      emit();
    }
    void flush(ctx);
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
    wakeForWorkspaceCatalog,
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
      storage: getBrowserLocalStorage(),
      onStateChange: (snapshot) => {
        store.set(cloudMachineScheduleAlarmSyncSnapshotAtom, snapshot);
      },
    });
    store.set(cloudMachineScheduleAlarmSyncSnapshotAtom, existing.getSnapshot());
    storeCoordinators.set(store, existing);
  }
  return existing;
}

function useScheduleAlarmDispatchContextRef() {
  const platform = useContext(PlatformContext);
  const cloudApi =
    platform && platform.capabilities.has('cloudAccount') ? (platform.cloudApi ?? null) : null;
  const upsertMutation = cloudApi
    ? cloudApi.useMutation(cloudOperations.cloudMachines.upsertScheduleAlarm)
    : null;
  const deleteMutation = cloudApi
    ? cloudApi.useMutation(cloudOperations.cloudMachines.deleteScheduleAlarm)
    : null;
  const store = useStore();
  const ctxRef = useRef<ScheduleAlarmDispatchContext | null>(null);
  ctxRef.current =
    upsertMutation && deleteMutation
      ? {
          isCatalogLoadedForWorkspace: (workspaceId) =>
            store.get(workspaceCloudMachinesStateAtom).workspaceId === workspaceId ||
            store.get(cloudMachineIdsByWorkspaceAtom).has(workspaceId),
          isCloudMachine: (workspaceId, lodyMachineId) => {
            const state = store.get(workspaceCloudMachinesStateAtom);
            if (state.workspaceId === workspaceId) {
              return store.get(workspaceCloudMachinesByIdAtom).has(lodyMachineId as MachineId);
            }
            return (
              store
                .get(cloudMachineIdsByWorkspaceAtom)
                .get(workspaceId)
                ?.has(lodyMachineId as MachineId) ?? false
            );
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
        }
      : null;
  return { store, ctxRef, hasCloudAccount: Boolean(cloudApi) };
}

export function useFlushPendingCloudMachineScheduleAlarms(): void {
  const { store, ctxRef, hasCloudAccount } = useScheduleAlarmDispatchContextRef();

  useEffect(() => {
    if (!hasCloudAccount) return;
    const coordinator = getStoreAlarmCoordinator(store);
    let prevCatalogState: WorkspaceCloudMachinesState = store.get(workspaceCloudMachinesStateAtom);
    if (ctxRef.current) {
      void coordinator.flush(ctxRef.current);
    }
    const unsubCatalog = store.sub(workspaceCloudMachinesStateAtom, () => {
      const nextState = store.get(workspaceCloudMachinesStateAtom);
      if (nextState === prevCatalogState) return;
      prevCatalogState = nextState;
      if (nextState.workspaceId && ctxRef.current) {
        coordinator.wakeForWorkspaceCatalog(nextState.workspaceId, ctxRef.current);
      }
    });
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
  const { store, ctxRef, hasCloudAccount } = useScheduleAlarmDispatchContextRef();
  useFlushPendingCloudMachineScheduleAlarms();

  const syncUpsertScheduleAlarm = useCallback(
    async (params: {
      workspaceId: string;
      lodyMachineId: string;
      scheduleId: string;
      enabled: boolean;
      trigger: ScheduleTrigger;
      activeFrom: number;
    }): Promise<void> => {
      if (!hasCloudAccount || !ctxRef.current || !params.workspaceId) return;
      await getStoreAlarmCoordinator(store).enqueue(
        {
          kind: 'upsert',
          workspaceId: params.workspaceId,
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
    async (params: {
      workspaceId: string;
      lodyMachineId: string;
      scheduleId: string;
    }): Promise<void> => {
      if (!hasCloudAccount || !ctxRef.current || !params.workspaceId) return;
      await getStoreAlarmCoordinator(store).enqueue(
        {
          kind: 'delete',
          workspaceId: params.workspaceId,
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
