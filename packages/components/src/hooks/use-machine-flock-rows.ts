import { useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import {
  getMachineFlockDocId,
  machineFlockKeys,
  projectMachineAgentRow,
  readMachineFlockRowsFromFlock,
  serializeMachineFlockKey,
  type AcpCapabilityCacheEntry,
  type AcpCommandSummary,
  type AcpConfigOptionSummary,
  type AgentConfigCliType,
  type AgentConfigId,
  type AgentType,
  type BuiltinRuntimeOverrides,
  type CliType,
  type MachineFlockEvent,
  type MachineFlockRowFamily,
  type MachineFlockRow,
  type MachineFlockRowId,
  type MachineFlockRowMap,
  type MachineId,
  type ReadMachineFlockRowsOptions,
  type SessionGoalAction,
} from '@lody/shared';
import {
  applyMachineFlockRowEventsForMachineAtom,
  machineFlockRowsByWorkspaceAtom,
  setMachineFlockRowsForMachineAtom,
} from '@/atoms/machine-flock';
import { recordStreamsHttpFallback } from '@lody/shared/streams-transport-diagnostics';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { deferredPostHog } from '@/lib/deferred-posthog';
import { capturePostHogEvent } from '@/lib/posthog-analytics';
import { readinessBinding } from '@/lib/room-readiness';
import {
  getCanonicalWorkspaceDataTransport,
  isCanonicalUnsupportedError,
  type CanonicalDataWatchHandle,
  type CanonicalMachineFlockRow,
} from '../providers/canonical-app-server-registry';

type MachineFlockDocHandle = Awaited<ReturnType<WorkspaceRuntime['repo']['openFlockDoc']>>;
type MachineFlock = MachineFlockDocHandle['flock'];

/**
 * A Machine Flock's change stamp: a process-unique number that changes on
 * every change event. Every import and local write emits an event (Machine
 * Flocks have no auto-debounce), so an unchanged stamp means unchanged rows. It
 * replaces exporting and encoding the full version vector (~5ms per switch) for
 * the "is the materialized projection current" check. Stamps come from one
 * global sequence, so a reopened Flock instance can never repeat an old stamp.
 */
type MachineFlockVersion = number;

let machineFlockChangeSequence = 0;
const MACHINE_FLOCK_CHANGE_STAMPS = new WeakMap<object, { stamp: MachineFlockVersion }>();

/**
 * Starts counting a Flock's changes; held for the Flock's lifetime (handles are
 * cached per runtime). Registered when the handle opens, before any consumer
 * subscribes, so every later listener sees the stamp already advanced.
 */
function trackMachineFlockChanges(flock: MachineFlock): void {
  if (MACHINE_FLOCK_CHANGE_STAMPS.has(flock)) return;
  const subscribe = (flock as Partial<Pick<MachineFlock, 'subscribe'>>).subscribe;
  if (typeof subscribe !== 'function') return;
  const entry = { stamp: ++machineFlockChangeSequence };
  MACHINE_FLOCK_CHANGE_STAMPS.set(flock, entry);
  subscribe.call(flock, () => {
    entry.stamp = ++machineFlockChangeSequence;
  });
}

/** The Flock's current change stamp, or null when its changes cannot be observed. */
function readMachineFlockVersion(flock: MachineFlock): MachineFlockVersion | null {
  trackMachineFlockChanges(flock);
  return MACHINE_FLOCK_CHANGE_STAMPS.get(flock)?.stamp ?? null;
}
type MachineFlockRoomSubscription = Awaited<ReturnType<MachineFlockDocHandle['joinRoom']>>;

const EMPTY_MACHINE_FLOCK_ROWS = Object.freeze({}) as MachineFlockRowMap;

type MachineFlockRowsSyncEntry = {
  syncPromise: Promise<MachineFlockRowsSyncResult> | null;
};

type MachineFlockRowsSyncResult = {
  syncedRemote: boolean;
};

type MachineFlockRowsSnapshot = {
  rows:
    | MachineFlockRowMap
    | ((readOptions: ReadMachineFlockRowsOptions | undefined) => MachineFlockRowMap);
  mode?: 'replace' | 'merge';
  preserveExistingOnEmpty?: boolean;
  syncedRemote?: boolean;
  version?: MachineFlockVersion | null;
};

type UseMachineFlockRowsOptions = {
  syncRemote?: boolean;
  remoteMachineIds?: readonly (MachineId | string)[];
  readLocal?: boolean;
  families?: readonly MachineFlockRowFamily[];
  remoteSyncDelayMs?: number;
  /** Incrementing this forces a fresh local open/read after a failure. */
  retryKey?: number;
};

export type MachineFlockRowsByMachineIdsState = {
  rowsByMachineId: ReadonlyMap<MachineId, MachineFlockRowMap>;
  remoteSyncedMachineIds: ReadonlySet<MachineId>;
  localLoadedMachineIds: ReadonlySet<MachineId>;
  localFailedMachineIds: ReadonlySet<MachineId>;
};

type MachineFlockRemoteSyncRecord = {
  runtime: WorkspaceRuntime;
  store: MachineFlockRowsStore;
  workKey: string;
};

type MachineFlockLocalLoadRecord = {
  runtime: WorkspaceRuntime;
  store: MachineFlockRowsStore;
  workKey: string;
  status: 'loaded' | 'failed';
};

type MachineFlockRowsTask = {
  cancelled: boolean;
  cleanupFns: Set<() => void>;
  presenceAware: boolean;
  remoteEnabled: boolean;
  remoteScope: object;
  runtime: WorkspaceRuntime;
  store: MachineFlockRowsStore;
  workKey: string;
};

type MachineFlockRoomLease = {
  firstSyncedWithRemote: Promise<void>;
  release: () => void;
};

type SharedMachineFlockRoom = {
  refCount: number;
  subscription: MachineFlockRoomSubscription | null;
  subscriptionPromise: Promise<MachineFlockRoomSubscription>;
  firstSyncedWithRemote: Promise<void>;
  firstSyncSettled: boolean;
  freshCatchupPromise: Promise<void> | null;
  presenceAwareRefCount: number;
  presenceCatchupRequired: boolean;
  scopeByOwner: WeakMap<object, object>;
};

type MachineFlockRowsStore = ReturnType<typeof useStore>;

type SharedMachineFlockEvents = {
  refCountsByStore: Map<MachineFlockRowsStore, number>;
  unsubscribe: () => void;
};

// Materialized Flock versions are scoped by row-family projection. A document
// version alone is not enough: two consumers can read different families from
// the same machine at the same version. While a store holds the live event
// subscription, each materialized projection advances with those events and a
// later mount can skip the synchronous wasm scan.
const MACHINE_FLOCK_MATERIALIZED_VERSIONS = new WeakMap<
  MachineFlockRowsStore,
  Map<
    string,
    {
      readonly runtime: WorkspaceRuntime;
      readonly versionsByFamily: Map<string, MachineFlockVersion>;
    }
  >
>();

function hasMaterializedMachineFlockVersion(
  store: MachineFlockRowsStore,
  runtime: WorkspaceRuntime,
  cacheKey: string,
  familiesKey: string,
  version: MachineFlockVersion | null
): boolean {
  const entry = MACHINE_FLOCK_MATERIALIZED_VERSIONS.get(store)?.get(cacheKey);
  return (
    entry?.runtime === runtime &&
    version !== null &&
    entry.versionsByFamily.get(familiesKey) === version
  );
}

function hasMaterializedMachineFlockFamily(
  store: MachineFlockRowsStore,
  runtime: WorkspaceRuntime,
  cacheKey: string,
  familiesKey: string
): boolean {
  const entry = MACHINE_FLOCK_MATERIALIZED_VERSIONS.get(store)?.get(cacheKey);
  return entry?.runtime === runtime && entry.versionsByFamily.has(familiesKey);
}

function markMaterializedMachineFlockVersion(
  store: MachineFlockRowsStore,
  runtime: WorkspaceRuntime,
  cacheKey: string,
  familiesKey: string,
  version: MachineFlockVersion
): void {
  let byCacheKey = MACHINE_FLOCK_MATERIALIZED_VERSIONS.get(store);
  if (!byCacheKey) {
    byCacheKey = new Map();
    MACHINE_FLOCK_MATERIALIZED_VERSIONS.set(store, byCacheKey);
  }
  let entry = byCacheKey.get(cacheKey);
  if (!entry || entry.runtime !== runtime) {
    entry = { runtime, versionsByFamily: new Map() };
    byCacheKey.set(cacheKey, entry);
  }
  entry.versionsByFamily.set(familiesKey, version);
}

function advanceMaterializedMachineFlockVersions(
  store: MachineFlockRowsStore,
  runtime: WorkspaceRuntime,
  cacheKey: string,
  version: MachineFlockVersion | null
): void {
  if (version === null) return;
  const entry = MACHINE_FLOCK_MATERIALIZED_VERSIONS.get(store)?.get(cacheKey);
  if (!entry || entry.runtime !== runtime) return;
  for (const familiesKey of entry.versionsByFamily.keys()) {
    entry.versionsByFamily.set(familiesKey, version);
  }
}

const MACHINE_FLOCK_ROWS_SYNC_STATE = new Map<string, MachineFlockRowsSyncEntry>();
const SHARED_MACHINE_FLOCK_HANDLES = new WeakMap<
  object,
  Map<MachineId, Promise<MachineFlockDocHandle>>
>();
const SHARED_MACHINE_FLOCK_ROOMS = new WeakMap<
  WorkspaceRuntime,
  Map<MachineId, SharedMachineFlockRoom>
>();
const SHARED_MACHINE_FLOCK_ROOMS_BY_REPO = new WeakMap<
  object,
  Map<MachineId, SharedMachineFlockRoom>
>();
const SHARED_MACHINE_FLOCK_EVENTS = new WeakMap<
  WorkspaceRuntime,
  Map<MachineId, SharedMachineFlockEvents>
>();
const APPLIED_ACP_CAPABILITY_OVERRIDES = new WeakMap<
  object,
  Map<MachineId, Map<MachineFlockRowId, MachineFlockRow>>
>();
const RELEASED_MACHINE_FLOCK_REPOS = new WeakSet<object>();
const EMPTY_MACHINE_IDS = new Set<MachineId>();

// Releases per-runtime WeakMap caches so cached flock doc handles whose closures
// reference `runtime.repo` cannot form an uncollectable V8 WeakMap ephemeron cycle.
export function releaseMachineFlockRuntimeCaches(
  runtime: (Pick<WorkspaceRuntime, 'repo'> & Partial<WorkspaceRuntime>) | null | undefined
): void {
  if (!runtime) return;
  SHARED_MACHINE_FLOCK_ROOMS.delete(runtime as WorkspaceRuntime);
  SHARED_MACHINE_FLOCK_EVENTS.delete(runtime as WorkspaceRuntime);
  const repo = runtime.repo;
  if (!repo) return;
  RELEASED_MACHINE_FLOCK_REPOS.add(repo);
  const handlesByMachineId = SHARED_MACHINE_FLOCK_HANDLES.get(repo);
  if (handlesByMachineId) {
    handlesByMachineId.clear();
    SHARED_MACHINE_FLOCK_HANDLES.delete(repo);
  }
  SHARED_MACHINE_FLOCK_ROOMS_BY_REPO.delete(repo);
  APPLIED_ACP_CAPABILITY_OVERRIDES.delete(repo);
}
let machineFlockRowsPerfMeasureSeq = 0;

export const MACHINE_FLOCK_REMOTE_SYNC_RETRY_BASE_DELAY_MS = 1_000;
export const MACHINE_FLOCK_REMOTE_SYNC_RETRY_MAX_DELAY_MS = 60_000;

export function getMachineFlockRemoteSyncRetryDelayMs(failureCount: number): number {
  return Math.min(
    MACHINE_FLOCK_REMOTE_SYNC_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, failureCount - 1),
    MACHINE_FLOCK_REMOTE_SYNC_RETRY_MAX_DELAY_MS
  );
}

