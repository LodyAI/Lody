import { createStreamsAttribution } from '@lody/shared/streams-attribution';
import { cliStreamsHost } from '@/utils/streams-attribution';
import { access, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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
  Scope,
  Semaphore,
  Stream as EffectStream,
} from 'effect';
import type { PayloadProtectionProvider } from '@loro-dev/streams-crdt';
import {
  DurableFailure,
  StreamsAuth,
  makeDurableStream,
  type ExplicitDurableAdapter,
  type ExplicitDurableApplyContext,
  type ExplicitDurableHealth,
  type ExplicitDurablePersistence,
  type ExplicitDurableStream,
  type ExplicitDurableSubscription,
  type StreamsWebSocketOptions,
  type TransportError,
} from '@loro-dev/streams-crdt/effect';
import {
  RoostNativeClient,
  type ExplicitSyncScope,
  type RoostNodeStream,
  type UpdateRef,
} from '@loro-dev/roost-node';
import {
  NodeLodyHistory,
  isPrimarySegmentId,
  stateTargetTurnId,
} from '@loro-dev/roost/lody-history';
import {
  LORO_STREAMS_BUCKET_ID,
  ROOST_STREAM_PROGRESS_VERSION,
  ROOST_STREAM_MAX_BATCH_PLAINTEXT_BYTES,
  RoostCloudHistoryRequestError,
  RoostCloudHistoryTransportError,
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
import type { SessionDataChangeListener } from '@lody/shared/session-data';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { formatErrorMessage } from '@/utils/format-error';
import { getCliHttpFetch } from '@/utils/http-transport';
import type { Logger } from '@/utils/logger';
import { closeRoostNativeClient } from './roost-native-client-close';
import {
  ROOST_STREAMS_EXPLICIT_CURSOR_TABLE,
  RoostSyncDrainIncompleteError,
  parseRoostDownloadRow,
  roostStreamsSyncRemoteId,
  type RoostStreamsSyncAuth,
} from './roost-streams-sync';

export const ROOST_REMOTE_BACKWARD_STATE_TABLE = 'lody_roost_replica_backward_v1';

const PAGE_SIZE = 40;
const BACKWARD_PAGE_BYTES = 256 * 1024;
const MAX_TAIL_JOIN_PAGES = 32;
const MAX_PREFIX_BACKFILL_PAGES = 8;
const MAX_IMPORT_CHUNK_RAW_BYTES = 2 * 1024 * 1024;
const MAX_CURSOR_CAS_ATTEMPTS = 4;
const DEFAULT_MAX_RESIDENT_ROOMS = 64;
const DEFAULT_IDLE_UNSUBSCRIBE_MS = 2 * 60_000;
const DEFAULT_RELEASE_TIMEOUT_MS = 5_000;
const DEFAULT_SYNC_TIMEOUT_MS = 15_000;
const DEFAULT_REFUSAL_COOLDOWN_MS = 30_000;
const DEFAULT_REMOTE_WRITE_COHERENCE_MS = 60_000;
const MAX_RECENT_REMOTE_WRITE_SESSIONS = 256;
/** This client never writes; the owner only satisfies the constructor. */
const READ_ONLY_CLIENT_OWNER = new Uint8Array(32).fill(1);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export type RoostRemoteReadClientLease = {
  readonly client: RoostNativeClient;
  release(): Promise<void>;
};

export type BackwardReplicaState = {
  readonly version: typeof ROOST_STREAM_PROGRESS_VERSION;
  readonly streamUrl: string;
  readonly initialized: boolean;
  readonly reachedStart: boolean;
  readonly beforeOffset?: string;
};

export type RoostRemoteReadRoomHandle = {
  readonly sessionId: SessionId;
  readonly localStreamId: string;
  readonly streamUrl: string;
  readonly localStream: RoostNodeStream;
  readonly history: NodeLodyHistory;
  readonly ready: boolean;
  readonly readBackwardState: () => Promise<BackwardReplicaState>;
  readonly ensureBackwardSatisfied: (isSatisfied: () => Promise<boolean>) => Promise<void>;
  readonly ensureBackfilledToStart: () => Promise<void>;
};

export type RoostRemoteReadSyncOptions = {
  readonly workspaceId: WorkspaceId;
  readonly streamsBaseUrl: string;
  readonly bucketId?: string;
  readonly shardHostSuffix?: string;
  readonly webSocketEnabled: boolean;
  readonly webSocket?: StreamsWebSocketOptions;
  /** Borrowed workspace token callback; never closed by remote read sync. */
  readonly auth: RoostStreamsSyncAuth;
  readonly logger: Logger;
  readonly fetch?: typeof fetch;
  readonly payloadProtection?: {
    readonly resolveProvider: (sessionId: SessionId) => PayloadProtectionProvider;
  };
  readonly dbPath?: string;
  readonly acquireClient?: () => Promise<RoostRemoteReadClientLease>;
  readonly maxResidentRooms?: number;
  readonly idleUnsubscribeMs?: number;
  readonly releaseTimeoutMs?: number;
  readonly syncTimeoutMs?: number;
  readonly refusalCooldownMs?: number;
  readonly remoteWriteCoherenceMs?: number;
};

export type RecentRemoteWriteRecord = {
  readonly writtenTurnIds: ReadonlySet<string>;
  readonly mutatedTurnIds: ReadonlySet<string>;
  readonly hasUntargetedMutation: boolean;
};

export type RemoteWriteNote = {
  readonly writtenTurnId?: string;
  readonly mutatedTurnId?: string;
  readonly untargetedMutation?: boolean;
};

type RemoteClientPoolEntry = {
  client: RoostNativeClient;
  refs: number;
};

const remoteClientPools = new Map<string, RemoteClientPoolEntry>();
const openingRemoteClients = new Map<string, Promise<RemoteClientPoolEntry>>();
const closingRemoteClients = new Map<string, Promise<void>>();

export function defaultRoostRemoteCacheDbPath(): string {
  return (
    process.env.LODY_ROOST_REMOTE_CACHE_DB_PATH?.trim() ||
    join(getLodyDataDir(undefined, homedir()), 'roost-remote-cache.sqlite3')
  );
}

export function roostRemoteLocalStreamId(workspaceId: WorkspaceId, sessionId: SessionId): string {
  return getLoroSessionHistoryStreamId(workspaceId, sessionId);
}

async function releaseRemoteClient(key: string, entry: RemoteClientPoolEntry): Promise<void> {
  if (--entry.refs > 0) return;
  if (remoteClientPools.get(key) === entry) remoteClientPools.delete(key);
  const closing = closeRoostNativeClient(entry.client);
  const closingSafe = closing.catch(() => undefined);
  closingRemoteClients.set(key, closingSafe);
  try {
    await closing;
  } finally {
    if (closingRemoteClients.get(key) === closingSafe) closingRemoteClients.delete(key);
  }
}

export async function acquireRoostRemoteReadClient(
  dbPathOverride?: string
): Promise<RoostRemoteReadClientLease> {
  const key = resolve(dbPathOverride ?? defaultRoostRemoteCacheDbPath());
  for (;;) {
    const existing = remoteClientPools.get(key);
    if (existing) {
      existing.refs += 1;
      let released = false;
      return {
        client: existing.client,
        release: async () => {
          if (released) return;
          released = true;
          await releaseRemoteClient(key, existing);
        },
      };
    }
    const opening = openingRemoteClients.get(key);
    if (opening) {
      await opening.catch(() => undefined);
      continue;
    }
    const pendingClose = closingRemoteClients.get(key);
    const openPromise = (async (): Promise<RemoteClientPoolEntry> => {
      await pendingClose?.catch(() => undefined);
      await mkdir(dirname(key), { recursive: true });
      const client = new RoostNativeClient({
        dbPath: key,
        owner: READ_ONLY_CLIENT_OWNER,
        allowedOwners: 'any',
        maxQueuedRequests: 32,
        maxQueuedBytes: 40 * 1024 * 1024,
      });
      try {
        await client.ready;
        if (
          !client.capabilities.includes('any-owner-v1') ||
          !client.capabilities.includes('explicit-sync-v1') ||
          !client.capabilities.includes('purge-stream-v1')
        ) {
          throw new Error(
            'Roost Native explicit sync and purge support are required; update the CLI package'
          );
        }
      } catch (error) {
        await client.close().catch(() => undefined);
        throw error;
      }
      const entry: RemoteClientPoolEntry = { client, refs: 0 };
      remoteClientPools.set(key, entry);
      return entry;
    })();
    openingRemoteClients.set(key, openPromise);
    try {
      const entry = await openPromise;
      entry.refs += 1;
      let released = false;
      return {
        client: entry.client,
        release: async () => {
          if (released) return;
          released = true;
          await releaseRemoteClient(key, entry);
        },
      };
    } finally {
      if (openingRemoteClients.get(key) === openPromise) openingRemoteClients.delete(key);
    }
  }
}

function getTransportErrorStatus(error: TransportError | undefined): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  if ('status' in error && typeof error.status === 'number') return error.status;
  const ctx = 'context' in error ? error.context : undefined;
  if (ctx && typeof ctx === 'object' && 'status' in ctx && typeof ctx.status === 'number') {
    return ctx.status;
  }
  return undefined;
}

function extractHttpStatus(error: unknown): number | undefined {
  if (error instanceof RoostCloudHistoryRequestError) return error.status;
  if (error instanceof DurableFailure) return getTransportErrorStatus(error.transport);
  if (error && typeof error === 'object' && 'status' in error && typeof error.status === 'number') {
    return error.status;
  }
  return undefined;
}

function getTransportServerErrorCode(error: unknown): string | undefined {
  if (error instanceof DurableFailure) return getTransportServerErrorCode(error.transport);
  if (!error || typeof error !== 'object') return undefined;
  if ('serverErrorCode' in error && typeof error.serverErrorCode === 'string') {
    return error.serverErrorCode;
  }
  const ctx = 'context' in error ? error.context : undefined;
  if (
    ctx &&
    typeof ctx === 'object' &&
    'serverErrorCode' in ctx &&
    typeof ctx.serverErrorCode === 'string'
  ) {
    return ctx.serverErrorCode;
  }
  return undefined;
}

function isSpaceFencedServerErrorCode(code: string | undefined): boolean {
  return (
    code === 'space_deleted' || code === 'space_generation_fenced' || code === 'space_not_found'
  );
}

function isAuthRefusalStatus(status: number | undefined): status is number {
  return status === 401 || status === 403;
}

type TerminalFailureClassification =
  | { readonly kind: 'refusal'; readonly error: RoostCloudHistoryRequestError }
  | { readonly kind: 'stale-cache'; readonly error: RoostCloudHistoryRequestError };

function classifyTerminalFailure(
  error: unknown,
  healthStatus?: ExplicitDurableHealth['status']
): TerminalFailureClassification | undefined {
  if (!error) return undefined;
  const status = extractHttpStatus(error);
  const serverErrorCode = getTransportServerErrorCode(error);
  if (isAuthRefusalStatus(status) || isSpaceFencedServerErrorCode(serverErrorCode)) {
    const requestError =
      error instanceof RoostCloudHistoryRequestError
        ? error
        : new RoostCloudHistoryRequestError(status ?? 410);
    return { kind: 'refusal', error: requestError };
  }
  if (status === 410 || (status === 404 && healthStatus === 'error')) {
    const requestError =
      error instanceof RoostCloudHistoryRequestError
        ? error
        : new RoostCloudHistoryRequestError(status);
    return { kind: 'stale-cache', error: requestError };
  }
  return undefined;
}

