import { createStreamsAttribution } from '@lody/shared/streams-attribution';
import { cliStreamsHost } from '@/utils/streams-attribution';
import { createHash } from 'node:crypto';
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  ManagedRuntime,
  Option,
  Queue,
  Scope,
  Semaphore,
  Stream,
} from 'effect';
import { decodeBatch } from '@loro-dev/roost';
import type { PayloadProtectionProvider } from '@loro-dev/streams-crdt';
import {
  DurableReleaseFailure,
  StreamsAuth,
  makeDurableStream,
  type ExplicitDurableAdapter,
  type ExplicitDurablePersistence,
  type ExplicitDurableStream,
  type ExplicitDurableSubscription,
  type StreamsWebSocketOptions,
} from '@loro-dev/streams-crdt/effect';
import type {
  BatchReceiptEntry,
  ExplicitSyncScope,
  RoostNativeClient,
  RoostNodeStream,
} from '@loro-dev/roost-node';
import {
  LORO_STREAMS_BUCKET_ID,
  ROOST_STREAM_MAX_BATCH_PLAINTEXT_BYTES,
  createLoroStreamUrl,
  createLoroStreamsWebSocketAuth,
  decodeRoostDownloadCursor,
  encodeRoostDownloadCursor,
  getLoroSessionHistoryStreamId,
  getLoroStreamsShardUrls,
  isOutdatedRoostDownloadState,
  loroStreamsWebSocketOptions,
  outdatedRoostCursorSawStream,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { formatErrorMessage } from '@/utils/format-error';
import { getCliHttpFetch } from '@/utils/http-transport';
import type { Logger } from '@/utils/logger';
import {
  ROOST_HISTORY_GENERATION_NEXT_KEY,
  RoostHistoryGeneration,
} from './roost-history-generation';
import { acquireRoostStreamsSyncOwner } from './roost-node-session';

export const ROOST_STREAMS_EXPLICIT_CURSOR_TABLE = 'lody_streams_explicit_cursor_v1';
export const ROOST_STREAMS_EXPLICIT_SYNCED_TABLE = 'lody_streams_explicit_synced_v1';
/** Written before the first upload, so a history whose upload was never confirmed is still known. */
const ROOST_STREAMS_EXPLICIT_ATTEMPTED_TABLE = 'lody_streams_explicit_attempted_v1';
const SYNCED_MARKER_VALUE = new Uint8Array([1]);
const SEAL_SCAN_PAGE = 256n;

const DEFAULT_IDLE_UNSUBSCRIBE_MS = 5 * 60_000;
const DEFAULT_MAX_RESIDENT_ROOMS = 64;
const LOCAL_BACKLOG_PROBE_CONCURRENCY = 2;
export class RoostSyncDrainIncompleteError extends Error {
  readonly phases: readonly string[];
  readonly releaseSettled?: Promise<boolean>;

  constructor(
    phases: readonly string[],
    cause?: unknown,
    options?: { readonly releaseSettled?: Promise<boolean> }
  ) {
    super(
      `Roost cloud history sync drain did not finish cleanly (${phases.join(', ')})`,
      cause !== undefined ? { cause } : undefined
    );
    this.name = 'RoostSyncDrainIncompleteError';
    this.phases = [...phases];
    if (options?.releaseSettled) this.releaseSettled = options.releaseSettled;
  }
}

const UNCONFIRMED_ROOST_HANDLE_RELEASE_PHASES = new Set<string>([
  'lease-release',
  'owner-acquire',
  'client-acquire',
  'scope-close',
]);

export function isRoostHandleReleaseUnconfirmed(error: unknown): boolean {
  if (!(error instanceof RoostSyncDrainIncompleteError)) return true;
  if (error.cause !== undefined || error.phases.length === 0) return true;
  return error.phases.some((phase) => UNCONFIRMED_ROOST_HANDLE_RELEASE_PHASES.has(phase));
}

export function pendingRoostHandleRelease(error: unknown): Promise<boolean> | undefined {
  if (
    error instanceof RoostSyncDrainIncompleteError &&
    error.cause === undefined &&
    isRoostHandleReleaseUnconfirmed(error) &&
    error.phases.length > 0 &&
    !error.phases.includes('scope-close')
  ) {
    return error.releaseSettled;
  }
  return undefined;
}

function awaitBounded(
  effect: Effect.Effect<unknown, unknown>,
  timeoutMs: number
): Effect.Effect<boolean> {
  return Effect.gen(function* () {
    const fiber = yield* Effect.forkDetach(Effect.exit(effect), {
      startImmediately: true,
    });
    const polled = fiber.pollUnsafe();
    if (polled !== undefined) {
      return Exit.isSuccess(polled) && Exit.isSuccess(polled.value);
    }
    if (timeoutMs <= 0) {
      yield* Effect.forkDetach(Fiber.interrupt(fiber));
      return false;
    }
    const awaited = yield* Fiber.await(fiber).pipe(
      Effect.timeoutOption(Duration.millis(timeoutMs))
    );
    if (Option.isNone(awaited)) {
      yield* Effect.forkDetach(Fiber.interrupt(fiber));
      return false;
    }
    return Exit.isSuccess(awaited.value) && Exit.isSuccess(awaited.value.value);
  });
}

const closeScopeQuietlyHelper = (
  scope: Scope.Closeable,
  label: string,
  timeoutMs: number,
  logger: Logger
): Effect.Effect<boolean> =>
  awaitBounded(
    Effect.exit(Scope.close(scope, Exit.void)).pipe(
      Effect.flatMap((exit) => {
        if (Exit.isFailure(exit)) {
          logger.debug(
            `[${label}] Roost streams scope close failed: ${formatErrorMessage(Cause.pretty(exit.cause))}`
          );
          return Effect.failCause(exit.cause);
        }
        return Effect.void;
      })
    ),
    timeoutMs
  );

const DEFAULT_RELEASE_TIMEOUT_MS = 5_000;
const DEFAULT_SYNC_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_HOLE_REPAIRS = 2;
const MAX_CONCURRENT_JOINS = 4;
const MAX_CURSOR_CAS_ATTEMPTS = 4;
const MAX_IMPORT_CHUNK_RAW_BYTES = 2 * 1024 * 1024;
const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 60_000;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export type RoostStreamsSyncOwner = {
  readonly client: RoostNativeClient;
  readonly owner: Uint8Array;
  release(): Promise<void>;
};

export type RoostStreamsSyncAuth = (context?: {
  readonly reason: 'request' | 'unauthorized';
  readonly status?: 401 | 403;
  readonly previousToken?: string;
}) => Effect.Effect<string | undefined, unknown>;

export type RoostStreamsSyncOptions = {
  readonly workspaceId: WorkspaceId;
  readonly streamsBaseUrl: string;
  readonly bucketId?: string;
  readonly shardHostSuffix?: string;
  readonly webSocketEnabled: boolean;
  /** Optional WebSocket override for tests (e.g. custom factory or multiplexer). */
  readonly webSocket?: StreamsWebSocketOptions;
  /** Borrowed workspace token callback; never closed by Roost sync. */
  readonly auth: RoostStreamsSyncAuth;
  readonly isOwned: (sessionId: SessionId, signal: AbortSignal) => Promise<boolean>;
  /** Returns true while a session is open/active (e.g. running or awaiting permission) and must stay subscribed. */
  readonly isSessionActive?: (sessionId: SessionId) => boolean;
  readonly logger: Logger;
  readonly fetch?: typeof fetch;
  readonly payloadProtection?: {
    readonly resolveProvider: (sessionId: SessionId) => PayloadProtectionProvider;
  };
  readonly acquireOwner?: () => Promise<RoostStreamsSyncOwner>;
  readonly resolveLocalStream?: (
    client: RoostNativeClient,
    owner: Uint8Array,
    sessionId: SessionId
  ) => Promise<string>;
  readonly resolveGenerationChain?: (
    client: RoostNativeClient,
    owner: Uint8Array,
    sessionId: SessionId
  ) => Promise<readonly string[]>;
  readonly replicaMode?: 'full' | 'partial';
  readonly idleUnsubscribeMs?: number;
  readonly maxResidentRooms?: number;
  readonly releaseTimeoutMs?: number;
  readonly syncTimeoutMs?: number;
  readonly maxHoleRepairs?: number;
};

/** Deterministic 16-byte explicit sync scope key bound to bucket and physical stream ID. */
export function roostStreamsSyncRemoteId(bucketId: string, physicalStreamId: string): Uint8Array {
  return new Uint8Array(
    createHash('sha256')
      .update(`lody-streams-explicit-v1\0${bucketId}\0${physicalStreamId}`)
      .digest()
      .subarray(0, 16)
  );
}

/** Reads one stored download row; an unreadable one counts as outdated, not absent. */
export function parseRoostDownloadRow(raw: Uint8Array | null | undefined): unknown {
  if (!raw || raw.byteLength === 0) return undefined;
  try {
    return JSON.parse(textDecoder.decode(raw)) ?? {};
  } catch {
    return {};
  }
}

async function casWriteIndexValue(
  localStream: RoostNodeStream,
  table: string,
  remoteId: Uint8Array,
  nextValue: Uint8Array | null,
  signal?: AbortSignal
): Promise<void> {
  const key = { table, key: remoteId };
  for (let attempt = 0; attempt < MAX_CURSOR_CAS_ATTEMPTS; attempt++) {
    signal?.throwIfAborted();
    const [current] = await localStream.readIndex([key], { signal });
    const committed = await localStream.compareAndWriteIndex(
      [{ ...key, value: current ?? null }],
      [{ ...key, value: nextValue }],
      { signal }
    );
    if (committed) return;
  }
  throw new Error(`Roost explicit index CAS exhausted (${table})`);
}

async function setMarker(
  localStream: RoostNodeStream,
  table: string,
  remoteId: Uint8Array,
  signal?: AbortSignal
): Promise<void> {
  const [current] = await localStream.readIndex([{ table, key: remoteId }], { signal });
  if (current && current.byteLength > 0) return;
  await casWriteIndexValue(localStream, table, remoteId, SYNCED_MARKER_VALUE, signal);
}

const markDurableSynced = (
  localStream: RoostNodeStream,
  remoteId: Uint8Array,
  signal?: AbortSignal
) => setMarker(localStream, ROOST_STREAMS_EXPLICIT_SYNCED_TABLE, remoteId, signal);

/**
 * A wire v1 seal hashes the name of the stream it was written to, so other devices reject it
 * under any other name. Wire v2 seals omit the name.
 */
async function hasNameBoundSeal(stream: RoostNodeStream, signal: AbortSignal): Promise<boolean> {
  let after: Uint8Array | null = null;
  for (;;) {
    const page = await stream.turnHeadersAfter(after, SEAL_SCAN_PAGE, { signal });
    for (const item of page) {
      signal.throwIfAborted();
      after = item.kind === 'found' ? item.turn.turnId : item.turnId;
      if (item.kind !== 'found' || !item.turn.sealed) continue;
      const last = await stream.exportUpdates(after, item.turn.nextSeq - 1n, 1n, { signal });
      if (decodeBatch(last).some((update) => update.version === 1)) return true;
    }
    if (BigInt(page.length) < SEAL_SCAN_PAGE) return false;
  }
}

/** Frame layout: version, 16-byte Turn ID, varint sequence, 32-byte owner. */
function isForeignV1Frame(frame: Uint8Array, owner: Uint8Array): boolean {
  if (frame[0] !== 1) return false;
  let start = 17;
  while (frame[start]! >= 128) start += 1;
  return !Buffer.from(frame.subarray(start + 1, start + 33)).equals(owner);
}

async function isGenerationRetired(
  localStream: RoostNodeStream,
  signal?: AbortSignal
): Promise<boolean> {
  const [nextRaw] = await localStream.readIndex([ROOST_HISTORY_GENERATION_NEXT_KEY], { signal });
  return nextRaw !== null && nextRaw !== undefined;
}

/** Persists `streams-crdt` explicit cursor in Roost SQLite without emitting history events. */
export function createRoostExplicitCursorPersistence(
  localStream: RoostNodeStream,
  remoteId: Uint8Array,
  expectedStreamUrl: string,
  onCheckpoint?: () => void
): ExplicitDurablePersistence {
  const key = { table: ROOST_STREAMS_EXPLICIT_CURSOR_TABLE, key: remoteId };
  return {
    load: (io) =>
      io.fromPromise(async (signal) => {
        const [raw] = await localStream.readIndex([key], { signal });
        return decodeRoostDownloadCursor(parseRoostDownloadRow(raw), expectedStreamUrl);
      }),
    checkpoint: ({ cursor }, io) =>
      io.fromPromise(async (signal) => {
        await casWriteIndexValue(
          localStream,
          ROOST_STREAMS_EXPLICIT_CURSOR_TABLE,
          remoteId,
          textEncoder.encode(JSON.stringify(encodeRoostDownloadCursor(cursor))),
          signal
        );
        if (cursor.nextOffset !== '-1') {
          await markDurableSynced(localStream, remoteId, signal);
          onCheckpoint?.();
        }
      }),
  };
}

function chunkRemoteItems(items: readonly Uint8Array[]): Uint8Array[][] {
  const chunks: Uint8Array[][] = [];
  let current: Uint8Array[] = [];
  let currentBytes = 0;
  for (const item of items) {
    if (current.length > 0 && currentBytes + item.byteLength > MAX_IMPORT_CHUNK_RAW_BYTES) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += item.byteLength;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export function createRoostExplicitAdapter(args: {
  readonly client: RoostNativeClient;
  readonly localStreamId: string;
  readonly localStream: RoostNodeStream;
  readonly scope: ExplicitSyncScope;
  readonly partial: boolean;
  readonly getLocalWriteGeneration?: () => number;
  readonly onLocalDirty?: () => void;
  readonly onLocalBacklogDrained?: (generation: number) => void;
  readonly onSubscribeLocalChangesError?: (error: unknown) => void;
  readonly onActivity?: () => void;
  readonly onCloudSync?: () => void;
  readonly onRetiredGeneration?: () => void;
  /** Set for a rewritten history: reports a remote batch its local stream cannot verify. */
  readonly nameBound?: { readonly owner: Uint8Array; readonly onRemote: () => void };
  readonly onSettledNoPending?: () => void;
  readonly onPendingDependencies?: (context: {
    readonly source: 'remote' | 'tail-join';
    readonly nextOffset: string;
    readonly upToDate: boolean;
    readonly atStart?: boolean;
  }) => void;
}): ExplicitDurableAdapter<BatchReceiptEntry[]> {
  return {
    pullPendingBatch: (io, { maxPlaintextBytes }) =>
      io.fromPromise(async (signal) => {
        for (;;) {
          signal.throwIfAborted();
          const generation = args.getLocalWriteGeneration?.() ?? 0;
          if (await isGenerationRetired(args.localStream, signal)) {
            args.onRetiredGeneration?.();
            return null;
          }
          const maxBytes = Math.min(maxPlaintextBytes, ROOST_STREAM_MAX_BATCH_PLAINTEXT_BYTES);
          const batch = await args.localStream.pullPendingBatch(
            args.scope,
            { maxBytes, partial: args.partial },
            { signal }
          );
          if (!batch || batch.items.length === 0) {
            if ((args.getLocalWriteGeneration?.() ?? 0) !== generation) {
              continue;
            }
            args.onLocalBacklogDrained?.(generation);
            return null;
          }
          await setMarker(
            args.localStream,
            ROOST_STREAMS_EXPLICIT_ATTEMPTED_TABLE,
            args.scope.remoteId,
            signal
          );
          if (await isGenerationRetired(args.localStream, signal)) {
            args.onRetiredGeneration?.();
            return null;
          }
          return { items: batch.items, receipt: batch.receipt };
        }
      }),
    ackPendingBatch: (receipt, _ack, io) =>
      io.fromPromise(async (signal) => {
        await args.localStream.confirmPendingBatch(args.scope, receipt, { signal });
        await markDurableSynced(args.localStream, args.scope.remoteId, signal);
        args.onCloudSync?.();
        args.onActivity?.();
      }),
    applyRemoteBatch: (items, _context, io) =>
      io.fromPromise(async (signal) => {
        if (items.length === 0) {
          args.onSettledNoPending?.();
          return { hasPendingDependencies: false };
        }
        if (await isGenerationRetired(args.localStream, signal)) {
          args.onRetiredGeneration?.();
          throw new Error('Roost local generation retired');
        }
        const { nameBound } = args;
        if (nameBound && items.some((item) => isForeignV1Frame(item, nameBound.owner))) {
          nameBound.onRemote();
          throw new Error('Roost wire v1 message cannot join a rewritten history');
        }
        let hasPendingDependencies = false;
        for (const chunk of chunkRemoteItems(items)) {
          signal.throwIfAborted();
          const imported = await args.localStream.importRemoteBatch(
            args.scope,
            { items: chunk, partial: args.partial },
            { signal }
          );
          if (imported.retryQuotaExceeded) {
            throw new Error('Roost pending dependency retry quota exceeded');
          }
          hasPendingDependencies = imported.hasPendingDependencies;
        }
        await markDurableSynced(args.localStream, args.scope.remoteId, signal);
        args.onCloudSync?.();
        args.onActivity?.();
        if (!hasPendingDependencies) args.onSettledNoPending?.();
        return { hasPendingDependencies };
      }),
    subscribeLocalChanges: (notify) => {
      try {
        return args.client.onChanges(
          args.localStreamId,
          () => {
            args.onLocalDirty?.();
            args.onActivity?.();
            notify();
          },
          { indexKeys: [] }
        );
      } catch (error) {
        args.onSubscribeLocalChangesError?.(error);
        return () => {};
      }
    },
    ...(args.onPendingDependencies ? { onPendingDependencies: args.onPendingDependencies } : {}),
  };
}

const defaultResolveGenerationChain = async (
  client: RoostNativeClient,
  owner: Uint8Array,
  sessionId: SessionId,
  workspaceId: WorkspaceId
): Promise<readonly string[]> => {
  const generation = new RoostHistoryGeneration(client, owner, sessionId, workspaceId);
  await generation.resolve();
  return generation.generationStreams;
};

type SessionRoom = {
  readonly sessionId: SessionId;
  readonly localStreamId: string;
  readonly physicalStreamId: string;
  readonly remoteId: Uint8Array;
  readonly scope: ExplicitSyncScope;
  readonly cursorPersistence: ReturnType<typeof createRoostExplicitCursorPersistence>;
  readonly roomScope: Scope.Closeable;
  readonly stream: ExplicitDurableStream;
  readonly subscription: ExplicitDurableSubscription;
  lastActivityAtMs: number;
  activeWaiters: number;
  holeRepairAttempts: number;
  holeRepairFiber: Fiber.Fiber<void, never> | undefined;
  reconnectFiber: Fiber.Fiber<void, never> | undefined;
  syncedToCloud: boolean;
  localBacklogSettled: boolean;
  localWriteGeneration: number;
  lastHealthReNudgeGeneration: number;
  pinnedUntilIdle: boolean;
  writeBlockedLogged: boolean;
  closed: boolean;
  closeDeferred: Deferred.Deferred<boolean> | undefined;
};

type JoinRoomOutcome =
  | { readonly status: 'joined'; readonly room: SessionRoom }
  | { readonly status: 'not-owned' }
  | { readonly status: 'closed' }
  | { readonly status: 'at-capacity' }
  | { readonly status: 'generation-incompatible' };

type CoalescedTrigger = {
  nudgeRead: boolean;
  localStreamHint: string | undefined;
  recheck: boolean;
};

export interface RoostStreamsSync {
  readonly enqueue: (sessionId: SessionId, localStreamId?: string) => Effect.Effect<void>;
  readonly enqueueIfPendingLocal: (sessionId: SessionId) => Effect.Effect<void>;
  readonly recheck: (sessionId: SessionId) => Effect.Effect<void>;
  readonly wake: (sessionId: SessionId) => Effect.Effect<void>;
  readonly prioritize: (sessionId: SessionId) => Effect.Effect<void>;
  readonly remove: (sessionId: SessionId) => Effect.Effect<void>;
  readonly cancelRemove: (sessionId: SessionId) => Effect.Effect<void>;
  readonly syncSession: (
    sessionId: SessionId,
    options?: { readonly timeoutMs?: number }
  ) => Effect.Effect<boolean>;
  readonly nudgeOnline: Effect.Effect<void>;
  readonly pendingWork: () => ReadonlyMap<SessionId, boolean>;
  readonly pendingBacklogProbes: () => ReadonlySet<SessionId>;
  readonly activeRoomCount: () => number;
  readonly close: Effect.Effect<void, RoostSyncDrainIncompleteError>;
}

/** Native Effect workspace-scoped bidirectional Roost history sync over `makeDurableStream`. */
export const makeRoostStreamsSync = Effect.fnUntraced(function* (
  options: RoostStreamsSyncOptions
): Effect.fn.Return<RoostStreamsSync, never, Scope.Scope> {
  const managerScope = yield* Scope.Scope;
  const clock = yield* Clock.Clock;
  const bucketId = options.bucketId ?? LORO_STREAMS_BUCKET_ID;
  if (
    options.payloadProtection &&
    (!options.bucketId || options.bucketId === LORO_STREAMS_BUCKET_ID)
  ) {
    throw new Error('Encrypted Roost Streams sync requires a non-plaintext bucketId');
  }
  const partial = options.replicaMode === 'partial';
  const idleUnsubscribeMs = options.idleUnsubscribeMs ?? DEFAULT_IDLE_UNSUBSCRIBE_MS;
  const maxResidentRooms = options.maxResidentRooms ?? DEFAULT_MAX_RESIDENT_ROOMS;
  const releaseTimeoutMs = options.releaseTimeoutMs ?? DEFAULT_RELEASE_TIMEOUT_MS;
  const defaultSyncTimeoutMs = options.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
  const maxHoleRepairs = options.maxHoleRepairs ?? DEFAULT_MAX_HOLE_REPAIRS;
  const fetchImpl = options.fetch ?? getCliHttpFetch({ logger: options.logger });
  const acquireOwner = options.acquireOwner ?? acquireRoostStreamsSyncOwner;
  const resolveGenerationChain =
    options.resolveGenerationChain ??
    (options.resolveLocalStream
      ? async (client: RoostNativeClient, owner: Uint8Array, sessionId: SessionId) => {
          const tip = await options.resolveLocalStream!(client, owner, sessionId);
          const root = getLoroSessionHistoryStreamId(options.workspaceId, sessionId);
          return tip === root ? [root] : [root, tip];
        }
      : (client: RoostNativeClient, owner: Uint8Array, sessionId: SessionId) =>
          defaultResolveGenerationChain(client, owner, sessionId, options.workspaceId));
  const shardUrls = getLoroStreamsShardUrls(options.streamsBaseUrl, options.shardHostSuffix);

  let closed = false;
  let closeDeferred: Deferred.Deferred<void, RoostSyncDrainIncompleteError> | undefined;
  let ownerLease: RoostStreamsSyncOwner | undefined;
  let ownerAcquiring: Deferred.Deferred<RoostStreamsSyncOwner, unknown> | undefined;
  let lateLeaseReleaseFailed = false;
  let activeEnsureCount = 0;
  let activeEnsureIdle: Deferred.Deferred<void> | undefined;
  let abortedEnsureCleanupFailed = false;

  const rooms = new Map<SessionId, SessionRoom>();
  const joiningRooms = new Map<SessionId, symbol>();
  const closingRooms = new Set<SessionRoom>();
  const roomLocks = new Map<SessionId, Semaphore.Semaphore>();
  const inFlightTriggers = new Map<SessionId, CoalescedTrigger>();
  const deferredTriggers = new Map<SessionId, CoalescedTrigger>();
  const pendingRemovals = new Map<SessionId, Set<symbol>>();
  const retryAttempts = new Map<SessionId, number>();
  const retryFibers = new Map<SessionId, Fiber.Fiber<void, never>>();
  const backgroundFibers = new Set<Fiber.Fiber<void, never>>();
  let idleSweepFiber: Fiber.Fiber<void, never> | undefined;
  const generationBlockedSessions = new Set<SessionId>();
  /** Rewritten sessions whose remote holds messages from a client still on wire v1. */
  const v1RemoteSessions = new Set<SessionId>();
  /** Rewritten local streams already known to hold no wire v1 seal; new local seals are v2. */
  const portableStreams = new Set<string>();
  const queuedBacklogProbes = new Set<SessionId>();
  const recheckBacklogProbes = new Set<SessionId>();
  const deferredBacklogProbes = new Set<SessionId>();
  const writeBlockedBacklogProbes = new Set<SessionId>();
  let backlogRetryFiber: Fiber.Fiber<void, never> | undefined;
  let backlogRetryAttempts = 0;
  const backlogProbeFibers: Fiber.Fiber<void, never>[] = [];
  const joinSlots = Semaphore.makeUnsafe(MAX_CONCURRENT_JOINS);
  const holeRepairQueue = yield* Queue.unbounded<SessionRoom>();
  const retiredGenerationQueue = yield* Queue.unbounded<SessionId>();
  const localBacklogQueue = yield* Queue.unbounded<SessionId>();
  const overflowTrimQueue = yield* Queue.dropping<void>(1);
  let roomCapacitySignal = Deferred.makeUnsafe<void>();

  const signalRoomCapacity = () => {
    const prev = roomCapacitySignal;
    roomCapacitySignal = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(prev, Exit.void);
  };

  const notifyRoomCapacity = () => {
    signalRoomCapacity();
    if (!closed && (rooms.size > maxResidentRooms || deferredTriggers.size > 0)) {
      Queue.offerUnsafe(overflowTrimQueue, undefined);
    }
  };

  const isRemoving = (sessionId: SessionId): boolean =>
    (pendingRemovals.get(sessionId)?.size ?? 0) > 0;

  const lockFor = (sessionId: SessionId): Semaphore.Semaphore => {
    let lock = roomLocks.get(sessionId);
    if (!lock) {
      lock = Semaphore.makeUnsafe(1);
      roomLocks.set(sessionId, lock);
    }
    return lock;
  };

  const getOwner: Effect.Effect<RoostStreamsSyncOwner, unknown> = Effect.suspend(() => {
    if (closed) return Effect.fail(new Error('Roost streams sync is closed'));
    if (ownerLease) return Effect.succeed(ownerLease);
    if (ownerAcquiring) return Deferred.await(ownerAcquiring);
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (closed) return yield* Effect.fail(new Error('Roost streams sync is closed'));
        if (ownerLease) return ownerLease;
        if (ownerAcquiring) return yield* restore(Deferred.await(ownerAcquiring));
        const deferred = Deferred.makeUnsafe<RoostStreamsSyncOwner, unknown>();
        ownerAcquiring = deferred;
        const releaseQuietly = (lease: RoostStreamsSyncOwner) =>
          Effect.exit(
            Effect.tryPromise({
              try: () => lease.release(),
              catch: (error) => error,
            })
          ).pipe(
            Effect.tap((releaseExit) =>
              Exit.isFailure(releaseExit)
                ? Effect.sync(() => {
                    lateLeaseReleaseFailed = true;
                    options.logger.warn(
                      `[${options.workspaceId}] Late Roost owner release failed after close: ${formatErrorMessage(Cause.pretty(releaseExit.cause))}`
                    );
                  })
                : Effect.void
            ),
            Effect.asVoid
          );
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const exit = yield* Effect.exit(
              Effect.tryPromise({
                try: () => acquireOwner(),
                catch: (error) => error,
              })
            );
            if (Exit.isFailure(exit)) {
              if (ownerAcquiring === deferred) ownerAcquiring = undefined;
              yield* Deferred.failCause(deferred, exit.cause);
              return;
            }
            if (closed) {
              yield* releaseQuietly(exit.value);
              if (ownerAcquiring === deferred) ownerAcquiring = undefined;
              yield* Deferred.fail(
                deferred,
                new Error('Roost streams sync closed during owner acquisition')
              );
              return;
            }
            ownerLease = exit.value;
            if (ownerAcquiring === deferred) ownerAcquiring = undefined;
            yield* Deferred.succeed(deferred, exit.value);
          })
        ).pipe(Effect.forkDetach);
        return yield* restore(Deferred.await(deferred));
      })
    );
  });

  const defaultWsAuth = createLoroStreamsWebSocketAuth((ctx) => {
    if (closed) return Promise.resolve(undefined);
    return Effect.runPromise(options.auth(ctx));
  }, 'roost_streams_websocket_token_unavailable');

  const webSocketOptions: { webSocket?: StreamsWebSocketOptions } = options.webSocket
    ? { webSocket: { ...options.webSocket, auth: options.webSocket.auth ?? defaultWsAuth } }
    : loroStreamsWebSocketOptions(
        options.webSocketEnabled,
        options.streamsBaseUrl,
        options.workspaceId,
        defaultWsAuth
      );

  const authLayer = Layer.succeed(StreamsAuth, {
    enabled: true,
    getToken: (context) =>
      closed
        ? Effect.fail(new Error('Roost streams sync is closed'))
        : options.auth({
            reason: context.reason,
            ...(context.reason === 'unauthorized'
              ? {
                  status: context.status,
                  ...(context.previousToken === undefined
                    ? {}
                    : { previousToken: context.previousToken }),
                }
              : {}),
          }),
  });

  const cancelRetry = (sessionId: SessionId) =>
    Effect.suspend(() => {
      const fiber = retryFibers.get(sessionId);
      if (!fiber) return Effect.void;
      retryFibers.delete(sessionId);
      return Fiber.interrupt(fiber);
    });

  const closeScopeQuietly = (
    scope: Scope.Closeable,
    label: string,
    timeoutMs: number = releaseTimeoutMs
  ): Effect.Effect<boolean> => closeScopeQuietlyHelper(scope, label, timeoutMs, options.logger);

  const closeRoom = (room: SessionRoom): Effect.Effect<boolean> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        if (room.closeDeferred) return restore(Deferred.await(room.closeDeferred));
        const done = Deferred.makeUnsafe<boolean>();
        room.closeDeferred = done;
        room.closed = true;
        if (rooms.get(room.sessionId) === room) rooms.delete(room.sessionId);
        closingRooms.add(room);
        let completedCleanly = false;
        return Effect.gen(function* () {
          let ok = true;
          const roomCloseStartedAt = yield* Clock.currentTimeMillis;
          const remainingRoomCloseMs = Effect.map(Clock.currentTimeMillis, (now) =>
            Math.max(1, releaseTimeoutMs - Math.max(0, now - roomCloseStartedAt))
          );
          const helperFibers: Fiber.Fiber<void, never>[] = [];
          if (room.holeRepairFiber) {
            helperFibers.push(room.holeRepairFiber);
            room.holeRepairFiber = undefined;
          }
          if (room.reconnectFiber) {
            helperFibers.push(room.reconnectFiber);
            room.reconnectFiber = undefined;
          }
          if (helperFibers.length > 0) {
            const helpersBudgetMs = Math.max(1, Math.floor(releaseTimeoutMs / 3));
            const helpersOk = yield* awaitBounded(
              Effect.forEach(helperFibers, (fiber) => Fiber.interrupt(fiber), {
                concurrency: 'unbounded',
              }),
              helpersBudgetMs
            );
            if (!helpersOk) ok = false;
          }
          const streamCloseBudgetMs = yield* remainingRoomCloseMs;
          const streamCloseFiber = yield* Effect.forkDetach(
            Effect.exit(room.stream.close).pipe(
              Effect.tap((closeExit) =>
                Exit.isFailure(closeExit)
                  ? Effect.sync(() => {
                      const reason = Cause.pretty(closeExit.cause);
                      options.logger.warn(
                        `[${room.sessionId}] Roost streams room close failed: ${formatErrorMessage(reason)}`
                      );
                    })
                  : Effect.void
              )
            ),
            { startImmediately: true }
          );
          const polledStreamClose = streamCloseFiber.pollUnsafe();
          if (polledStreamClose !== undefined) {
            if (!(Exit.isSuccess(polledStreamClose) && Exit.isSuccess(polledStreamClose.value))) {
              ok = false;
            }
          } else {
            const awaited = yield* Fiber.await(streamCloseFiber).pipe(
              Effect.timeoutOption(Duration.millis(streamCloseBudgetMs))
            );
            if (Option.isNone(awaited)) {
              ok = false;
              yield* Effect.forkDetach(Fiber.interrupt(streamCloseFiber));
              options.logger.warn(
                `[${room.sessionId}] Roost streams room close timed out after ${streamCloseBudgetMs}ms`
              );
            } else if (!(Exit.isSuccess(awaited.value) && Exit.isSuccess(awaited.value.value))) {
              ok = false;
            }
          }
          const scopeBudgetMs = yield* remainingRoomCloseMs;
          const scopeOk = yield* closeScopeQuietly(room.roomScope, room.sessionId, scopeBudgetMs);
          if (!scopeOk) ok = false;
          completedCleanly = ok;
          return ok;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              closingRooms.delete(room);
              Deferred.doneUnsafe(done, Exit.succeed(completedCleanly));
              notifyRoomCapacity();
            })
          )
        );
      })
    );

  const checkOwned = (sessionId: SessionId): Effect.Effect<boolean, unknown> =>
    Effect.tryPromise({
      try: (signal) => options.isOwned(sessionId, signal),
      catch: (error) => error,
    });

  const ensureReconnect = (
    room: SessionRoom
  ): Effect.Effect<Fiber.Fiber<void, never> | undefined> =>
    Effect.gen(function* () {
      if (closed || room.closed) return undefined;
      if (room.reconnectFiber) return room.reconnectFiber;
      const fiber = yield* room.stream.reconnect.pipe(
        Effect.andThen(room.subscription.nudgeRead),
        Effect.andThen(
          Effect.suspend(() =>
            room.subscription.health.writeBlocked ? Effect.void : room.subscription.nudgeLocalWrite
          )
        ),
        Effect.catch((error) =>
          Effect.sync(() => {
            if (!closed && !room.closed) {
              options.logger.debug(
                `[${room.sessionId}] Roost streams reconnect failed: ${formatErrorMessage(error)}`
              );
            }
          })
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (room.reconnectFiber === fiber) room.reconnectFiber = undefined;
            notifyRoomCapacity();
          })
        ),
        Effect.forkIn(room.roomScope)
      );
      room.reconnectFiber = fiber;
      return fiber;
    });

  const startHoleRepair = (room: SessionRoom) =>
    Effect.gen(function* () {
      if (closed || room.closed || partial) return;
      if (room.holeRepairFiber) return;
      if (room.holeRepairAttempts >= maxHoleRepairs) {
        options.logger.warn(
          `[${room.sessionId}] Roost history stream still has pending dependencies after ${room.holeRepairAttempts} reset(s); pausing automatic reset`
        );
        return;
      }
      room.holeRepairAttempts += 1;
      const attempt = room.holeRepairAttempts;
      options.logger.warn(
        `[${room.sessionId}] Roost full replica reached upToDate with pending dependencies; resetting sync state and cursor (attempt ${attempt}/${maxHoleRepairs})`
      );
      const fiber = yield* Effect.gen(function* () {
        const owner = yield* getOwner;
        const localStream = owner.client.stream(room.localStreamId);
        yield* Effect.tryPromise({
          try: (signal) => localStream.resetSyncState(room.scope, { signal }),
          catch: (error) => error,
        });
        yield* room.subscription.resetCursor('-1');
        yield* room.subscription.nudgeRead;
        if (!room.subscription.health.writeBlocked) {
          yield* room.subscription.nudgeLocalWrite;
        }
      }).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            if (!closed && !room.closed) {
              options.logger.warn(
                `[${room.sessionId}] Roost hole repair attempt ${attempt} failed: ${formatErrorMessage(error)}`
              );
            }
          })
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (room.holeRepairFiber === fiber) room.holeRepairFiber = undefined;
            notifyRoomCapacity();
          })
        ),
        Effect.forkIn(room.roomScope)
      );
      room.holeRepairFiber = fiber;
    });

  const holeRepairWorkerFiber = yield* Effect.forever(
    Queue.take(holeRepairQueue).pipe(Effect.flatMap((room) => startHoleRepair(room)))
  ).pipe(Effect.forkDetach);

  /** Why a rewritten history must not share the remote stream, or `undefined` when it may. */
  const findGenerationBlock = (
    client: RoostNativeClient,
    sessionId: SessionId,
    chain: readonly string[],
    remoteId: Uint8Array,
    ancestorSynced = false
  ): Effect.Effect<string | undefined, unknown> =>
    Effect.tryPromise({
      try: async (signal) => {
        const tip = chain.at(-1);
        if (tip === undefined || chain.length < 2) return undefined;
        const uploaded = 'an earlier version may already be on the remote';
        if (ancestorSynced) return uploaded;
        const keys = [
          ROOST_STREAMS_EXPLICIT_SYNCED_TABLE,
          ROOST_STREAMS_EXPLICIT_CURSOR_TABLE,
          ROOST_STREAMS_EXPLICIT_ATTEMPTED_TABLE,
        ].map((table) => ({ table, key: remoteId }));
        for (const streamId of chain.slice(0, -1)) {
          signal.throwIfAborted();
          const rows = await client.stream(streamId).readIndex(keys, { signal });
          if (rows.some((row) => row && row.byteLength > 0)) return uploaded;
        }
        if (v1RemoteSessions.has(sessionId)) return 'the remote holds wire v1 messages';
        if (!portableStreams.has(tip)) {
          if (await hasNameBoundSeal(client.stream(tip), signal)) return 'it holds wire v1 seals';
          portableStreams.add(tip);
        }
        return undefined;
      },
      catch: (error) => error,
    });

  const blockGeneration = (sessionId: SessionId, reason: string) => {
    if (generationBlockedSessions.has(sessionId)) return;
    generationBlockedSessions.add(sessionId);
    options.logger.warn(
      `[${sessionId}] Pausing Roost sync of a rewritten local history: ${reason}`
    );
  };

  const rememberWriteBlockedIfNeeded = (room: SessionRoom) => {
    if (
      !closed &&
      !isRemoving(room.sessionId) &&
      !generationBlockedSessions.has(room.sessionId) &&
      room.subscription.health.writeBlocked &&
      (!room.localBacklogSettled || room.subscription.health.pendingLocalCount > 0)
    ) {
      writeBlockedBacklogProbes.add(room.sessionId);
    }
  };

  const isRoomEvictable = (room: SessionRoom): boolean => {
    const health = room.subscription.health;
    return (
      !room.closed &&
      room.activeWaiters === 0 &&
      !room.holeRepairFiber &&
      !room.reconnectFiber &&
      options.isSessionActive?.(room.sessionId) !== true &&
      (health.writeBlocked || (room.localBacklogSettled && health.pendingLocalCount === 0))
    );
  };

  const evictOverflowRooms = (
    excludeSessionId: SessionId | undefined,
    targetSize: number
  ): Effect.Effect<number> =>
    Effect.gen(function* () {
      if (!Number.isFinite(maxResidentRooms) || maxResidentRooms <= 0) return 0;
      const limit = Math.max(0, targetSize);
      const attempted = new Set<SessionId>();
      let evicted = 0;
      while (!closed && rooms.size > limit) {
        let victim: SessionRoom | undefined;
        for (const candidate of rooms.values()) {
          if (candidate.sessionId === excludeSessionId || attempted.has(candidate.sessionId)) {
            continue;
          }
          if (!isRoomEvictable(candidate)) continue;
          if (!victim || candidate.lastActivityAtMs < victim.lastActivityAtMs) {
            victim = candidate;
          }
        }
        if (!victim) break;
        attempted.add(victim.sessionId);
        const target = victim;
        yield* lockFor(target.sessionId)
          .withPermit(
            Effect.gen(function* () {
              const current = rooms.get(target.sessionId);
              if (!current || current !== target || !isRoomEvictable(current)) return;
              rememberWriteBlockedIfNeeded(current);
              evicted += 1;
              yield* closeRoom(current);
            })
          )
          .pipe(Effect.exit, Effect.asVoid);
      }
      return evicted;
    });

  const ensureRoomJoined = (
    sessionId: SessionId,
    joinOpts: {
      readonly pinRoom?: boolean;
      readonly markLocalDirty?: boolean;
      readonly onReserveWaiter?: (room: SessionRoom) => void;
      readonly deadlineAtMs?: number;
    } = {}
  ): Effect.Effect<JoinRoomOutcome, unknown> =>
    Effect.suspend((): Effect.Effect<JoinRoomOutcome, unknown> => {
      const pinRoom = joinOpts.pinRoom ?? true;
      if (closed || isRemoving(sessionId)) return Effect.succeed({ status: 'closed' as const });
      return Effect.gen(function* () {
        const slotToken = Symbol();
        const releaseSlot = () => {
          if (joiningRooms.get(sessionId) === slotToken) {
            joiningRooms.delete(sessionId);
            notifyRoomCapacity();
          }
        };
        return yield* Effect.gen(function* () {
          for (;;) {
            if (Number.isFinite(maxResidentRooms) && maxResidentRooms > 0) {
              for (;;) {
                if (closed || isRemoving(sessionId)) return { status: 'closed' as const };
                if (rooms.has(sessionId)) break;
                const holder = joiningRooms.get(sessionId);
                if (holder !== undefined && holder !== slotToken) {
                  const signal = roomCapacitySignal;
                  if (joinOpts.deadlineAtMs !== undefined) {
                    const waitMs = Math.max(
                      0,
                      joinOpts.deadlineAtMs - clock.currentTimeMillisUnsafe()
                    );
                    if (waitMs <= 0) return { status: 'at-capacity' as const };
                    const waited = yield* Deferred.await(signal).pipe(
                      Effect.timeoutOption(Duration.millis(waitMs))
                    );
                    if (waited._tag === 'None') return { status: 'at-capacity' as const };
                  } else {
                    yield* Deferred.await(signal);
                  }
                  continue;
                }
                if (holder === slotToken) break;
                if (rooms.size + joiningRooms.size >= maxResidentRooms) {
                  const targetSize = Math.max(0, maxResidentRooms - 1 - joiningRooms.size);
                  const evicted = yield* evictOverflowRooms(sessionId, targetSize);
                  if (closed || isRemoving(sessionId)) return { status: 'closed' as const };
                  if (rooms.has(sessionId)) break;
                  if (joiningRooms.has(sessionId)) continue;
                  const nextTargetSize = Math.max(0, maxResidentRooms - 1 - joiningRooms.size);
                  if (
                    rooms.size + joiningRooms.size >= maxResidentRooms &&
                    (evicted > 0 || (nextTargetSize < targetSize && rooms.size > nextTargetSize))
                  ) {
                    continue;
                  }
                }
                if (rooms.size + joiningRooms.size < maxResidentRooms) {
                  joiningRooms.set(sessionId, slotToken);
                  break;
                }
                if (joinOpts.deadlineAtMs === undefined) {
                  return { status: 'at-capacity' as const };
                }
                const waitMs = Math.max(0, joinOpts.deadlineAtMs - clock.currentTimeMillisUnsafe());
                if (waitMs <= 0) return { status: 'at-capacity' as const };
                const signal = roomCapacitySignal;
                const waited = yield* Deferred.await(signal).pipe(
                  Effect.timeoutOption(Duration.millis(waitMs))
                );
                if (waited._tag === 'None') return { status: 'at-capacity' as const };
              }
            }
            if (closed || isRemoving(sessionId)) return { status: 'closed' as const };
            const attempt = yield* lockFor(sessionId).withPermit(
              Effect.uninterruptibleMask((restore) =>
                Effect.gen(function* () {
                  if (closed || isRemoving(sessionId)) return { status: 'closed' as const };
                  activeEnsureCount += 1;
                  return yield* Effect.gen(function* () {
                    const ownedExit = yield* Effect.exit(restore(checkOwned(sessionId)));
                    if (Exit.isFailure(ownedExit)) return yield* Effect.failCause(ownedExit.cause);
                    if (!ownedExit.value) {
                      retryAttempts.delete(sessionId);
                      deferredBacklogProbes.delete(sessionId);
                      writeBlockedBacklogProbes.delete(sessionId);
                      deferredTriggers.delete(sessionId);
                      yield* cancelRetry(sessionId);
                      const stale = rooms.get(sessionId);
                      if (stale) {
                        const staleClosed = yield* closeRoom(stale);
                        if (closed && !staleClosed) abortedEnsureCleanupFailed = true;
                      }
                      return { status: 'not-owned' as const };
                    }
                    const ownerExit = yield* Effect.exit(restore(getOwner));
                    if (Exit.isFailure(ownerExit)) return yield* Effect.failCause(ownerExit.cause);
                    const owner = ownerExit.value;

                    const chainExit = yield* Effect.exit(
                      restore(
                        Effect.tryPromise({
                          try: () => resolveGenerationChain(owner.client, owner.owner, sessionId),
                          catch: (error) => error,
                        })
                      )
                    );
                    if (Exit.isFailure(chainExit)) return yield* Effect.failCause(chainExit.cause);
                    const chain = chainExit.value;
                    const physicalStreamId = getLoroSessionHistoryStreamId(
                      options.workspaceId,
                      sessionId
                    );
                    const localStreamId = chain[chain.length - 1] ?? physicalStreamId;
                    const existing = rooms.get(sessionId);
                    if (existing && !existing.closed) {
                      if (
                        existing.localStreamId === localStreamId &&
                        !v1RemoteSessions.has(sessionId)
                      ) {
                        existing.lastActivityAtMs = clock.currentTimeMillisUnsafe();
                        if (pinRoom) existing.pinnedUntilIdle = true;
                        if (joinOpts.markLocalDirty && !existing.subscription.health.writeBlocked) {
                          existing.localWriteGeneration += 1;
                          existing.localBacklogSettled = false;
                        }
                        retryAttempts.delete(sessionId);
                        deferredBacklogProbes.delete(sessionId);
                        writeBlockedBacklogProbes.delete(sessionId);
                        deferredTriggers.delete(sessionId);
                        yield* cancelRetry(sessionId);
                        joinOpts.onReserveWaiter?.(existing);
                        return { status: 'joined' as const, room: existing };
                      }
                    }
                    if (closed || isRemoving(sessionId)) return { status: 'closed' as const };

                    const streamUrl = createLoroStreamUrl({
                      bucketId,
                      streamId: physicalStreamId,
                      baseUrl: options.streamsBaseUrl,
                    });
                    const remoteId = roostStreamsSyncRemoteId(bucketId, physicalStreamId);

                    const priorGenerationSynced = Boolean(
                      existing &&
                      !existing.closed &&
                      existing.localStreamId !== localStreamId &&
                      existing.syncedToCloud
                    );
                    const hasCap = Number.isFinite(maxResidentRooms) && maxResidentRooms > 0;
                    const ownsSlot = joiningRooms.get(sessionId) === slotToken;
                    if (existing) {
                      if (hasCap && !ownsSlot) {
                        if (joiningRooms.has(sessionId)) {
                          return { status: 'retry-capacity' as const };
                        }
                        joiningRooms.set(sessionId, slotToken);
                      }
                      const roomClosedCleanly = yield* closeRoom(existing);
                      if (!roomClosedCleanly) {
                        if (closed) abortedEnsureCleanupFailed = true;
                        return { status: 'retry-capacity' as const };
                      }
                    } else if (hasCap && !ownsSlot) {
                      if (
                        joiningRooms.has(sessionId) ||
                        rooms.size + joiningRooms.size >= maxResidentRooms
                      ) {
                        return { status: 'retry-capacity' as const };
                      }
                      joiningRooms.set(sessionId, slotToken);
                    }
                    if (closed || isRemoving(sessionId)) return { status: 'closed' as const };

                    const blockExit = yield* Effect.exit(
                      restore(
                        findGenerationBlock(
                          owner.client,
                          sessionId,
                          chain,
                          remoteId,
                          priorGenerationSynced
                        )
                      )
                    );
                    if (Exit.isFailure(blockExit)) return yield* Effect.failCause(blockExit.cause);
                    if (blockExit.value !== undefined) {
                      retryAttempts.delete(sessionId);
                      deferredTriggers.delete(sessionId);
                      yield* cancelRetry(sessionId);
                      blockGeneration(sessionId, blockExit.value);
                      return { status: 'generation-incompatible' as const };
                    }

                    const scope: ExplicitSyncScope = { remoteId };
                    const localStream = owner.client.stream(localStreamId);
                    let roomRef: SessionRoom | undefined;
                    let syncedDuringJoin = false;
                    let joinedWriteGeneration = 0;
                    let settledDuringJoin = false;
                    let subscribeError: unknown;
                    const markSyncedToCloud = () => {
                      if (roomRef) roomRef.syncedToCloud = true;
                      else syncedDuringJoin = true;
                    };
                    const cursorPersistence = createRoostExplicitCursorPersistence(
                      localStream,
                      remoteId,
                      streamUrl,
                      markSyncedToCloud
                    );

                    const cursorRow = yield* restore(
                      Effect.tryPromise({
                        try: async (signal) => {
                          const [raw] = await localStream.readIndex(
                            [{ table: ROOST_STREAMS_EXPLICIT_CURSOR_TABLE, key: remoteId }],
                            { signal }
                          );
                          return parseRoostDownloadRow(raw);
                        },
                        catch: (error) => error,
                      })
                    );

                    const roomScope = yield* Scope.make();
                    let pendingRepairQueued = false;
                    const adapter = createRoostExplicitAdapter({
                      client: owner.client,
                      localStreamId,
                      localStream,
                      scope,
                      partial,
                      getLocalWriteGeneration: () =>
                        roomRef?.localWriteGeneration ?? joinedWriteGeneration,
                      onLocalDirty: () => {
                        if (roomRef) {
                          roomRef.localWriteGeneration += 1;
                          roomRef.localBacklogSettled = false;
                        } else {
                          joinedWriteGeneration += 1;
                          settledDuringJoin = false;
                        }
                      },
                      onLocalBacklogDrained: (generation) => {
                        if (roomRef) {
                          if (roomRef.localWriteGeneration === generation) {
                            roomRef.localBacklogSettled = true;
                            notifyRoomCapacity();
                          }
                        } else if (joinedWriteGeneration === generation) {
                          settledDuringJoin = true;
                        }
                      },
                      onSubscribeLocalChangesError: (error) => {
                        subscribeError = error;
                      },
                      onActivity: () => {
                        if (roomRef) roomRef.lastActivityAtMs = clock.currentTimeMillisUnsafe();
                      },
                      onCloudSync: markSyncedToCloud,
                      onRetiredGeneration: () => {
                        if (!closed && !isRemoving(sessionId)) {
                          Queue.offerUnsafe(retiredGenerationQueue, sessionId);
                        }
                      },
                      ...(chain.length > 1
                        ? {
                            nameBound: {
                              owner: owner.owner,
                              onRemote: () => {
                                if (closed || isRemoving(sessionId)) return;
                                v1RemoteSessions.add(sessionId);
                                Queue.offerUnsafe(retiredGenerationQueue, sessionId);
                              },
                            },
                          }
                        : {}),
                      onSettledNoPending: () => {
                        if (roomRef) roomRef.holeRepairAttempts = 0;
                      },
                      onPendingDependencies: (context) => {
                        if (closed || partial || !context.upToDate) return;
                        if (!roomRef) {
                          pendingRepairQueued = true;
                          return;
                        }
                        Queue.offerUnsafe(holeRepairQueue, roomRef);
                      },
                    });

                    const joinExit = yield* Effect.exit(
                      restore(
                        joinSlots.withPermit(
                          Effect.gen(function* () {
                            const stream = yield* makeDurableStream({
                              mode: 'explicit',
                              streamUrl,
                              adapter,
                              persistence: cursorPersistence,
                              initialReadStrategy:
                                partial && !isOutdatedRoostDownloadState(cursorRow)
                                  ? 'tail-join'
                                  : 'full',
                              allowMissingStream: !outdatedRoostCursorSawStream(
                                cursorRow,
                                streamUrl
                              ),
                              maxBatchPlaintextBytes: ROOST_STREAM_MAX_BATCH_PLAINTEXT_BYTES,
                              releaseTimeoutMs,
                              shardUrls,
                              fetch: createStreamsAttribution(cliStreamsHost, {
                                target: streamUrl,
                                shardUrls,
                                fetch: fetchImpl,
                              }).fetch,
                              ...(options.payloadProtection
                                ? {
                                    payloadProtectionRequired: true,
                                    e2ee: {
                                      provider:
                                        options.payloadProtection.resolveProvider(sessionId),
                                      readPolicy: 'encrypted-only' as const,
                                      writePolicy: 'encrypt' as const,
                                    },
                                  }
                                : {}),
                              ...webSocketOptions,
                            }).pipe(Effect.provide(authLayer));
                            const subscription = yield* stream.join;
                            return { stream, subscription };
                          }).pipe(Scope.provide(roomScope))
                        )
                      )
                    );
                    if (Exit.isFailure(joinExit)) {
                      const scopeOk = yield* closeScopeQuietly(roomScope, sessionId);
                      if (closed && !scopeOk) abortedEnsureCleanupFailed = true;
                      return yield* Effect.failCause(joinExit.cause);
                    }
                    if (subscribeError !== undefined) {
                      const streamOk = yield* awaitBounded(
                        joinExit.value.stream.close,
                        releaseTimeoutMs
                      );
                      const scopeOk = yield* closeScopeQuietly(roomScope, sessionId);
                      if (closed && (!streamOk || !scopeOk)) abortedEnsureCleanupFailed = true;
                      return yield* Effect.fail(subscribeError);
                    }
                    if (closed || isRemoving(sessionId)) {
                      const streamOk = yield* awaitBounded(
                        joinExit.value.stream.close,
                        releaseTimeoutMs
                      );
                      const scopeOk = yield* closeScopeQuietly(roomScope, sessionId);
                      if (closed && (!streamOk || !scopeOk)) abortedEnsureCleanupFailed = true;
                      return { status: 'closed' as const };
                    }

                    const room: SessionRoom = {
                      sessionId,
                      localStreamId,
                      physicalStreamId,
                      remoteId,
                      scope,
                      cursorPersistence,
                      roomScope,
                      stream: joinExit.value.stream,
                      subscription: joinExit.value.subscription,
                      lastActivityAtMs: clock.currentTimeMillisUnsafe(),
                      activeWaiters: 0,
                      holeRepairAttempts: 0,
                      holeRepairFiber: undefined,
                      reconnectFiber: undefined,
                      syncedToCloud: syncedDuringJoin,
                      localBacklogSettled: settledDuringJoin,
                      localWriteGeneration: joinedWriteGeneration,
                      lastHealthReNudgeGeneration: -1,
                      pinnedUntilIdle: pinRoom,
                      writeBlockedLogged: false,
                      closed: false,
                      closeDeferred: undefined,
                    };
                    if (joinOpts.markLocalDirty && !room.subscription.health.writeBlocked) {
                      room.localWriteGeneration += 1;
                      room.localBacklogSettled = false;
                    }
                    roomRef = room;
                    rooms.set(sessionId, room);
                    if (joiningRooms.get(sessionId) === slotToken) {
                      joiningRooms.delete(sessionId);
                      signalRoomCapacity();
                    }
                    retryAttempts.delete(sessionId);
                    deferredBacklogProbes.delete(sessionId);
                    writeBlockedBacklogProbes.delete(sessionId);
                    deferredTriggers.delete(sessionId);
                    yield* cancelRetry(sessionId);

                    yield* Stream.runForEach(room.subscription.healthChanges, () =>
                      Effect.suspend(() => {
                        const liveHealth = room.subscription.health;
                        if (liveHealth.writeBlocked && !room.writeBlockedLogged) {
                          room.writeBlockedLogged = true;
                          options.logger.warn(
                            `[${sessionId}] Roost history stream is write-blocked (read-only/quota); uploads paused while reads stay active`
                          );
                        } else if (!liveHealth.writeBlocked && room.writeBlockedLogged) {
                          room.writeBlockedLogged = false;
                        }
                        if (
                          !closed &&
                          !room.closed &&
                          !liveHealth.writeBlocked &&
                          liveHealth.online &&
                          liveHealth.ready &&
                          liveHealth.pendingLocalCount === 0 &&
                          !room.localBacklogSettled &&
                          room.lastHealthReNudgeGeneration !== room.localWriteGeneration
                        ) {
                          room.lastHealthReNudgeGeneration = room.localWriteGeneration;
                          return room.subscription.nudgeLocalWrite;
                        }
                        if (
                          !closed &&
                          (liveHealth.writeBlocked ||
                            (room.localBacklogSettled && liveHealth.pendingLocalCount === 0))
                        ) {
                          notifyRoomCapacity();
                        }
                        return Effect.void;
                      })
                    ).pipe(Effect.ignore, Effect.forkIn(roomScope));

                    if (pendingRepairQueued) {
                      Queue.offerUnsafe(holeRepairQueue, room);
                    }
                    joinOpts.onReserveWaiter?.(room);
                    return { status: 'joined' as const, room };
                  }).pipe(
                    Effect.ensuring(
                      Effect.sync(() => {
                        activeEnsureCount = Math.max(0, activeEnsureCount - 1);
                        if (activeEnsureCount === 0 && activeEnsureIdle) {
                          const done = activeEnsureIdle;
                          activeEnsureIdle = undefined;
                          Deferred.doneUnsafe(done, Exit.void);
                        }
                      })
                    )
                  );
                })
              )
            );
            if (attempt.status === 'retry-capacity') continue;
            return attempt;
          }
        }).pipe(Effect.ensuring(Effect.sync(releaseSlot)));
      });
    });

  const scheduleRetry = (sessionId: SessionId, error: unknown): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (closed || isRemoving(sessionId)) return;
      const attempts = (retryAttempts.get(sessionId) ?? 0) + 1;
      retryAttempts.set(sessionId, attempts);
      if (attempts === 1) {
        options.logger.warn(
          `[${sessionId}] Roost streams sync join failed, will retry: ${formatErrorMessage(error)}`
        );
      }
      const delayMs = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(attempts - 1, 5));
      yield* cancelRetry(sessionId);
      const fiber = yield* Effect.sleep(Duration.millis(delayMs)).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (retryFibers.get(sessionId) === fiber) retryFibers.delete(sessionId);
          })
        ),
        Effect.andThen(triggerSession(sessionId, true, undefined, true)),
        Effect.ignore,
        Effect.forkDetach
      );
      if (closed) {
        yield* Effect.forkDetach(Fiber.interrupt(fiber));
        return;
      }
      retryFibers.set(sessionId, fiber);
    });

  const trackBackground = (effect: Effect.Effect<void, never>): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (closed) return;
      let selfFiber: Fiber.Fiber<void, never> | undefined;
      let finished = false;
      const fiber = yield* effect.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            finished = true;
            if (selfFiber) backgroundFibers.delete(selfFiber);
          })
        ),
        Effect.forkDetach
      );
      selfFiber = fiber;
      if (closed) {
        if (!finished) yield* Effect.forkDetach(Fiber.interrupt(fiber));
        return;
      }
      if (!finished) backgroundFibers.add(fiber);
    });

  const needsReconnect = (room: SessionRoom): boolean => {
    const health = room.subscription.health;
    return (
      !health.online ||
      health.readStatus === 'disconnected' ||
      health.readStatus === 'error' ||
      (!health.writeBlocked && health.status === 'error')
    );
  };

  const nudgeExistingRoom = (room: SessionRoom, nudgeRead: boolean): Effect.Effect<void> =>
    Effect.gen(function* () {
      room.lastActivityAtMs = clock.currentTimeMillisUnsafe();
      if (!room.subscription.health.writeBlocked) {
        room.localWriteGeneration += 1;
        room.localBacklogSettled = false;
      }
      if (room.activeWaiters === 0 && needsReconnect(room)) {
        yield* ensureReconnect(room);
        return;
      }
      if (!room.subscription.health.writeBlocked) {
        yield* room.subscription.nudgeLocalWrite;
      }
      if (nudgeRead) yield* room.subscription.nudgeRead;
    });

  const triggerSession = (
    sessionId: SessionId,
    nudgeRead: boolean,
    localStreamHint?: string,
    forceEnsure = false
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (closed || isRemoving(sessionId)) return;
      const inFlight = inFlightTriggers.get(sessionId);
      if (inFlight) {
        inFlight.nudgeRead = inFlight.nudgeRead || nudgeRead;
        if (localStreamHint !== undefined) inFlight.localStreamHint = localStreamHint;
        inFlight.recheck = true;
        return;
      }
      const existing = rooms.get(sessionId);
      if (
        !forceEnsure &&
        existing &&
        !existing.closed &&
        (localStreamHint === undefined || existing.localStreamId === localStreamHint)
      ) {
        existing.pinnedUntilIdle = true;
        deferredBacklogProbes.delete(sessionId);
        writeBlockedBacklogProbes.delete(sessionId);
        deferredTriggers.delete(sessionId);
        yield* nudgeExistingRoom(existing, nudgeRead);
        return;
      }
      const state: CoalescedTrigger = {
        nudgeRead,
        localStreamHint,
        recheck: true,
      };
      inFlightTriggers.set(sessionId, state);
      yield* trackBackground(
        Effect.gen(function* () {
          while (!closed && !isRemoving(sessionId) && state.recheck) {
            const wantRead = state.nudgeRead;
            state.recheck = false;
            state.nudgeRead = false;
            const outcome = yield* ensureRoomJoined(sessionId, {
              pinRoom: true,
              markLocalDirty: true,
            });
            if (outcome.status === 'joined') {
              if (outcome.room.closed) {
                state.recheck = true;
                state.nudgeRead = state.nudgeRead || wantRead;
                continue;
              }
              yield* nudgeExistingRoom(outcome.room, wantRead);
            } else if (outcome.status === 'at-capacity') {
              const prev = deferredTriggers.get(sessionId);
              deferredTriggers.set(sessionId, {
                nudgeRead: (prev?.nudgeRead ?? false) || wantRead || state.nudgeRead,
                localStreamHint: state.localStreamHint ?? prev?.localStreamHint,
                recheck: true,
              });
              break;
            } else {
              if (outcome.status === 'generation-incompatible') break;
              if (!state.recheck) break;
            }
          }
        }).pipe(
          Effect.catch((error) => scheduleRetry(sessionId, error)),
          Effect.ensuring(
            Effect.sync(() => {
              if (inFlightTriggers.get(sessionId) === state) inFlightTriggers.delete(sessionId);
            })
          )
        )
      );
    });

  const overflowTrimFiber = yield* Effect.forever(
    Queue.take(overflowTrimQueue).pipe(
      Effect.flatMap(() =>
        Effect.gen(function* () {
          if (closed) return;
          if (rooms.size > maxResidentRooms) {
            yield* evictOverflowRooms(undefined, maxResidentRooms);
          }
          if (closed || deferredTriggers.size === 0) return;
          if (Number.isFinite(maxResidentRooms) && maxResidentRooms > 0) {
            const targetSize = Math.max(
              0,
              maxResidentRooms - joiningRooms.size - deferredTriggers.size
            );
            if (rooms.size > targetSize) {
              yield* evictOverflowRooms(undefined, targetSize);
            }
          }
          const available =
            !Number.isFinite(maxResidentRooms) || maxResidentRooms <= 0
              ? deferredTriggers.size
              : Math.max(0, maxResidentRooms - (rooms.size + joiningRooms.size));
          let dispatched = 0;
          while (!closed && dispatched < available && deferredTriggers.size > 0) {
            const nextEntry = deferredTriggers.entries().next();
            if (nextEntry.done) break;
            const [nextId, pendingTrigger] = nextEntry.value;
            deferredTriggers.delete(nextId);
            if (closed || isRemoving(nextId)) continue;
            dispatched += 1;
            yield* triggerSession(
              nextId,
              pendingTrigger.nudgeRead,
              pendingTrigger.localStreamHint,
              pendingTrigger.recheck
            );
          }
        })
      )
    )
  ).pipe(Effect.forkDetach);

  const retiredGenerationWorkerFiber = yield* Effect.forever(
    Queue.take(retiredGenerationQueue).pipe(
      Effect.flatMap((sessionId) =>
        closed || isRemoving(sessionId)
          ? Effect.void
          : triggerSession(sessionId, false, undefined, true)
      )
    )
  ).pipe(Effect.forkDetach);

  const cancelRemove = (sessionId: SessionId): Effect.Effect<void> =>
    Effect.sync(() => {
      pendingRemovals.delete(sessionId);
    });

  const removeSession = (sessionId: SessionId): Effect.Effect<void> =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        if (closed) return;
        const token = Symbol();
        let tokens = pendingRemovals.get(sessionId);
        if (!tokens) {
          tokens = new Set();
          pendingRemovals.set(sessionId, tokens);
        }
        tokens.add(token);
        const isTokenActive = () =>
          !closed && (pendingRemovals.get(sessionId)?.has(token) ?? false);
        const clearToken = () => {
          const active = pendingRemovals.get(sessionId);
          if (!active) return;
          active.delete(token);
          if (active.size === 0) pendingRemovals.delete(sessionId);
        };
        retryAttempts.delete(sessionId);
        generationBlockedSessions.delete(sessionId);
        v1RemoteSessions.delete(sessionId);
        recheckBacklogProbes.delete(sessionId);
        deferredBacklogProbes.delete(sessionId);
        writeBlockedBacklogProbes.delete(sessionId);
        deferredTriggers.delete(sessionId);
        yield* cancelRetry(sessionId);
        if (!isTokenActive()) {
          clearToken();
          return;
        }
        yield* trackBackground(
          lockFor(sessionId)
            .withPermit(
              Effect.gen(function* () {
                if (!isTokenActive()) return;
                const existing = rooms.get(sessionId);
                if (existing) yield* closeRoom(existing);
                if (!isTokenActive()) return;
                const owner = yield* getOwner;
                if (!isTokenActive()) return;
                const physicalStreamId = getLoroSessionHistoryStreamId(
                  options.workspaceId,
                  sessionId
                );
                const remoteId = roostStreamsSyncRemoteId(bucketId, physicalStreamId);
                const rootStreamId = physicalStreamId;
                const chain = yield* Effect.tryPromise({
                  try: () => resolveGenerationChain(owner.client, owner.owner, sessionId),
                  catch: (error) => error,
                }).pipe(Effect.catch(() => Effect.succeed<readonly string[]>([rootStreamId])));
                if (!isTokenActive()) return;
                const streamsToPurge = [...new Set([rootStreamId, ...chain])].reverse();
                for (const localStreamId of streamsToPurge) {
                  if (!isTokenActive()) return;
                  yield* Effect.tryPromise({
                    try: (signal) =>
                      owner.client.purgeStream(
                        localStreamId,
                        { forgetRemotes: [remoteId] },
                        { signal }
                      ),
                    catch: (error) => error,
                  }).pipe(
                    Effect.catch((error) =>
                      Effect.sync(() => {
                        options.logger.warn(
                          `[${sessionId}] Roost local stream purge failed for ${localStreamId}: ${formatErrorMessage(error)}`
                        );
                      })
                    )
                  );
                }
              })
            )
            .pipe(
              Effect.catch((error) =>
                Effect.sync(() => {
                  options.logger.warn(
                    `[${sessionId}] Roost session removal cleanup failed: ${formatErrorMessage(error)}`
                  );
                })
              ),
              Effect.ensuring(Effect.sync(clearToken))
            )
        );
      })
    );

  const syncSessionInternal = (
    sessionId: SessionId,
    syncOptions: { readonly timeoutMs?: number } | undefined,
    pinRoom: boolean
  ): Effect.Effect<{ readonly synced: boolean; readonly writeBlocked: boolean }> =>
    Effect.gen(function* () {
      if (closed || isRemoving(sessionId)) return { synced: false, writeBlocked: false };
      const timeoutMs = syncOptions?.timeoutMs ?? defaultSyncTimeoutMs;
      const deadlineAtMs = clock.currentTimeMillisUnsafe() + timeoutMs;
      const remainingMs = () => Math.max(0, deadlineAtMs - clock.currentTimeMillisUnsafe());
      let reservedRoom: SessionRoom | undefined;
      const releaseWaiter = () => {
        const room = reservedRoom;
        if (!room) return;
        reservedRoom = undefined;
        room.activeWaiters = Math.max(0, room.activeWaiters - 1);
        notifyRoomCapacity();
      };
      return yield* Effect.gen(function* () {
        const outcomeOpt = yield* ensureRoomJoined(sessionId, {
          pinRoom,
          deadlineAtMs,
          onReserveWaiter: (room) => {
            room.activeWaiters += 1;
            reservedRoom = room;
          },
        }).pipe(
          Effect.timeoutOption(Duration.millis(timeoutMs)),
          Effect.catch((error) =>
            Effect.sync(() => {
              options.logger.debug(
                `[${sessionId}] Roost streams sync unavailable: ${formatErrorMessage(error)}`
              );
              return { _tag: 'Some' as const, value: { status: 'failed' as const } };
            })
          )
        );
        if (outcomeOpt._tag === 'None') return { synced: false, writeBlocked: false };
        const outcome = outcomeOpt.value;
        if (outcome.status === 'not-owned') return { synced: true, writeBlocked: false };
        if (outcome.status !== 'joined') return { synced: false, writeBlocked: false };
        const room = outcome.room;
        if (room.closed || closed || isRemoving(sessionId)) {
          return { synced: false, writeBlocked: room.subscription.health.writeBlocked };
        }
        room.lastActivityAtMs = clock.currentTimeMillisUnsafe();
        if (pinRoom) room.pinnedUntilIdle = true;
        const synced = yield* Effect.gen(function* () {
          if (room.reconnectFiber || needsReconnect(room)) {
            const waitMs = remainingMs();
            if (waitMs <= 0) return false;
            const fiber = room.reconnectFiber ?? (yield* ensureReconnect(room));
            if (fiber) {
              const reconnected = yield* Fiber.await(fiber).pipe(
                Effect.timeoutOption(Duration.millis(waitMs))
              );
              if (reconnected._tag === 'None' || room.closed || closed || isRemoving(sessionId)) {
                return false;
              }
            }
          }
          const syncWaitMs = remainingMs();
          if (syncWaitMs <= 0) return false;
          if (!room.subscription.health.writeBlocked) {
            yield* room.subscription.nudgeLocalWrite;
          }
          yield* room.subscription.nudgeRead;
          const result = yield* room.subscription.sync.pipe(
            Effect.timeoutOption(Duration.millis(syncWaitMs))
          );
          if (result._tag === 'None') return false;
          return result.value.kind === 'confirmed';
        }).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              options.logger.debug(
                `[${sessionId}] Roost streams sync barrier failed: ${formatErrorMessage(error)}`
              );
              return false;
            })
          )
        );
        const writeBlocked = room.subscription.health.writeBlocked;
        releaseWaiter();
        if (synced && !closed && rooms.size > maxResidentRooms) {
          const trimWaitMs = remainingMs();
          if (trimWaitMs > 0) {
            yield* evictOverflowRooms(sessionId, maxResidentRooms).pipe(
              Effect.timeoutOption(Duration.millis(trimWaitMs))
            );
          }
        }
        return { synced, writeBlocked };
      }).pipe(Effect.ensuring(Effect.sync(releaseWaiter)));
    });

  const syncSession = (
    sessionId: SessionId,
    syncOptions?: { readonly timeoutMs?: number }
  ): Effect.Effect<boolean> =>
    syncSessionInternal(sessionId, syncOptions, true).pipe(Effect.map((result) => result.synced));

  const cancelBacklogRetry: Effect.Effect<void> = Effect.suspend(() => {
    const fiber = backlogRetryFiber;
    if (!fiber) return Effect.void;
    backlogRetryFiber = undefined;
    return Fiber.interrupt(fiber);
  });

  const scheduleBacklogRetry = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (closed || deferredBacklogProbes.size === 0 || backlogRetryFiber) return;
      backlogRetryAttempts += 1;
      const delayMs = Math.min(
        RETRY_MAX_MS,
        RETRY_BASE_MS * 2 ** Math.min(backlogRetryAttempts - 1, 5)
      );
      const fiber = yield* Effect.sleep(Duration.millis(delayMs)).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (backlogRetryFiber === fiber) backlogRetryFiber = undefined;
            const retryIds = [...deferredBacklogProbes];
            deferredBacklogProbes.clear();
            for (const id of retryIds) {
              if (closed || isRemoving(id) || rooms.has(id) || queuedBacklogProbes.has(id)) {
                continue;
              }
              queuedBacklogProbes.add(id);
              Queue.offerUnsafe(localBacklogQueue, id);
            }
          })
        ),
        Effect.ignore,
        Effect.forkDetach
      );
      if (closed) {
        yield* Effect.forkDetach(Fiber.interrupt(fiber));
        return;
      }
      backlogRetryFiber = fiber;
    });

  const deferBacklogProbe = (
    sessionId: SessionId,
    releaseQueued?: () => void
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (closed || isRemoving(sessionId) || rooms.has(sessionId)) return;
      if (generationBlockedSessions.has(sessionId)) return;
      releaseQueued?.();
      deferredBacklogProbes.add(sessionId);
      yield* scheduleBacklogRetry();
    });

  const probeOneLocalBacklog = (sessionId: SessionId): Effect.Effect<void> =>
    Effect.suspend(() => {
      let ownsQueuedProbe = true;
      const releaseQueued = () => {
        if (!ownsQueuedProbe) return;
        ownsQueuedProbe = false;
        queuedBacklogProbes.delete(sessionId);
      };
      return Effect.gen(function* () {
        if (closed || isRemoving(sessionId) || rooms.has(sessionId)) return;
        const owned = yield* checkOwned(sessionId);
        if (!owned || closed || isRemoving(sessionId) || rooms.has(sessionId)) return;
        const owner = yield* getOwner;
        if (closed || isRemoving(sessionId) || rooms.has(sessionId)) return;
        const chain = yield* Effect.tryPromise({
          try: () => resolveGenerationChain(owner.client, owner.owner, sessionId),
          catch: (error) => error,
        });
        const physicalStreamId = getLoroSessionHistoryStreamId(options.workspaceId, sessionId);
        const localStreamId = chain[chain.length - 1] ?? physicalStreamId;
        const remoteId = roostStreamsSyncRemoteId(bucketId, physicalStreamId);
        const block = yield* findGenerationBlock(owner.client, sessionId, chain, remoteId);
        if (block !== undefined) {
          blockGeneration(sessionId, block);
          return;
        }
        const localStream = owner.client.stream(localStreamId);
        const hasPending = yield* Effect.tryPromise({
          try: async (signal) => {
            if (await isGenerationRetired(localStream, signal)) return false;
            const batch = await localStream.pullPendingBatch(
              { remoteId },
              { maxBytes: ROOST_STREAM_MAX_BATCH_PLAINTEXT_BYTES, partial },
              { signal }
            );
            if (!batch || batch.items.length === 0) return false;
            if (await isGenerationRetired(localStream, signal)) return false;
            return true;
          },
          catch: (error) => error,
        });
        if (!hasPending || closed || isRemoving(sessionId)) return;
        const syncResult = yield* syncSessionInternal(sessionId, undefined, false);
        if (closed || isRemoving(sessionId)) return;
        let wasWriteBlocked = syncResult.writeBlocked;
        yield* lockFor(sessionId)
          .withPermit(
            Effect.gen(function* () {
              const current = rooms.get(sessionId);
              if (!current || current.closed || current.pinnedUntilIdle) return;
              wasWriteBlocked = wasWriteBlocked || current.subscription.health.writeBlocked;
              if (current.activeWaiters > 0 || options.isSessionActive?.(sessionId) === true) {
                return;
              }
              if (!syncResult.synced || isRoomEvictable(current)) {
                yield* closeRoom(current);
              }
            })
          )
          .pipe(Effect.exit, Effect.asVoid);
        if (closed || isRemoving(sessionId)) return;
        if (syncResult.synced && !wasWriteBlocked) {
          backlogRetryAttempts = 0;
          return;
        }
        if (rooms.has(sessionId) || generationBlockedSessions.has(sessionId)) return;
        if (wasWriteBlocked) {
          releaseQueued();
          writeBlockedBacklogProbes.add(sessionId);
          return;
        }
        yield* deferBacklogProbe(sessionId, releaseQueued);
      }).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            if (!closed && !isRemoving(sessionId)) {
              options.logger.debug(
                `[${sessionId}] Roost local backlog probe failed: ${formatErrorMessage(error)}`
              );
              yield* deferBacklogProbe(sessionId, releaseQueued);
            }
          })
        ),
        Effect.ensuring(
          Effect.sync(() => {
            releaseQueued();
            if (recheckBacklogProbes.delete(sessionId)) {
              if (
                !closed &&
                !isRemoving(sessionId) &&
                !rooms.has(sessionId) &&
                !queuedBacklogProbes.has(sessionId)
              ) {
                deferredBacklogProbes.delete(sessionId);
                writeBlockedBacklogProbes.delete(sessionId);
                queuedBacklogProbes.add(sessionId);
                Queue.offerUnsafe(localBacklogQueue, sessionId);
              }
            }
          })
        )
      );
    });

  for (let workerIndex = 0; workerIndex < LOCAL_BACKLOG_PROBE_CONCURRENCY; workerIndex += 1) {
    const fiber = yield* Effect.forever(
      Queue.take(localBacklogQueue).pipe(Effect.flatMap((id) => probeOneLocalBacklog(id)))
    ).pipe(Effect.forkDetach);
    backlogProbeFibers.push(fiber);
  }

  const enqueueIfPendingLocal = (sessionId: SessionId): Effect.Effect<void> =>
    Effect.sync(() => {
      if (closed || isRemoving(sessionId) || rooms.has(sessionId)) {
        return;
      }
      if (queuedBacklogProbes.has(sessionId)) {
        recheckBacklogProbes.add(sessionId);
        return;
      }
      deferredBacklogProbes.delete(sessionId);
      writeBlockedBacklogProbes.delete(sessionId);
      queuedBacklogProbes.add(sessionId);
      Queue.offerUnsafe(localBacklogQueue, sessionId);
    });

  const nudgeOnline: Effect.Effect<void> = Effect.gen(function* () {
    if (closed) return;
    yield* cancelBacklogRetry;
    backlogRetryAttempts = 0;
    const deferredIds = [...deferredBacklogProbes, ...writeBlockedBacklogProbes];
    deferredBacklogProbes.clear();
    writeBlockedBacklogProbes.clear();
    for (const sessionId of deferredIds) {
      yield* enqueueIfPendingLocal(sessionId);
    }
    const retryIds = [...retryAttempts.keys()];
    for (const sessionId of retryIds) {
      yield* cancelRetry(sessionId);
      yield* triggerSession(sessionId, true, undefined, true);
    }
    for (const room of [...rooms.values()]) {
      if (room.closed) continue;
      room.holeRepairAttempts = 0;
      if (room.subscription.health.writeBlocked) {
        yield* room.subscription.resumeWrites;
      }
      yield* nudgeExistingRoom(room, true);
    }
    if (!closed && deferredTriggers.size > 0) {
      Queue.offerUnsafe(overflowTrimQueue, undefined);
    }
  });

  if (Number.isFinite(idleUnsubscribeMs) && idleUnsubscribeMs > 0) {
    const sweepIntervalMs = Math.max(100, Math.min(Math.floor(idleUnsubscribeMs / 2), 30_000));
    idleSweepFiber = yield* Effect.forever(
      Effect.sleep(Duration.millis(sweepIntervalMs)).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            if (closed) return;
            const now = clock.currentTimeMillisUnsafe();
            for (const room of [...rooms.values()]) {
              if (!isRoomEvictable(room) || now - room.lastActivityAtMs < idleUnsubscribeMs) {
                continue;
              }
              yield* lockFor(room.sessionId)
                .withPermit(
                  Effect.gen(function* () {
                    const current = rooms.get(room.sessionId);
                    if (!current || current !== room || !isRoomEvictable(current)) {
                      return;
                    }
                    const currentNow = clock.currentTimeMillisUnsafe();
                    if (currentNow - current.lastActivityAtMs < idleUnsubscribeMs) return;
                    rememberWriteBlockedIfNeeded(current);
                    yield* closeRoom(current);
                  })
                )
                .pipe(Effect.exit, Effect.asVoid);
            }
            if (!closed && (rooms.size > maxResidentRooms || deferredTriggers.size > 0)) {
              Queue.offerUnsafe(overflowTrimQueue, undefined);
            }
          })
        )
      )
    ).pipe(Effect.forkDetach);
  }

  const close: Effect.Effect<void, RoostSyncDrainIncompleteError> = Effect.uninterruptible(
    Effect.suspend(() => {
      if (closeDeferred) return Deferred.await(closeDeferred);
      const done = Deferred.makeUnsafe<void, RoostSyncDrainIncompleteError>();
      closeDeferred = done;
      closed = true;
      let closeExit: Exit.Exit<void, RoostSyncDrainIncompleteError> = Exit.void;
      return Effect.gen(function* () {
        const retries = [...retryFibers.values()];
        retryFibers.clear();
        retryAttempts.clear();
        const backgrounds = [...backgroundFibers];
        backgroundFibers.clear();
        const backlogProbes = backlogProbeFibers.splice(0, backlogProbeFibers.length);
        const backlogRetry = backlogRetryFiber;
        backlogRetryFiber = undefined;
        queuedBacklogProbes.clear();
        recheckBacklogProbes.clear();
        deferredBacklogProbes.clear();
        writeBlockedBacklogProbes.clear();
        deferredTriggers.clear();
        joiningRooms.clear();
        notifyRoomCapacity();
        const sweep = idleSweepFiber;
        idleSweepFiber = undefined;
        inFlightTriggers.clear();
        pendingRemovals.clear();
        generationBlockedSessions.clear();
        v1RemoteSessions.clear();
        const incompletePhases: string[] = [];
        const closeStartedAt = yield* Clock.currentTimeMillis;
        const backgroundBudgetMs = Math.max(1, Math.floor((releaseTimeoutMs * 2) / 5));
        const roomsFloorBudgetMs = Math.max(1, Math.floor((releaseTimeoutMs * 2) / 5));
        const acquiringFloorBudgetMs = Math.max(
          1,
          releaseTimeoutMs - backgroundBudgetMs - roomsFloorBudgetMs
        );
        const remainingPreLeaseMs = (floorMs: number) =>
          Effect.map(Clock.currentTimeMillis, (now) =>
            Math.max(floorMs, releaseTimeoutMs - Math.max(0, now - closeStartedAt))
          );
        const trackedFibers = [
          ...retries,
          ...backgrounds,
          ...backlogProbes,
          holeRepairWorkerFiber,
          overflowTrimFiber,
          retiredGenerationWorkerFiber,
          ...(backlogRetry ? [backlogRetry] : []),
          ...(sweep ? [sweep] : []),
        ];
        if (trackedFibers.length > 0) {
          const fibersOk = yield* awaitBounded(
            Effect.forEach(trackedFibers, (fiber) => Fiber.interrupt(fiber), {
              concurrency: 'unbounded',
            }),
            backgroundBudgetMs
          );
          if (!fibersOk) incompletePhases.push('tracked-fibers');
        }

        if (activeEnsureCount > 0) {
          activeEnsureIdle ??= Deferred.makeUnsafe<void>();
          const elapsedAfterFibers = Math.max(0, (yield* Clock.currentTimeMillis) - closeStartedAt);
          const ensureBudgetMs = Math.max(
            acquiringFloorBudgetMs,
            backgroundBudgetMs - elapsedAfterFibers
          );
          const ensureOk = yield* awaitBounded(Deferred.await(activeEnsureIdle), ensureBudgetMs);
          if (!ensureOk) incompletePhases.push('active-ensure');
        }
        if (abortedEnsureCleanupFailed && !incompletePhases.includes('active-ensure')) {
          incompletePhases.push('active-ensure');
        }

        const roomsToClose = [...new Set([...rooms.values(), ...closingRooms])];
        if (roomsToClose.length > 0) {
          const roomsBudgetMs = yield* remainingPreLeaseMs(roomsFloorBudgetMs);
          let allRoomsClosedCleanly = true;
          const roomsOk = yield* awaitBounded(
            Effect.forEach(
              roomsToClose,
              (room) =>
                closeRoom(room).pipe(
                  Effect.tap((clean) =>
                    clean
                      ? Effect.void
                      : Effect.sync(() => {
                          allRoomsClosedCleanly = false;
                        })
                  )
                ),
              { concurrency: 'unbounded' }
            ),
            roomsBudgetMs
          );
          if (!roomsOk || !allRoomsClosedCleanly) incompletePhases.push('rooms');
        }
        rooms.clear();
        roomLocks.clear();

        const pendingNativeSettlements: Promise<boolean>[] = [];
        if (ownerAcquiring) {
          const pendingAcquire = ownerAcquiring;
          const acquireBudgetMs = yield* remainingPreLeaseMs(acquiringFloorBudgetMs);
          const acquireOk = yield* awaitBounded(
            Deferred.await(pendingAcquire).pipe(Effect.exit),
            acquireBudgetMs
          );
          if (!acquireOk) {
            incompletePhases.push('owner-acquire');
            pendingNativeSettlements.push(
              Effect.runPromise(Deferred.await(pendingAcquire).pipe(Effect.exit)).then(
                () => !lateLeaseReleaseFailed,
                () => false
              )
            );
          }
        }

        const lease = ownerLease;
        ownerLease = undefined;
        let leaseReleaseRejected = false;
        if (lease) {
          let releasePromise: Promise<void>;
          try {
            releasePromise = Promise.resolve(lease.release());
          } catch (error) {
            releasePromise = Promise.reject(error);
          }
          const releaseOk = yield* awaitBounded(
            Effect.exit(
              Effect.tryPromise({
                try: () => releasePromise,
                catch: (error) => error,
              })
            ).pipe(
              Effect.flatMap((releaseExit) => {
                if (Exit.isFailure(releaseExit)) {
                  leaseReleaseRejected = true;
                  options.logger.warn(
                    `[${options.workspaceId}] Roost owner release failed: ${formatErrorMessage(Cause.pretty(releaseExit.cause))}`
                  );
                  return Effect.failCause(releaseExit.cause);
                }
                return Effect.void;
              })
            ),
            releaseTimeoutMs
          );
          if (!releaseOk) {
            incompletePhases.push('lease-release');
            if (!leaseReleaseRejected) {
              pendingNativeSettlements.push(
                releasePromise.then(
                  () => !lateLeaseReleaseFailed,
                  (error) => {
                    options.logger.warn(
                      `[${options.workspaceId}] Late Roost owner release failed: ${formatErrorMessage(error)}`
                    );
                    return false;
                  }
                )
              );
            }
          }
        }
        if (lateLeaseReleaseFailed && !incompletePhases.includes('lease-release')) {
          incompletePhases.push('lease-release');
        }

        if (incompletePhases.length > 0) {
          const releaseSettled =
            pendingNativeSettlements.length > 0 && !leaseReleaseRejected && !lateLeaseReleaseFailed
              ? Promise.all(pendingNativeSettlements).then(
                  (results) => results.every(Boolean) && !lateLeaseReleaseFailed
                )
              : undefined;
          const drainError = new RoostSyncDrainIncompleteError(
            incompletePhases,
            undefined,
            releaseSettled ? { releaseSettled } : undefined
          );
          closeExit = Exit.fail(drainError);
          return yield* Effect.fail(drainError);
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            Deferred.doneUnsafe(done, closeExit);
          })
        )
      );
    })
  );

  yield* Scope.addFinalizer(managerScope, close.pipe(Effect.ignore));

  return {
    enqueue: (sessionId, localStreamId) => triggerSession(sessionId, false, localStreamId),
    enqueueIfPendingLocal,
    recheck: (sessionId) => triggerSession(sessionId, false, undefined, true),
    wake: (sessionId) => triggerSession(sessionId, true),
    prioritize: (sessionId) => triggerSession(sessionId, true),
    remove: removeSession,
    cancelRemove,
    syncSession,
    nudgeOnline,
    pendingWork: () => {
      const work = new Map<SessionId, boolean>();
      for (const sessionId of inFlightTriggers.keys()) work.set(sessionId, false);
      for (const sessionId of deferredTriggers.keys()) work.set(sessionId, false);
      for (const sessionId of retryAttempts.keys()) work.set(sessionId, false);
      for (const room of rooms.values()) {
        if (room.closed) continue;
        if (
          room.activeWaiters > 0 ||
          room.holeRepairFiber !== undefined ||
          room.reconnectFiber !== undefined ||
          options.isSessionActive?.(room.sessionId) === true ||
          (room.pinnedUntilIdle &&
            (!room.localBacklogSettled || room.subscription.health.pendingLocalCount > 0))
        ) {
          work.set(room.sessionId, false);
        }
      }
      for (const sessionId of pendingRemovals.keys()) work.set(sessionId, true);
      return work;
    },
    pendingBacklogProbes: () => {
      const probes = new Set<SessionId>();
      for (const sessionId of [
        ...queuedBacklogProbes,
        ...deferredBacklogProbes,
        ...writeBlockedBacklogProbes,
      ]) {
        const room = rooms.get(sessionId);
        if (!isRemoving(sessionId) && (!room || !room.pinnedUntilIdle)) {
          probes.add(sessionId);
        }
      }
      for (const room of rooms.values()) {
        if (
          !room.closed &&
          !room.pinnedUntilIdle &&
          !isRemoving(room.sessionId) &&
          (!room.localBacklogSettled || room.subscription.health.pendingLocalCount > 0)
        ) {
          probes.add(room.sessionId);
        }
      }
      return probes;
    },
    activeRoomCount: () => rooms.size,
    close,
  };
});