// One report per machine until a remote sync succeeds again. Every mounted
// consumer retries on its own backoff; without this a machine whose stream
// keeps failing would report once per consumer per retry.
const REPORTED_MACHINE_FLOCK_REMOTE_SYNC_FAILURES = new Set<string>();

function readErrorHttpStatus(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) return null;
  const { status, statusCode } = error as { status?: unknown; statusCode?: unknown };
  const value = typeof status === 'number' ? status : statusCode;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function reportMachineFlockRemoteSyncFailure(args: {
  cacheKey: string;
  workspaceId: string;
  machineId: MachineId;
  familiesKey: string;
  failureCount: number;
  retryDelayMs: number;
  error: unknown;
}): void {
  const firstReport = !REPORTED_MACHINE_FLOCK_REMOTE_SYNC_FAILURES.has(args.cacheKey);
  const log = firstReport ? console.warn : console.debug;
  log('[machine-flock] remote sync failed; keeping cached rows and retrying', {
    workspaceId: args.workspaceId,
    machineId: args.machineId,
    failureCount: args.failureCount,
    retryDelayMs: args.retryDelayMs,
    error: args.error,
  });
  if (!firstReport) return;
  REPORTED_MACHINE_FLOCK_REMOTE_SYNC_FAILURES.add(args.cacheKey);
  try {
    // Only low-cardinality fields: the raw error message can carry stream URLs.
    capturePostHogEvent(deferredPostHog, 'machine_flock/remote_sync_failed', {
      workspace_id: args.workspaceId,
      machine_id: args.machineId,
      families: args.familiesKey ? args.familiesKey.split('\0') : [],
      error_type: args.error instanceof Error ? args.error.name || 'Error' : typeof args.error,
      http_status: readErrorHttpStatus(args.error),
      online: typeof navigator === 'undefined' ? null : navigator.onLine,
    });
  } catch {
    // Analytics is side-effect-only: must never throw into product code.
  }
}

function clearMachineFlockRemoteSyncFailure(cacheKey: string): void {
  REPORTED_MACHINE_FLOCK_REMOTE_SYNC_FAILURES.delete(cacheKey);
}

function getPerformanceNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function recordMachineFlockRowsMeasure(label: string, startMs: number): void {
  const durationMs = getPerformanceNow() - startMs;
  if (typeof performance !== 'undefined' && typeof performance.measure === 'function') {
    try {
      performance.measure(`lody:${label}:${++machineFlockRowsPerfMeasureSeq}`, {
        start: startMs,
        duration: durationMs,
      });
    } catch {
      // Diagnostic-only mark; ignore unsupported performance APIs.
    }
  }
  if (durationMs >= 16) {
    console.debug(`[perf] ${label}`, { durationMs: Math.round(durationMs * 10) / 10 });
  }
}

function measureMachineFlockRowsSync<T>(label: string, fn: () => T): T {
  const startMs = getPerformanceNow();
  try {
    return fn();
  } finally {
    recordMachineFlockRowsMeasure(label, startMs);
  }
}

async function measureMachineFlockRowsAsync<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const startMs = getPerformanceNow();
  try {
    return await fn();
  } finally {
    recordMachineFlockRowsMeasure(label, startMs);
  }
}

// Mounted `useMachineFlockRowsByMachineIds` consumers register a listener per
// machine so an explicit re-sync can publish alongside the live room's
// incremental Flock events. Resync rows may be lazy: every listener checks its
// projection version before paying for a family-scoped Wasm scan.
type MachineFlockRowsListener = (snapshot: MachineFlockRowsSnapshot) => void;
const MACHINE_FLOCK_ROWS_LISTENERS = new Map<string, Set<MachineFlockRowsListener>>();

function subscribeMachineFlockRowsCache(
  cacheKey: string,
  listener: MachineFlockRowsListener
): () => void {
  let listeners = MACHINE_FLOCK_ROWS_LISTENERS.get(cacheKey);
  if (!listeners) {
    listeners = new Set();
    MACHINE_FLOCK_ROWS_LISTENERS.set(cacheKey, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = MACHINE_FLOCK_ROWS_LISTENERS.get(cacheKey);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      MACHINE_FLOCK_ROWS_LISTENERS.delete(cacheKey);
    }
  };
}

function notifyMachineFlockRowsCache(cacheKey: string, snapshot: MachineFlockRowsSnapshot): void {
  const listeners = MACHINE_FLOCK_ROWS_LISTENERS.get(cacheKey);
  if (!listeners) return;
  for (const listener of listeners) {
    listener(snapshot);
  }
}

function getMachineFlockRowsCacheKey(workspaceId: string, machineId: MachineId): string {
  return `${workspaceId}\0${machineId}`;
}

function getMachineFlockRowsSyncEntry(cacheKey: string): MachineFlockRowsSyncEntry {
  let entry = MACHINE_FLOCK_ROWS_SYNC_STATE.get(cacheKey);
  if (!entry) {
    entry = {
      syncPromise: null,
    };
    MACHINE_FLOCK_ROWS_SYNC_STATE.set(cacheKey, entry);
  }
  return entry;
}

function normalizeMachineId(machineId: MachineId | string | null | undefined): MachineId | null {
  const trimmed = typeof machineId === 'string' ? machineId.trim() : '';
  return trimmed ? (trimmed as MachineId) : null;
}