function normalizeReadFailure(error: unknown): Error {
  if (
    error instanceof RoostCloudHistoryRequestError ||
    error instanceof RoostCloudHistoryTransportError
  ) {
    return error;
  }
  const status = extractHttpStatus(error);
  if (status !== undefined) return new RoostCloudHistoryRequestError(status);
  if (error instanceof Error && error.name === 'AbortError') return error;
  return new RoostCloudHistoryTransportError();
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

async function casWriteIndexValue(
  localStream: RoostNodeStream,
  table: string,
  keyBytes: Uint8Array,
  nextValue: Uint8Array | null,
  signal?: AbortSignal
): Promise<void> {
  const key = { table, key: keyBytes };
  for (let attempt = 0; attempt < MAX_CURSOR_CAS_ATTEMPTS; attempt += 1) {
    signal?.throwIfAborted();
    const [current] = await localStream.readIndex([key], { signal });
    const committed = await localStream.compareAndWriteIndex(
      [{ ...key, value: current ?? null }],
      [{ ...key, value: nextValue }],
      { signal }
    );
    if (committed) return;
  }
  throw new Error(`Roost remote replica index CAS exhausted (${table})`);
}

function decodeBackwardState(
  raw: Uint8Array | null,
  expectedStreamUrl: string
): BackwardReplicaState {
  const empty: BackwardReplicaState = {
    version: ROOST_STREAM_PROGRESS_VERSION,
    streamUrl: expectedStreamUrl,
    initialized: false,
    reachedStart: false,
  };
  if (!raw || raw.byteLength === 0) return empty;
  try {
    const parsed = JSON.parse(textDecoder.decode(raw)) as Partial<BackwardReplicaState>;
    if (
      parsed.version !== ROOST_STREAM_PROGRESS_VERSION ||
      parsed.streamUrl !== expectedStreamUrl ||
      typeof parsed.initialized !== 'boolean' ||
      typeof parsed.reachedStart !== 'boolean'
    ) {
      return empty;
    }
    return {
      version: ROOST_STREAM_PROGRESS_VERSION,
      streamUrl: expectedStreamUrl,
      initialized: parsed.initialized,
      reachedStart: parsed.reachedStart,
      ...(typeof parsed.beforeOffset === 'string' && parsed.beforeOffset.length > 0
        ? { beforeOffset: parsed.beforeOffset }
        : {}),
    };
  } catch {
    return empty;
  }
}

async function readBackwardState(
  localStream: RoostNodeStream,
  remoteId: Uint8Array,
  streamUrl: string,
  signal?: AbortSignal
): Promise<BackwardReplicaState> {
  const [raw] = await localStream.readIndex(
    [{ table: ROOST_REMOTE_BACKWARD_STATE_TABLE, key: remoteId }],
    { signal }
  );
  return decodeBackwardState(raw ?? null, streamUrl);
}

async function saveBackwardState(
  localStream: RoostNodeStream,
  remoteId: Uint8Array,
  next: BackwardReplicaState,
  signal?: AbortSignal
): Promise<void> {
  await casWriteIndexValue(
    localStream,
    ROOST_REMOTE_BACKWARD_STATE_TABLE,
    remoteId,
    textEncoder.encode(JSON.stringify(next)),
    signal
  );
}

async function hasSameTurnSequenceGaps(
  localStream: RoostNodeStream,
  signal?: AbortSignal
): Promise<boolean> {
  const pending = await localStream.pendingTurns(null, 256n, { signal });
  if (pending.length === 0) return false;
  const missing = await localStream.missingDependencies(pending, { signal });
  return missing.some((dep) => dep.sequences.length > 0);
}

async function classifyAppliedRemoteUpdates(
  localStream: RoostNodeStream,
  applied: readonly UpdateRef[],
  signal?: AbortSignal
): Promise<{ kind: 'changed'; ids: string[] } | { kind: 'structure' } | undefined> {
  if (applied.length === 0) return undefined;
  try {
    const byTurnId = new Map<string, { turnId: Uint8Array; hasCreate: boolean }>();
    for (const update of applied) {
      const key = Buffer.from(update.turnId).toString('hex');
      const existing = byTurnId.get(key);
      if (existing) {
        if (update.seq === 0n) existing.hasCreate = true;
      } else {
        byTurnId.set(key, { turnId: update.turnId, hasCreate: update.seq === 0n });
      }
    }
    const changedIds = new Set<string>();
    for (const { turnId, hasCreate } of byTurnId.values()) {
      const snap = await localStream.readTurn(turnId, { signal });
      if (snap.kind !== 'found') return { kind: 'structure' };
      const envelope = JSON.parse(snap.turn.contentJson) as unknown;
      if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
        return { kind: 'structure' };
      }
      const env = envelope as Record<string, unknown>;
      const meta = env.lodyHistory;
      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
        return { kind: 'structure' };
      }
      const metaObj = meta as Record<string, unknown>;
      const kind = metaObj.kind;
      const businessId = metaObj.businessId;
      const segmentId = metaObj.segmentId;
      if (
        metaObj.version !== '1' ||
        typeof kind !== 'string' ||
        typeof businessId !== 'string' ||
        typeof segmentId !== 'string'
      ) {
        return { kind: 'structure' };
      }
      if (kind === 'supersession') return { kind: 'structure' };
      if (kind === 'message') {
        if (isPrimarySegmentId(segmentId)) {
          if (hasCreate) return { kind: 'structure' };
          changedIds.add(businessId);
          continue;
        }
        if (stateTargetTurnId(segmentId)) {
          changedIds.add(businessId);
          continue;
        }
        return { kind: 'structure' };
      }
      if (kind === 'permission_response') {
        const payload = env.content;
        if (
          payload &&
          typeof payload === 'object' &&
          !Array.isArray(payload) &&
          typeof (payload as Record<string, unknown>).assistantBusinessId === 'string' &&
          (payload as Record<string, unknown>).assistantBusinessId
        ) {
          changedIds.add((payload as Record<string, unknown>).assistantBusinessId as string);
          continue;
        }
        return { kind: 'structure' };
      }
      return { kind: 'structure' };
    }
    if (changedIds.size > 0) return { kind: 'changed', ids: [...changedIds] };
    return undefined;
  } catch {
    return { kind: 'structure' };
  }
}

function isRoomHealthy(health: ExplicitDurableHealth): boolean {
  return (
    health.ready && health.online && health.status === 'joined' && health.lastError === undefined
  );
}