/** @deprecated Execution facade for Promise-based `LoroDocumentManager`. Remove once `doc.ts` composes Effect directly. */
export class RoostStreamsSyncLegacy {
  private readonly runtime = ManagedRuntime.make(Layer.empty);
  private readonly scope = Scope.makeUnsafe();
  private readonly releaseTimeoutMs: number;
  private readonly service: RoostStreamsSync;
  private closing: Promise<void> | undefined;

  constructor(options: RoostStreamsSyncOptions) {
    this.releaseTimeoutMs = options.releaseTimeoutMs ?? DEFAULT_RELEASE_TIMEOUT_MS;
    this.service = this.runtime.runSync(
      makeRoostStreamsSync(options).pipe(Scope.provide(this.scope))
    );
  }

  enqueue(sessionId: SessionId, localStreamId?: string): void {
    void this.runtime.runPromise(this.service.enqueue(sessionId, localStreamId)).catch(() => {});
  }

  enqueueIfPendingLocal(sessionId: SessionId): void {
    void this.runtime.runPromise(this.service.enqueueIfPendingLocal(sessionId)).catch(() => {});
  }

  recheck(sessionId: SessionId): void {
    void this.runtime.runPromise(this.service.recheck(sessionId)).catch(() => {});
  }

  wake(sessionId: SessionId): void {
    void this.runtime.runPromise(this.service.wake(sessionId)).catch(() => {});
  }

