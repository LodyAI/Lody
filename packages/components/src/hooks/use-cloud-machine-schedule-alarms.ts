import { useCallback, useContext, useEffect, useRef } from 'react';
import { atom, useStore } from 'jotai';
import { PlatformContext, useCloudMutation } from '@lody/platform/react';
import type { MachineId, ScheduleRecurrence, ScheduleTrigger } from '@lody/shared';
import { userAtom } from '@/atoms';
import {
  cloudMachineIdsByWorkspaceAtom,
  workspaceCloudMachinesByIdAtom,
  workspaceCloudMachinesStateAtom,
  type WorkspaceCloudMachinesState,
} from '@/atoms/cloud-machines';
import { workspaceContentModeAtom } from '@/atoms/workspace-content-mode';
import { cloudOperations } from '@/lib/cloud-api-operations';

export const CLOUD_MACHINE_SHORT_SCHEDULE_INTERVAL_MINUTES = 10;
export const CLOUD_MACHINE_SHORT_SCHEDULE_INTERVAL_MS =
  CLOUD_MACHINE_SHORT_SCHEDULE_INTERVAL_MINUTES * 60_000;
export const CLOUD_MACHINE_PENDING_ALARM_STORAGE_KEY = 'lody:cloud-machine-pending-schedule-alarms';

const SCHEDULE_ALARM_RETRY_DELAYS_MS = [1_000, 3_000, 9_000] as const;

export function getCloudMachinePendingAlarmStorageKey(userId: string): string {
  return `${CLOUD_MACHINE_PENDING_ALARM_STORAGE_KEY}:${encodeURIComponent(userId)}`;
}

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
      userId: string;
      workspaceId: string;
      lodyMachineId: string;
      scheduleId: string;
      enabled: boolean;
      trigger: ScheduleTrigger;
      activeFrom: number;
    }
  | {
      kind: 'delete';
      userId: string;
      workspaceId: string;
      lodyMachineId: string;
      scheduleId: string;
    };

export type ScheduleAlarmSyncEntry = PendingScheduleAlarmOp & {
  revision: number;
  updatedAt: number;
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
  getCurrentUserId?: () => string | null;
  isEncryptedWorkspace?: (workspaceId: string) => boolean;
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
  revision: number;
  updatedAt: number;
  awaitingReconnect?: boolean;
  cloudTargetConfirmed?: boolean;
  lastError?: string | null;
};