function combineSignals(a: AbortSignal, b: AbortSignal): AbortSignal {
  if (b.aborted) return b;
  if (a.aborted) return a;
  return AbortSignal.any([a, b]);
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

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

type RemoteReadRoom = {
  readonly sessionId: SessionId;
  readonly localStreamId: string;
  readonly physicalStreamId: string;
  readonly streamUrl: string;
  readonly remoteId: Uint8Array;
  readonly scope: ExplicitSyncScope;
  readonly localStream: RoostNodeStream;
  readonly history: NodeLodyHistory;
  readonly roomScope: Scope.Closeable;
  readonly closeAbortController: AbortController;
  readonly stream: ExplicitDurableStream;
  readonly subscription: ExplicitDurableSubscription;
  readonly backwardLock: Semaphore.Semaphore;
  readonly reconnectLock: Semaphore.Semaphore;
  readonly readyWaiters: Set<Deferred.Deferred<never, Error>>;
  readonly backwardFibers: Set<Fiber.Fiber<void, Error>>;
  readyGeneration: number;
  healthFiber: Fiber.Fiber<void, never> | undefined;
  missingStreamProbeFiber: Fiber.Fiber<void, never> | undefined;
  prefixGapFiber: Fiber.Fiber<void, never> | undefined;
  reconnectFiber: Fiber.Fiber<void, never> | undefined;
  activeWaiters: number;
  lastActivityAtMs: number;
  tailJoinPages: number;
  hadStoredCursorAtBoot: boolean;
  /** This join reads the whole stream forward once more; see `ROOST_STREAM_PROGRESS_VERSION`. */
  readonly recovering: boolean;
  everHealthy: boolean;
  initialReadySettled: boolean;
  closed: boolean;
  closeDeferred: Deferred.Deferred<boolean> | undefined;
};

export interface RoostRemoteReadSync {
  readonly withRoom: <A>(
    sessionId: SessionId,
    fn: (handle: RoostRemoteReadRoomHandle) => Promise<A>,
    options?: { readonly timeoutMs?: number; readonly sync?: boolean }
  ) => Effect.Effect<A, unknown>;
  readonly subscribe: (
    sessionId: SessionId,
    listener: SessionDataChangeListener
  ) => Effect.Effect<() => void>;
  readonly syncSession: (
    sessionId: SessionId,
    options?: { readonly timeoutMs?: number }
  ) => Effect.Effect<boolean>;
  readonly noteRemoteWrite: (sessionId: SessionId, note: RemoteWriteNote) => void;
  readonly getRecentRemoteWrite: (sessionId: SessionId) => RecentRemoteWriteRecord | undefined;
  readonly purgeSession: (sessionId: SessionId) => Effect.Effect<void>;
  readonly nudgeOnline: Effect.Effect<void>;
  readonly activeRoomCount: () => number;
  readonly close: Effect.Effect<void, RoostSyncDrainIncompleteError>;
}

/** Native Effect workspace-scoped read-only partial Roost replica sync for remote-owned sessions. */
export const makeRoostRemoteReadSync = Effect.fnUntraced(function* (
  options: RoostRemoteReadSyncOptions
): Effect.fn.Return<RoostRemoteReadSync, never, Scope.Scope> {
  const managerScope = yield* Scope.Scope;
  const clock = yield* Clock.Clock;
  const serviceContext = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(serviceContext);
  const runPromise = Effect.runPromiseWith(serviceContext);
  const bucketId = options.bucketId ?? LORO_STREAMS_BUCKET_ID;
  if (
    options.payloadProtection &&
    (!options.bucketId || options.bucketId === LORO_STREAMS_BUCKET_ID)
  ) {
    throw new Error('Encrypted Roost remote read sync requires a non-plaintext bucketId');
  }
  const maxResidentRooms = options.maxResidentRooms ?? DEFAULT_MAX_RESIDENT_ROOMS;
  const idleUnsubscribeMs = options.idleUnsubscribeMs ?? DEFAULT_IDLE_UNSUBSCRIBE_MS;
  const releaseTimeoutMs = options.releaseTimeoutMs ?? DEFAULT_RELEASE_TIMEOUT_MS;
  const defaultSyncTimeoutMs = options.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
  const refusalCooldownMs = options.refusalCooldownMs ?? DEFAULT_REFUSAL_COOLDOWN_MS;
  const remoteWriteCoherenceMs =
    options.remoteWriteCoherenceMs ?? DEFAULT_REMOTE_WRITE_COHERENCE_MS;
  const fetchImpl = options.fetch ?? getCliHttpFetch({ logger: options.logger });
  const resolvedDbPath = resolve(options.dbPath ?? defaultRoostRemoteCacheDbPath());
  const acquireClient =
    options.acquireClient ?? (() => acquireRoostRemoteReadClient(resolvedDbPath));
  const shardUrls = getLoroStreamsShardUrls(options.streamsBaseUrl, options.shardHostSuffix);

  let closed = false;
  let closeDeferred: Deferred.Deferred<void, RoostSyncDrainIncompleteError> | undefined;
  let clientLease: RoostRemoteReadClientLease | undefined;
  let clientAcquiring: Deferred.Deferred<RoostRemoteReadClientLease, unknown> | undefined;
  let lateLeaseReleaseFailed = false;
  let idleSweepFiber: Fiber.Fiber<void, never> | undefined;
  let activeJoinCount = 0;
  let activeJoinIdle: Deferred.Deferred<void> | undefined;
  let abortedJoinCleanupFailed = false;

  const rooms = new Map<SessionId, RemoteReadRoom>();
  const closingRooms = new Set<RemoteReadRoom>();
  const joiningAbortControllers = new Set<AbortController>();
  const roomLocks = new Map<SessionId, Semaphore.Semaphore>();
  const sessionListeners = new Map<SessionId, Set<SessionDataChangeListener>>();
  const refusedSessions = new Map<
    SessionId,
    { readonly error: RoostCloudHistoryRequestError; readonly expiresAtMs: number }
  >();
  const staleCacheNeedsPurge = new Set<SessionId>();
  const staleResetInProgress = new Set<SessionId>();
  const recentRemoteWrites = new Map<
    SessionId,
    {
      readonly writtenTurnIds: Set<string>;
      readonly mutatedTurnIds: Set<string>;
      hasUntargetedMutation: boolean;
      expiresAtMs: number;
    }
  >();
  const backgroundFibers = new Set<Fiber.Fiber<void, never>>();

  const recordStaleResetInProgress = (sessionId: SessionId): void => {
    staleResetInProgress.delete(sessionId);
    if (staleResetInProgress.size >= MAX_RECENT_REMOTE_WRITE_SESSIONS) {
      const oldest = staleResetInProgress.values().next().value;
      if (oldest !== undefined) staleResetInProgress.delete(oldest);
    }
    staleResetInProgress.add(sessionId);
  };

  const markRoomHealthy = (room: RemoteReadRoom): void => {
    room.everHealthy = true;
    staleResetInProgress.delete(room.sessionId);
  };

  const isStaleRoom = (sessionId: SessionId, roomOverride?: RemoteReadRoom): boolean =>
    roomOverride !== undefined && (roomOverride.closed || rooms.get(sessionId) !== roomOverride);

  const activeRefusal = (sessionId: SessionId): RoostCloudHistoryRequestError | undefined => {
    const entry = refusedSessions.get(sessionId);
    if (!entry) return undefined;
    if (clock.currentTimeMillisUnsafe() >= entry.expiresAtMs) {
      refusedSessions.delete(sessionId);
      return undefined;
    }
    return entry.error;
  };

  const noteRemoteWrite = (sessionId: SessionId, note: RemoteWriteNote): void => {
    if (closed) return;
    const now = clock.currentTimeMillisUnsafe();
    const expiresAtMs = now + remoteWriteCoherenceMs;
    let entry = recentRemoteWrites.get(sessionId);
    if (entry && now >= entry.expiresAtMs) {
      recentRemoteWrites.delete(sessionId);
      entry = undefined;
    }
    if (!entry) {
      if (recentRemoteWrites.size >= MAX_RECENT_REMOTE_WRITE_SESSIONS) {
        for (const [id, candidate] of recentRemoteWrites) {
          if (now >= candidate.expiresAtMs) recentRemoteWrites.delete(id);
        }
        while (recentRemoteWrites.size >= MAX_RECENT_REMOTE_WRITE_SESSIONS) {
          const oldest = recentRemoteWrites.keys().next().value;
          if (oldest === undefined) break;
          recentRemoteWrites.delete(oldest);
        }
      }
      entry = {
        writtenTurnIds: new Set(),
        mutatedTurnIds: new Set(),
        hasUntargetedMutation: false,
        expiresAtMs,
      };
      recentRemoteWrites.set(sessionId, entry);
    } else {
      // Refresh LRU insertion order and TTL.
      recentRemoteWrites.delete(sessionId);
      entry.expiresAtMs = expiresAtMs;
      recentRemoteWrites.set(sessionId, entry);
    }
    if (note.writtenTurnId) entry.writtenTurnIds.add(note.writtenTurnId);
    if (note.mutatedTurnId) entry.mutatedTurnIds.add(note.mutatedTurnId);
    if (note.untargetedMutation) entry.hasUntargetedMutation = true;

    const room = rooms.get(sessionId);
    if (room && !room.closed && !activeRefusal(sessionId)) {
      runFork(room.subscription.nudgeRead.pipe(Effect.catchCause(() => Effect.void)));
    }
  };

  const getRecentRemoteWrite = (sessionId: SessionId): RecentRemoteWriteRecord | undefined => {
    if (closed) return undefined;
    const entry = recentRemoteWrites.get(sessionId);
    if (!entry) return undefined;
    if (clock.currentTimeMillisUnsafe() >= entry.expiresAtMs) {
      recentRemoteWrites.delete(sessionId);
      return undefined;
    }
    return entry;
  };

  const lockFor = (sessionId: SessionId): Semaphore.Semaphore => {
    let lock = roomLocks.get(sessionId);
    if (!lock) {
      lock = Semaphore.makeUnsafe(1);
      roomLocks.set(sessionId, lock);
    }
    return lock;
  };

  const notifySessionChange = (
    sessionId: SessionId,
    change: Parameters<SessionDataChangeListener>[0]
  ): void => {
    if (closed) return;
    const set = sessionListeners.get(sessionId);
    if (!set || set.size === 0) return;
    for (const listener of [...set]) {
      try {
        listener(change);
      } catch (error) {
        options.logger.debug(
          `[${sessionId}] Roost remote read observer failed: ${formatErrorMessage(error)}`
        );
      }
    }
  };

  const isRoomEvictable = (room: RemoteReadRoom): boolean =>
    !room.closed &&
    room.activeWaiters === 0 &&
    (sessionListeners.get(room.sessionId)?.size ?? 0) === 0;

  const getClient: Effect.Effect<RoostRemoteReadClientLease, unknown> = Effect.suspend(() => {
    if (closed) return Effect.fail(new RoostCloudHistoryTransportError());
    if (clientLease) return Effect.succeed(clientLease);
    if (clientAcquiring) return Deferred.await(clientAcquiring);
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (closed) return yield* Effect.fail(new RoostCloudHistoryTransportError());
        if (clientLease) return clientLease;
        if (clientAcquiring) return yield* restore(Deferred.await(clientAcquiring));
        const deferred = Deferred.makeUnsafe<RoostRemoteReadClientLease, unknown>();
        clientAcquiring = deferred;
        const releaseQuietly = (lease: RoostRemoteReadClientLease) =>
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
                      `[${options.workspaceId}] Late Roost remote read client release failed after close: ${formatErrorMessage(Cause.pretty(releaseExit.cause))}`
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
                try: () => acquireClient(),
                catch: (error) => error,
              })
            );
            if (Exit.isFailure(exit)) {
              if (clientAcquiring === deferred) clientAcquiring = undefined;
              yield* Deferred.failCause(deferred, exit.cause);
              return;
            }
            if (closed) {
              yield* releaseQuietly(exit.value);
              if (clientAcquiring === deferred) clientAcquiring = undefined;
              yield* Deferred.fail(deferred, new RoostCloudHistoryTransportError());
              return;
            }
            clientLease = exit.value;
            if (clientAcquiring === deferred) clientAcquiring = undefined;
            yield* Deferred.succeed(deferred, exit.value);
          })
        ).pipe(Effect.forkDetach);
        return yield* restore(Deferred.await(deferred));
      })
    );
  });

  const defaultWsAuth = createLoroStreamsWebSocketAuth((ctx) => {
    if (closed) return Promise.resolve(undefined);
    return runPromise(options.auth(ctx));
  }, 'roost_remote_read_websocket_token_unavailable');

  const webSocketOptions: { webSocket?: StreamsWebSocketOptions } = options.webSocket
    ? { webSocket: { ...options.webSocket, auth: options.webSocket.auth ?? defaultWsAuth } }
    : loroStreamsWebSocketOptions(
        options.webSocketEnabled,
        options.streamsBaseUrl,
        options.workspaceId,
        defaultWsAuth
      );

  const makeAuthLayer = (
    sessionId: SessionId,
    isStale: () => boolean,
    getRoom: () => RemoteReadRoom | undefined
  ) =>
    Layer.succeed(StreamsAuth, {
      enabled: true,
      getToken: (context) => {
        if (closed || isStale()) return Effect.fail(new RoostCloudHistoryTransportError());
        const existingRefusal = activeRefusal(sessionId);
        if (existingRefusal) return Effect.fail(existingRefusal);
        return options
          .auth({
            reason: context.reason,
            ...(context.reason === 'unauthorized'
              ? {
                  status: context.status,
                  ...(context.previousToken === undefined
                    ? {}
                    : { previousToken: context.previousToken }),
                }
              : {}),
          })
          .pipe(
            Effect.tapError((error) =>
              Effect.sync(() => {
                if (closed || isStale()) return;
                const terminal = classifyTerminalFailure(error);
                if (terminal?.kind === 'refusal') {
                  latchRefusalSync(sessionId, terminal.error, getRoom());
                }
              })
            )
          );
      },
    });

  const closeScopeQuietly = (
    scope: Scope.Closeable,
    label: string,
    timeoutMs = releaseTimeoutMs
  ): Effect.Effect<boolean> =>
    awaitBounded(
      Effect.exit(Scope.close(scope, Exit.void)).pipe(
        Effect.flatMap((exit) => {
          if (Exit.isFailure(exit)) {
            options.logger.debug(
              `[${label}] Roost remote read scope close failed: ${formatErrorMessage(Cause.pretty(exit.cause))}`
            );
            return Effect.failCause(exit.cause);
          }
          return Effect.void;
        })
      ),
      timeoutMs
    );

  const failReadyWaiters = (room: RemoteReadRoom, error: Error): void => {
    for (const waiter of room.readyWaiters) {
      Deferred.doneUnsafe(waiter, Exit.fail(error));
    }
    room.readyWaiters.clear();
  };

  const closeRoom = (room: RemoteReadRoom): Effect.Effect<boolean> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        if (room.closeDeferred) return restore(Deferred.await(room.closeDeferred));
        const done = Deferred.makeUnsafe<boolean>();
        room.closeDeferred = done;
        room.closed = true;
        room.closeAbortController.abort();
        if (rooms.get(room.sessionId) === room) rooms.delete(room.sessionId);
        closingRooms.add(room);
        failReadyWaiters(room, new RoostCloudHistoryTransportError());
        let completedCleanly = false;
        return Effect.gen(function* () {
          const helperFibers: Fiber.Fiber<unknown, unknown>[] = [];
          if (room.healthFiber) {
            helperFibers.push(room.healthFiber);
            room.healthFiber = undefined;
          }
          if (room.missingStreamProbeFiber) {
            helperFibers.push(room.missingStreamProbeFiber);
            room.missingStreamProbeFiber = undefined;
          }
          if (room.prefixGapFiber) {
            helperFibers.push(room.prefixGapFiber);
            room.prefixGapFiber = undefined;
          }
          if (room.reconnectFiber) {
            helperFibers.push(room.reconnectFiber);
            room.reconnectFiber = undefined;
          }
          for (const fiber of room.backwardFibers) {
            helperFibers.push(fiber);
          }
          room.backwardFibers.clear();
          const closeStartedAt = yield* Clock.currentTimeMillis;
          const remainingCloseMs = Effect.map(Clock.currentTimeMillis, (now) =>
            Math.max(1, releaseTimeoutMs - Math.max(0, now - closeStartedAt))
          );
          let streamClean = true;
          const waitOk = yield* awaitBounded(
            Effect.all(
              [
                helperFibers.length > 0
                  ? Effect.forEach(helperFibers, (fiber) => Fiber.interrupt(fiber), {
                      concurrency: 'unbounded',
                    }).pipe(Effect.asVoid)
                  : Effect.void,
                Effect.exit(room.stream.close).pipe(
                  Effect.tap((closeExit) =>
                    Exit.isFailure(closeExit)
                      ? Effect.sync(() => {
                          streamClean = false;
                        })
                      : Effect.void
                  )
                ),
                room.backwardLock.withPermit(Effect.void).pipe(Effect.asVoid),
              ],
              { concurrency: 'unbounded' }
            ),
            releaseTimeoutMs
          );
          const scopeBudgetMs = yield* remainingCloseMs;
          const scopeOk = yield* closeScopeQuietly(room.roomScope, room.sessionId, scopeBudgetMs);
          completedCleanly = waitOk && streamClean && scopeOk;
          return completedCleanly;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              closingRooms.delete(room);
              Deferred.doneUnsafe(done, Exit.succeed(completedCleanly));
            })
          )
        );
      })
    );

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

  const purgeLocalCacheStream = (sessionId: SessionId): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (closed) return;
      let lease = clientLease;
      if (!lease) {
        const shouldAcquire =
          clientAcquiring !== undefined ||
          options.acquireClient !== undefined ||
          (yield* Effect.promise(() => fileExists(resolvedDbPath)));
        if (!shouldAcquire) return;
        lease = yield* getClient.pipe(Effect.catch(() => Effect.succeed(undefined)));
        if (!lease) return;
      }
      const localStreamId = roostRemoteLocalStreamId(options.workspaceId, sessionId);
      yield* Effect.tryPromise({
        try: (signal) => lease.client.purgeStream(localStreamId, undefined, { signal }),
        catch: () => undefined,
      }).pipe(Effect.ignore);
    });

  const detachAndPurgeRoomSync = (
    sessionId: SessionId,
    error: RoostCloudHistoryRequestError,
    roomOverride?: RemoteReadRoom,
    notifyObservers = false
  ): void => {
    if (closed || isStaleRoom(sessionId, roomOverride)) return;
    staleCacheNeedsPurge.add(sessionId);
    const room = roomOverride ?? rooms.get(sessionId);
    if (room) {
      room.closed = true;
      room.closeAbortController.abort();
      if (rooms.get(sessionId) === room) rooms.delete(sessionId);
      if (!room.closeDeferred) closingRooms.add(room);
      failReadyWaiters(room, error);
    }
    runFork(
      trackBackground(
        Effect.gen(function* () {
          if (room) yield* closeRoom(room);
          let didPurge = false;
          yield* lockFor(sessionId).withPermit(
            Effect.gen(function* () {
              if (closed || rooms.has(sessionId)) return;
              if (staleCacheNeedsPurge.has(sessionId)) {
                yield* purgeLocalCacheStream(sessionId);
                staleCacheNeedsPurge.delete(sessionId);
                didPurge = true;
              }
            })
          );
          if (
            notifyObservers &&
            didPurge &&
            !closed &&
            !rooms.has(sessionId) &&
            activeRefusal(sessionId) === undefined
          ) {
            notifySessionChange(sessionId, { kind: 'structure' });
          }
        }).pipe(Effect.catchCause(() => Effect.void))
      )
    );
  };

  const latchRefusalSync = (
    sessionId: SessionId,
    error: RoostCloudHistoryRequestError,
    roomOverride?: RemoteReadRoom
  ): void => {
    if (closed || isStaleRoom(sessionId, roomOverride)) return;
    const existing = activeRefusal(sessionId);
    if (existing) {
      const roomToClose = roomOverride ?? rooms.get(sessionId);
      if (roomToClose && !roomToClose.closed) {
        roomToClose.closed = true;
        roomToClose.closeAbortController.abort();
        if (rooms.get(sessionId) === roomToClose) rooms.delete(sessionId);
        if (!roomToClose.closeDeferred) closingRooms.add(roomToClose);
        failReadyWaiters(roomToClose, existing);
        runFork(trackBackground(closeRoom(roomToClose).pipe(Effect.catchCause(() => Effect.void))));
      }
      return;
    }
    staleResetInProgress.delete(sessionId);
    refusedSessions.set(sessionId, {
      error,
      expiresAtMs: clock.currentTimeMillisUnsafe() + refusalCooldownMs,
    });
    detachAndPurgeRoomSync(sessionId, error, roomOverride, false);
  };

  const resetStaleRoomCacheSync = (
    sessionId: SessionId,
    error: RoostCloudHistoryRequestError,
    roomOverride?: RemoteReadRoom
  ): void => {
    if (closed || isStaleRoom(sessionId, roomOverride)) return;
    const targetRoom = roomOverride ?? rooms.get(sessionId);
    const canResetOnce =
      targetRoom !== undefined &&
      (targetRoom.everHealthy || targetRoom.hadStoredCursorAtBoot) &&
      !staleResetInProgress.has(sessionId);
    if (!canResetOnce) {
      latchRefusalSync(sessionId, error, roomOverride);
      return;
    }
    recordStaleResetInProgress(sessionId);
    detachAndPurgeRoomSync(sessionId, error, targetRoom, true);
  };

  const handleSessionFailure = (
    sessionId: SessionId,
    error: unknown,
    roomOverride?: RemoteReadRoom,
    healthStatus?: ExplicitDurableHealth['status']
  ): Error => {
    if (isStaleRoom(sessionId, roomOverride)) {
      const terminal = classifyTerminalFailure(error, healthStatus);
      return activeRefusal(sessionId) ?? terminal?.error ?? normalizeReadFailure(error);
    }
    const existingRefusal = activeRefusal(sessionId);
    if (existingRefusal) return existingRefusal;
    const terminal = classifyTerminalFailure(error, healthStatus);
    if (terminal?.kind === 'refusal') {
      latchRefusalSync(sessionId, terminal.error, roomOverride);
      return terminal.error;
    }
    if (terminal?.kind === 'stale-cache') {
      resetStaleRoomCacheSync(sessionId, terminal.error, roomOverride);
      return terminal.error;
    }
    return normalizeReadFailure(error);
  };

  const ensureReconnect = (
    room: RemoteReadRoom,
    opts?: { readonly force?: boolean }
  ): Effect.Effect<Fiber.Fiber<void, never> | undefined> =>
    room.reconnectLock.withPermit(
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (closed || room.closed || activeRefusal(room.sessionId) !== undefined)
            return undefined;
          if (isTargetRoomHealthy(room, room.subscription.health)) return undefined;
          const existingFiber = room.reconnectFiber;
          if (existingFiber) {
            const stalledOnError =
              opts?.force === true &&
              room.subscription.health.generation >= room.readyGeneration &&
              (room.subscription.health.lastError !== undefined ||
                !room.subscription.health.online ||
                room.subscription.health.status === 'error' ||
                room.subscription.health.status === 'disconnected');
            if (!stalledOnError) return existingFiber;
            room.reconnectFiber = undefined;
            const intExit = yield* Effect.exit(restore(Fiber.interrupt(existingFiber)));
            if (Exit.isFailure(intExit) && Cause.hasInterruptsOnly(intExit.cause)) {
              return yield* Effect.failCause(intExit.cause);
            }
            if (
              closed ||
              room.closed ||
              activeRefusal(room.sessionId) !== undefined ||
              isTargetRoomHealthy(room, room.subscription.health)
            ) {
              return undefined;
            }
          }
          room.readyGeneration = Math.max(
            room.readyGeneration,
            room.subscription.health.generation + 1
          );
          let selfFiber: Fiber.Fiber<void, never> | undefined;
          const fiber = yield* room.stream.retryRelease.pipe(
            Effect.andThen(room.stream.reconnect),
            Effect.andThen(room.subscription.nudgeRead),
            Effect.catch((error) =>
              Effect.sync(() => {
                if (closed || room.closed || room.reconnectFiber !== selfFiber) return;
                const handled = handleSessionFailure(room.sessionId, error, room);
                if (!room.closed) failReadyWaiters(room, handled);
              })
            ),
            Effect.catchCause(() => Effect.void),
            Effect.ensuring(
              Effect.sync(() => {
                if (room.reconnectFiber === selfFiber) room.reconnectFiber = undefined;
              })
            ),
            Effect.forkIn(room.roomScope)
          );
          selfFiber = fiber;
          room.reconnectFiber = fiber;
          return fiber;
        })
      )
    );

  const fetchOneBackwardPage = (
    room: RemoteReadRoom,
    notifyObservers: boolean
  ): Effect.Effect<{ fetched: boolean; reachedStart: boolean }, Error> =>
    Effect.gen(function* () {
      const closedFailure = (): Error =>
        activeRefusal(room.sessionId) ?? new RoostCloudHistoryTransportError();
      const refused = activeRefusal(room.sessionId);
      if (refused) return yield* Effect.fail(refused);
      if (closed || room.closed) return yield* Effect.fail(closedFailure());
      const state = yield* Effect.tryPromise({
        try: (signal) =>
          readBackwardState(
            room.localStream,
            room.remoteId,
            room.streamUrl,
            combineSignals(signal, room.closeAbortController.signal)
          ),
        catch: (error) => (closed || room.closed ? closedFailure() : normalizeReadFailure(error)),
      });
      if (closed || room.closed) return yield* Effect.fail(closedFailure());
      if (state.reachedStart) return { fetched: false, reachedStart: true };
      const page = yield* room.stream
        .readBackwardMessages({
          ...(state.beforeOffset ? { before: state.beforeOffset } : {}),
          pageBytes: BACKWARD_PAGE_BYTES,
        })
        .pipe(
          Effect.catch((error) => Effect.fail(handleSessionFailure(room.sessionId, error, room)))
        );
      if (closed || room.closed) return yield* Effect.fail(closedFailure());
      if (page.items.length > 0) {
        yield* Effect.uninterruptible(
          Effect.tryPromise({
            try: async () => {
              for (const chunk of chunkRemoteItems(page.items)) {
                if (closed || room.closed) throw closedFailure();
                await room.localStream.importRemoteBatch(
                  room.scope,
                  { items: chunk, partial: true },
                  { signal: room.closeAbortController.signal }
                );
              }
              if (closed || room.closed) throw closedFailure();
              await room.history.catchUpIndex();
            },
            catch: (error) =>
              closed || room.closed ? closedFailure() : normalizeReadFailure(error),
          })
        );
      }
      if (closed || room.closed) return yield* Effect.fail(closedFailure());
      const madeNoProgress =
        state.beforeOffset !== undefined && page.startOffset === state.beforeOffset;
      const reachedStart = Boolean(
        page.atStart || page.atRetainedStart || !page.startOffset || madeNoProgress
      );
      yield* Effect.uninterruptible(
        Effect.tryPromise({
          try: () => {
            if (closed || room.closed) throw closedFailure();
            return saveBackwardState(
              room.localStream,
              room.remoteId,
              {
                version: ROOST_STREAM_PROGRESS_VERSION,
                streamUrl: room.streamUrl,
                initialized: true,
                reachedStart,
                ...(!reachedStart && page.startOffset ? { beforeOffset: page.startOffset } : {}),
              },
              room.closeAbortController.signal
            );
          },
          catch: (error) => (closed || room.closed ? closedFailure() : normalizeReadFailure(error)),
        })
      );
      room.lastActivityAtMs = clock.currentTimeMillisUnsafe();
      if (notifyObservers && page.items.length > 0 && !closed && !room.closed) {
        notifySessionChange(room.sessionId, { kind: 'structure' });
      }
      return { fetched: page.items.length > 0, reachedStart };
    });

  const drainSameTurnSequenceGaps = (
    room: RemoteReadRoom,
    notifyObservers: boolean
  ): Effect.Effect<void, Error> =>
    Effect.gen(function* () {
      if (closed || room.closed) {
        return yield* Effect.fail(
          activeRefusal(room.sessionId) ?? new RoostCloudHistoryTransportError()
        );
      }
      const hasGaps = yield* Effect.tryPromise({
        try: (signal) =>
          hasSameTurnSequenceGaps(
            room.localStream,
            combineSignals(signal, room.closeAbortController.signal)
          ),
        catch: normalizeReadFailure,
      });
      if (!hasGaps) return;
      for (let step = 0; step < MAX_PREFIX_BACKFILL_PAGES; step += 1) {
        if (closed || room.closed) {
          return yield* Effect.fail(
            activeRefusal(room.sessionId) ?? new RoostCloudHistoryTransportError()
          );
        }
        const result = yield* fetchOneBackwardPage(room, notifyObservers);
        if (result.reachedStart) break;
        const stillHasGaps = yield* Effect.tryPromise({
          try: (signal) =>
            hasSameTurnSequenceGaps(
              room.localStream,
              combineSignals(signal, room.closeAbortController.signal)
            ),
          catch: normalizeReadFailure,
        });
        if (!stillHasGaps) break;
      }
    });

  const triggerPrefixGapBackfill = (room: RemoteReadRoom): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (closed || room.closed || room.prefixGapFiber) return;
      let selfFiber: Fiber.Fiber<void, never> | undefined;
      let finished = false;
      const fiber = yield* room.backwardLock.withPermit(drainSameTurnSequenceGaps(room, true)).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            if (!closed && !room.closed) {
              options.logger.debug(
                `[${room.sessionId}] Roost remote prefix gap backfill failed: ${formatErrorMessage(error)}`
              );
            }
          })
        ),
        Effect.ensuring(
          Effect.sync(() => {
            finished = true;
            if (room.prefixGapFiber === selfFiber) room.prefixGapFiber = undefined;
          })
        ),
        Effect.forkDetach
      );
      selfFiber = fiber;
      if (closed || room.closed) {
        if (!finished) yield* Effect.forkDetach(Fiber.interrupt(fiber));
        return;
      }
      if (!finished) room.prefixGapFiber = fiber;
    });

  const evictIfOverCapacity = (excludeSessionId: SessionId): Effect.Effect<void> =>
    Effect.gen(function* () {
      while (rooms.size >= maxResidentRooms) {
        let oldest: RemoteReadRoom | undefined;
        for (const candidate of rooms.values()) {
          if (candidate.sessionId === excludeSessionId || !isRoomEvictable(candidate)) continue;
          if (!oldest || candidate.lastActivityAtMs < oldest.lastActivityAtMs) {
            oldest = candidate;
          }
        }
        if (!oldest) return;
        const victim = oldest;
        yield* lockFor(victim.sessionId)
          .withPermit(
            Effect.gen(function* () {
              const current = rooms.get(victim.sessionId);
              if (!current || current !== victim || !isRoomEvictable(current)) return;
              yield* closeRoom(current);
            })
          )
          .pipe(Effect.exit, Effect.asVoid);
      }
    });

  const joinRoomLocked = (sessionId: SessionId): Effect.Effect<RemoteReadRoom, unknown> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (closed) return yield* Effect.fail(new RoostCloudHistoryTransportError());
        const refused = activeRefusal(sessionId);
        if (refused) return yield* Effect.fail(refused);
        const existing = rooms.get(sessionId);
        if (existing && !existing.closed) {
          existing.lastActivityAtMs = clock.currentTimeMillisUnsafe();
          return existing;
        }

        activeJoinCount += 1;
        let activeJoinAbortController: AbortController | undefined;
        return yield* Effect.gen(function* () {
          yield* restore(evictIfOverCapacity(sessionId));
          const lease = yield* restore(getClient);
          if (closed) return yield* Effect.fail(new RoostCloudHistoryTransportError());
          const refusedAfterClient = activeRefusal(sessionId);
          if (refusedAfterClient) return yield* Effect.fail(refusedAfterClient);

          for (const dying of [...closingRooms]) {
            if (dying.sessionId === sessionId) yield* restore(closeRoom(dying));
          }
          if (closed) return yield* Effect.fail(new RoostCloudHistoryTransportError());
          if (staleCacheNeedsPurge.has(sessionId)) {
            yield* restore(purgeLocalCacheStream(sessionId));
            staleCacheNeedsPurge.delete(sessionId);
          }
          if (closed) return yield* Effect.fail(new RoostCloudHistoryTransportError());
          const refusedAfterPurge = activeRefusal(sessionId);
          if (refusedAfterPurge) return yield* Effect.fail(refusedAfterPurge);

          const physicalStreamId = getLoroSessionHistoryStreamId(options.workspaceId, sessionId);
          const localStreamId = roostRemoteLocalStreamId(options.workspaceId, sessionId);
          const streamUrl = createLoroStreamUrl({
            bucketId,
            streamId: physicalStreamId,
            baseUrl: options.streamsBaseUrl,
          });
          const remoteId = roostStreamsSyncRemoteId(bucketId, physicalStreamId);
          const scope: ExplicitSyncScope = { remoteId };
          const localStream = lease.client.stream(localStreamId);
          const history = NodeLodyHistory.readOnly(localStream);
          const roomScope = Scope.makeUnsafe('parallel');
          const closeAbortController = new AbortController();
          activeJoinAbortController = closeAbortController;
          joiningAbortControllers.add(closeAbortController);
          if (closed) closeAbortController.abort();
          const readyWaiters = new Set<Deferred.Deferred<never, Error>>();
          const backwardFibers = new Set<Fiber.Fiber<void, Error>>();
          const backwardLock = Semaphore.makeUnsafe(1);
          const reconnectLock = Semaphore.makeUnsafe(1);
          const now = clock.currentTimeMillisUnsafe();

          let roomRef: RemoteReadRoom | undefined;
          let bootAborted = false;
          const [cursorRow, backwardRow] = yield* restore(
            Effect.tryPromise({
              try: async (signal) =>
                (
                  await localStream.readIndex(
                    [
                      { table: ROOST_STREAMS_EXPLICIT_CURSOR_TABLE, key: remoteId },
                      { table: ROOST_REMOTE_BACKWARD_STATE_TABLE, key: remoteId },
                    ],
                    { signal: combineSignals(signal, closeAbortController.signal) }
                  )
                ).map(parseRoostDownloadRow),
              catch: (error) => error,
            })
          );
          // The backward row stays outdated until the whole stream was read forward again, so a
          // recovery that was cut short is still known here and continues from its new cursor.
          const recovering =
            isOutdatedRoostDownloadState(cursorRow) || isOutdatedRoostDownloadState(backwardRow);
          const outdatedCursorSawStream = outdatedRoostCursorSawStream(cursorRow, streamUrl);
          let hadStoredCursorAtBoot = outdatedCursorSawStream;
          let pendingDependenciesDuringBoot = false;
          let tailJoinPages = 0;

          const isStaleBootOrRoom = (): boolean =>
            bootAborted ||
            (roomRef !== undefined && (roomRef.closed || rooms.get(sessionId) !== roomRef));

          const persistence: ExplicitDurablePersistence = {
            load: (io) =>
              io.fromPromise(async (signal) => {
                const [raw] = await localStream.readIndex(
                  [{ table: ROOST_STREAMS_EXPLICIT_CURSOR_TABLE, key: remoteId }],
                  { signal: combineSignals(signal, closeAbortController.signal) }
                );
                const stored = decodeRoostDownloadCursor(parseRoostDownloadRow(raw), streamUrl);
                if (stored) {
                  hadStoredCursorAtBoot = true;
                  if (roomRef) roomRef.hadStoredCursorAtBoot = true;
                }
                return stored;
              }),
            checkpoint: ({ cursor }, io) =>
              io.fromPromise(async (signal) => {
                if (closed || isStaleBootOrRoom()) return;
                await casWriteIndexValue(
                  localStream,
                  ROOST_STREAMS_EXPLICIT_CURSOR_TABLE,
                  remoteId,
                  textEncoder.encode(JSON.stringify(encodeRoostDownloadCursor(cursor))),
                  combineSignals(signal, closeAbortController.signal)
                );
              }),
          };

          const adapter: ExplicitDurableAdapter<never> = {
            pullPendingBatch: () => Effect.succeed(null),
            ackPendingBatch: () => Effect.void,
            applyRemoteBatch: (items, context: ExplicitDurableApplyContext, io) =>
              io.fromPromise(async (signal) => {
                if (closed || isStaleBootOrRoom()) return {};
                const opSignal = combineSignals(signal, closeAbortController.signal);
                let appliedUpdates: UpdateRef[] = [];
                if (items.length > 0) {
                  for (const chunk of chunkRemoteItems(items)) {
                    if (closed || isStaleBootOrRoom()) return {};
                    opSignal.throwIfAborted();
                    const imported = await localStream.importRemoteBatch(
                      scope,
                      { items: chunk, partial: true },
                      { signal: opSignal }
                    );
                    appliedUpdates = appliedUpdates.concat(imported.report.applied);
                  }
                  if (closed || isStaleBootOrRoom()) return {};
                  await history.catchUpIndex();
                }

                if (closed || isStaleBootOrRoom()) return {};
                const prevBackward = await readBackwardState(
                  localStream,
                  remoteId,
                  streamUrl,
                  opSignal
                );
                let stopBackward = false;
                let hasPendingDependencies = false;

                if (context.source === 'tail-join') {
                  tailJoinPages += 1;
                  if (roomRef) roomRef.tailJoinPages = tailJoinPages;
                  const reachedStart = Boolean(
                    context.atStart || context.atRetainedStart || !context.startOffset
                  );
                  if (closed || isStaleBootOrRoom()) return {};
                  await saveBackwardState(
                    localStream,
                    remoteId,
                    {
                      version: ROOST_STREAM_PROGRESS_VERSION,
                      streamUrl,
                      initialized: true,
                      reachedStart,
                      ...(!reachedStart && context.startOffset
                        ? { beforeOffset: context.startOffset }
                        : {}),
                    },
                    opSignal
                  );
                  hasPendingDependencies = await hasSameTurnSequenceGaps(localStream, opSignal);
                  if (reachedStart || tailJoinPages >= MAX_TAIL_JOIN_PAGES) {
                    stopBackward = true;
                  } else if (
                    !hasPendingDependencies &&
                    (await history.countVisiblePrimaries(PAGE_SIZE)) >= PAGE_SIZE
                  ) {
                    stopBackward = true;
                  }
                } else {
                  if (!prevBackward.initialized && !recovering) {
                    if (closed || isStaleBootOrRoom()) return {};
                    await saveBackwardState(
                      localStream,
                      remoteId,
                      {
                        version: ROOST_STREAM_PROGRESS_VERSION,
                        streamUrl,
                        initialized: true,
                        reachedStart: prevBackward.reachedStart || context.atStart === true,
                        ...(prevBackward.beforeOffset
                          ? { beforeOffset: prevBackward.beforeOffset }
                          : {}),
                      },
                      opSignal
                    );
                  }
                  hasPendingDependencies = await hasSameTurnSequenceGaps(localStream, opSignal);
                }

                if (roomRef) roomRef.lastActivityAtMs = clock.currentTimeMillisUnsafe();

                if (items.length > 0 && !closed && !isStaleBootOrRoom()) {
                  if (context.source === 'tail-join') {
                    notifySessionChange(sessionId, { kind: 'structure' });
                  } else if (appliedUpdates.length > 0) {
                    const change = await classifyAppliedRemoteUpdates(
                      localStream,
                      appliedUpdates,
                      opSignal
                    );
                    if (change) notifySessionChange(sessionId, change);
                  }
                }

                return {
                  ...(stopBackward ? { stopBackward: true } : {}),
                  ...(hasPendingDependencies ? { hasPendingDependencies: true } : {}),
                };
              }),
            onPendingDependencies: () => {
              if (closed || bootAborted) return;
              if (roomRef && !roomRef.closed) {
                runFork(triggerPrefixGapBackfill(roomRef));
              } else {
                pendingDependenciesDuringBoot = true;
              }
            },
          };

          const abortJoin = (
            streamToClose: ExplicitDurableStream | undefined
          ): Effect.Effect<void> =>
            Effect.gen(function* () {
              bootAborted = true;
              joiningAbortControllers.delete(closeAbortController);
              closeAbortController.abort();
              const streamOk = streamToClose
                ? yield* awaitBounded(streamToClose.close, releaseTimeoutMs)
                : true;
              const scopeOk = yield* closeScopeQuietly(roomScope, sessionId);
              if (closed && (!streamOk || !scopeOk)) {
                abortedJoinCleanupFailed = true;
              }
            });

          const durableStreamExit = yield* Effect.exit(
            restore(
              makeDurableStream<never>({
                mode: 'explicit',
                initialReadStrategy: recovering ? 'full' : 'tail-join',
                allowMissingStream: !outdatedCursorSawStream,
                streamUrl,
                ...(shardUrls ? { shardUrls } : {}),
                ...webSocketOptions,
                fetch: createStreamsAttribution(cliStreamsHost, {
                  target: streamUrl,
                  shardUrls,
                  fetch: fetchImpl,
                }).fetch,
                releaseTimeoutMs,
                maxBatchPlaintextBytes: ROOST_STREAM_MAX_BATCH_PLAINTEXT_BYTES,
                backwardPageBytes: BACKWARD_PAGE_BYTES,
                ...(options.payloadProtection
                  ? {
                      payloadProtectionRequired: true,
                      e2ee: {
                        provider: options.payloadProtection.resolveProvider(sessionId),
                        readPolicy: 'encrypted-only' as const,
                        writePolicy: 'encrypt' as const,
                      },
                    }
                  : {}),
                adapter,
                persistence,
              }).pipe(
                Effect.provide(makeAuthLayer(sessionId, isStaleBootOrRoom, () => roomRef)),
                Scope.provide(roomScope)
              )
            )
          );
          if (Exit.isFailure(durableStreamExit)) {
            yield* abortJoin(undefined);
            return yield* Effect.failCause(durableStreamExit.cause);
          }
          const durableStream = durableStreamExit.value;
          const refusedAfterStream = activeRefusal(sessionId);
          if (closed || refusedAfterStream) {
            yield* abortJoin(durableStream);
            return yield* Effect.fail(refusedAfterStream ?? new RoostCloudHistoryTransportError());
          }

          const subscriptionExit = yield* Effect.exit(
            restore(durableStream.join.pipe(Scope.provide(roomScope)))
          );
          if (Exit.isFailure(subscriptionExit)) {
            yield* abortJoin(durableStream);
            return yield* Effect.failCause(subscriptionExit.cause);
          }
          const subscription = subscriptionExit.value;
          const refusedAfterJoin = activeRefusal(sessionId);
          if (closed || refusedAfterJoin) {
            yield* abortJoin(durableStream);
            return yield* Effect.fail(refusedAfterJoin ?? new RoostCloudHistoryTransportError());
          }

          const room: RemoteReadRoom = {
            sessionId,
            localStreamId,
            physicalStreamId,
            streamUrl,
            remoteId,
            scope,
            localStream,
            history,
            roomScope,
            closeAbortController,
            stream: durableStream,
            subscription,
            backwardLock,
            reconnectLock,
            readyWaiters,
            backwardFibers,
            readyGeneration: subscription.health.generation,
            healthFiber: undefined,
            missingStreamProbeFiber: undefined,
            prefixGapFiber: undefined,
            reconnectFiber: undefined,
            activeWaiters: 0,
            lastActivityAtMs: now,
            tailJoinPages,
            hadStoredCursorAtBoot,
            recovering,
            everHealthy: false,
            initialReadySettled: false,
            closed: false,
            closeDeferred: undefined,
          };
          roomRef = room;
          rooms.set(sessionId, room);
          joiningAbortControllers.delete(closeAbortController);

          const handleHealth = (health: ExplicitDurableHealth): Error | undefined => {
            if (closed || room.closed) return undefined;
            if (isRoomHealthy(health)) {
              markRoomHealthy(room);
            }
            const terminal = classifyTerminalFailure(health.lastError, health.status);
            if (terminal?.kind === 'refusal') {
              latchRefusalSync(sessionId, terminal.error, room);
              return terminal.error;
            }
            if (terminal?.kind === 'stale-cache') {
              resetStaleRoomCacheSync(sessionId, terminal.error, room);
              return terminal.error;
            }
            if (
              health.lastError &&
              health.generation >= room.readyGeneration &&
              room.readyWaiters.size > 0
            ) {
              const status = getTransportErrorStatus(health.lastError);
              const failure =
                status !== undefined
                  ? new RoostCloudHistoryRequestError(status)
                  : new RoostCloudHistoryTransportError();
              failReadyWaiters(room, failure);
            }
            return undefined;
          };

          room.healthFiber = yield* EffectStream.runForEach(subscription.healthChanges, (health) =>
            Effect.sync(() => {
              handleHealth(health);
            })
          ).pipe(
            Effect.catchCause(() => Effect.void),
            Effect.forkIn(roomScope)
          );

          room.missingStreamProbeFiber = yield* Effect.gen(function* () {
            let delayMs = 1_000;
            while (
              !closed &&
              !room.closed &&
              activeRefusal(sessionId) === undefined &&
              !subscription.health.streamExists
            ) {
              yield* Effect.sleep(Duration.millis(delayMs));
              if (
                closed ||
                room.closed ||
                activeRefusal(sessionId) !== undefined ||
                subscription.health.streamExists
              ) {
                break;
              }
              yield* durableStream.nudgeRead.pipe(Effect.catchCause(() => Effect.void));
              delayMs = Math.min(5_000, delayMs * 2);
            }
          }).pipe(
            Effect.catchCause(() => Effect.void),
            Effect.forkIn(roomScope)
          );

          const initialHealthFailure = handleHealth(subscription.health);
          const refusedNow = activeRefusal(sessionId);
          if (closed || room.closed || refusedNow) {
            return yield* Effect.fail(
              refusedNow ?? initialHealthFailure ?? new RoostCloudHistoryTransportError()
            );
          }
          if (pendingDependenciesDuringBoot || subscription.health.hasPendingDependencies) {
            pendingDependenciesDuringBoot = false;
            yield* triggerPrefixGapBackfill(room);
          }

          return room;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (activeJoinAbortController) {
                joiningAbortControllers.delete(activeJoinAbortController);
              }
              activeJoinCount = Math.max(0, activeJoinCount - 1);
              if (activeJoinCount === 0 && activeJoinIdle) {
                const done = activeJoinIdle;
                activeJoinIdle = undefined;
                Deferred.doneUnsafe(done, Exit.void);
              }
            })
          )
        );
      })
    );

  const ensureRoom = (sessionId: SessionId): Effect.Effect<RemoteReadRoom, unknown> =>
    Effect.suspend(() => {
      const existing = rooms.get(sessionId);
      if (existing && !existing.closed) {
        existing.lastActivityAtMs = clock.currentTimeMillisUnsafe();
        return Effect.succeed(existing);
      }
      return lockFor(sessionId).withPermit(joinRoomLocked(sessionId));
    });

  const isTargetRoomHealthy = (room: RemoteReadRoom, health: ExplicitDurableHealth): boolean =>
    isRoomHealthy(health) && health.generation >= room.readyGeneration;

  const awaitHealthReady = (room: RemoteReadRoom): Effect.Effect<'ready', Error> =>
    Effect.suspend(() => {
      const refused = activeRefusal(room.sessionId);
      if (refused) return Effect.fail(refused);
      if (closed || room.closed) return Effect.fail(new RoostCloudHistoryTransportError());
      if (isTargetRoomHealthy(room, room.subscription.health)) {
        return Effect.succeed('ready' as const);
      }
      return EffectStream.runDrain(
        room.subscription.healthChanges.pipe(
          EffectStream.filter((health) => isTargetRoomHealthy(room, health)),
          EffectStream.take(1)
        )
      ).pipe(
        Effect.flatMap(() => {
          const postRefused = activeRefusal(room.sessionId);
          if (postRefused) return Effect.fail(postRefused);
          if (closed || room.closed || !isTargetRoomHealthy(room, room.subscription.health)) {
            return Effect.fail(new RoostCloudHistoryTransportError());
          }
          return Effect.succeed('ready' as const);
        }),
        Effect.catch((error) => Effect.fail(normalizeReadFailure(error)))
      );
    });

  const confirmRoomSynced = (
    room: RemoteReadRoom,
    timeoutMs: number
  ): Effect.Effect<void, unknown> =>
    Effect.gen(function* () {
      const refused = activeRefusal(room.sessionId);
      if (refused) return yield* Effect.fail(refused);
      if (closed || room.closed) return yield* Effect.fail(new RoostCloudHistoryTransportError());
      if (timeoutMs <= 0) return yield* Effect.fail(new RoostCloudHistoryTransportError());
      const syncOutcome = yield* room.stream.sync.pipe(
        Effect.timeoutOption(Duration.millis(timeoutMs)),
        Effect.catch((error) => Effect.fail(handleSessionFailure(room.sessionId, error, room)))
      );
      const postRefused = activeRefusal(room.sessionId);
      if (postRefused) return yield* Effect.fail(postRefused);
      if (syncOutcome._tag === 'None' || syncOutcome.value.kind !== 'confirmed') {
        return yield* Effect.fail(new RoostCloudHistoryTransportError());
      }
    });

  const runTrackedBackwardEffect = (
    room: RemoteReadRoom,
    effect: Effect.Effect<void, Error>
  ): Effect.Effect<void, Error> =>
    Effect.gen(function* () {
      const refused = activeRefusal(room.sessionId);
      if (refused) return yield* Effect.fail(refused);
      if (closed || room.closed) {
        return yield* Effect.fail(new RoostCloudHistoryTransportError());
      }
      let selfFiber: Fiber.Fiber<void, Error> | undefined;
      let finished = false;
      const fiber = yield* room.backwardLock.withPermit(effect).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            finished = true;
            if (selfFiber) room.backwardFibers.delete(selfFiber);
          })
        ),
        Effect.forkDetach
      );
      selfFiber = fiber;
      if (closed || room.closed) {
        if (!finished) yield* Effect.forkDetach(Fiber.interrupt(fiber));
        return yield* Effect.fail(
          activeRefusal(room.sessionId) ?? new RoostCloudHistoryTransportError()
        );
      }
      if (!finished) room.backwardFibers.add(fiber);
      const exit = yield* Fiber.await(fiber);
      if (Exit.isSuccess(exit)) return;
      if (Cause.hasInterruptsOnly(exit.cause)) {
        return yield* Effect.fail(
          activeRefusal(room.sessionId) ?? new RoostCloudHistoryTransportError()
        );
      }
      return yield* Effect.failCause(exit.cause);
    });

  const runTrackedBackward = (
    room: RemoteReadRoom,
    effect: Effect.Effect<void, Error>
  ): Promise<void> => runPromise(runTrackedBackwardEffect(room, effect));

  const awaitRoomReady = (
    room: RemoteReadRoom,
    timeoutMs: number
  ): Effect.Effect<boolean, unknown> =>
    Effect.gen(function* () {
      const refused = activeRefusal(room.sessionId);
      if (refused) return yield* Effect.fail(refused);
      if (closed || room.closed) return yield* Effect.fail(new RoostCloudHistoryTransportError());

      const deadlineAtMs = clock.currentTimeMillisUnsafe() + timeoutMs;
      const remainingMs = () => Math.max(0, deadlineAtMs - clock.currentTimeMillisUnsafe());

      const waitUntilHealthy = (): Effect.Effect<void, unknown> =>
        Effect.gen(function* () {
          if (isTargetRoomHealthy(room, room.subscription.health)) return;
          const health = room.subscription.health;
          if (
            !health.online ||
            health.lastError !== undefined ||
            health.status === 'error' ||
            health.status === 'disconnected'
          ) {
            const reconnectBudgetMs = remainingMs();
            if (reconnectBudgetMs <= 0) {
              return yield* Effect.fail(new RoostCloudHistoryTransportError());
            }
            const kicked = yield* ensureReconnect(room, { force: true }).pipe(
              Effect.timeoutOption(Duration.millis(reconnectBudgetMs))
            );
            if (kicked._tag === 'None') {
              return yield* Effect.fail(new RoostCloudHistoryTransportError());
            }
          } else if (room.initialReadySettled) {
            yield* room.subscription.nudgeRead.pipe(Effect.catchCause(() => Effect.void));
          }
          const waitBudgetMs = remainingMs();
          if (waitBudgetMs <= 0) {
            return yield* Effect.fail(new RoostCloudHistoryTransportError());
          }
          const attemptFailure = Deferred.makeUnsafe<never, Error>();
          room.readyWaiters.add(attemptFailure);
          const readyOutcome = yield* Effect.raceFirst(
            awaitHealthReady(room),
            Deferred.await(attemptFailure)
          ).pipe(
            Effect.timeoutOption(Duration.millis(waitBudgetMs)),
            Effect.ensuring(
              Effect.sync(() => {
                room.readyWaiters.delete(attemptFailure);
              })
            ),
            Effect.catch((error) => Effect.fail(handleSessionFailure(room.sessionId, error, room)))
          );
          const postRefused = activeRefusal(room.sessionId);
          if (postRefused) return yield* Effect.fail(postRefused);
          if (
            readyOutcome._tag === 'None' ||
            !isTargetRoomHealthy(room, room.subscription.health)
          ) {
            return yield* Effect.fail(new RoostCloudHistoryTransportError());
          }
        });

      if (!room.initialReadySettled) {
        yield* waitUntilHealthy();
        markRoomHealthy(room);
        yield* runTrackedBackwardEffect(
          room,
          Effect.gen(function* () {
            if (room.initialReadySettled) return;
            const closedFailure = (): Error =>
              activeRefusal(room.sessionId) ?? new RoostCloudHistoryTransportError();
            if (closed || room.closed) {
              return yield* Effect.fail(closedFailure());
            }
            const backState = yield* Effect.tryPromise({
              try: (signal) =>
                readBackwardState(
                  room.localStream,
                  room.remoteId,
                  room.streamUrl,
                  combineSignals(signal, room.closeAbortController.signal)
                ),
              catch: (error) =>
                closed || room.closed ? closedFailure() : normalizeReadFailure(error),
            });
            if (closed || room.closed) {
              return yield* Effect.fail(closedFailure());
            }
            if (room.recovering || !backState.initialized) {
              yield* Effect.uninterruptible(
                Effect.tryPromise({
                  try: () => {
                    if (closed || room.closed) throw closedFailure();
                    return saveBackwardState(
                      room.localStream,
                      room.remoteId,
                      {
                        version: ROOST_STREAM_PROGRESS_VERSION,
                        streamUrl: room.streamUrl,
                        initialized: true,
                        reachedStart: room.recovering || !room.subscription.health.streamExists,
                        ...(!room.recovering && backState.beforeOffset
                          ? { beforeOffset: backState.beforeOffset }
                          : {}),
                      },
                      room.closeAbortController.signal
                    );
                  },
                  catch: (error) =>
                    closed || room.closed ? closedFailure() : normalizeReadFailure(error),
                })
              );
            }
            if (closed || room.closed) {
              return yield* Effect.fail(closedFailure());
            }
            room.initialReadySettled = true;
          })
        );
        return false;
      }

      if (!isTargetRoomHealthy(room, room.subscription.health)) {
        yield* waitUntilHealthy();
        markRoomHealthy(room);
        yield* confirmRoomSynced(room, remainingMs());
        return true;
      }

      markRoomHealthy(room);
      return false;
    });

  const makeRoomHandle = (room: RemoteReadRoom): RoostRemoteReadRoomHandle => ({
    sessionId: room.sessionId,
    localStreamId: room.localStreamId,
    streamUrl: room.streamUrl,
    localStream: room.localStream,
    history: room.history,
    ready: room.initialReadySettled && isRoomHealthy(room.subscription.health),
    readBackwardState: () => readBackwardState(room.localStream, room.remoteId, room.streamUrl),
    ensureBackwardSatisfied: (isSatisfied) =>
      runTrackedBackward(
        room,
        Effect.gen(function* () {
          for (let step = 0; step < MAX_TAIL_JOIN_PAGES; step += 1) {
            const refused = activeRefusal(room.sessionId);
            if (refused) return yield* Effect.fail(refused);
            if (closed || room.closed) {
              return yield* Effect.fail(new RoostCloudHistoryTransportError());
            }
            const done = yield* Effect.tryPromise({
              try: () => isSatisfied(),
              catch: normalizeReadFailure,
            });
            if (done) break;
            const result = yield* fetchOneBackwardPage(room, false);
            if (result.reachedStart) break;
          }
          yield* drainSameTurnSequenceGaps(room, false);
        })
      ),
    ensureBackfilledToStart: () =>
      runTrackedBackward(
        room,
        Effect.gen(function* () {
          for (;;) {
            const refused = activeRefusal(room.sessionId);
            if (refused) return yield* Effect.fail(refused);
            if (closed || room.closed) {
              return yield* Effect.fail(new RoostCloudHistoryTransportError());
            }
            const result = yield* fetchOneBackwardPage(room, false);
            if (result.reachedStart) break;
          }
        })
      ),
  });

  const makeNonBlockingRoomHandle = (room: RemoteReadRoom): RoostRemoteReadRoomHandle => ({
    sessionId: room.sessionId,
    localStreamId: room.localStreamId,
    streamUrl: room.streamUrl,
    localStream: room.localStream,
    history: room.history,
    ready: false,
    readBackwardState: () => readBackwardState(room.localStream, room.remoteId, room.streamUrl),
    ensureBackwardSatisfied: async () => {},
    ensureBackfilledToStart: async () => {},
  });

  const makeNonBlockingHandle = (
    sessionId: SessionId,
    lease: RoostRemoteReadClientLease
  ): RoostRemoteReadRoomHandle => {
    const physicalStreamId = getLoroSessionHistoryStreamId(options.workspaceId, sessionId);
    const localStreamId = roostRemoteLocalStreamId(options.workspaceId, sessionId);
    const streamUrl = createLoroStreamUrl({
      bucketId,
      streamId: physicalStreamId,
      baseUrl: options.streamsBaseUrl,
    });
    const remoteId = roostStreamsSyncRemoteId(bucketId, physicalStreamId);
    const localStream = lease.client.stream(localStreamId);
    const history = NodeLodyHistory.readOnly(localStream);
    return {
      sessionId,
      localStreamId,
      streamUrl,
      localStream,
      history,
      ready: false,
      readBackwardState: () => readBackwardState(localStream, remoteId, streamUrl),
      ensureBackwardSatisfied: async () => {},
      ensureBackfilledToStart: async () => {},
    };
  };

  const withRoom = <A>(
    sessionId: SessionId,
    fn: (handle: RoostRemoteReadRoomHandle) => Promise<A>,
    callOptions?: { readonly timeoutMs?: number; readonly sync?: boolean }
  ): Effect.Effect<A, unknown> =>
    Effect.gen(function* () {
      const refused = activeRefusal(sessionId);
      if (refused) return yield* Effect.fail(refused);
      if (closed) return yield* Effect.fail(new RoostCloudHistoryTransportError());

      const timeoutMs = callOptions?.timeoutMs ?? defaultSyncTimeoutMs;
      if (timeoutMs === 0) {
        const existing = rooms.get(sessionId);
        if (existing && !existing.closed) {
          if (!existing.initialReadySettled || !isRoomHealthy(existing.subscription.health)) {
            yield* trackBackground(
              awaitRoomReady(existing, defaultSyncTimeoutMs).pipe(
                Effect.catchCause(() => Effect.void)
              )
            );
          }
          return yield* Effect.acquireUseRelease(
            Effect.sync(() => {
              existing.activeWaiters += 1;
              existing.lastActivityAtMs = clock.currentTimeMillisUnsafe();
              return existing;
            }),
            (room) =>
              Effect.gen(function* () {
                yield* Effect.tryPromise({
                  try: () => room.history.catchUpIndex(),
                  catch: normalizeReadFailure,
                });
                return yield* Effect.tryPromise({
                  try: () => fn(makeNonBlockingRoomHandle(room)),
                  catch: (error) => error,
                });
              }),
            (room) =>
              Effect.sync(() => {
                room.activeWaiters = Math.max(0, room.activeWaiters - 1);
                room.lastActivityAtMs = clock.currentTimeMillisUnsafe();
              })
          );
        }
        // Non-blocking status/snapshot read: warm the room in background and read local SQLite immediately.
        yield* trackBackground(
          ensureRoom(sessionId).pipe(
            Effect.flatMap((room) => awaitRoomReady(room, defaultSyncTimeoutMs)),
            Effect.catchCause(() => Effect.void)
          )
        );
        const lease = yield* getClient;
        const handle = makeNonBlockingHandle(sessionId, lease);
        yield* Effect.tryPromise({
          try: () => handle.history.catchUpIndex(),
          catch: normalizeReadFailure,
        });
        return yield* Effect.tryPromise({
          try: () => fn(handle),
          catch: (error) => error,
        });
      }

      const acquiredRoom = yield* ensureRoom(sessionId);
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          acquiredRoom.activeWaiters += 1;
          acquiredRoom.lastActivityAtMs = clock.currentTimeMillisUnsafe();
          return acquiredRoom;
        }),
        (room) =>
          Effect.gen(function* () {
            const deadlineAtMs = clock.currentTimeMillisUnsafe() + timeoutMs;
            const remainingMs = () => Math.max(0, deadlineAtMs - clock.currentTimeMillisUnsafe());
            const alreadySynced = yield* awaitRoomReady(room, remainingMs());
            if (callOptions?.sync && !alreadySynced) {
              yield* confirmRoomSynced(room, remainingMs());
            }
            return yield* Effect.tryPromise({
              try: () => fn(makeRoomHandle(room)),
              catch: (error) => error,
            });
          }),
        (room) =>
          Effect.sync(() => {
            room.activeWaiters = Math.max(0, room.activeWaiters - 1);
            room.lastActivityAtMs = clock.currentTimeMillisUnsafe();
          })
      );
    });

  const subscribe = (
    sessionId: SessionId,
    listener: SessionDataChangeListener
  ): Effect.Effect<() => void> =>
    Effect.gen(function* () {
      if (closed) return () => {};
      let set = sessionListeners.get(sessionId);
      if (!set) {
        set = new Set();
        sessionListeners.set(sessionId, set);
      }
      set.add(listener);
      if (activeRefusal(sessionId) === undefined) {
        yield* trackBackground(ensureRoom(sessionId).pipe(Effect.catchCause(() => Effect.void)));
      }
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const listeners = sessionListeners.get(sessionId);
        if (!listeners) return;
        listeners.delete(listener);
        if (listeners.size === 0) {
          sessionListeners.delete(sessionId);
          const room = rooms.get(sessionId);
          if (room) room.lastActivityAtMs = clock.currentTimeMillisUnsafe();
        }
      };
    });

  const syncSession = (
    sessionId: SessionId,
    callOptions?: { readonly timeoutMs?: number }
  ): Effect.Effect<boolean> =>
    withRoom(sessionId, async () => true, {
      timeoutMs: callOptions?.timeoutMs ?? defaultSyncTimeoutMs,
      sync: true,
    }).pipe(Effect.catch(() => Effect.succeed(false)));

  const purgeSession = (sessionId: SessionId): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (closed) return;
      recentRemoteWrites.delete(sessionId);
      const hasInMemoryState =
        rooms.has(sessionId) ||
        refusedSessions.has(sessionId) ||
        staleCacheNeedsPurge.has(sessionId) ||
        staleResetInProgress.has(sessionId) ||
        roomLocks.has(sessionId);
      if (!hasInMemoryState && !clientLease && !clientAcquiring && !options.acquireClient) {
        const exists = yield* Effect.promise(() => fileExists(resolvedDbPath));
        if (!exists) return;
      }
      yield* lockFor(sessionId).withPermit(
        Effect.gen(function* () {
          if (closed) return;
          refusedSessions.delete(sessionId);
          staleResetInProgress.delete(sessionId);
          for (const dying of [...closingRooms]) {
            if (dying.sessionId === sessionId) yield* closeRoom(dying);
          }
          const room = rooms.get(sessionId);
          if (room) yield* closeRoom(room);
          yield* purgeLocalCacheStream(sessionId);
          staleCacheNeedsPurge.delete(sessionId);
        })
      );
    });

  const nudgeOnline: Effect.Effect<void> = Effect.gen(function* () {
    if (closed) return;
    refusedSessions.clear();
    staleResetInProgress.clear();
    for (const room of [...rooms.values()]) {
      if (room.closed) continue;
      const health = room.subscription.health;
      const needsReconnect =
        !health.online ||
        health.status === 'disconnected' ||
        health.status === 'error' ||
        health.lastError !== undefined ||
        (room.initialReadySettled && !isRoomHealthy(health));
      if (needsReconnect) {
        yield* trackBackground(
          ensureReconnect(room, { force: true }).pipe(
            Effect.asVoid,
            Effect.catchCause(() => Effect.void)
          )
        );
      } else {
        yield* room.subscription.nudgeRead.pipe(Effect.catchCause(() => Effect.void));
      }
    }
    for (const sessionId of [...sessionListeners.keys()]) {
      const room = rooms.get(sessionId);
      if (!room || room.closed) {
        yield* trackBackground(ensureRoom(sessionId).pipe(Effect.catchCause(() => Effect.void)));
      }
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
                    if (!current || current !== room || !isRoomEvictable(current)) return;
                    const currentNow = clock.currentTimeMillisUnsafe();
                    if (currentNow - current.lastActivityAtMs < idleUnsubscribeMs) return;
                    yield* closeRoom(current);
                  })
                )
                .pipe(Effect.exit, Effect.asVoid);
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
        for (const controller of joiningAbortControllers) {
          controller.abort();
        }
        joiningAbortControllers.clear();
        for (const room of new Set([...rooms.values(), ...closingRooms])) {
          room.closed = true;
          room.closeAbortController.abort();
          failReadyWaiters(room, new RoostCloudHistoryTransportError());
        }
        const backgrounds = [...backgroundFibers];
        backgroundFibers.clear();
        const sweep = idleSweepFiber;
        idleSweepFiber = undefined;
        sessionListeners.clear();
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
        const trackedFibers = [...backgrounds, ...(sweep ? [sweep] : [])];
        if (trackedFibers.length > 0) {
          const fibersOk = yield* awaitBounded(
            Effect.forEach(trackedFibers, (fiber) => Fiber.interrupt(fiber), {
              concurrency: 'unbounded',
            }),
            backgroundBudgetMs
          );
          if (!fibersOk) incompletePhases.push('tracked-fibers');
        }
        if (activeJoinCount > 0) {
          activeJoinIdle ??= Deferred.makeUnsafe<void>();
          const elapsedAfterFibers = Math.max(0, (yield* Clock.currentTimeMillis) - closeStartedAt);
          const joinBudgetMs = Math.max(
            acquiringFloorBudgetMs,
            backgroundBudgetMs - elapsedAfterFibers
          );
          const joinOk = yield* awaitBounded(Deferred.await(activeJoinIdle), joinBudgetMs);
          if (!joinOk) incompletePhases.push('active-join');
        }
        if (abortedJoinCleanupFailed && !incompletePhases.includes('active-join')) {
          incompletePhases.push('active-join');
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
        closingRooms.clear();
        roomLocks.clear();
        refusedSessions.clear();
        staleCacheNeedsPurge.clear();
        staleResetInProgress.clear();
        recentRemoteWrites.clear();

        const pendingNativeSettlements: Promise<boolean>[] = [];
        if (clientAcquiring) {
          const pendingAcquire = clientAcquiring;
          const acquireBudgetMs = yield* remainingPreLeaseMs(acquiringFloorBudgetMs);
          const acquireOk = yield* awaitBounded(
            Deferred.await(pendingAcquire).pipe(Effect.exit),
            acquireBudgetMs
          );
          if (!acquireOk) {
            incompletePhases.push('client-acquire');
            pendingNativeSettlements.push(
              Effect.runPromise(Deferred.await(pendingAcquire).pipe(Effect.exit)).then(
                () => !lateLeaseReleaseFailed,
                () => false
              )
            );
          }
        }
        const lease = clientLease;
        clientLease = undefined;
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
                    `[${options.workspaceId}] Roost remote read client release failed: ${formatErrorMessage(Cause.pretty(releaseExit.cause))}`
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
                      `[${options.workspaceId}] Late Roost remote read client release failed: ${formatErrorMessage(error)}`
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
    withRoom,
    subscribe,
    syncSession,
    noteRemoteWrite,
    getRecentRemoteWrite,
    purgeSession,
    nudgeOnline,
    activeRoomCount: () => rooms.size,
    close,
  };
});