function normalizeMachineIds(machineIds: readonly (MachineId | string)[]): MachineId[] {
  return Array.from(
    new Set(
      machineIds
        .map((machineId) => normalizeMachineId(machineId))
        .filter((machineId): machineId is MachineId => machineId !== null)
    )
  ).sort();
}

function normalizeMachineFlockRowFamilies(
  families: readonly MachineFlockRowFamily[] | undefined
): MachineFlockRowFamily[] {
  return Array.from(new Set(families ?? [])).sort();
}

function isMachineFlockRoomBindingJoined(
  subscription: MachineFlockRoomSubscription | null
): boolean {
  if (!subscription) return false;
  const partial = subscription as Partial<MachineFlockRoomSubscription>;
  if (typeof partial.transportIds !== 'function' || typeof partial.subscription !== 'function') {
    return false;
  }
  return readinessBinding(subscription).status === 'joined';
}

export function hasActiveJoinedMachineFlockRoom(
  runtime: Pick<WorkspaceRuntime, 'repo' | 'workspaceId'> | null | undefined,
  machineId: MachineId | string | null | undefined
): boolean {
  const normalizedMachineId = normalizeMachineId(machineId);
  if (!runtime || !normalizedMachineId) return false;
  const roomsByMachineId =
    SHARED_MACHINE_FLOCK_ROOMS.get(runtime as WorkspaceRuntime) ??
    SHARED_MACHINE_FLOCK_ROOMS_BY_REPO.get(runtime.repo);
  const room = roomsByMachineId?.get(normalizedMachineId);
  return Boolean(room && room.refCount > 0 && isMachineFlockRoomBindingJoined(room.subscription));
}

function acquireMachineFlockRoom(
  runtime: WorkspaceRuntime,
  machineId: MachineId,
  owner: object,
  scope: object,
  presenceAware: boolean,
  joinRoom: () => Promise<MachineFlockRoomSubscription>,
  refreshRemote: () => Promise<void>
): MachineFlockRoomLease {
  let roomsByMachineId = SHARED_MACHINE_FLOCK_ROOMS.get(runtime);
  if (!roomsByMachineId) {
    roomsByMachineId = SHARED_MACHINE_FLOCK_ROOMS_BY_REPO.get(runtime.repo) ?? new Map();
    SHARED_MACHINE_FLOCK_ROOMS.set(runtime, roomsByMachineId);
  }
  if (runtime.repo && !SHARED_MACHINE_FLOCK_ROOMS_BY_REPO.has(runtime.repo)) {
    SHARED_MACHINE_FLOCK_ROOMS_BY_REPO.set(runtime.repo, roomsByMachineId);
  }

  let room = roomsByMachineId.get(machineId);
  if (!room) {
    const subscriptionPromise = joinRoom();
    room = {
      refCount: 0,
      subscription: null,
      subscriptionPromise,
      firstSyncedWithRemote: subscriptionPromise.then(async (subscription) => {
        await readinessBinding(subscription).firstSyncedWithRemote;
      }),
      firstSyncSettled: false,
      freshCatchupPromise: null,
      presenceAwareRefCount: 0,
      presenceCatchupRequired: false,
      scopeByOwner: new WeakMap(),
    };
    roomsByMachineId.set(machineId, room);
    const createdRoom = room;
    void subscriptionPromise.then(
      (subscription) => {
        createdRoom.subscription = subscription;
        if (createdRoom.refCount === 0) {
          if (roomsByMachineId.get(machineId) === createdRoom) {
            roomsByMachineId.delete(machineId);
          }
          subscription.unsubscribe();
        }
      },
      () => {
        if (roomsByMachineId.get(machineId) === createdRoom) {
          roomsByMachineId.delete(machineId);
        }
      }
    );
    void room.firstSyncedWithRemote.then(
      () => {
        createdRoom.firstSyncSettled = true;
      },
      () => {
        createdRoom.firstSyncSettled = true;
      }
    );
  }

  const previousScope = room.scopeByOwner.get(owner);
  let needsFreshCatchup =
    previousScope !== undefined && previousScope !== scope && room.firstSyncSettled;
  room.scopeByOwner.set(owner, scope);
  if (presenceAware) {
    const unjoinedSettledRoom =
      room.presenceAwareRefCount === 0 &&
      room.firstSyncSettled &&
      !isMachineFlockRoomBindingJoined(room.subscription);
    needsFreshCatchup ||=
      (room.presenceCatchupRequired && room.firstSyncSettled) || unjoinedSettledRoom;
    room.presenceAwareRefCount += 1;
    room.presenceCatchupRequired = false;
  }
  if (needsFreshCatchup && !room.freshCatchupPromise) {
    const freshCatchupPromise = refreshRemote()
      .catch((error: unknown) => {
        if (room.presenceAwareRefCount > 0) {
          room.presenceCatchupRequired = true;
        }
        throw error;
      })
      .finally(() => {
        if (room.freshCatchupPromise === freshCatchupPromise) {
          room.freshCatchupPromise = null;
        }
      });
    room.freshCatchupPromise = freshCatchupPromise;
  }
  room.refCount += 1;
  let released = false;
  return {
    // A second consumer can enter after the first consumer has started a
    // catch-up and cleared `presenceCatchupRequired`. It must still wait for
    // that same in-flight generation instead of reusing the room's old ready
    // promise.
    firstSyncedWithRemote: room.freshCatchupPromise ?? room.firstSyncedWithRemote,
    release: () => {
      if (released) return;
      released = true;
      if (presenceAware) {
        room.presenceAwareRefCount -= 1;
        if (room.presenceAwareRefCount === 0) {
          room.presenceCatchupRequired = true;
        }
      }
      room.refCount -= 1;
      if (room.refCount > 0) return;
      if (room.subscription) {
        if (roomsByMachineId.get(machineId) === room) {
          roomsByMachineId.delete(machineId);
        }
        room.subscription.unsubscribe();
      }
    },
  };
}