  prioritize(sessionId: SessionId): void {
    void this.runtime.runPromise(this.service.prioritize(sessionId)).catch(() => {});
  }

  remove(sessionId: SessionId): void {
    void this.runtime.runPromise(this.service.remove(sessionId)).catch(() => {});
  }

  cancelRemove(sessionId: SessionId): void {
    void this.runtime.runPromise(this.service.cancelRemove(sessionId)).catch(() => {});
  }

  nudgeOnline(): void {
    void this.runtime.runPromise(this.service.nudgeOnline).catch(() => {});
  }

  syncSession(
    sessionId: SessionId,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal }
  ): Promise<boolean> {
    if (options?.signal?.aborted) return Promise.resolve(false);
    return this.runtime
      .runPromise(this.service.syncSession(sessionId, options), {
        ...(options?.signal ? { signal: options.signal } : {}),
      })
      .catch(() => false);
  }

  pendingWork(): ReadonlyMap<SessionId, boolean> {
    return this.service.pendingWork();
  }

  pendingBacklogProbes(): ReadonlySet<SessionId> {
    return this.service.pendingBacklogProbes();
  }

  activeRoomCount(): number {
    return this.service.activeRoomCount();
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    return (this.closing = (async () => {
      const incompletePhases: string[] = [];
      let closeError: unknown;
      let releaseSettled: Promise<boolean> | undefined;
      try {
        await this.runtime.runPromise(this.service.close);
      } catch (error) {
        if (error instanceof RoostSyncDrainIncompleteError) {
          incompletePhases.push(...error.phases);
          releaseSettled = error.releaseSettled;
        } else {
          closeError = error;
        }
      } finally {
        const tailBudgetMs = Math.min(this.releaseTimeoutMs, 500);
        const scopeOk = await this.runtime
          .runPromise(awaitBounded(Scope.close(this.scope, Exit.void), tailBudgetMs))
          .catch(() => false);
        if (!scopeOk) incompletePhases.push('scope-close');
        const disposeOk = await Effect.runPromise(
          awaitBounded(this.runtime.disposeEffect, tailBudgetMs)
        ).catch(() => false);
        if (!disposeOk) incompletePhases.push('runtime-dispose');
      }
      if (incompletePhases.length > 0) {
        const canRecover =
          closeError === undefined &&
          !incompletePhases.includes('scope-close') &&
          releaseSettled !== undefined;
        throw new RoostSyncDrainIncompleteError(
          incompletePhases,
          closeError,
          canRecover ? { releaseSettled } : undefined
        );
      }
      if (closeError !== undefined) throw closeError;
    })());
  }
}

export { DurableReleaseFailure };