/** @deprecated Execution facade for Promise-based `LoroDocumentManager`. Remove once `doc.ts` composes Effect directly. */
export class RoostRemoteReadSyncLegacy {
  private readonly runtime = ManagedRuntime.make(Layer.empty);
  private readonly scope = Scope.makeUnsafe('parallel');
  private readonly releaseTimeoutMs: number;
  private readonly service: RoostRemoteReadSync;
  private closing: Promise<void> | undefined;

  constructor(options: RoostRemoteReadSyncOptions) {
    this.releaseTimeoutMs = options.releaseTimeoutMs ?? DEFAULT_RELEASE_TIMEOUT_MS;
    this.service = this.runtime.runSync(
      makeRoostRemoteReadSync(options).pipe(Scope.provide(this.scope))
    );
  }

  withRoom<A>(
    sessionId: SessionId,
    fn: (handle: RoostRemoteReadRoomHandle) => Promise<A>,
    options?: { readonly timeoutMs?: number; readonly sync?: boolean }
  ): Promise<A> {
    return this.runtime.runPromise(this.service.withRoom(sessionId, fn, options));
  }

  subscribe(sessionId: SessionId, listener: SessionDataChangeListener): () => void {
    let active = true;
    let innerUnsubscribe: (() => void) | undefined;
    void this.runtime
      .runPromise(this.service.subscribe(sessionId, listener))
      .then((unsub) => {
        if (!active) unsub();
        else innerUnsubscribe = unsub;
      })
      .catch(() => {});
    return () => {
      active = false;
      innerUnsubscribe?.();
      innerUnsubscribe = undefined;
    };
  }

  syncSession(sessionId: SessionId, options?: { readonly timeoutMs?: number }): Promise<boolean> {
    return this.runtime.runPromise(this.service.syncSession(sessionId, options)).catch(() => false);
  }

  noteRemoteWrite(sessionId: SessionId, note: RemoteWriteNote): void {
    this.service.noteRemoteWrite(sessionId, note);
  }

  getRecentRemoteWrite(sessionId: SessionId): RecentRemoteWriteRecord | undefined {
    return this.service.getRecentRemoteWrite(sessionId);
  }

  purgeSession(sessionId: SessionId): void {
    void this.runtime.runPromise(this.service.purgeSession(sessionId)).catch(() => {});
  }

  nudgeOnline(): void {
    void this.runtime.runPromise(this.service.nudgeOnline).catch(() => {});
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