function acquireMachineFlockEvents(
  runtime: WorkspaceRuntime,
  machineId: MachineId,
  handle: MachineFlockDocHandle,
  store: MachineFlockRowsStore
): () => void {
  let eventsByMachineId = SHARED_MACHINE_FLOCK_EVENTS.get(runtime);
  if (!eventsByMachineId) {
    eventsByMachineId = new Map();
    SHARED_MACHINE_FLOCK_EVENTS.set(runtime, eventsByMachineId);
  }

  let sharedEvents = eventsByMachineId.get(machineId);
  if (!sharedEvents) {
    const refCountsByStore = new Map<MachineFlockRowsStore, number>();
    sharedEvents = {
      refCountsByStore,
      unsubscribe: handle.flock.subscribe((batch) => {
        const events = (batch as { events?: MachineFlockEvent[] }).events ?? [];
        if (events.length === 0) return;
        const cacheKey = getMachineFlockRowsCacheKey(runtime.workspaceId, machineId);
        const version = readMachineFlockVersion(handle.flock);
        for (const activeStore of refCountsByStore.keys()) {
          activeStore.set(applyMachineFlockRowEventsForMachineAtom, {
            workspaceId: runtime.workspaceId,
            machineId,
            events,
          });
          advanceMaterializedMachineFlockVersions(activeStore, runtime, cacheKey, version);
        }
      }),
    };
    eventsByMachineId.set(machineId, sharedEvents);
  }

  sharedEvents.refCountsByStore.set(store, (sharedEvents.refCountsByStore.get(store) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const nextRefCount = (sharedEvents.refCountsByStore.get(store) ?? 1) - 1;
    if (nextRefCount > 0) {
      sharedEvents.refCountsByStore.set(store, nextRefCount);
      return;
    }
    sharedEvents.refCountsByStore.delete(store);
    if (sharedEvents.refCountsByStore.size > 0) return;
    if (eventsByMachineId.get(machineId) === sharedEvents) {
      eventsByMachineId.delete(machineId);
    }
    sharedEvents.unsubscribe();
  };
}

async function syncMachineFlockRowsOnce(
  cacheKey: string,
  handle: MachineFlockDocHandle,
  options: { force?: boolean; engineOwned?: boolean } = {}
): Promise<MachineFlockRowsSyncResult> {
  const entry = getMachineFlockRowsSyncEntry(cacheKey);
  if (!options.force && entry.syncPromise) {
    return entry.syncPromise;
  }

  const syncPromise = measureMachineFlockRowsAsync('machine-flock:sync-once', async () => {
    // syncOnce resolves per-transport (loro-repo >=0.19). Selection, not
    // merging: `report.ok` is the AND over every attempted transport, so on a
    // dual-homed local machine doc a best-effort cloud failure would deny a
    // perfectly good local sync. Ask the cloud leg — the one that means
    // "reached a remote" — and treat a zero-transport (offline) report as
    // unconfirmed.
    recordStreamsHttpFallback('forced-sync');
    const report = await handle.syncOnce();
    if (options.engineOwned && report.ok && report.outcome === 'no-route')
      return { syncedRemote: true };
    const cloud = report.transports.find((transport) => transport.transportId === 'cloud');
    return {
      syncedRemote: cloud ? cloud.ok : report.transports.length > 0 && report.ok,
    };
  })
    .catch(() => {
      return {
        syncedRemote: false,
      };
    })
    .finally(() => {
      if (entry.syncPromise === syncPromise) {
        entry.syncPromise = null;
      }
    });

  entry.syncPromise = syncPromise;
  return syncPromise;
}

async function openMachineFlockDoc(
  runtime: Pick<WorkspaceRuntime, 'repo' | 'workspaceId'>,
  machineId: MachineId
): Promise<MachineFlockDocHandle> {
  if (RELEASED_MACHINE_FLOCK_REPOS.has(runtime.repo)) {
    return measureMachineFlockRowsAsync('machine-flock:open-doc', () =>
      runtime.repo.openFlockDoc(getMachineFlockDocId(runtime.workspaceId, machineId))
    ).then((handle) => {
      trackMachineFlockChanges(handle.flock);
      return handle;
    });
  }
  let handlesByMachineId = SHARED_MACHINE_FLOCK_HANDLES.get(runtime.repo);
  if (!handlesByMachineId) {
    handlesByMachineId = new Map();
    SHARED_MACHINE_FLOCK_HANDLES.set(runtime.repo, handlesByMachineId);
  }

  let handlePromise = handlesByMachineId.get(machineId);
  if (!handlePromise) {
    handlePromise = measureMachineFlockRowsAsync('machine-flock:open-doc', () =>
      runtime.repo.openFlockDoc(getMachineFlockDocId(runtime.workspaceId, machineId))
    ).then((handle) => {
      trackMachineFlockChanges(handle.flock);
      return handle;
    });
    handlesByMachineId.set(machineId, handlePromise);
  }

  try {
    return await handlePromise;
  } catch (error) {
    if (handlesByMachineId.get(machineId) === handlePromise) {
      handlesByMachineId.delete(machineId);
    }
    throw error;
  }
}

function readMachineFlockRowsSnapshot(
  handle: MachineFlockDocHandle,
  readOptions: ReadMachineFlockRowsOptions | undefined,
  reason: 'local' | 'remote' | 'resync'
): MachineFlockRowMap {
  return measureMachineFlockRowsSync(`machine-flock:read-${reason}`, () =>
    readMachineFlockRowsFromFlock(handle.flock, readOptions)
  );
}

function recordAppliedCapabilityOverride(
  runtime: Pick<WorkspaceRuntime, 'repo'>,
  machineId: MachineId,
  rowKey: MachineFlockRowId,
  row: MachineFlockRow
): void {
  let byMachine = APPLIED_ACP_CAPABILITY_OVERRIDES.get(runtime.repo);
  if (!byMachine) {
    byMachine = new Map();
    APPLIED_ACP_CAPABILITY_OVERRIDES.set(runtime.repo, byMachine);
  }
  let byRowKey = byMachine.get(machineId);
  if (!byRowKey) {
    byRowKey = new Map();
    byMachine.set(machineId, byRowKey);
  }
  const existing = byRowKey.get(rowKey);
  const existingFetchedAt = (existing?.value as { fetchedAt?: unknown } | undefined)?.fetchedAt;
  const incomingFetchedAt = (row.value as { fetchedAt?: unknown } | undefined)?.fetchedAt;
  if (
    existing &&
    typeof existingFetchedAt === 'number' &&
    typeof incomingFetchedAt === 'number' &&
    existingFetchedAt > incomingFetchedAt
  ) {
    return;
  }
  byRowKey.set(rowKey, row);
}

function mergeAppliedCapabilityOverrides(
  runtime: Pick<WorkspaceRuntime, 'repo'>,
  machineId: MachineId,
  readOptions: ReadMachineFlockRowsOptions | undefined,
  rows: MachineFlockRowMap
): MachineFlockRowMap {
  if (readOptions?.families && !readOptions.families.includes('acpCapability')) {
    return rows;
  }
  const overrides = APPLIED_ACP_CAPABILITY_OVERRIDES.get(runtime.repo)?.get(machineId);
  if (!overrides || overrides.size === 0) return rows;
  let result: MachineFlockRowMap | null = null;
  for (const [rowKey, overrideRow] of overrides) {
    const existing = rows[rowKey];
    const existingFetchedAt = (existing?.value as { fetchedAt?: unknown } | undefined)?.fetchedAt;
    const overrideFetchedAt = (overrideRow.value as { fetchedAt?: unknown } | undefined)?.fetchedAt;
    if (
      !existing ||
      (typeof overrideFetchedAt === 'number' &&
        typeof existingFetchedAt === 'number' &&
        overrideFetchedAt > existingFetchedAt)
    ) {
      result ??= { ...rows };
      result[rowKey] = overrideRow;
    }
  }
  return result ?? rows;
}

const CANONICAL_MACHINE_FLOCK_FAMILIES: ReadonlySet<string> = new Set([
  'agentConfig',
  'localProject',
  'dotlodyPath',
  'capability',
  'acpCapability',
  'providerSetup',
  'rateLimit',
]);

/**
 * Resolves the family list to pass to `Query::MachineFlock`:
 * - `undefined` / `[]`: `undefined` (all 7 canonical families).
 * - non-empty list with at least one canonical family: filtered canonical families.
 * - non-empty list with only non-canonical families (e.g. `sorbetStore`, `mcpReadiness`): `null`.
 */
function resolveCanonicalMachineFlockFamilies(
  families: readonly MachineFlockRowFamily[] | undefined
): readonly string[] | undefined | null {
  if (!families || families.length === 0) return undefined;
  const supported = families.filter((family) => CANONICAL_MACHINE_FLOCK_FAMILIES.has(family));
  return supported.length > 0 ? supported : null;
}

function projectCanonicalMachineFlockRows(
  entries: Iterable<CanonicalMachineFlockRow>
): MachineFlockRowMap {
  const map: MachineFlockRowMap = {};
  for (const entry of entries) {
    switch (entry.kind) {
      case 'agentConfig': {
        const key = machineFlockKeys.agentConfig(entry.id as AgentConfigId);
        map[serializeMachineFlockKey(key)] = {
          key,
          value: {
            id: entry.id,
            machineId: entry.machineId,
            name: entry.name,
            agentType: entry.agentType,
            cliType: entry.cliType,
            ...(entry.modelId !== undefined ? { modelId: entry.modelId } : {}),
            ...(entry.modeId !== undefined ? { modeId: entry.modeId } : {}),
            enabled: entry.enabled,
            hasAuth: entry.hasAuth,
            updatedAt: entry.updatedAtMs,
          },
        } as unknown as MachineFlockRow;
        break;
      }
      case 'localProject': {
        const key = machineFlockKeys.localProject(entry.id as never);
        map[serializeMachineFlockKey(key)] = {
          key,
          value: {
            id: entry.id,
            machineId: entry.machineId,
            name: entry.name,
            ...(entry.repoFullName !== undefined ? { repoFullName: entry.repoFullName } : {}),
            ...(entry.repoProvider !== undefined ? { repoProvider: entry.repoProvider } : {}),
            enabled: entry.enabled,
            archived: entry.archived,
            hasGit: entry.hasGit,
            updatedAt: entry.updatedAtMs,
          },
        } as unknown as MachineFlockRow;
        break;
      }
      case 'dotlodyPath': {
        const key = machineFlockKeys.dotlodyPath();
        map[serializeMachineFlockKey(key)] = {
          key,
          value: entry.relativePath,
        } as unknown as MachineFlockRow;
        break;
      }
      case 'acpCapability': {
        const key = machineFlockKeys.acpCapability(entry.id as AgentConfigId);
        const configOptions: AcpConfigOptionSummary[] | undefined = entry.configOptions?.map(
          (option) => {
            const options = (option.options ?? []).map((choice) => ({
              value: choice.value,
              name: choice.name,
              ...(choice.description !== undefined ? { description: choice.description } : {}),
            }));
            const isBoolean =
              options.length === 0 &&
              option.category !== 'model' &&
              (option.currentValue === 'true' || option.currentValue === 'false');
            return {
              id: option.id,
              name: option.name,
              ...(option.category !== undefined ? { category: option.category } : {}),
              type: isBoolean ? ('boolean' as const) : ('select' as const),
              currentValue: isBoolean
                ? option.currentValue === 'true'
                : (option.currentValue ?? options[0]?.value ?? ''),
              options,
            };
          }
        );
        const availableCommands: AcpCommandSummary[] | undefined = entry.availableCommands?.map(
          (cmd) => ({
            name: cmd.name,
            ...(cmd.description !== undefined ? { description: cmd.description } : {}),
          })
        );
        const value: AcpCapabilityCacheEntry = {
          cliType: entry.cliType as AgentConfigCliType,
          agentType: entry.agentType as AgentType,
          ...(entry.cacheVersion !== undefined ? { cacheVersion: entry.cacheVersion } : {}),
          ...(entry.provenance === 'runtime' ? { provenance: 'runtime' as const } : {}),
          ...(entry.sourceVersion !== undefined ? { sourceVersion: entry.sourceVersion } : {}),
          ...(entry.acknowledgedSteer !== undefined
            ? { acknowledgedSteer: entry.acknowledgedSteer }
            : {}),
          ...(entry.sessionFork !== undefined ? { sessionFork: entry.sessionFork } : {}),
          ...(entry.sessionTitle !== undefined ? { sessionTitle: entry.sessionTitle } : {}),
          ...(entry.systemPrompt !== undefined ? { systemPrompt: entry.systemPrompt } : {}),
          ...(entry.sessionForkWorktree !== undefined
            ? { sessionForkWorktree: entry.sessionForkWorktree }
            : {}),
          ...(entry.goalActions && entry.goalActions.length > 0
            ? { goalActions: [...entry.goalActions] as SessionGoalAction[] }
            : {}),
          modes: (entry.modes ?? []).map((mode) => ({
            id: mode.id,
            name: mode.name,
            ...(mode.description !== undefined ? { description: mode.description } : {}),
          })),
          models: (entry.models ?? []).map((model) => ({
            modelId: model.modelId,
            name: model.name,
            ...(model.description !== undefined ? { description: model.description } : {}),
          })),
          ...(configOptions !== undefined ? { configOptions } : {}),
          ...(availableCommands !== undefined ? { availableCommands } : {}),
          fetchedAt: entry.fetchedAt,
        };
        map[serializeMachineFlockKey(key)] = {
          key,
          value,
        } as unknown as MachineFlockRow;
        break;
      }
      case 'providerSetup': {
        const key = machineFlockKeys.providerSetup(entry.id as AgentConfigId);
        map[serializeMachineFlockKey(key)] = {
          key,
          value: {
            v: 1,
            id: entry.id as AgentConfigId,
            machineId: entry.machineId as MachineId,
            provider: entry.provider,
            config: {
              id: entry.id as AgentConfigId,
              machineId: entry.machineId as MachineId,
              name: entry.provider,
              agentType: entry.provider,
              cliType: 'builtin',
            },
            status: entry.status,
            ...(entry.failureCode !== undefined ? { failureCode: entry.failureCode } : {}),
            ...(entry.failureDetail !== undefined ? { failureDetail: entry.failureDetail } : {}),
            attempt: 1,
            createdAt: entry.updatedAtMs,
            updatedAt: entry.updatedAtMs,
          },
        } as unknown as MachineFlockRow;
        break;
      }
      case 'rateLimit': {
        const cliType = entry.cliType ?? entry.limitId;
        const key = entry.agentConfigId
          ? machineFlockKeys.rateLimit(entry.agentConfigId as AgentConfigId, cliType, entry.limitId)
          : machineFlockKeys.legacyRateLimit(cliType as CliType, entry.limitId);
        map[serializeMachineFlockKey(key)] = {
          key,
          value: {
            limitId: entry.limitId,
            status: entry.status,
            ...(entry.resetAtMs !== undefined
              ? {
                  resetAtMs: entry.resetAtMs,
                  resetsAtEpochSeconds: Math.round(entry.resetAtMs / 1000),
                }
              : {}),
            updatedAt: entry.updatedAtMs,
            windows: [],
          },
        } as unknown as MachineFlockRow;
        break;
      }
      case 'capability':
        break;
    }
  }
  return map;
}

/**
 * Merge a freshly returned ACP capability into the in-memory Machine Flock cache overlay
 * without touching `openFlockDoc` or performing any network I/O.
 */
export function applyRefreshedCapability(
  runtime: Pick<WorkspaceRuntime, 'repo' | 'workspaceId'> | null | undefined,
  machineId: MachineId | string | null | undefined,
  refreshedCapability:
    | {
        configId: AgentConfigId;
        value: AcpCapabilityCacheEntry;
        runtimeOverrides?: BuiltinRuntimeOverrides;
      }
    | null
    | undefined
): void {
  const normalizedMachineId = normalizeMachineId(machineId);
  if (!runtime || !normalizedMachineId || !refreshedCapability) return;
  const cacheKey = getMachineFlockRowsCacheKey(runtime.workspaceId, normalizedMachineId);
  const key = machineFlockKeys.acpCapability(refreshedCapability.configId);
  const rowKey = serializeMachineFlockKey(key);
  const row = { key, value: refreshedCapability.value };
  // Legacy configs expose the override and need its exact suffix for selector matching.
  const normalizedRow = refreshedCapability.runtimeOverrides ? row : projectMachineAgentRow(row);
  if (!normalizedRow) return;
  recordAppliedCapabilityOverride(runtime, normalizedMachineId, rowKey, normalizedRow);
  notifyMachineFlockRowsCache(cacheKey, {
    rows: { [rowKey]: normalizedRow },
    mode: 'merge',
  });
}

/**
 * Wait for an active live Machine Flock room's first sync (or active catch-up) within `timeoutMs`.
 * Returns true when the live room settled before the deadline; false when no live room exists,
 * the room sync failed, or waiting timed out / was aborted.
 */
export async function waitForActiveMachineFlockRoomSync(
  runtime: Pick<WorkspaceRuntime, 'repo' | 'workspaceId'> | null | undefined,
  machineId: MachineId | string | null | undefined,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<boolean> {
  const normalizedMachineId = normalizeMachineId(machineId);
  if (!runtime || !normalizedMachineId) return false;
  const signal = options.signal;
  if (signal?.aborted) return false;
  const roomsByMachineId =
    SHARED_MACHINE_FLOCK_ROOMS.get(runtime as WorkspaceRuntime) ??
    SHARED_MACHINE_FLOCK_ROOMS_BY_REPO.get(runtime.repo);
  const room = roomsByMachineId?.get(normalizedMachineId);
  if (!room || room.refCount <= 0) return false;
  const target = room.freshCatchupPromise ?? room.firstSyncedWithRemote;
  const timeoutMs = Math.max(1, options.timeoutMs ?? 10_000);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const outcome = await Promise.race([
      target.then(
        () => 'synced' as const,
        () => 'failed' as const
      ),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
      }),
      ...(signal
        ? [
            new Promise<'aborted'>((resolve) => {
              onAbort = () => resolve('aborted');
              signal.addEventListener('abort', onAbort, { once: true });
            }),
          ]
        : []),
    ]);
    return outcome === 'synced';
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort && signal) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Force a fresh remote sync of a single machine's flock doc and push the result
 * into any mounted `useMachineFlockRowsByMachineIds` consumers.
 *
 * The mounted hook normally keeps a live room joined. This remains the explicit
 * catch-up path after an acknowledged mutation, and also serves callers that do
 * not currently have a mounted Machine Flock consumer.
 *
 * A failed remote sync is not an error by default: the local rows were still
 * refreshed, and callers that resync after an already-acknowledged mutation
 * (settings, onboarding) must not report their own success as a failure. Pass
 * `requireRemoteSync` when the caller retries on a stale read.
 */