function isValidPersistedAlarmRecord(raw: unknown): raw is PersistedAlarmRecord {
  if (typeof raw !== 'object' || raw === null) return false;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.userId !== 'string' ||
    record.userId.length === 0 ||
    typeof record.workspaceId !== 'string' ||
    record.workspaceId.length === 0 ||
    typeof record.lodyMachineId !== 'string' ||
    record.lodyMachineId.length === 0 ||
    typeof record.scheduleId !== 'string' ||
    record.scheduleId.length === 0
  ) {
    return false;
  }
  if (
    typeof record.updatedAt !== 'number' ||
    !Number.isFinite(record.updatedAt) ||
    typeof record.revision !== 'number' ||
    !Number.isFinite(record.revision)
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

function isNewerVersion(
  candidate: { updatedAt: number; revision: number },
  existing: { updatedAt: number; revision: number }
): boolean {
  return (
    candidate.updatedAt > existing.updatedAt ||
    (candidate.updatedAt === existing.updatedAt && candidate.revision > existing.revision)
  );
}

function toPersistedRecord(entry: ScheduleAlarmSyncEntry): PersistedAlarmRecord {
  return entry.kind === 'upsert'
    ? {
        kind: 'upsert',
        userId: entry.userId,
        workspaceId: entry.workspaceId,
        lodyMachineId: entry.lodyMachineId,
        scheduleId: entry.scheduleId,
        enabled: entry.enabled,
        trigger: entry.trigger,
        activeFrom: entry.activeFrom,
        revision: entry.revision,
        updatedAt: entry.updatedAt,
        awaitingReconnect: entry.awaitingReconnect,
        cloudTargetConfirmed: entry.cloudTargetConfirmed,
        lastError: entry.lastError,
      }
    : {
        kind: 'delete',
        userId: entry.userId,
        workspaceId: entry.workspaceId,
        lodyMachineId: entry.lodyMachineId,
        scheduleId: entry.scheduleId,
        revision: entry.revision,
        updatedAt: entry.updatedAt,
        awaitingReconnect: entry.awaitingReconnect,
        cloudTargetConfirmed: entry.cloudTargetConfirmed,
        lastError: entry.lastError,
      };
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
  getCurrentUserId?: () => string | null;
  onStateChange?: (snapshot: ScheduleAlarmSyncSnapshot) => void;
}) {
  const now = options?.now ?? (() => Date.now());
  const retryDelaysMs = options?.retryDelaysMs ?? SCHEDULE_ALARM_RETRY_DELAYS_MS;
  const maxAttempts = retryDelaysMs.length + 1;
  const storage = options?.storage === undefined ? null : options.storage;
  const entries = new Map<string, ScheduleAlarmSyncEntry>();
  const resolvedByUser = new Map<string, Map<string, { updatedAt: number; revision: number }>>();
  const inFlight = new Set<string>();
  const listeners = new Set<() => void>();
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let nextRevision = 1;
  let lastFailure: ScheduleAlarmSyncFailure | null = null;
  let latestContext: ScheduleAlarmDispatchContext | null = null;

  const opKey = (
    op: Pick<PendingScheduleAlarmOp, 'workspaceId' | 'lodyMachineId' | 'scheduleId'>
  ) => `${op.workspaceId}:${op.lodyMachineId}:${op.scheduleId}`;

  const entryKey = (
    op: Pick<PendingScheduleAlarmOp, 'userId' | 'workspaceId' | 'lodyMachineId' | 'scheduleId'>
  ) => `${op.userId}:${op.workspaceId}:${op.lodyMachineId}:${op.scheduleId}`;

  const resolveActiveUserId = (ctx?: ScheduleAlarmDispatchContext | null): string | null =>
    ctx?.getCurrentUserId?.() ?? options?.getCurrentUserId?.() ?? null;

  const markResolved = (
    entry: Pick<
      ScheduleAlarmSyncEntry,
      'userId' | 'workspaceId' | 'lodyMachineId' | 'scheduleId' | 'updatedAt' | 'revision'
    >
  ) => {
    let map = resolvedByUser.get(entry.userId);
    if (!map) {
      map = new Map();
      resolvedByUser.set(entry.userId, map);
    }
    map.set(opKey(entry), { updatedAt: entry.updatedAt, revision: entry.revision });
  };

  const clearResolved = (
    op: Pick<PendingScheduleAlarmOp, 'userId' | 'workspaceId' | 'lodyMachineId' | 'scheduleId'>
  ) => {
    resolvedByUser.get(op.userId)?.delete(opKey(op));
  };

  const readPersistedForUser = (userId: string): PersistedAlarmRecord[] => {
    if (!storage || !userId) return [];
    try {
      const raw = storage.getItem(getCloudMachinePendingAlarmStorageKey(userId));
      if (!raw) return [];
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (item): item is PersistedAlarmRecord =>
          isValidPersistedAlarmRecord(item) && item.userId === userId
      );
    } catch {
      return [];
    }
  };

  const syncStorageIntoMemoryForUser = (
    userId: string,
    resetAwaitingOnHydrate: boolean
  ): boolean => {
    if (!storage || !userId) return false;
    const records = readPersistedForUser(userId);
    if (records.length === 0) return false;
    const resolvedMap = resolvedByUser.get(userId);
    let changed = false;
    for (const item of records) {
      const key = entryKey(item);
      const itemOpKey = opKey(item);
      const resolved = resolvedMap?.get(itemOpKey);
      if (resolved && !isNewerVersion(item, resolved)) {
        continue;
      }
      const existing = entries.get(key);
      if (existing && !isNewerVersion(item, existing)) {
        continue;
      }
      if (item.revision >= nextRevision) {
        nextRevision = item.revision + 1;
      }
      entries.set(key, {
        ...(item.kind === 'upsert'
          ? {
              kind: 'upsert' as const,
              userId: item.userId,
              workspaceId: item.workspaceId,
              lodyMachineId: item.lodyMachineId,
              scheduleId: item.scheduleId,
              enabled: item.enabled,
              trigger: item.trigger,
              activeFrom: item.activeFrom,
            }
          : {
              kind: 'delete' as const,
              userId: item.userId,
              workspaceId: item.workspaceId,
              lodyMachineId: item.lodyMachineId,
              scheduleId: item.scheduleId,
            }),
        revision: item.revision,
        updatedAt: item.updatedAt,
        attempt: 0,
        nextAttemptAt: 0,
        awaitingReconnect: resetAwaitingOnHydrate ? false : Boolean(item.awaitingReconnect),
        cloudTargetConfirmed: Boolean(item.cloudTargetConfirmed),
        lastError: typeof item.lastError === 'string' ? item.lastError : null,
      });
      changed = true;
    }
    return changed;
  };

  const persistForUser = (userId: string) => {
    if (!storage || !userId) return;
    try {
      const storageKey = getCloudMachinePendingAlarmStorageKey(userId);
      const existingOnDisk = readPersistedForUser(userId);
      const resolvedMap = resolvedByUser.get(userId);
      const merged = new Map<string, PersistedAlarmRecord>();

      for (const diskRecord of existingOnDisk) {
        const keyOp = opKey(diskRecord);
        const resolved = resolvedMap?.get(keyOp);
        if (resolved && !isNewerVersion(diskRecord, resolved)) {
          continue;
        }
        const current = merged.get(keyOp);
        if (!current || isNewerVersion(diskRecord, current)) {
          merged.set(keyOp, diskRecord);
        }
      }

      for (const entry of entries.values()) {
        if (entry.userId !== userId) continue;
        const keyOp = opKey(entry);
        const disk = merged.get(keyOp);
        const candidate = toPersistedRecord(entry);
        if (
          !disk ||
          candidate.updatedAt > disk.updatedAt ||
          (candidate.updatedAt === disk.updatedAt && candidate.revision >= disk.revision)
        ) {
          merged.set(keyOp, candidate);
        }
      }

      if (merged.size === 0) {
        storage.removeItem(storageKey);
        return;
      }
      storage.setItem(storageKey, JSON.stringify(Array.from(merged.values())));
    } catch {
      return;
    }
  };

  const initialUserId = options?.getCurrentUserId?.() ?? null;
  if (initialUserId) {
    syncStorageIntoMemoryForUser(initialUserId, true);
  }

  const snapshot = (): ScheduleAlarmSyncSnapshot => {
    const activeUserId = resolveActiveUserId(latestContext);
    const pending = activeUserId
      ? Array.from(entries.values()).filter((entry) => entry.userId === activeUserId)
      : Array.from(entries.values()).filter((entry) => entry.userId === initialUserId);
    return {
      pending,
      lastFailure:
        lastFailure && (!activeUserId || lastFailure.key.startsWith(`${activeUserId}:`))
          ? lastFailure
          : null,
    };
  };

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
    const activeUserId = resolveActiveUserId(latestContext);
    const currentNow = now();
    let earliestAt = Infinity;
    for (const entry of entries.values()) {
      if (activeUserId && entry.userId !== activeUserId) {
        continue;
      }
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
    const activeUserId = resolveActiveUserId(ctx);
    if (!activeUserId || entry.userId !== activeUserId) return;
    if (ctx.isEncryptedWorkspace?.(entry.workspaceId)) {
      entries.delete(key);
      markResolved(entry);
      persistForUser(entry.userId);
      emit();
      return;
    }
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
          markResolved(entry);
          persistForUser(entry.userId);
          return;
        }
        lastFailure = {
          key,
          reason: 'not_cloud_machine',
          error: 'Target machine is not an active cloud machine on the server',
          at: now(),
        };
        entries.delete(key);
        markResolved(entry);
        persistForUser(entry.userId);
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
        markResolved(entry);
        persistForUser(entry.userId);
      }
    } catch (error) {
      if (entries.get(key)?.revision !== entry.revision) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      const nextAttempt = entry.attempt + 1;
      const attemptTimestamp = now();
      if (nextAttempt >= maxAttempts) {
        lastFailure = {
          key,
          reason: 'max_retries_exceeded',
          error: message,
          at: attemptTimestamp,
        };
        entries.set(key, {
          ...entry,
          updatedAt: attemptTimestamp,
          attempt: nextAttempt,
          nextAttemptAt: Number.POSITIVE_INFINITY,
          awaitingReconnect: true,
          lastError: message,
        });
        persistForUser(entry.userId);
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
        updatedAt: attemptTimestamp,
        attempt: nextAttempt,
        nextAttemptAt: attemptTimestamp + delayMs,
        awaitingReconnect: false,
        lastError: message,
      });
      persistForUser(entry.userId);
    } finally {
      inFlight.delete(key);
      emit();
      scheduleNextRetry();
      const latest = entries.get(key);
      const postUserId = resolveActiveUserId(latestContext ?? ctx);
      if (
        latest &&
        postUserId === latest.userId &&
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
    const activeUserId = resolveActiveUserId(ctx);
    if (!activeUserId) {
      emit();
      return;
    }
    const hydrated = syncStorageIntoMemoryForUser(activeUserId, false);
    const currentNow = now();
    const runnable: ScheduleAlarmSyncEntry[] = [];
    let modified = hydrated;
    for (const [key, entry] of entries) {
      if (entry.userId !== activeUserId) {
        continue;
      }
      if (ctx.isEncryptedWorkspace?.(entry.workspaceId)) {
        entries.delete(key);
        markResolved(entry);
        persistForUser(activeUserId);
        modified = true;
        continue;
      }
      const catalogLoaded = ctx.isCatalogLoadedForWorkspace(entry.workspaceId);
      if (catalogLoaded) {
        if (!ctx.isCloudMachine(entry.workspaceId, entry.lodyMachineId)) {
          entries.delete(key);
          markResolved(entry);
          persistForUser(activeUserId);
          modified = true;
          continue;
        }
        if (!entry.cloudTargetConfirmed) {
          const confirmedEntry = { ...entry, cloudTargetConfirmed: true };
          entries.set(key, confirmedEntry);
          persistForUser(activeUserId);
          modified = true;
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
    if (modified) {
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
    if (!op.userId || !op.workspaceId) return;
    if (ctx.isEncryptedWorkspace?.(op.workspaceId)) {
      const key = entryKey(op);
      const existing = entries.get(key);
      if (existing) {
        entries.delete(key);
        markResolved(existing);
        persistForUser(op.userId);
        emit();
      }
      return;
    }
    const catalogLoaded = ctx.isCatalogLoadedForWorkspace(op.workspaceId);
    if (catalogLoaded && !ctx.isCloudMachine(op.workspaceId, op.lodyMachineId)) {
      const key = entryKey(op);
      const existing = entries.get(key);
      if (existing) {
        entries.delete(key);
        markResolved(existing);
        persistForUser(op.userId);
        emit();
      }
      return;
    }
    const key = entryKey(op);
    clearResolved(op);
    const createdAt = now();
    entries.set(key, {
      ...op,
      revision: nextRevision++,
      updatedAt: createdAt,
      attempt: 0,
      nextAttemptAt: 0,
      awaitingReconnect: false,
      cloudTargetConfirmed: catalogLoaded,
      lastError: null,
    });
    persistForUser(op.userId);
    emit();
    await flush(ctx);
  };

  const resetBackoffForOnlineRecovery = (ctx?: ScheduleAlarmDispatchContext) => {
    if (ctx) {
      latestContext = ctx;
    }
    const activeUserId = resolveActiveUserId(latestContext);
    if (!activeUserId) return;
    const hydrated = syncStorageIntoMemoryForUser(activeUserId, false);
    let changed = hydrated;
    for (const [key, entry] of entries) {
      if (entry.userId !== activeUserId) continue;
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
      persistForUser(activeUserId);
      emit();
    }
    if (latestContext) {
      void flush(latestContext);
    }
  };

  const wakeForWorkspaceCatalog = (workspaceId: string, ctx: ScheduleAlarmDispatchContext) => {
    latestContext = ctx;
    const activeUserId = resolveActiveUserId(ctx);
    if (!activeUserId) return;
    const hydrated = syncStorageIntoMemoryForUser(activeUserId, false);
    let changed = hydrated;
    for (const [key, entry] of entries) {
      if (entry.userId !== activeUserId) continue;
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
      persistForUser(activeUserId);
      emit();
    }
    void flush(ctx);
  };

  const notifyStorageChange = (ctx?: ScheduleAlarmDispatchContext) => {
    if (ctx) {
      latestContext = ctx;
    }
    const activeUserId = resolveActiveUserId(latestContext);
    if (!activeUserId) return;
    if (syncStorageIntoMemoryForUser(activeUserId, false)) {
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
    resolvedByUser.clear();
    inFlight.clear();
    latestContext = null;
  };

  return {
    enqueue,
    flush,
    resetBackoffForOnlineRecovery,
    wakeForWorkspaceCatalog,
    notifyStorageChange,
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

function isWorkspaceEncryptedInStore(
  store: { get: <T>(atom: { read: unknown } & T) => never },
  workspaceId: string
): boolean {
  const mode = (
    store as unknown as {
      get: (a: typeof workspaceContentModeAtom) => ReturnType<typeof workspaceContentModeAtom.read>;
    }
  ).get(workspaceContentModeAtom);
  return Boolean(
    mode &&
    mode.workspaceId === workspaceId &&
    mode.descriptor &&
    'contentMode' in mode.descriptor &&
    mode.descriptor.contentMode === 'e2ee'
  );
}

function getStoreAlarmCoordinator(store: {
  get: <V>(a: { init?: V }) => V;
  set: (a: typeof cloudMachineScheduleAlarmSyncSnapshotAtom, v: ScheduleAlarmSyncSnapshot) => void;
}): CoordinatorInstance {
  let existing = storeCoordinators.get(store);
  if (!existing) {
    existing = createCloudMachineScheduleAlarmCoordinator({
      storage: getBrowserLocalStorage(),
      getCurrentUserId: () =>
        (store as unknown as { get: (a: typeof userAtom) => { id?: string } | null }).get(userAtom)
          ?.id ?? null,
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
  const hasCloudAccount = Boolean(platform?.capabilities.has('cloudAccount'));
  const upsertMutation = hasCloudAccount
    ? useCloudMutation(cloudOperations.cloudMachines.upsertScheduleAlarm)
    : null;
  const deleteMutation = hasCloudAccount
    ? useCloudMutation(cloudOperations.cloudMachines.deleteScheduleAlarm)
    : null;
  const store = useStore();
  const ctxRef = useRef<ScheduleAlarmDispatchContext | null>(null);
  ctxRef.current =
    upsertMutation && deleteMutation
      ? {
          getCurrentUserId: () => store.get(userAtom)?.id ?? null,
          isEncryptedWorkspace: (workspaceId) =>
            isWorkspaceEncryptedInStore(store as never, workspaceId),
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
  return { store, ctxRef, hasCloudAccount };
}

export function useFlushPendingCloudMachineScheduleAlarms(): void {
  const { store, ctxRef, hasCloudAccount } = useScheduleAlarmDispatchContextRef();

  useEffect(() => {
    if (!hasCloudAccount) return;
    const coordinator = getStoreAlarmCoordinator(store as never);
    let prevCatalogState: WorkspaceCloudMachinesState = store.get(workspaceCloudMachinesStateAtom);
    let prevUserId: string | null = store.get(userAtom)?.id ?? null;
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
    const unsubUser = store.sub(userAtom, () => {
      const nextUserId = store.get(userAtom)?.id ?? null;
      if (nextUserId === prevUserId) return;
      prevUserId = nextUserId;
      if (ctxRef.current) {
        void coordinator.flush(ctxRef.current);
      }
    });
    const handleOnline = () => {
      if (ctxRef.current) {
        coordinator.resetBackoffForOnlineRecovery(ctxRef.current);
      }
    };
    const handleStorage = (event: StorageEvent) => {
      const activeUserId = store.get(userAtom)?.id ?? null;
      if (
        activeUserId &&
        event.key === getCloudMachinePendingAlarmStorageKey(activeUserId) &&
        ctxRef.current
      ) {
        coordinator.notifyStorageChange(ctxRef.current);
      }
    };
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', handleOnline);
      window.addEventListener('storage', handleStorage);
    }
    return () => {
      unsubCatalog();
      unsubUser();
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('online', handleOnline);
        window.removeEventListener('storage', handleStorage);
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
      userId?: string;
      isEncryptedWorkspace?: boolean;
      lodyMachineId: string;
      scheduleId: string;
      enabled: boolean;
      trigger: ScheduleTrigger;
      activeFrom: number;
    }): Promise<void> => {
      if (!hasCloudAccount || !ctxRef.current || !params.workspaceId) return;
      if (
        params.isEncryptedWorkspace ||
        isWorkspaceEncryptedInStore(store as never, params.workspaceId)
      ) {
        return;
      }
      const userId = params.userId ?? store.get(userAtom)?.id;
      if (!userId) return;
      await getStoreAlarmCoordinator(store as never).enqueue(
        {
          kind: 'upsert',
          userId,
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
      userId?: string;
      isEncryptedWorkspace?: boolean;
      lodyMachineId: string;
      scheduleId: string;
    }): Promise<void> => {
      if (!hasCloudAccount || !ctxRef.current || !params.workspaceId) return;
      if (
        params.isEncryptedWorkspace ||
        isWorkspaceEncryptedInStore(store as never, params.workspaceId)
      ) {
        return;
      }
      const userId = params.userId ?? store.get(userAtom)?.id;
      if (!userId) return;
      await getStoreAlarmCoordinator(store as never).enqueue(
        {
          kind: 'delete',
          userId,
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