export async function resyncMachineFlockRows(
  runtime:
    | Pick<WorkspaceRuntime, 'repo' | 'workspaceId' | 'engineOwnsMachineFlocks'>
    | null
    | undefined,
  machineId: MachineId | string | null | undefined,
  options: {
    requireRemoteSync?: boolean;
    refreshedCapability?: {
      configId: AgentConfigId;
      value: AcpCapabilityCacheEntry;
      runtimeOverrides?: BuiltinRuntimeOverrides;
    };
  } = {}
): Promise<void> {
  const normalizedMachineId = normalizeMachineId(machineId);
  if (!runtime || !normalizedMachineId) return;
  applyRefreshedCapability(runtime, normalizedMachineId, options.refreshedCapability);
  const cacheKey = getMachineFlockRowsCacheKey(runtime.workspaceId, normalizedMachineId);
  const dataTransport = getCanonicalWorkspaceDataTransport(runtime.workspaceId);
  if (dataTransport?.watchMachineFlock) {
    let fallbackToFlock = false;
    try {
      let syncedRemote = false;
      let resolveFirst: (() => void) | null = null;
      const firstSnapshot = new Promise<void>((resolve) => {
        resolveFirst = resolve;
      });
      const watchHandle: CanonicalDataWatchHandle = await dataTransport.watchMachineFlock(
        normalizedMachineId,
        undefined,
        (event) => {
          if (event.kind === 'snapshot' || event.kind === 'replace') {
            syncedRemote = event.consistency === 'live';
            const projected = mergeAppliedCapabilityOverrides(
              runtime,
              normalizedMachineId,
              undefined,
              projectCanonicalMachineFlockRows(event.items)
            );
            notifyMachineFlockRowsCache(cacheKey, {
              rows: projected,
              mode: 'merge',
              preserveExistingOnEmpty: true,
              syncedRemote,
            });
            resolveFirst?.();
            resolveFirst = null;
          } else if (event.kind === 'closed' || event.kind === 'invalidated') {
            resolveFirst?.();
            resolveFirst = null;
          }
        }
      );
      try {
        await firstSnapshot;
      } finally {
        await watchHandle.close();
      }
      if (options.requireRemoteSync && !syncedRemote) {
        throw new Error(`Failed to sync Machine Flock rows for ${normalizedMachineId}`);
      }
      return;
    } catch (error) {
      if (!isCanonicalUnsupportedError(error)) {
        throw error;
      }
      fallbackToFlock = true;
    }
    if (!fallbackToFlock) return;
  }
  const handle = await openMachineFlockDoc(runtime, normalizedMachineId);
  const syncResult = await syncMachineFlockRowsOnce(cacheKey, handle, {
    force: true,
    engineOwned: runtime.engineOwnsMachineFlocks === true,
  });
  const version = readMachineFlockVersion(handle.flock);
  notifyMachineFlockRowsCache(cacheKey, {
    rows: (readOptions) =>
      mergeAppliedCapabilityOverrides(
        runtime,
        normalizedMachineId,
        readOptions,
        readMachineFlockRowsSnapshot(handle, readOptions, 'resync')
      ),
    mode: 'merge',
    preserveExistingOnEmpty: true,
    syncedRemote: syncResult.syncedRemote,
    version,
  });
  if (options.requireRemoteSync && !syncResult.syncedRemote) {
    throw new Error(`Failed to sync Machine Flock rows for ${normalizedMachineId}`);
  }
}

export function useMachineFlockRows(
  machineId: MachineId | string | null | undefined,
  options: UseMachineFlockRowsOptions = {}
): MachineFlockRowMap {
  const normalizedMachineId = useMemo(() => normalizeMachineId(machineId), [machineId]);
  const machineIds = useMemo(
    () => (normalizedMachineId ? [normalizedMachineId] : []),
    [normalizedMachineId]
  );
  const rowsByMachineId = useMachineFlockRowsByMachineIds(machineIds, options);
  return normalizedMachineId
    ? (rowsByMachineId.get(normalizedMachineId) ?? EMPTY_MACHINE_FLOCK_ROWS)
    : EMPTY_MACHINE_FLOCK_ROWS;
}

export function useMachineFlockRowsByMachineIds(
  machineIds: readonly (MachineId | string)[],
  options: UseMachineFlockRowsOptions = {}
): ReadonlyMap<MachineId, MachineFlockRowMap> {
  return useMachineFlockRowsByMachineIdsState(machineIds, options).rowsByMachineId;
}

export function useMachineFlockRowsByMachineIdsState(
  machineIds: readonly (MachineId | string)[],
  options: UseMachineFlockRowsOptions = {}
): MachineFlockRowsByMachineIdsState {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const machineFlockRowsStore = useStore();
  const machineFlockRowsByWorkspace = useAtomValue(machineFlockRowsByWorkspaceAtom);
  const setMachineFlockRowsForMachine = useSetAtom(setMachineFlockRowsForMachineAtom);
  const syncRemote = options.syncRemote ?? true;
  const readLocal = options.readLocal ?? true;
  const remoteSyncDelayMs = Math.max(0, options.remoteSyncDelayMs ?? 0);
  const retryKey = options.retryKey ?? 0;
  const familiesKey = useMemo(
    () => normalizeMachineFlockRowFamilies(options.families).join('\0'),
    [options.families]
  );
  const readOptions = useMemo<ReadMachineFlockRowsOptions | undefined>(
    () =>
      familiesKey ? { families: familiesKey.split('\0') as MachineFlockRowFamily[] } : undefined,
    [familiesKey]
  );
  const normalizedMachineIdsKey = useMemo(
    () => normalizeMachineIds(machineIds).join('\0'),
    [machineIds]
  );
  const normalizedMachineIds = useMemo(
    () => (normalizedMachineIdsKey ? (normalizedMachineIdsKey.split('\0') as MachineId[]) : []),
    [normalizedMachineIdsKey]
  );
  const normalizedRemoteMachineIdsKey = useMemo(
    () =>
      options.remoteMachineIds === undefined
        ? '*'
        : normalizeMachineIds(options.remoteMachineIds).join('\0'),
    [options.remoteMachineIds]
  );
  const normalizedRemoteMachineIds = useMemo(
    () =>
      normalizedRemoteMachineIdsKey === '*'
        ? null
        : new Set(
            normalizedRemoteMachineIdsKey
              ? (normalizedRemoteMachineIdsKey.split('\0') as MachineId[])
              : []
          ),
    [normalizedRemoteMachineIdsKey]
  );
  const remoteSyncOwner = useMemo(() => ({}), []);
  const activeTasksRef = useRef(new Map<MachineId, MachineFlockRowsTask>());
  const [remoteSyncState, setRemoteSyncState] = useState<
    ReadonlyMap<MachineId, MachineFlockRemoteSyncRecord>
  >(() => new Map());
  const [localLoadState, setLocalLoadState] = useState<
    ReadonlyMap<MachineId, MachineFlockLocalLoadRecord>
  >(() => new Map());
  useEffect(() => {
    const activeTasks = activeTasksRef.current;
    const stopTask = (task: MachineFlockRowsTask): void => {
      if (task.cancelled) return;
      task.cancelled = true;
      for (const cleanup of task.cleanupFns) {
        cleanup();
      }
      task.cleanupFns.clear();
    };
    const clearRemoteSynced = (machineId: MachineId): void => {
      setRemoteSyncState((previous) => {
        if (!previous.has(machineId)) return previous;
        const next = new Map(previous);
        next.delete(machineId);
        return next;
      });
    };
    const clearLocalLoad = (machineId: MachineId): void => {
      setLocalLoadState((previous) => {
        if (!previous.has(machineId)) return previous;
        const next = new Map(previous);
        next.delete(machineId);
        return next;
      });
    };

    const desiredMachineIds = new Set(normalizedMachineIds);
    for (const [machineId, task] of activeTasks) {
      if (runtime && desiredMachineIds.has(machineId)) continue;
      stopTask(task);
      activeTasks.delete(machineId);
      clearRemoteSynced(machineId);
      clearLocalLoad(machineId);
    }

    if (!runtime) return;

    for (const machineId of normalizedMachineIds) {
      const cacheKey = getMachineFlockRowsCacheKey(runtime.workspaceId, machineId);
      const remoteEnabled = syncRemote && (normalizedRemoteMachineIds?.has(machineId) ?? true);
      const presenceAware = normalizedRemoteMachineIds !== null;
      const workKey = `${familiesKey}\0${readLocal ? 'read-local' : 'skip-local'}\0${
        remoteEnabled ? 'remote' : 'local'
      }\0${presenceAware ? 'presence-aware' : 'unscoped'}\0${remoteSyncDelayMs}\0${retryKey}`;
      const previousTask = activeTasks.get(machineId);
      if (
        previousTask?.runtime === runtime &&
        previousTask.store === machineFlockRowsStore &&
        previousTask.workKey === workKey &&
        !previousTask.cancelled
      ) {
        continue;
      }

      const remoteScope =
        previousTask?.runtime === runtime &&
        previousTask.remoteEnabled === remoteEnabled &&
        previousTask.presenceAware === presenceAware
          ? previousTask.remoteScope
          : {};
      if (previousTask) {
        stopTask(previousTask);
      }
      clearRemoteSynced(machineId);
      clearLocalLoad(machineId);

      const task: MachineFlockRowsTask = {
        cancelled: false,
        cleanupFns: new Set(),
        presenceAware,
        remoteEnabled,
        remoteScope,
        runtime,
        store: machineFlockRowsStore,
        workKey,
      };
      activeTasks.set(machineId, task);

      const addCleanup = (cleanup: () => void): void => {
        if (task.cancelled) {
          cleanup();
          return;
        }
        task.cleanupFns.add(cleanup);
      };
      const isCurrent = (): boolean =>
        !task.cancelled && activeTasksRef.current.get(machineId) === task;
      const markRemoteSynced = (): void => {
        if (!isCurrent()) return;
        setRemoteSyncState((previous) => {
          const current = previous.get(machineId);
          if (
            current?.runtime === runtime &&
            current.store === machineFlockRowsStore &&
            current.workKey === workKey
          ) {
            return previous;
          }
          const next = new Map(previous);
          next.set(machineId, { runtime, store: machineFlockRowsStore, workKey });
          return next;
        });
      };
      const markLocalLoad = (status: 'loaded' | 'failed'): void => {
        if (!isCurrent()) return;
        setLocalLoadState((previous) => {
          const current = previous.get(machineId);
          if (
            current?.runtime === runtime &&
            current.store === machineFlockRowsStore &&
            current.workKey === workKey &&
            current.status === status
          ) {
            return previous;
          }
          const next = new Map(previous);
          next.set(machineId, { runtime, store: machineFlockRowsStore, workKey, status });
          return next;
        });
      };
      const publishSnapshot = (snapshot: MachineFlockRowsSnapshot): void => {
        if (!isCurrent()) return;
        if (
          typeof snapshot.version === 'number' &&
          hasMaterializedMachineFlockVersion(
            machineFlockRowsStore,
            runtime,
            cacheKey,
            familiesKey,
            snapshot.version
          )
        ) {
          if (snapshot.syncedRemote) markRemoteSynced();
          return;
        }
        const rows =
          typeof snapshot.rows === 'function' ? snapshot.rows(readOptions) : snapshot.rows;
        setMachineFlockRowsForMachine({
          workspaceId: runtime.workspaceId,
          machineId,
          rows,
          mode: snapshot.mode,
          preserveExistingOnEmpty: snapshot.preserveExistingOnEmpty,
        });
        if (typeof snapshot.version === 'number') {
          markMaterializedMachineFlockVersion(
            machineFlockRowsStore,
            runtime,
            cacheKey,
            familiesKey,
            snapshot.version
          );
        }
        if (snapshot.syncedRemote) {
          markRemoteSynced();
        }
      };

      void (async () => {
        addCleanup(subscribeMachineFlockRowsCache(cacheKey, publishSnapshot));

        const canonicalFamilies = resolveCanonicalMachineFlockFamilies(readOptions?.families);
        const dataTransport =
          canonicalFamilies !== null
            ? getCanonicalWorkspaceDataTransport(runtime.workspaceId)
            : null;
        if (dataTransport && canonicalFamilies !== null) {
          let fallbackToFlock = false;
          try {
            const entriesByKey = new Map<string, CanonicalMachineFlockRow>();
            const keysById = new Map<string, Set<string>>();
            const rowKey = (entry: CanonicalMachineFlockRow) => `${entry.kind}:${entry.id}`;
            const putEntry = (entry: CanonicalMachineFlockRow) => {
              const key = rowKey(entry);
              entriesByKey.set(key, entry);
              let keys = keysById.get(entry.id);
              if (!keys) {
                keys = new Set();
                keysById.set(entry.id, keys);
              }
              keys.add(key);
            };
            const removeById = (id: string) => {
              if (entriesByKey.delete(id)) {
                const colonIdx = id.indexOf(':');
                if (colonIdx !== -1) {
                  const bareId = id.slice(colonIdx + 1);
                  const keys = keysById.get(bareId);
                  if (keys) {
                    keys.delete(id);
                    if (keys.size === 0) keysById.delete(bareId);
                  }
                }
              }
              const keys = keysById.get(id);
              if (!keys) return;
              keysById.delete(id);
              for (const key of keys) entriesByKey.delete(key);
            };
            const publishCanonical = (syncedRemote: boolean) => {
              if (!isCurrent()) return;
              const projected = mergeAppliedCapabilityOverrides(
                runtime,
                machineId,
                readOptions,
                projectCanonicalMachineFlockRows(entriesByKey.values())
              );
              publishSnapshot({
                rows: projected,
                mode: 'merge',
                preserveExistingOnEmpty: true,
                syncedRemote,
              });
              if (readLocal) markLocalLoad('loaded');
            };

            const canonicalRetryDelays = [250, 750, 2_000, 5_000] as const;
            let canonicalRetryAttempt = 0;
            let canonicalRetryTimer: ReturnType<typeof setTimeout> | null = null;
            let activeWatchHandle: { close(): void | Promise<void> } | null = null;
            const closeActiveWatch = () => {
              const handle = activeWatchHandle;
              activeWatchHandle = null;
              if (handle) void handle.close();
            };
            const clearCanonicalRetry = () => {
              if (canonicalRetryTimer !== null) {
                clearTimeout(canonicalRetryTimer);
                canonicalRetryTimer = null;
              }
            };
            addCleanup(() => {
              clearCanonicalRetry();
              closeActiveWatch();
            });
            const isUnauthorizedReason = (reason?: string) =>
              typeof reason === 'string' &&
              /\bunauthorized\b|\bforbidden\b|\boutside the window scope\b|\brevoked\b/i.test(
                reason
              );
            const isPermanentOpenError = (error: unknown) => {
              const code =
                error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
              return (
                code === 'unauthorized' ||
                code === 'forbidden' ||
                isCanonicalUnsupportedError(error) ||
                (error instanceof Error && isUnauthorizedReason(error.message))
              );
            };
            const scheduleCanonicalReopen = (immediate = false): void => {
              const attempt = immediate
                ? 0
                : Math.min(canonicalRetryAttempt, canonicalRetryDelays.length - 1);
              canonicalRetryAttempt += 1;
              canonicalRetryTimer = setTimeout(() => {
                canonicalRetryTimer = null;
                void openCanonicalWatch().catch((error: unknown) => {
                  if (!isCurrent()) return;
                  if (readLocal) markLocalLoad('failed');
                  if (!isPermanentOpenError(error)) scheduleCanonicalReopen();
                });
              }, canonicalRetryDelays[attempt]);
            };
            const openCanonicalWatch = async (): Promise<void> => {
              if (!isCurrent()) return;
              clearCanonicalRetry();
              closeActiveWatch();
              let watchClosed = false;
              const watchHandle = await dataTransport.watchMachineFlock(
                machineId,
                canonicalFamilies,
                (event) => {
                  if (!isCurrent() || watchClosed) return;
                  switch (event.kind) {
                    case 'snapshot':
                    case 'replace':
                      canonicalRetryAttempt = 0;
                      entriesByKey.clear();
                      keysById.clear();
                      for (const item of event.items) putEntry(item);
                      publishCanonical(event.consistency === 'live');
                      break;
                    case 'upsert':
                      for (const item of event.items) putEntry(item);
                      publishCanonical(false);
                      break;
                    case 'remove':
                      for (const id of event.ids) removeById(id);
                      publishCanonical(false);
                      break;
                    case 'closed': {
                      watchClosed = true;
                      closeActiveWatch();
                      if (isUnauthorizedReason(event.reason)) {
                        if (readLocal) markLocalLoad('failed');
                        break;
                      }
                      scheduleCanonicalReopen(event.reason === 'scope_rebound');
                      break;
                    }
                    case 'invalidated':
                      watchClosed = true;
                      closeActiveWatch();
                      if (readLocal) markLocalLoad('failed');
                      break;
                  }
                }
              );
              if (!isCurrent() || watchClosed) {
                void watchHandle.close();
                return;
              }
              activeWatchHandle = watchHandle;
            };
            await openCanonicalWatch();
            return;
          } catch (error) {
            if (!isCurrent()) return;
            if (!isCanonicalUnsupportedError(error)) {
              throw error;
            }
            fallbackToFlock = true;
          }
          if (!fallbackToFlock) return;
        }

        const handle = await openMachineFlockDoc(runtime, machineId);
        if (!isCurrent()) return;

        const localVersion = readMachineFlockVersion(handle.flock);
        if (
          readLocal &&
          !hasMaterializedMachineFlockVersion(
            machineFlockRowsStore,
            runtime,
            cacheKey,
            familiesKey,
            localVersion
          )
        ) {
          publishSnapshot({
            rows: mergeAppliedCapabilityOverrides(
              runtime,
              machineId,
              readOptions,
              readMachineFlockRowsSnapshot(handle, readOptions, 'local')
            ),
            mode: 'merge',
            preserveExistingOnEmpty: true,
          });
        }
        addCleanup(acquireMachineFlockEvents(runtime, machineId, handle, machineFlockRowsStore));
        // Record the version only after the subscription is held, so an event
        // cannot land between the snapshot and the live tail.
        if (!isCurrent()) return;
        if (readLocal) {
          if (localVersion !== null) {
            markMaterializedMachineFlockVersion(
              machineFlockRowsStore,
              runtime,
              cacheKey,
              familiesKey,
              localVersion
            );
          }
          markLocalLoad('loaded');
        }

        if (!remoteEnabled) return;
        let remoteSyncTimer: ReturnType<typeof setTimeout> | null = null;
        addCleanup(() => {
          if (remoteSyncTimer !== null) {
            clearTimeout(remoteSyncTimer);
          }
        });
        let remoteSyncFailureCount = 0;
        const runRemoteSync = (): void => {
          remoteSyncTimer = null;
          if (!isCurrent()) return;
          let roomLease: MachineFlockRoomLease | null = null;
          void (async () => {
            roomLease = acquireMachineFlockRoom(
              runtime,
              machineId,
              remoteSyncOwner,
              remoteScope,
              presenceAware,
              () => handle.joinRoom(),
              async () => {
                const result = await syncMachineFlockRowsOnce(cacheKey, handle, {
                  engineOwned: runtime.engineOwnsMachineFlocks === true,
                });
                if (!result.syncedRemote) {
                  throw new Error(`Failed to sync Machine Flock rows for ${machineId}`);
                }
              }
            );
            addCleanup(roomLease.release);
            if (!isCurrent()) return;
            // Dual-homed rooms reject the merged `firstSyncedWithRemote`;
            // readiness is the selected binding's first sync.
            await roomLease.firstSyncedWithRemote;
            if (!isCurrent()) return;
            const remoteVersion = readMachineFlockVersion(handle.flock);
            if (
              !hasMaterializedMachineFlockVersion(
                machineFlockRowsStore,
                runtime,
                cacheKey,
                familiesKey,
                remoteVersion
              )
            ) {
              publishSnapshot({
                rows: mergeAppliedCapabilityOverrides(
                  runtime,
                  machineId,
                  readOptions,
                  readMachineFlockRowsSnapshot(handle, readOptions, 'remote')
                ),
                mode: 'merge',
                preserveExistingOnEmpty: true,
              });
              if (remoteVersion !== null) {
                markMaterializedMachineFlockVersion(
                  machineFlockRowsStore,
                  runtime,
                  cacheKey,
                  familiesKey,
                  remoteVersion
                );
              }
            }
            markRemoteSynced();
            remoteSyncFailureCount = 0;
            clearMachineFlockRemoteSyncFailure(cacheKey);
          })().catch((error: unknown) => {
            if (!isCurrent()) return;
            // A failed join or first sync never settles again on its own, and
            // the effect skips an unchanged task, so without a retry here the
            // machine would keep only its cached rows until a remount.
            // Drop this attempt's lease now so a dead room is not kept alive
            // (and reused) until the retry fires.
            if (roomLease) {
              task.cleanupFns.delete(roomLease.release);
              roomLease.release();
            }
            remoteSyncFailureCount += 1;
            const retryDelayMs = getMachineFlockRemoteSyncRetryDelayMs(remoteSyncFailureCount);
            reportMachineFlockRemoteSyncFailure({
              cacheKey,
              workspaceId: runtime.workspaceId,
              machineId,
              familiesKey,
              failureCount: remoteSyncFailureCount,
              retryDelayMs,
              error,
            });
            remoteSyncTimer = setTimeout(runRemoteSync, retryDelayMs);
          });
        };
        if (remoteSyncDelayMs > 0) {
          remoteSyncTimer = setTimeout(runRemoteSync, remoteSyncDelayMs);
        } else {
          runRemoteSync();
        }
      })().catch(() => {
        // Keep the last known shared rows on transient open/read failures.
        // Explicit flock events and local writes are still allowed to delete rows.
        if (!isCurrent()) return;
        markLocalLoad('failed');
        stopTask(task);
        activeTasks.delete(machineId);
        clearRemoteSynced(machineId);
      });
    }
  }, [
    familiesKey,
    machineFlockRowsStore,
    normalizedMachineIds,
    normalizedRemoteMachineIds,
    readLocal,
    readOptions,
    remoteSyncDelayMs,
    remoteSyncOwner,
    retryKey,
    runtime,
    setMachineFlockRowsForMachine,
    syncRemote,
  ]);
  useEffect(
    () => () => {
      for (const task of activeTasksRef.current.values()) {
        task.cancelled = true;
        for (const cleanup of task.cleanupFns) {
          cleanup();
        }
      }
      activeTasksRef.current.clear();
    },
    []
  );

  const rowsByMachineId = useMemo(() => {
    const rowsByMachine = new Map<MachineId, MachineFlockRowMap>();
    if (!runtime) return rowsByMachine;
    const workspaceRows = machineFlockRowsByWorkspace[String(runtime.workspaceId)] ?? {};
    for (const machineId of normalizedMachineIds) {
      rowsByMachine.set(machineId, workspaceRows[String(machineId)] ?? EMPTY_MACHINE_FLOCK_ROWS);
    }
    return rowsByMachine;
  }, [machineFlockRowsByWorkspace, normalizedMachineIds, runtime]);
  const remoteSyncedMachineIds = useMemo(() => {
    if (!runtime) return EMPTY_MACHINE_IDS;
    const synced = new Set<MachineId>();
    const presenceAware = normalizedRemoteMachineIds !== null;
    for (const machineId of normalizedMachineIds) {
      const remoteEnabled = syncRemote && (normalizedRemoteMachineIds?.has(machineId) ?? true);
      if (!remoteEnabled) continue;
      const workKey = `${familiesKey}\0${readLocal ? 'read-local' : 'skip-local'}\0remote\0${
        presenceAware ? 'presence-aware' : 'unscoped'
      }\0${remoteSyncDelayMs}\0${retryKey}`;
      const record = remoteSyncState.get(machineId);
      if (
        record?.runtime === runtime &&
        record.store === machineFlockRowsStore &&
        record.workKey === workKey
      ) {
        synced.add(machineId);
      }
    }
    return synced.size > 0 ? synced : EMPTY_MACHINE_IDS;
  }, [
    familiesKey,
    machineFlockRowsStore,
    normalizedMachineIds,
    normalizedRemoteMachineIds,
    readLocal,
    remoteSyncDelayMs,
    remoteSyncState,
    retryKey,
    runtime,
    syncRemote,
  ]);
  const { localLoadedMachineIds, localFailedMachineIds } = useMemo(() => {
    if (!runtime || !readLocal) {
      return { localLoadedMachineIds: EMPTY_MACHINE_IDS, localFailedMachineIds: EMPTY_MACHINE_IDS };
    }
    const loaded = new Set<MachineId>();
    const failed = new Set<MachineId>();
    const presenceAware = normalizedRemoteMachineIds !== null;
    for (const machineId of normalizedMachineIds) {
      const remoteEnabled = syncRemote && (normalizedRemoteMachineIds?.has(machineId) ?? true);
      const workKey = `${familiesKey}\0read-local\0${
        remoteEnabled ? 'remote' : 'local'
      }\0${presenceAware ? 'presence-aware' : 'unscoped'}\0${remoteSyncDelayMs}\0${retryKey}`;
      const record = localLoadState.get(machineId);
      if (
        record?.runtime === runtime &&
        record.store === machineFlockRowsStore &&
        record.workKey === workKey
      ) {
        if (record.status === 'loaded') loaded.add(machineId);
        else failed.add(machineId);
        continue;
      }
      const cacheKey = getMachineFlockRowsCacheKey(runtime.workspaceId, machineId);
      if (
        hasMaterializedMachineFlockFamily(machineFlockRowsStore, runtime, cacheKey, familiesKey)
      ) {
        loaded.add(machineId);
      }
    }
    return {
      localLoadedMachineIds: loaded.size > 0 ? loaded : EMPTY_MACHINE_IDS,
      localFailedMachineIds: failed.size > 0 ? failed : EMPTY_MACHINE_IDS,
    };
  }, [
    familiesKey,
    localLoadState,
    machineFlockRowsStore,
    normalizedMachineIds,
    normalizedRemoteMachineIds,
    readLocal,
    remoteSyncDelayMs,
    retryKey,
    runtime,
    syncRemote,
  ]);

  return useMemo(
    () => ({
      rowsByMachineId,
      remoteSyncedMachineIds,
      localLoadedMachineIds,
      localFailedMachineIds,
    }),
    [localFailedMachineIds, localLoadedMachineIds, remoteSyncedMachineIds, rowsByMachineId]
  );
}
